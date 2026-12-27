import type pg from "pg";
import { slugify } from "../categories.js";
import { inTransaction, type Db } from "../db.js";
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
import { project, type ImportFacts, type Projected, type TxnDecision } from "./project.js";
import { isoSql } from "./time.js";

/**
 * The materializer: keeps `category`, `category_alias` and `txn_derived` equal to
 * `project(imports, fold(log))`, without recomputing it all. It is their only writer.
 *
 * Each run takes a snapshot and works out what committed since the snapshot of the run before
 * (`pg_visible_in_snapshot` on the writers' transaction ids, so a transaction that took an
 * earlier id but committed later is not missed):
 *
 * - new decisions about a transaction → that transaction (and the posted one replacing it);
 * - new or changed imports → those transactions;
 * - new catalog events → folded onto the last catalog (or, when one committed out of id order,
 *   the whole catalog folded again) and diffed with it: transactions in a category whose
 *   resolution changed, with a backend name that now maps elsewhere, marked by a rule saved
 *   again, or (for a rule saved or deleted at T) whose rule inputs changed at or after T.
 *
 * Only those are projected again. A full rebuild projects every transaction from an empty
 * catalog and gives the same result (test/event-sourced.test.ts checks).
 *
 * Writers (sync, user actions) never wait for it or for each other: they append to the log or
 * upsert imports, then call `materialize()` to read their own writes. Its output is in tables
 * of its own, so it takes no lock a writer holds. Runs are serialized by an advisory lock, and
 * `ProjectionService` runs it whenever another process (a second replica) commits a write.
 */
const LOCK = 235_236;
export const CHANNEL = "finreports_projection";

export interface MaterializeStats {
  /** Transactions projected again. */
  projected: number;
  /** Of those, the ones whose merchant, category or gift changed. */
  changed: number;
  /** Categories made for backend names nothing knew. */
  created: number;
  full: boolean;
  /** The catalog was folded from the start (a full run, or a catalog event committed out of order). */
  refolded: boolean;
  ms: number;
}

export interface ProjectionStatus {
  runs: number;
  failures: number;
  lastRunAt: string | null;
  lastDurationMs: number | null;
  lastProjected: number | null;
  lastChanged: number | null;
  lastError: string | null;
}

const status: ProjectionStatus = {
  runs: 0,
  failures: 0,
  lastRunAt: null,
  lastDurationMs: null,
  lastProjected: null,
  lastChanged: null,
  lastError: null,
};

/** How the materializer has been doing in this process, for /api/status. */
export function projectionStatus(): ProjectionStatus {
  return { ...status };
}

export interface EventRow {
  id: number;
  txn_id: number | null;
  action: string;
  actor: string;
  occurred: string;
  at: string;
  old_category_id: string | null;
  new_category_id: string | null;
  new_provenance: string | null;
  rule_id: number | null;
  rule_version: number | null;
  rule_definition: unknown;
  payload: Record<string, unknown> | null;
  schema_version: number;
}

export const TXN_ACTIONS = [
  "recategorize",
  "rename",
  "gift",
  "ungift",
  "rule_backfill",
  "backend_recategorize",
  "backend_rename",
  "migrated_state",
];

let queue: Promise<unknown> = Promise.resolve();
const waiting = new Map<Db, Promise<MaterializeStats>>();

/** Brings the projection up to date with everything committed. */
export function materialize(db: Db, options: { full?: boolean } = {}): Promise<MaterializeStats> {
  // In-process runs queue behind each other; the advisory lock covers other processes. A run
  // asked for while another for the same database waits to start would find nothing that one
  // won't: share it.
  const queued = options.full ? undefined : waiting.get(db);
  if (queued) return queued;
  const run: Promise<MaterializeStats> = queue.then(() => {
    if (waiting.get(db) === run) waiting.delete(db);
    return materializeNow(db, options);
  });
  if (!options.full) waiting.set(db, run);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Runs `fn` in a transaction that appends to the log or writes imports, and once it commits,
 * brings the projection up to date, so the writer reads its own writes.
 */
export async function commitAndProject<T>(db: Db, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const result = await inTransaction(db, fn);
  await materialize(db);
  return result;
}

/** Forgets the projection's bookmark and projects everything again from the log. */
export function rebuild(db: Db): Promise<MaterializeStats> {
  return materialize(db, { full: true });
}

async function materializeNow(db: Db, options: { full?: boolean }): Promise<MaterializeStats> {
  const started = performance.now();
  const total: MaterializeStats = { projected: 0, changed: 0, created: 0, full: options.full ?? false, refolded: false, ms: 0 };
  try {
    const client = await db.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1)", [LOCK]);
      // A pass may log categories for backend names nothing knew; the next pass folds them in.
      for (let pass = 0; pass < 3; pass += 1) {
        const stats = await onePass(client, pass === 0 && (options.full ?? false));
        total.projected += stats.projected;
        total.changed += stats.changed;
        total.created += stats.created;
        total.full ||= stats.full;
        total.refolded ||= stats.refolded;
        if (stats.created === 0) break;
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => undefined);
      client.release();
    }
    total.ms = Math.round(performance.now() - started);
    Object.assign(status, {
      runs: status.runs + 1,
      lastRunAt: new Date().toISOString(),
      lastDurationMs: total.ms,
      lastProjected: total.projected,
      lastChanged: total.changed,
      lastError: null,
    });
    return total;
  } catch (err) {
    status.failures += 1;
    status.lastError = (err as Error).message;
    throw err;
  }
}

function toCatalogEvent(r: EventRow): CatalogEvent {
  return {
    id: r.id,
    action: r.action,
    actor: r.actor,
    occurredAt: r.occurred,
    oldCategoryId: r.old_category_id,
    newCategoryId: r.new_category_id,
    ruleId: r.rule_id,
    ruleVersion: r.rule_version,
    ruleDefinition: r.rule_definition,
    payload: r.payload,
  };
}

/**
 * The decisions about a transaction an event records, as the projection reads them. Events
 * from before migration 014 (schema 1–3) record none: the migrated state supersedes them.
 */
export function toTxnDecisions(r: Pick<EventRow, "id" | "at" | "action" | "payload" | "new_category_id" | "new_provenance" | "rule_id" | "schema_version">): TxnDecision[] {
  if (r.schema_version < 4) return [];
  const { id, at } = r;
  const p = r.payload ?? {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(p, k);
  switch (r.action) {
    case "recategorize":
    case "rename": {
      const out: TxnDecision[] = [];
      if (r.action === "recategorize" && r.new_provenance === "manual") out.push({ id, at, kind: "pick", categoryId: r.new_category_id });
      if (typeof p.merchant === "string") out.push({ id, at, kind: "merchant", merchant: p.merchant });
      return out;
    }
    case "gift":
    case "ungift":
      if (r.rule_id === null) return [{ id, at, kind: "gift", on: r.action === "gift" }];
      return r.action === "gift" ? [{ id, at, kind: "backfill", ruleId: r.rule_id, gift: true }] : [];
    case "rule_backfill":
      if (r.rule_id === null) return [];
      return [
        {
          id,
          at,
          kind: "backfill",
          ruleId: r.rule_id,
          ...(has("categoryId") ? { categoryId: (p.categoryId as string | null) ?? null } : {}),
          ...(has("merchant") ? { merchant: (p.merchant as string | null) ?? null } : {}),
          ...(p.gift === true ? { gift: true } : {}),
        },
      ];
    case "backend_recategorize":
      return [{ id, at, kind: "backend", name: (p.name as string | null) ?? null, fromPlaid: p.fromPlaid === true }];
    case "backend_rename":
      return [{ id, at, kind: "backendMerchant", merchant: (p.name as string | null) ?? null }];
    case "migrated_state":
      return [
        {
          id,
          at,
          kind: "migrated",
          categoryId: (p.categoryId as string | null) ?? null,
          categoryProvenance: (p.categoryProvenance as string | null) ?? null,
          merchant: (p.merchant as string | null) ?? null,
          merchantProvenance: (p.merchantProvenance as string | undefined) ?? "backend",
          giftSource: (p.giftSource as string | null) ?? null,
        },
      ];
    default:
      return [];
  }
}

const EVENT_COLUMNS = `id, txn_id, action, actor, ${isoSql("occurred_at")} AS occurred,
  ${isoSql("coalesce(effective_at, occurred_at)")} AS at, old_category_id, new_category_id, new_provenance,
  rule_id, rule_version, rule_definition, payload, schema_version`;

type ImportRow = ImportFacts & { replaces_txn_id: number | null; rules_input_at: string };

const IMPORT_COLUMNS = `id, type, description, account_name, amount, date, plaid_primary, plaid_detailed,
  backend_category, backend_category_from_plaid, backend_category_ours, source_merchant, replaces_txn_id,
  ${isoSql("rules_input_at")} AS rules_input_at`;

interface DerivedRow {
  txn_id: number;
  category_id: string | null;
  category_provenance: string | null;
  merchant: string | null;
  merchant_key: string;
  merchant_provenance: string;
  gift_source: string | null;
}

function same(d: DerivedRow | undefined, p: Projected): boolean {
  return (
    d !== undefined &&
    d.category_id === p.categoryId &&
    d.category_provenance === p.provenance &&
    d.merchant === p.merchant &&
    d.merchant_key === p.merchantKey &&
    d.merchant_provenance === p.merchantProvenance &&
    d.gift_source === p.giftSource
  );
}

async function onePass(client: pg.PoolClient, forceFull: boolean): Promise<MaterializeStats> {
  await client.query("BEGIN");
  try {
    const { snap } = (await client.query<{ snap: string }>("SELECT pg_current_snapshot()::text AS snap")).rows[0]!;
    const state = (
      await client.query<{ snapshot: string | null; catalog: Catalog | null; catalog_last_id: number }>(
        "SELECT snapshot, catalog, catalog_last_id FROM projection_state WHERE name = 'categories' FOR UPDATE",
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
    const catalogWhere = (param: number) =>
      `action = ANY($${param}) AND NOT (action = 'category_delete' AND txn_id IS NOT NULL) AND ${visible}`;

    // fold(log) for the catalog, as of this snapshot: what is new folded onto the last catalog,
    // unless something new sorts before what that one already folded.
    const before = full ? emptyCatalog() : (state?.catalog ?? emptyCatalog());
    let lastId = full ? 0 : (state?.catalog_last_id ?? 0);
    let events: EventRow[] = full
      ? []
      : (
          await client.query<EventRow>(
            `SELECT ${EVENT_COLUMNS} FROM decision_event WHERE ${catalogWhere(3)} AND ${newSince("xid")} ORDER BY id`,
            [...snapParams, [...CATALOG_ACTIONS]],
          )
        ).rows;
    const refolded = full || events.some((e) => e.id <= lastId);
    let after: Catalog;
    if (!refolded) {
      after = events.length > 0 ? foldCatalog(events.map(toCatalogEvent), before) : before;
    } else {
      events = (await client.query<EventRow>(`SELECT ${EVENT_COLUMNS} FROM decision_event WHERE ${catalogWhere(2)} ORDER BY id`, [snap, [...CATALOG_ACTIONS]])).rows;
      after = foldCatalog(events.map(toCatalogEvent));
    }
    for (const e of events) if (e.id > lastId) lastId = e.id;
    const diff = diffCatalogs(before, after);
    const catalogChanged = diff.ids.length > 0 || diff.names.length > 0 || diff.rows.length > 0 || diff.formerNames || diff.rulesFrom !== null;

    // What to project again.
    let ids: number[];
    if (full) {
      ids = (await client.query<{ id: number }>("SELECT id FROM txn_import ORDER BY id")).rows.map((r) => r.id);
    } else {
      const affected = new Set<number>();
      const decided = await client.query<{ txn_id: number }>(
        `SELECT DISTINCT txn_id FROM decision_event WHERE txn_id IS NOT NULL AND action = ANY($3) AND ${visible} AND ${newSince("xid")}`,
        [...snapParams, TXN_ACTIONS],
      );
      for (const r of decided.rows) affected.add(r.txn_id);
      const imported = await client.query<{ id: number }>(
        `SELECT id FROM txn_import WHERE ${visibleIn("input_xid")} AND ${newSince("input_xid")}`,
        snapParams,
      );
      for (const r of imported.rows) affected.add(r.id);
      if (diff.ids.length > 0 || diff.names.length > 0 || diff.rulesFrom !== null) {
        const primaries = [
          ...new Set(diff.ids.flatMap((id) => [before.categories[id]?.plaidPrimary, after.categories[id]?.plaidPrimary]).filter((p): p is string => !!p)),
        ];
        const byCatalog = await client.query<{ id: number }>(
          `SELECT txn_id AS id FROM txn_derived WHERE category_id = ANY($1) OR gift_source = ANY($5)
           UNION
           SELECT id FROM txn_import WHERE lower(backend_category) = ANY($2) OR plaid_primary = ANY($3) OR rules_input_at >= $4
           UNION
           SELECT txn_id FROM decision_event WHERE txn_id IS NOT NULL AND coalesce(effective_at, occurred_at) >= $4
           UNION
           SELECT txn_id FROM decision_event WHERE txn_id IS NOT NULL AND (
             (action IN ('recategorize', 'rule_backfill') AND new_category_id = ANY($1))
             OR (action = 'migrated_state' AND payload ->> 'categoryId' = ANY($1))
             OR (action = 'backend_recategorize' AND lower(payload ->> 'name') = ANY($2)))`,
          [diff.ids, diff.names, primaries, diff.rulesFrom ?? "infinity", diff.rules.map((id) => `rule:${id}`)],
        );
        for (const r of byCatalog.rows) affected.add(r.id);
      }
      // A posted transaction inherits from the pending one it replaces.
      if (affected.size > 0) {
        const heirs = await client.query<{ id: number }>("SELECT id FROM txn_import WHERE replaces_txn_id = ANY($1)", [[...affected]]);
        for (const r of heirs.rows) affected.add(r.id);
      }
      ids = [...affected].sort((a, b) => a - b);
    }

    // The catalog's tables first: transactions reference categories.
    await writeCatalog(client, after, full ? Object.keys(after.categories) : diff.rows, full || diff.formerNames);

    let changed = 0;
    const unknown = new Set<string>();
    for (let i = 0; i < ids.length; i += 2000) {
      const batch = ids.slice(i, i + 2000);
      const rows = (await client.query<ImportRow>(`SELECT ${IMPORT_COLUMNS} FROM txn_import WHERE id = ANY($1)`, [batch])).rows;
      const imports = new Map(rows.map((r) => [r.id, r]));
      const missing = [...new Set(rows.flatMap((r) => (r.replaces_txn_id && !imports.has(r.replaces_txn_id) ? [r.replaces_txn_id] : [])))];
      if (missing.length > 0) {
        for (const r of (await client.query<ImportRow>(`SELECT ${IMPORT_COLUMNS} FROM txn_import WHERE id = ANY($1)`, [missing])).rows) {
          imports.set(r.id, r);
        }
      }
      const events = await client.query<EventRow>(
        `SELECT ${EVENT_COLUMNS} FROM decision_event WHERE txn_id = ANY($2) AND action = ANY($3) AND ${visible} ORDER BY id`,
        [snap, [...batch, ...missing], TXN_ACTIONS],
      );
      const byTxn = new Map<number, TxnDecision[]>();
      for (const e of events.rows) {
        const list = byTxn.get(e.txn_id!) ?? [];
        list.push(...toTxnDecisions(e));
        byTxn.set(e.txn_id!, list);
      }
      const current = new Map(
        (await client.query<DerivedRow>("SELECT * FROM txn_derived WHERE txn_id = ANY($1)", [batch])).rows.map((d) => [d.txn_id, d]),
      );
      const updates: Array<{ id: number; p: Projected }> = [];
      for (const row of rows) {
        const pendingOne = row.replaces_txn_id ? imports.get(row.replaces_txn_id) : undefined;
        const ancestor = pendingOne ? { imp: pendingOne, decisions: byTxn.get(pendingOne.id) ?? [] } : undefined;
        const next = project(row, byTxn.get(row.id) ?? [], after, ancestor);
        if (!same(current.get(row.id), next)) updates.push({ id: row.id, p: next });
        const name = row.backend_category?.trim();
        if (name && !row.backend_category_ours && !knowsName(after, name)) unknown.add(name);
      }
      if (updates.length > 0) {
        const col = <T,>(f: (u: (typeof updates)[number]) => T) => updates.map(f);
        await client.query(
          `INSERT INTO txn_derived AS d (txn_id, category_id, category_provenance, category_set_at, merchant, merchant_key,
             merchant_provenance, gift_source, projected_at)
           SELECT u.id, u.c, u.p, CASE WHEN u.c IS NULL THEN NULL ELSE now() END, u.m, u.k, u.mp, u.g, now()
           FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
             AS u(id, c, p, m, k, mp, g)
           ON CONFLICT (txn_id) DO UPDATE SET
             category_set_at = CASE
               WHEN d.category_id IS DISTINCT FROM EXCLUDED.category_id OR d.category_provenance IS DISTINCT FROM EXCLUDED.category_provenance
               THEN EXCLUDED.category_set_at ELSE d.category_set_at END,
             category_id = EXCLUDED.category_id, category_provenance = EXCLUDED.category_provenance,
             merchant = EXCLUDED.merchant, merchant_key = EXCLUDED.merchant_key, merchant_provenance = EXCLUDED.merchant_provenance,
             gift_source = EXCLUDED.gift_source, projected_at = now()`,
          [
            col((u) => u.id),
            col((u) => u.p.categoryId),
            col((u) => u.p.provenance),
            col((u) => u.p.merchant),
            col((u) => u.p.merchantKey),
            col((u) => u.p.merchantProvenance),
            col((u) => u.p.giftSource),
          ],
        );
      }
      changed += updates.length;
    }

    // A name the backend uses that nothing knows becomes a top-level category, as before. It is
    // a decision like any other (the system's), so a rebuild from the log makes the same one;
    // and it gives way to a person's category of the same name (see catalog.ts).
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

    if (catalogChanged || refolded) {
      await client.query(
        "UPDATE projection_state SET snapshot = $1, catalog = $2, catalog_last_id = $3, updated_at = now() WHERE name = 'categories'",
        [snap, JSON.stringify(after), lastId],
      );
    } else {
      await client.query("UPDATE projection_state SET snapshot = $1, catalog_last_id = $2, updated_at = now() WHERE name = 'categories'", [
        snap,
        lastId,
      ]);
    }
    await client.query("COMMIT");
    return { projected: ids.length, changed, created: unknown.size, full, refolded, ms: 0 };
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

interface Logger {
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/**
 * Keeps the projection up to date with what other processes commit: listens for the inputs'
 * notifications (see migration 014) and materializes, and also every `intervalMs` in case a
 * notification was missed (the listening connection dropped, say). This process's own writers
 * call `materialize()` themselves, to read their writes.
 */
export class ProjectionService {
  private client: pg.PoolClient | null = null;
  private timer: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly log: Logger,
    private readonly options: { intervalMs?: number; slowMs?: number } = {},
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.listen();
    this.timer = setInterval(() => this.kick(), this.options.intervalMs ?? 60_000);
    this.kick();
  }

  private async listen(): Promise<void> {
    try {
      const client = await this.db.connect();
      client.on("notification", () => this.kick());
      client.on("error", (err) => {
        this.log.warn({ err: err.message }, "projection listener lost; reconnecting");
        this.drop(true);
      });
      await client.query(`LISTEN ${CHANNEL}`);
      this.client = client;
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "projection listener failed; retrying");
      this.drop(true);
    }
  }

  private drop(reconnect: boolean): void {
    const c = this.client;
    this.client = null;
    if (c) {
      c.removeAllListeners("notification");
      c.release(true);
    }
    if (reconnect && !this.stopped && !this.retry) {
      this.retry = setTimeout(() => {
        this.retry = null;
        void this.listen().then(() => this.kick());
      }, 5_000);
    }
  }

  /** Materializes soon: notifications from one burst of commits share a run. */
  kick(): void {
    if (this.stopped || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      materialize(this.db).then(
        (stats) => {
          if (stats.ms > (this.options.slowMs ?? 2_000)) this.log.warn({ projection: stats }, "slow projection run");
        },
        (err: Error) => this.log.error({ err: err.message }, "projection run failed"),
      );
    }, 25);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of [this.timer, this.soon, this.retry]) if (t) clearTimeout(t);
    this.timer = this.soon = this.retry = null;
    if (this.client) {
      await this.client.query(`UNLISTEN ${CHANNEL}`).catch(() => undefined);
      this.drop(false);
    }
    await queue.catch(() => undefined);
  }
}
