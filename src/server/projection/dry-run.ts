import { migrate, type Db } from "../db.js";
import { materialize, rebuild } from "./materialize.js";

/**
 * The migration to the event-sourced model, tried on a copy of a database: what each
 * transaction's merchant, category and gift are before migration 014, what the projection makes
 * of them after it, and what a rebuild from the log alone makes of them. All three should agree;
 * this says where they do not.
 */

const FIELDS = ["category_id", "category_provenance", "merchant", "merchant_key", "merchant_provenance", "gift_source", "backend_dirty", "merchant_dirty"] as const;
type Field = (typeof FIELDS)[number];

export interface TxnState {
  id: number;
  deleted: boolean;
  category_id: string | null;
  category_provenance: string | null;
  merchant: string | null;
  merchant_key: string;
  merchant_provenance: string;
  gift_source: string | null;
  backend_dirty: boolean;
  merchant_dirty: boolean;
}

export interface State {
  txns: Map<number, TxnState>;
  /** id → "name|parent|kind|archived|replaced_by" */
  categories: Map<string, string>;
  /** lowercase name → category id */
  aliases: Map<string, string>;
}

export async function hasMigrated(db: Db): Promise<boolean> {
  const res = await db.query("SELECT 1 FROM schema_migration WHERE name LIKE '014\\_%'").catch(() => ({ rowCount: 0 }));
  return (res.rowCount ?? 0) > 0;
}

/** The state readers see, before migration 014 (columns on `txn`) or after it (the views). */
export async function captureState(db: Db): Promise<State> {
  const after = await hasMigrated(db);
  const dirty = after
    ? `EXISTS (SELECT 1 FROM category_writeback_pending p WHERE p.txn_id = t.id) AS backend_dirty,
       EXISTS (SELECT 1 FROM merchant_writeback_pending p WHERE p.txn_id = t.id) AS merchant_dirty`
    : "t.backend_dirty, t.merchant_dirty";
  const txns = await db.query<TxnState>(
    `SELECT t.id, t.deleted_at IS NOT NULL AS deleted, t.category_id, t.category_provenance, t.merchant, t.merchant_key,
       t.merchant_provenance, t.gift_source, ${dirty}
     FROM txn t ORDER BY t.id`,
  );
  const categories = await db.query<{ id: string; v: string }>(
    // (`replaced_by` came with 013: a database from before has none.)
    "SELECT id, concat_ws('|', name, parent_id, kind, archived, to_jsonb(c) ->> 'replaced_by') AS v FROM category c ORDER BY id",
  );
  // The names that map to a category other than its own: before 014, deleted categories' names
  // (read from `category`) and then the aliases over them; after, all of them in `category_alias`.
  const hasAliases = (await db.query<{ t: string | null }>("SELECT to_regclass('category_alias')::text AS t")).rows[0]!.t !== null;
  const aliases = await db.query<{ name: string; category_id: string }>(
    after
      ? "SELECT lower(name) AS name, category_id FROM category_alias"
      : `SELECT name, category_id FROM (
           SELECT lower(name) AS name, id AS category_id, 0 AS o, updated_at AS at FROM category WHERE archived
           ${hasAliases ? "UNION ALL SELECT lower(name), category_id, 1, created_at FROM category_alias" : ""}) n
         ORDER BY o, at`,
  );
  return {
    txns: new Map(txns.rows.map((r) => [r.id, r])),
    categories: new Map(categories.rows.map((r) => [r.id, r.v])),
    aliases: new Map(aliases.rows.map((r) => [r.name, r.category_id])),
  };
}

export interface Difference {
  /** e.g. "category_provenance: rule:12 → plaid" */
  change: string;
  count: number;
  /** Some of the transactions (or category ids, names) it applies to. */
  examples: Array<number | string>;
}

export interface Comparison {
  txns: number;
  /** Transactions with any difference; deleted ones counted apart. */
  differing: number;
  differingDeleted: number;
  differences: Difference[];
}

/** Where `b` differs from `a`, grouped by kind of change. */
export function compare(a: State, b: State, examples = 10): Comparison {
  const groups = new Map<string, Difference>();
  const note = (change: string, example: number | string) => {
    const g = groups.get(change) ?? { change, count: 0, examples: [] };
    g.count += 1;
    if (example !== "" && g.examples.length < examples) g.examples.push(example);
    groups.set(change, g);
  };
  let differing = 0;
  let differingDeleted = 0;
  for (const id of new Set([...a.txns.keys(), ...b.txns.keys()])) {
    const x = a.txns.get(id);
    const y = b.txns.get(id);
    if (!x || !y) {
      note(x ? "transaction missing after" : "transaction new after", id);
      differing += 1;
      continue;
    }
    let differs = false;
    for (const f of FIELDS) {
      if (x[f] === y[f]) continue;
      differs = true;
      // What a transaction says is personal (its merchant, its category, which may be one named
      // here): say only that it changed, and how where it came from did.
      const shown = (field: Field, v: unknown) =>
        field === "merchant" || field === "merchant_key" || field === "category_id" ? (v === null ? "null" : "…") : String(v);
      note(`${x.deleted ? "(deleted) " : ""}${f}: ${shown(f, x[f])} → ${shown(f, y[f])}`, id);
    }
    if (differs) {
      if (x.deleted) differingDeleted += 1;
      else differing += 1;
    }
  }
  // (Counts only: a category's id and names are its name.)
  for (const id of new Set([...a.categories.keys(), ...b.categories.keys()])) {
    if (a.categories.get(id) !== b.categories.get(id)) note(`category ${a.categories.has(id) ? (b.categories.has(id) ? "changed" : "missing after") : "new after"}`, "");
  }
  for (const n of new Set([...a.aliases.keys(), ...b.aliases.keys()])) {
    if (a.aliases.get(n) !== b.aliases.get(n)) note("name mapping changed", "");
  }
  return {
    txns: a.txns.size,
    differing,
    differingDeleted,
    differences: [...groups.values()].sort((p, q) => q.count - p.count || p.change.localeCompare(q.change)),
  };
}

export interface DryRunReport {
  migrated: string[];
  /** The old state against the projection's first run after migrating. */
  migration: Comparison;
  /** That against a rebuild from the log alone. */
  rebuild: Comparison;
  ms: { migrate: number; project: number; rebuild: number };
}

/**
 * Migrates `db` (which must not have migration 014 yet), projects, rebuilds, and compares each
 * with what came before. Irreversible: run it on a copy.
 */
export async function dryRun(db: Db, migrationsDir?: string): Promise<DryRunReport> {
  if (await hasMigrated(db)) throw new Error("this database has migration 014 already: run the dry run on a copy taken before it");
  const before = await captureState(db);
  let t = performance.now();
  const migrated = await migrate(db, migrationsDir);
  const ms = { migrate: Math.round(performance.now() - t), project: 0, rebuild: 0 };
  t = performance.now();
  await materialize(db);
  ms.project = Math.round(performance.now() - t);
  const projected = await captureState(db);
  t = performance.now();
  await rebuild(db);
  ms.rebuild = Math.round(performance.now() - t);
  const rebuilt = await captureState(db);
  return { migrated, migration: compare(before, projected), rebuild: compare(projected, rebuilt), ms };
}

export function renderReport(r: DryRunReport): string {
  const section = (title: string, c: Comparison) => {
    const lines = [`## ${title}`, "", `${c.txns} transactions; ${c.differing} differ (and ${c.differingDeleted} deleted ones).`, ""];
    if (c.differences.length === 0) lines.push("No differences.", "");
    else {
      lines.push("| Change | Count | Examples |", "| --- | ---: | --- |");
      for (const d of c.differences) lines.push(`| ${d.change.replace(/\|/g, "\\|")} | ${d.count} | ${d.examples.join(", ")} |`);
      lines.push("");
    }
    return lines.join("\n");
  };
  return [
    "# Migration 014 dry run",
    "",
    `Applied: ${r.migrated.join(", ") || "nothing"}. Migrating took ${r.ms.migrate} ms, the first projection ${r.ms.project} ms, a rebuild ${r.ms.rebuild} ms.`,
    "",
    section("Before → after migrating", r.migration),
    section("After migrating → rebuilt from the log", r.rebuild),
  ].join("\n");
}
