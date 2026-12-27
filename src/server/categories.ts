import type { CategoryDto } from "../shared/api.js";
import { detailedCategoryId, primaryCategoryId, taxonomySeed, type CategoryKind } from "../shared/taxonomy.js";
import type { Db, Queryable } from "./db.js";
import { appendDecision } from "./decisions.js";
import { HttpError } from "./errors.js";
import { commitAndProject } from "./projection/materialize.js";

/**
 * Logs the Plaid taxonomy's categories that the log does not have yet (a category made here or
 * renamed keeps what it was given). The materializer turns them into `category` rows.
 */
export async function seedCategories(db: Db): Promise<number> {
  return commitAndProject(db, async (client) => {
    const known = new Set(
      (
        await client.query<{ id: string }>(
          `SELECT id FROM category
           UNION SELECT new_category_id FROM decision_event WHERE action = 'category_create'`,
        )
      ).rows.map((r) => r.id),
    );
    let logged = 0;
    for (const c of taxonomySeed()) {
      if (known.has(c.id)) continue;
      await appendDecision(client, {
        actor: "system:seed",
        action: "category_create",
        newCategoryId: c.id,
        payload: { name: c.name, parentId: c.parentId, kind: c.kind, sort: c.sort, plaidPrimary: c.plaidPrimary, plaidDetailed: c.plaidDetailed },
      });
      logged += 1;
    }
    return logged;
  });
}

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
    // `category_alias` is materialized from the log with every earlier name (of renamed and of
    // deleted categories), the newest claim on a name winning.
    const former = new Map<string, string>();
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
 * Whether a category in use other than `except` has the name. One made for a backend name
 * nothing knew, and not touched since, does not count: a person's category takes its name and
 * its transactions (see projection/catalog.ts).
 */
async function nameTaken(db: Queryable, name: string, except: string | null): Promise<boolean> {
  const res = await db.query(
    `SELECT 1 FROM category c
     WHERE lower(c.name) = lower($1) AND NOT c.archived AND c.id IS DISTINCT FROM $2
       AND NOT (
         EXISTS (SELECT 1 FROM decision_event e WHERE e.action = 'category_create' AND e.new_category_id = c.id AND e.actor = 'system:backend')
         AND NOT EXISTS (SELECT 1 FROM decision_event e WHERE e.action = 'category_rename' AND e.new_category_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM category k WHERE k.parent_id = c.id AND NOT k.archived))`,
    [name, except],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Creates a category: logs it, and returns it once the projection has it. The tree is two
 * levels deep (reports drill top-level → subcategory), so a parent must itself be top-level.
 */
export async function createCategory(
  db: Db,
  input: { name: string; parentId: string | null; kind?: CategoryKind },
  actor = "system",
): Promise<CategoryDto> {
  const name = input.name.trim();
  if (!name) throw new HttpError(400, "name is required");
  const id = await commitAndProject(db, async (client) => {
    let kind: CategoryKind = input.kind ?? "expense";
    let idBase = slugify(name);
    if (input.parentId) {
      const parent = await client.query<{ parent_id: string | null; kind: CategoryKind }>(
        "SELECT parent_id, kind FROM category WHERE id = $1 AND NOT archived",
        [input.parentId],
      );
      const row = parent.rows[0];
      if (!row) throw new HttpError(400, "unknown parent category");
      if (row.parent_id) throw new HttpError(400, "categories nest one level deep: pick a top-level parent");
      kind = row.kind;
      idBase = `${input.parentId}.${idBase}`;
    }
    if (await nameTaken(client, name, null)) throw new HttpError(409, "a category with that name exists");
    // Ids are never reused, including ones logged and not yet materialized.
    const taken = async (candidate: string) =>
      (
        await client.query(
          "SELECT 1 FROM category WHERE id = $1 UNION ALL SELECT 1 FROM decision_event WHERE action = 'category_create' AND new_category_id = $1",
          [candidate],
        )
      ).rowCount;
    let id = idBase;
    for (let n = 2; await taken(id); n += 1) id = `${idBase}-${n}`;
    await appendDecision(client, { actor, action: "category_create", newCategoryId: id, payload: { name, parentId: input.parentId, kind } });
    return id;
  });
  const made = await db.query<CategoryRow>("SELECT id, parent_id, name, kind, sort FROM category WHERE id = $1 AND NOT archived", [id]);
  const row = made.rows[0];
  // Logged, but another create of the name got there first: the fold skipped this one.
  if (!row || row.name.toLowerCase() !== name.toLowerCase()) throw new HttpError(409, "a category with that name exists");
  return { id: row.id, parentId: row.parent_id, name: row.name, kind: row.kind, sort: row.sort };
}

/**
 * Renames a category: logs it. Its id stays, so the rules that set it and the transactions in
 * it follow at once. The old name becomes an alias: the backend still has it on what it
 * categorized itself (and its own rules may keep writing it), and it keeps mapping here rather
 * than coming back as a new category. What was categorized here (by a person or a rule) is
 * written to the backend again under the new name: the reconciler sees the names differ.
 * Run inside `commitAndProject`.
 */
export async function renameCategory(
  db: Queryable,
  id: string,
  rawName: string,
  actor = "system",
): Promise<{ category: CategoryDto; rewriting: number }> {
  const name = rawName.trim();
  if (!name) throw new HttpError(400, "name is required");
  const found = await db.query<CategoryRow>("SELECT id, parent_id, name, kind, sort FROM category WHERE id = $1 AND NOT archived", [id]);
  const row = found.rows[0];
  if (!row) throw new HttpError(404, "no such category");
  const dto = (n: string): CategoryDto => ({ id: row.id, parentId: row.parent_id, name: n, kind: row.kind, sort: row.sort });
  if (name === row.name) return { category: dto(name), rewriting: 0 };
  if (await nameTaken(db, name, id)) throw new HttpError(409, "a category with that name exists");
  await appendDecision(db, { actor, action: "category_rename", newCategoryId: id, payload: { name, from: row.name } });
  const rewriting = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM txn
     WHERE category_id = $1 AND deleted_at IS NULL
       AND (category_provenance = 'manual' OR category_provenance LIKE 'rule:%')
       AND backend_category IS DISTINCT FROM $2`,
    [id, name],
  );
  return { category: dto(name), rewriting: rewriting.rows[0]!.n };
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
