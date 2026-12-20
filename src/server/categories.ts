import type { CategoryDto } from "../shared/api.js";
import { detailedCategoryId, primaryCategoryId, taxonomySeed, type CategoryKind } from "../shared/taxonomy.js";
import type { Queryable } from "./db.js";
import { HttpError } from "./errors.js";

/** Inserts the Plaid taxonomy; existing rows (possibly renamed) are left alone. */
export async function seedCategories(db: Queryable): Promise<number> {
  let inserted = 0;
  for (const c of taxonomySeed()) {
    const res = await db.query(
      `INSERT INTO category (id, parent_id, name, kind, plaid_primary, plaid_detailed, sort)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [c.id, c.parentId, c.name, c.kind, c.plaidPrimary, c.plaidDetailed, c.sort],
    );
    inserted += res.rowCount ?? 0;
  }
  return inserted;
}

/**
 * Serializes changes to the category tree against everything that maps transactions or rules
 * onto it. Sync, recategorizing and saving a rule take it shared, before loading a
 * CategoryIndex; renaming and deleting a category take it exclusive. Without it, a delete
 * committing while a sync is mid-transaction would leave the sync inserting rows into the
 * category just archived (and they would stay there). Held until the transaction ends, so it
 * must be taken inside one.
 */
export async function lockCategories(db: Queryable, mode: "shared" | "exclusive"): Promise<void> {
  await db.query(mode === "shared" ? "SELECT pg_advisory_xact_lock_shared($1)" : "SELECT pg_advisory_xact_lock($1)", [
    CATEGORY_LOCK,
  ]);
}
const CATEGORY_LOCK = 235236;

interface CategoryRow {
  id: string;
  parent_id: string | null;
  name: string;
  kind: CategoryKind;
  sort: number;
}

export async function listCategories(db: Queryable): Promise<CategoryDto[]> {
  const res = await db.query<CategoryRow>(
    "SELECT id, parent_id, name, kind, sort FROM category WHERE NOT archived ORDER BY sort, name",
  );
  return res.rows.map((r) => ({ id: r.id, parentId: r.parent_id, name: r.name, kind: r.kind, sort: r.sort }));
}

interface IndexRow {
  id: string;
  name: string;
  parent_id: string | null;
  archived: boolean;
  replaced_by: string | null;
}

/**
 * Name → id and id → name for every category, deleted (archived) ones included, so the
 * decision log and old rule versions still read. A name the backend may still use for a
 * category that was renamed (an alias) or deleted maps to where that category's transactions
 * go now: the category itself, its replacement, or none.
 */
export class CategoryIndex {
  private constructor(
    /** The names of the categories in use. */
    private readonly byName: Map<string, string>,
    /** Earlier names: of renamed categories, and of deleted ones. */
    private readonly formerNames: Map<string, string>,
    private readonly byId: Map<string, IndexRow>,
  ) {}

  static async load(db: Queryable): Promise<CategoryIndex> {
    const res = await db.query<IndexRow>(
      "SELECT id, name, parent_id, archived, replaced_by FROM category ORDER BY updated_at, id",
    );
    const aliases = await db.query<{ name: string; category_id: string }>("SELECT name, category_id FROM category_alias");
    const former = new Map<string, string>();
    // The last one deleted under a name wins; a rename's alias over both.
    for (const r of res.rows) if (r.archived) former.set(r.name.toLowerCase(), r.id);
    for (const a of aliases.rows) former.set(a.name.toLowerCase(), a.category_id);
    return new CategoryIndex(
      new Map(res.rows.filter((r) => !r.archived).map((r) => [r.name.toLowerCase(), r.id])),
      former,
      new Map(res.rows.map((r) => [r.id, r])),
    );
  }

  /** The category a name stands for now; null for none (or one deleted with no replacement). */
  idForName(name: string | null): string | null {
    if (!name) return null;
    const key = name.toLowerCase();
    const live = this.byName.get(key);
    if (live) return live;
    const former = this.formerNames.get(key);
    return former ? this.resolve(former) : null;
  }

  /** Whether the backend's name is one of ours, in use or from before. */
  knows(name: string): boolean {
    const key = name.toLowerCase();
    return this.byName.has(key) || this.formerNames.has(key);
  }

  nameFor(id: string): string | null {
    return this.byId.get(id)?.name ?? null;
  }

  /** A category in use: one a person or a rule may pick. */
  has(id: string): boolean {
    const c = this.byId.get(id);
    return c !== undefined && !c.archived;
  }

  /** Where a category's transactions go now: itself, or what replaced it once deleted. */
  resolve(id: string): string | null {
    let c = this.byId.get(id);
    for (let hops = 0; c?.archived && hops < 32; hops += 1) c = c.replaced_by ? this.byId.get(c.replaced_by) : undefined;
    return c && !c.archived ? c.id : null;
  }

  /** The leaf for a Plaid category, falling back to its primary; through deletions. */
  idForPlaid(plaid: { primary: string; detailed: string } | null): string | null {
    if (!plaid) return null;
    const leaf = detailedCategoryId(plaid.primary, plaid.detailed);
    if (this.byId.has(leaf)) return this.resolve(leaf);
    const top = primaryCategoryId(plaid.primary);
    return this.byId.has(top) ? this.resolve(top) : null;
  }
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "category"
  );
}

/**
 * Creates a category. The tree is two levels deep (reports drill top-level → subcategory),
 * so a parent must itself be top-level.
 */
export async function createCategory(
  db: Queryable,
  input: { name: string; parentId: string | null; kind?: CategoryKind },
): Promise<CategoryDto> {
  const name = input.name.trim();
  if (!name) throw new HttpError(400, "name is required");
  let kind: CategoryKind = input.kind ?? "expense";
  let idBase = slugify(name);
  if (input.parentId) {
    const parent = await db.query<{ parent_id: string | null; kind: CategoryKind }>(
      "SELECT parent_id, kind FROM category WHERE id = $1 AND NOT archived",
      [input.parentId],
    );
    const row = parent.rows[0];
    if (!row) throw new HttpError(400, "unknown parent category");
    if (row.parent_id) throw new HttpError(400, "categories nest one level deep: pick a top-level parent");
    kind = row.kind;
    idBase = `${input.parentId}.${idBase}`;
  }
  const existing = await db.query("SELECT 1 FROM category WHERE lower(name) = lower($1) AND NOT archived", [name]);
  if (existing.rowCount) throw new HttpError(409, "a category with that name exists");
  // A name a renamed category had is free again; the new category takes it over.
  await db.query("DELETE FROM category_alias WHERE lower(name) = lower($1)", [name]);
  let id = idBase;
  for (let n = 2; (await db.query("SELECT 1 FROM category WHERE id = $1", [id])).rowCount; n += 1) id = `${idBase}-${n}`;
  const sort = await db.query<{ sort: number }>(
    "SELECT coalesce(max(sort), 0) + 1 AS sort FROM category WHERE parent_id IS NOT DISTINCT FROM $1 AND NOT archived",
    [input.parentId],
  );
  try {
    await db.query("INSERT INTO category (id, parent_id, name, kind, sort) VALUES ($1, $2, $3, $4, $5)", [
      id,
      input.parentId,
      name,
      kind,
      sort.rows[0]!.sort,
    ]);
  } catch (err) {
    // Two creates of one name at once: the unique index catches the second.
    if ((err as { code?: string }).code === "23505") throw new HttpError(409, "a category with that name exists");
    throw err;
  }
  return { id, parentId: input.parentId, name, kind, sort: sort.rows[0]!.sort };
}

/**
 * Makes sure every category name the backend uses exists in the tree (top-level, as expense).
 * The names of renamed and deleted categories are known already: they map to where those
 * categories' transactions go now, and are never made again.
 */
export async function ensureBackendCategories(db: Queryable, names: Iterable<string>): Promise<number> {
  let created = 0;
  for (const raw of new Set(names)) {
    const name = raw.trim();
    if (!name) continue;
    const found = await db.query(
      "SELECT 1 FROM category WHERE lower(name) = lower($1) UNION ALL SELECT 1 FROM category_alias WHERE lower(name) = lower($1)",
      [name],
    );
    if (found.rowCount) continue;
    await createCategory(db, { name, parentId: null });
    created += 1;
  }
  return created;
}

/**
 * Renames a category. Its id stays, so the rules that set it and the transactions in it follow
 * at once. The old name becomes an alias: the backend still has it on what it categorized
 * itself (and its own rules may keep writing it), and it keeps mapping here rather than coming
 * back as a new category. What was categorized here (by a person or a rule) is written to the
 * backend again, under the new name.
 */
export async function renameCategory(db: Queryable, id: string, rawName: string): Promise<{ category: CategoryDto; rewriting: number }> {
  const name = rawName.trim();
  if (!name) throw new HttpError(400, "name is required");
  await lockCategories(db, "exclusive");
  const found = await db.query<CategoryRow>(
    "SELECT id, parent_id, name, kind, sort FROM category WHERE id = $1 AND NOT archived FOR UPDATE",
    [id],
  );
  const row = found.rows[0];
  if (!row) throw new HttpError(404, "no such category");
  const dto = (n: string): CategoryDto => ({ id: row.id, parentId: row.parent_id, name: n, kind: row.kind, sort: row.sort });
  if (name === row.name) return { category: dto(name), rewriting: 0 };
  const taken = await db.query("SELECT 1 FROM category WHERE lower(name) = lower($1) AND NOT archived AND id <> $2", [name, id]);
  if (taken.rowCount) throw new HttpError(409, "a category with that name exists");
  await db.query("DELETE FROM category_alias WHERE lower(name) = lower($1)", [name]);
  if (name.toLowerCase() !== row.name.toLowerCase()) {
    await db.query(
      `INSERT INTO category_alias (name, category_id) VALUES ($1, $2)
       ON CONFLICT ((lower(name))) DO UPDATE SET category_id = EXCLUDED.category_id, created_at = now()`,
      [row.name, id],
    );
  }
  await db.query("UPDATE category SET name = $2, updated_at = now() WHERE id = $1", [id, name]);
  const dirty = await db.query(
    `UPDATE txn SET backend_dirty = true
     WHERE category_id = $1 AND deleted_at IS NULL AND NOT backend_dirty
       AND (category_provenance = 'manual' OR category_provenance LIKE 'rule:%')
       AND backend_category IS DISTINCT FROM $2`,
    [id, name],
  );
  return { category: dto(name), rewriting: dirty.rowCount ?? 0 };
}

/** What deleting a category would touch: it and its subcategories. */
export interface CategoryUsage {
  /** The category and its subcategories, which go with it. */
  ids: string[];
  txns: number;
  rules: number;
}

export async function categoryUsage(db: Queryable, id: string, lock = false): Promise<CategoryUsage> {
  const found = await db.query<{ id: string }>(
    `SELECT id FROM category WHERE (id = $1 OR parent_id = $1) AND NOT archived ORDER BY parent_id NULLS FIRST, sort
     ${lock ? "FOR UPDATE" : ""}`,
    [id],
  );
  if (!found.rows.some((r) => r.id === id)) throw new HttpError(404, "no such category");
  const ids = found.rows.map((r) => r.id);
  const txns = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM txn WHERE category_id = ANY($1) AND deleted_at IS NULL",
    [ids],
  );
  const rules = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM rule r JOIN rule_version v ON v.rule_id = r.id AND v.version = r.current_version
     WHERE r.deleted_at IS NULL AND v.definition -> 'then' ->> 'categoryId' = ANY($1)`,
    [ids],
  );
  return { ids, txns: txns.rows[0]!.n, rules: rules.rows[0]!.n };
}
