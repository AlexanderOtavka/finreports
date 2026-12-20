import type pg from "pg";
import { slugify } from "../categories.js";
import type { Db } from "../db.js";
import { appendDecision } from "../decisions.js";
import type { TxnRow } from "../txns.js";
import {
  CATALOG_ACTIONS,
  diffCatalogs,
  emptyCatalog,
  foldCatalog,
  knowsName,
  type Catalog,
  type CatalogEvent,
} from "./catalog.js";
import { project, type TxnDecision } from "./project.js";

/**
 * The materializer: keeps `category`, `category_alias` and `txn.category_id` /
 * `category_provenance` equal to `project(imports, fold(log))`, without recomputing it all.
 *
 * Each run takes a snapshot and works out what committed since the snapshot of the run before
 * (`pg_visible_in_snapshot` on the writers' transaction ids, so a transaction that took an
 * earlier id but committed later is not missed):
 *
 * - new decisions about a transaction → that transaction (and the posted one replacing it);
 * - new or changed imports → those transactions;
 * - new catalog events → the catalog is folded again (it is small: categories and rule
 *   versions) and diffed with the last one: transactions in a category whose resolution
 *   changed, with a backend name that now maps elsewhere, or (for a rule saved or deleted at T)
 *   whose rule inputs changed at or after T.
 *
 * Only those are projected again. A full rebuild projects every transaction from an empty
 * catalog and gives the same result (test/event-sourced.test.ts checks).
 *
 * Writers (sync, user actions) never wait for it or for each other: they only append to the
 * log or upsert imports. Runs of the materializer itself are serialized by an advisory lock, as
 * the single writer of the derived tables.
 */
const LOCK = 235_236;

export interface MaterializeStats {
  /** Transactions projected again. */
  projected: number;
  /** Of those, the ones whose category or provenance changed. */
  changed: number;
  /** Categories made for backend names nothing knew. */
  created: number;
  full: boolean;
}

interface EventRow {
  id: number;
  txn_id: number | null;
  action: string;
  occurred_at: Date;
  at: Date;
  old_category_id: string | null;
  new_category_id: string | null;
  new_provenance: string | null;
  rule_id: number | null;
  rule_version: number | null;
  rule_definition: unknown;
  payload: Record<string, unknown> | null;
}

const TXN_ACTIONS = ["recategorize", "rule_backfill", "backend_recategorize"];

let queue: Promise<unknown> = Promise.resolve();

/** Brings the projection up to date with everything committed. */
export function materialize(db: Db, options: { full?: boolean } = {}): Promise<MaterializeStats> {
  // In-process runs queue behind each other; the advisory lock covers other processes.
  const run = queue.then(() => materializeNow(db, options));
  queue = run.catch(() => undefined);
  return run;
}

/** Forgets the projection's bookmark and projects everything again from the log. */
export function rebuild(db: Db): Promise<MaterializeStats> {
  return materialize(db, { full: true });
}

async function materializeNow(db: Db, options: { full?: boolean }): Promise<MaterializeStats> {
  const client = await db.connect();
  const total: MaterializeStats = { projected: 0, changed: 0, created: 0, full: options.full ?? false };
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK]);
    // A pass may log categories for backend names nothing knew; the next pass folds them in.
    for (let pass = 0; pass < 3; pass += 1) {
      const stats = await onePass(client, pass === 0 && (options.full ?? false));
      total.projected += stats.projected;
      total.changed += stats.changed;
      total.created += stats.created;
      total.full ||= stats.full;
      if (stats.created === 0) break;
    }
    return total;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => undefined);
    client.release();
  }
}

function toCatalogEvent(r: EventRow): CatalogEvent {
  return {
    id: r.id,
    action: r.action,
    occurredAt: r.occurred_at.toISOString(),
    oldCategoryId: r.old_category_id,
    newCategoryId: r.new_category_id,
    ruleId: r.rule_id,
    ruleVersion: r.rule_version,
    ruleDefinition: r.rule_definition,
    payload: r.payload,
  };
}

/** The decisions about a transaction the projection reads; null for an event that is none. */
export function toTxnDecision(r: EventRow): TxnDecision | null {
  const at = r.at.toISOString();
  if (r.action === "recategorize" && r.new_provenance === "manual") return { id: r.id, at, kind: "pick", categoryId: r.new_category_id };
  if (r.action === "rule_backfill" && r.rule_id !== null && r.new_provenance === `rule:${r.rule_id}`) {
    return { id: r.id, at, kind: "backfill", categoryId: r.new_category_id, ruleId: r.rule_id };
  }
  if (r.action === "backend_recategorize") {
    return { id: r.id, at, kind: "backend", name: (r.payload?.name as string | null) ?? null, fromPlaid: r.payload?.fromPlaid === true };
  }
  return null;
}

const EVENT_COLUMNS = `id, txn_id, action, occurred_at, coalesce(effective_at, occurred_at) AS at, old_category_id,
  new_category_id, new_provenance, rule_id, rule_version, rule_definition, payload`;

async function onePass(client: pg.PoolClient, forceFull: boolean): Promise<MaterializeStats> {
  await client.query("BEGIN");
  try {
    const { snap } = (await client.query<{ snap: string }>("SELECT pg_current_snapshot()::text AS snap")).rows[0]!;
    const state = (
      await client.query<{ snapshot: string | null; catalog: Catalog | null }>(
        "SELECT snapshot, catalog FROM projection_state WHERE name = 'categories' FOR UPDATE",
      )
    ).rows[0];
    const prev = forceFull ? null : (state?.snapshot ?? null);
    const full = prev === null;
    // Committed as of this snapshot, and (incrementally) not as of the last run's.
    const visibleIn = (col: string) => `pg_visible_in_snapshot(${col}, $1::pg_snapshot)`;
    const newSince = (col: string) =>
      full ? "true" : `${col} >= pg_snapshot_xmin($2::pg_snapshot) AND NOT pg_visible_in_snapshot(${col}, $2::pg_snapshot)`;
    const visible = visibleIn("xid");
    const snapParams = full ? [snap] : [snap, prev];

    // fold(log) for the catalog, as of this snapshot.
    const catalogRows = await client.query<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM decision_event
       WHERE action = ANY($2) AND NOT (action = 'category_delete' AND txn_id IS NOT NULL) AND ${visible}
       ORDER BY id`,
      [snap, [...CATALOG_ACTIONS]],
    );
    const before = full ? emptyCatalog() : (state?.catalog ?? emptyCatalog());
    const after = foldCatalog(catalogRows.rows.map(toCatalogEvent));
    const diff = diffCatalogs(before, after);

    // What to project again.
    let ids: number[];
    if (full) {
      ids = (await client.query<{ id: number }>("SELECT id FROM txn")).rows.map((r) => r.id);
    } else {
      const affected = new Set<number>();
      const decided = await client.query<{ txn_id: number }>(
        `SELECT DISTINCT txn_id FROM decision_event WHERE txn_id IS NOT NULL AND action = ANY($3) AND ${visible} AND ${newSince("xid")}`,
        [...snapParams, TXN_ACTIONS],
      );
      for (const r of decided.rows) affected.add(r.txn_id);
      const imported = await client.query<{ id: number }>(
        `SELECT id FROM txn WHERE ${visibleIn("input_xid")} AND ${newSince("input_xid")}`,
        snapParams,
      );
      for (const r of imported.rows) affected.add(r.id);
      if (diff.ids.length > 0 || diff.names.length > 0 || diff.rulesFrom !== null) {
        const primaries = [
          ...new Set(diff.ids.flatMap((id) => [before.categories[id]?.plaidPrimary, after.categories[id]?.plaidPrimary]).filter((p): p is string => !!p)),
        ];
        const byCatalog = await client.query<{ id: number }>(
          `SELECT id FROM txn WHERE category_id = ANY($1) OR lower(backend_category) = ANY($2) OR plaid_primary = ANY($3)
             OR rules_input_at >= $4
           UNION
           SELECT txn_id FROM decision_event WHERE txn_id IS NOT NULL AND (
             (action IN ('recategorize', 'rule_backfill') AND new_category_id = ANY($1))
             OR (action = 'backend_recategorize' AND lower(payload ->> 'name') = ANY($2)))`,
          [diff.ids, diff.names, primaries, diff.rulesFrom ?? "infinity"],
        );
        for (const r of byCatalog.rows) affected.add(r.id);
      }
      // A posted transaction inherits the decisions made on the pending one it replaces.
      if (affected.size > 0) {
        const heirs = await client.query<{ id: number }>("SELECT id FROM txn WHERE replaces_txn_id = ANY($1)", [[...affected]]);
        for (const r of heirs.rows) affected.add(r.id);
      }
      ids = [...affected];
    }

    // The catalog's tables first: transactions reference categories.
    await writeCatalog(client, after, full ? Object.keys(after.categories) : diff.rows, full || diff.formerNames);

    let changed = 0;
    const unknown = new Set<string>();
    for (let i = 0; i < ids.length; i += 2000) {
      const batch = ids.slice(i, i + 2000);
      const rows = (await client.query<TxnRow & { backend_category_from_plaid: boolean; rules_input_at: Date; replaces_txn_id: number | null }>(
        "SELECT * FROM txn WHERE id = ANY($1)",
        [batch],
      )).rows;
      const ancestors = rows.flatMap((r) => (r.replaces_txn_id ? [r.replaces_txn_id] : []));
      const events = await client.query<EventRow>(
        `SELECT ${EVENT_COLUMNS} FROM decision_event WHERE txn_id = ANY($2) AND action = ANY($3) AND ${visible} ORDER BY id`,
        [snap, [...batch, ...ancestors], TXN_ACTIONS],
      );
      const byTxn = new Map<number, TxnDecision[]>();
      for (const e of events.rows) {
        const d = toTxnDecision(e);
        if (!d) continue;
        const list = byTxn.get(e.txn_id!) ?? [];
        list.push(d);
        byTxn.set(e.txn_id!, list);
      }
      const updates: { id: number; c: string | null; p: string | null }[] = [];
      for (const row of rows) {
        // Inherited: the pending one's picks and backfills (not what the backend did to it).
        const inherited = row.replaces_txn_id ? (byTxn.get(row.replaces_txn_id) ?? []).filter((d) => d.kind !== "backend") : [];
        const next = project(row, [...inherited, ...(byTxn.get(row.id) ?? [])], after);
        if (next.categoryId !== row.category_id || next.provenance !== row.category_provenance) {
          updates.push({ id: row.id, c: next.categoryId, p: next.provenance });
        }
        const name = row.backend_category?.trim();
        if (name && !knowsName(after, name)) unknown.add(name);
      }
      if (updates.length > 0) {
        await client.query(
          `UPDATE txn t SET category_id = u.c, category_provenance = u.p, category_set_at = now()
           FROM unnest($1::bigint[], $2::text[], $3::text[]) AS u(id, c, p) WHERE t.id = u.id`,
          [updates.map((u) => u.id), updates.map((u) => u.c), updates.map((u) => u.p)],
        );
      }
      changed += updates.length;
    }

    // A name the backend uses that nothing knows becomes a top-level category, as before. It is
    // a decision like any other (the system's), so a rebuild from the log makes the same one.
    const taken = new Set(Object.keys(after.categories));
    for (const name of [...unknown].sort()) {
      const base = slugify(name);
      let id = base;
      for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
      taken.add(id);
      await appendDecision(client, {
        actor: "system:backend",
        action: "category_create",
        newCategoryId: id,
        payload: { name, parentId: null, kind: "expense" },
      });
    }

    await client.query("UPDATE projection_state SET snapshot = $1, catalog = $2, updated_at = now() WHERE name = 'categories'", [
      snap,
      JSON.stringify(after),
    ]);
    await client.query("COMMIT");
    return { projected: ids.length, changed, created: unknown.size, full };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

/** Makes `category` and `category_alias` match the catalog, for the categories in `rows`. */
async function writeCatalog(client: pg.PoolClient, c: Catalog, rows: string[], aliases: boolean): Promise<void> {
  if (rows.length > 0) {
    const cats = rows
      .map((id) => c.categories[id])
      .filter((x) => x !== undefined)
      .sort((a, b) => Number(a.parentId !== null) - Number(b.parentId !== null) || a.id.localeCompare(b.id));
    // Names are unique among live categories, and a rename can swap two: park the changed ones'
    // names first, then write them.
    await client.query("UPDATE category SET name = '~' || id || '~' WHERE id = ANY($1)", [cats.map((x) => x.id)]);
    // Parents before children (sorted above), replacements after all rows exist.
    for (const x of cats) {
      await client.query(
        `INSERT INTO category (id, parent_id, name, kind, sort, plaid_primary, plaid_detailed, archived, replaced_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL)
         ON CONFLICT (id) DO UPDATE SET parent_id = EXCLUDED.parent_id, name = EXCLUDED.name, kind = EXCLUDED.kind,
           sort = EXCLUDED.sort, archived = EXCLUDED.archived, replaced_by = NULL, updated_at = now()`,
        [x.id, x.parentId, x.name, x.kind, x.sort, x.plaidPrimary, x.plaidDetailed, x.archived],
      );
    }
    const replaced = cats.filter((x) => x.archived && x.replacedBy && c.categories[x.replacedBy]);
    for (const x of replaced) await client.query("UPDATE category SET replaced_by = $2 WHERE id = $1", [x.id, x.replacedBy]);
  }
  if (aliases) {
    await client.query("DELETE FROM category_alias");
    const entries = Object.entries(c.formerNames).filter(([, id]) => c.categories[id]);
    if (entries.length > 0) {
      await client.query("INSERT INTO category_alias (name, category_id) SELECT * FROM unnest($1::text[], $2::text[])", [
        entries.map(([n]) => n),
        entries.map(([, id]) => id),
      ]);
    }
  }
}
