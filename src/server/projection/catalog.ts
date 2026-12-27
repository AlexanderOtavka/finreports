import { ruleDefinitionSchema, type RuleDefinition } from "../../shared/rules.js";
import { detailedCategoryId, primaryCategoryId, type CategoryKind } from "../../shared/taxonomy.js";
import { isoUs } from "./time.js";

/**
 * The catalog: the category tree, the names that map onto it, and every rule's versions, folded
 * from the decision log. Pure and JSON-serializable, so the materializer can keep the last one.
 *
 * The fold is deterministic in log order (`id`). A catalog event that a fold cannot apply as
 * written (a create whose name is taken, a rename of a deleted category) is skipped, not an
 * error: the request was validated when it was logged, against a catalog that may since have
 * moved on, and the log records what was asked, not what came of it.
 *
 * One exception keeps implicit categories order independent. A category the materializer made
 * for a backend name nothing knew (`implicit`) gives way to a person's: a create or a rename
 * onto its name archives it, replaced by the person's category. So "sync brings an unknown
 * name" and "someone creates or renames a category to it" end the same in either order: the
 * person's category has the name and the transactions.
 */
export interface CatalogCategory {
  id: string;
  parentId: string | null;
  name: string;
  kind: CategoryKind;
  sort: number;
  plaidPrimary: string | null;
  plaidDetailed: string | null;
  archived: boolean;
  /** Where what would come to a deleted category goes; null for nowhere (uncategorized). */
  replacedBy: string | null;
  /** Made for a backend name nothing knew, and not renamed by anyone since. */
  implicit?: boolean;
}

export interface RuleVersion {
  version: number;
  /** When it was saved (ISO, microseconds). */
  at: string;
  definition: RuleDefinition;
}

export interface CatalogRule {
  id: number;
  versions: RuleVersion[];
  deletedAt: string | null;
}

export interface Catalog {
  categories: Record<string, CatalogCategory>;
  /**
   * Earlier names (lowercase) → the category they belonged to: of renamed categories, and of
   * deleted ones. The newest claim on a name wins.
   */
  formerNames: Record<string, string>;
  rules: Record<string, CatalogRule>;
}

/** The parts of a `decision_event` row the catalog fold reads. */
export interface CatalogEvent {
  id: number;
  action: string;
  actor?: string;
  occurredAt: string;
  oldCategoryId: string | null;
  newCategoryId: string | null;
  ruleId: number | null;
  ruleVersion: number | null;
  ruleDefinition: unknown;
  payload: Record<string, unknown> | null;
}

export const CATALOG_ACTIONS = [
  "category_create",
  "category_rename",
  "category_delete",
  "category_snapshot",
  "rule_create",
  "rule_update",
  "rule_delete",
] as const;

export function emptyCatalog(): Catalog {
  return { categories: {}, formerNames: {}, rules: {} };
}

const key = (name: string) => name.trim().toLowerCase();

function liveByName(c: Catalog, name: string): CatalogCategory | undefined {
  const k = key(name);
  return Object.values(c.categories).find((x) => !x.archived && key(x.name) === k);
}

/** The implicit category holding `name`, if it can give way: it has no subcategories in use. */
function yielding(c: Catalog, name: string, to: string): CatalogCategory | undefined {
  const held = liveByName(c, name);
  if (!held || !held.implicit || held.id === to) return undefined;
  if (Object.values(c.categories).some((x) => x.parentId === held.id && !x.archived)) return undefined;
  return held;
}

function giveWay(c: Catalog, held: CatalogCategory, to: string): void {
  held.archived = true;
  held.replacedBy = to;
  c.formerNames[key(held.name)] = held.id;
}

/** Applies one event to `c` in place. Events that are not catalog events are ignored. */
export function applyCatalogEvent(c: Catalog, e: CatalogEvent): void {
  const p = e.payload ?? {};
  switch (e.action) {
    case "category_snapshot": {
      c.categories = {};
      c.formerNames = {};
      const rows = (p.categories as Array<CatalogCategory & { archived: boolean }>) ?? [];
      for (const r of rows) {
        c.categories[r.id] = {
          id: r.id,
          parentId: r.parentId ?? null,
          name: r.name,
          kind: r.kind,
          sort: r.sort ?? 0,
          plaidPrimary: r.plaidPrimary ?? null,
          plaidDetailed: r.plaidDetailed ?? null,
          archived: r.archived ?? false,
          replacedBy: r.replacedBy ?? null,
        };
      }
      if (Array.isArray(p.rules)) {
        c.rules = {};
        for (const r of p.rules as Array<{ id: number; deletedAt: string | null; versions: Array<{ version: number; at: string; definition: unknown }> }>) {
          const versions: RuleVersion[] = [];
          for (const v of r.versions ?? []) {
            const parsed = ruleDefinitionSchema.safeParse(v.definition);
            if (parsed.success) versions.push({ version: v.version, at: isoUs(v.at), definition: parsed.data });
          }
          c.rules[r.id] = { id: r.id, versions, deletedAt: r.deletedAt ? isoUs(r.deletedAt) : null };
        }
      }
      // As the old CategoryIndex read them: deleted ones' names (in the order they were deleted),
      // then the aliases over them.
      for (const r of rows) if (r.archived) c.formerNames[key(r.name)] = r.id;
      for (const a of (p.aliases as Array<{ name: string; categoryId: string }>) ?? []) c.formerNames[key(a.name)] = a.categoryId;
      return;
    }
    case "category_create": {
      const id = e.newCategoryId;
      const name = typeof p.name === "string" ? p.name.trim() : "";
      if (!id || !name || c.categories[id]) return;
      const implicit = e.actor === "system:backend";
      const held = implicit ? undefined : yielding(c, name, id);
      if (liveByName(c, name) && !held) return;
      const parentId = (p.parentId as string | null) ?? null;
      let kind = (p.kind as CategoryKind | undefined) ?? "expense";
      if (parentId !== null) {
        const parent = c.categories[parentId];
        if (!parent || parent.archived || parent.parentId !== null) return;
        kind = parent.kind;
      }
      const siblings = Object.values(c.categories).filter((x) => x.parentId === parentId && !x.archived);
      const sort = typeof p.sort === "number" ? p.sort : siblings.reduce((m, x) => Math.max(m, x.sort), 0) + 1;
      if (held) giveWay(c, held, id);
      c.categories[id] = {
        id,
        parentId,
        name,
        kind,
        sort,
        plaidPrimary: (p.plaidPrimary as string | null) ?? null,
        plaidDetailed: (p.plaidDetailed as string | null) ?? null,
        archived: false,
        replacedBy: null,
        ...(implicit ? { implicit: true } : {}),
      };
      // A name a renamed or deleted category had is free again: the new category takes it.
      delete c.formerNames[key(name)];
      return;
    }
    case "category_rename": {
      const cat = e.newCategoryId ? c.categories[e.newCategoryId] : undefined;
      const name = typeof p.name === "string" ? p.name.trim() : "";
      if (!cat || cat.archived || !name) return;
      const held = yielding(c, name, cat.id);
      const taken = liveByName(c, name);
      if (taken && taken.id !== cat.id && !held) return;
      if (held) giveWay(c, held, cat.id);
      delete cat.implicit;
      if (key(name) !== key(cat.name)) c.formerNames[key(cat.name)] = cat.id;
      delete c.formerNames[key(name)];
      cat.name = name;
      return;
    }
    case "category_delete": {
      // Before this prototype, one of these was also logged per transaction moved: not catalog events.
      const cat = e.oldCategoryId ? c.categories[e.oldCategoryId] : undefined;
      if (!cat || cat.archived) return;
      const gone = [cat, ...Object.values(c.categories).filter((x) => x.parentId === cat.id && !x.archived)];
      const replacement = e.newCategoryId && !gone.some((g) => g.id === e.newCategoryId) ? e.newCategoryId : null;
      for (const g of gone) {
        g.archived = true;
        g.replacedBy = replacement;
        c.formerNames[key(g.name)] = g.id;
      }
      return;
    }
    case "rule_create":
    case "rule_update": {
      if (e.ruleId === null || e.ruleVersion === null) return;
      const parsed = ruleDefinitionSchema.safeParse(e.ruleDefinition);
      if (!parsed.success) return;
      const rule = (c.rules[e.ruleId] ??= { id: e.ruleId, versions: [], deletedAt: null });
      if (rule.versions.some((v) => v.version === e.ruleVersion)) return;
      rule.versions.push({ version: e.ruleVersion, at: isoUs(e.occurredAt), definition: parsed.data });
      rule.versions.sort((a, b) => a.version - b.version);
      return;
    }
    case "rule_delete": {
      const rule = e.ruleId !== null ? c.rules[e.ruleId] : undefined;
      if (rule && rule.deletedAt === null) rule.deletedAt = isoUs(e.occurredAt);
      return;
    }
  }
}

/** `fold(log)` for the catalog: every catalog event, in log order. */
export function foldCatalog(events: Iterable<CatalogEvent>, from: Catalog = emptyCatalog()): Catalog {
  const c = structuredClone(from);
  for (const e of [...events].sort((a, b) => a.id - b.id)) applyCatalogEvent(c, e);
  return c;
}

// ---- Reading a catalog ---------------------------------------------------------------------

/** Where a category's transactions go now: itself, or what replaced it once deleted. */
export function resolve(c: Catalog, id: string | null): string | null {
  if (id === null) return null;
  let cat = c.categories[id];
  for (let hops = 0; cat?.archived && hops < 32; hops += 1) cat = cat.replacedBy ? c.categories[cat.replacedBy] : undefined;
  return cat && !cat.archived ? cat.id : null;
}

/** A category in use: one a person or a rule may pick. */
export function isLive(c: Catalog, id: string): boolean {
  const cat = c.categories[id];
  return cat !== undefined && !cat.archived;
}

/** The category a backend name stands for now; null for none. */
export function idForName(c: Catalog, name: string | null): string | null {
  if (!name || !name.trim()) return null;
  const live = liveByName(c, name);
  if (live) return live.id;
  const former = c.formerNames[key(name)];
  return former ? resolve(c, former) : null;
}

/** Whether the backend's name is one of ours, in use or from before. */
export function knowsName(c: Catalog, name: string): boolean {
  return liveByName(c, name) !== undefined || c.formerNames[key(name)] !== undefined;
}

/** The leaf for a Plaid category, falling back to its primary; through deletions. */
export function idForPlaid(c: Catalog, plaid: { primary: string; detailed: string | null } | null): string | null {
  if (!plaid) return null;
  if (plaid.detailed) {
    const leaf = detailedCategoryId(plaid.primary, plaid.detailed);
    if (c.categories[leaf]) return resolve(c, leaf);
  }
  const top = primaryCategoryId(plaid.primary);
  return c.categories[top] ? resolve(c, top) : null;
}

/** The version of a rule in force at `at` (ISO): the newest saved by then, unless deleted by then. */
export function ruleVersionAt(rule: CatalogRule, at: string): RuleVersion | null {
  if (rule.deletedAt !== null && rule.deletedAt <= at) return null;
  let found: RuleVersion | null = null;
  for (const v of rule.versions) if (v.at <= at) found = v;
  return found;
}

/** The rule's newest version, if it was saved after `at` (ISO). */
export function versionSavedAfter(rule: CatalogRule, at: string): RuleVersion | null {
  const last = rule.versions[rule.versions.length - 1];
  return last && last.at > at ? last : null;
}

/** Every lowercase name any catalog maps. */
function names(c: Catalog): Set<string> {
  const out = new Set(Object.keys(c.formerNames));
  for (const cat of Object.values(c.categories)) out.add(key(cat.name));
  return out;
}

/** What changed between two catalogs, as the materializer needs it to find what to re-project. */
export interface CatalogDiff {
  /** Categories whose resolution changed (created, deleted, replaced). */
  ids: string[];
  /** Lowercase names that now map somewhere else. */
  names: string[];
  /** Categories whose row (name, parent, sort…) changed: rewrite them. */
  rows: string[];
  /** Whether the names map changed at all: rewrite the aliases. */
  formerNames: boolean;
  /** The earliest save or deletion of a rule that is new: what was imported after it may change. */
  rulesFrom: string | null;
  /** Rules with a new version or deleted: what they marked may change. */
  rules: number[];
}

/** JSON with object keys sorted: a catalog read back from jsonb has its keys reordered. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

export function diffCatalogs(before: Catalog, after: Catalog): CatalogDiff {
  const ids = new Set<string>();
  const rows = new Set<string>();
  for (const id of new Set([...Object.keys(before.categories), ...Object.keys(after.categories)])) {
    if (resolve(before, id) !== resolve(after, id)) ids.add(id);
    if (canonical(before.categories[id]) !== canonical(after.categories[id])) rows.add(id);
  }
  const changedNames: string[] = [];
  for (const n of new Set([...names(before), ...names(after)])) {
    if (idForName(before, n) !== idForName(after, n) || knowsName(before, n) !== knowsName(after, n)) changedNames.push(n);
  }
  let rulesFrom: string | null = null;
  const changedRules = new Set<number>();
  let current = 0;
  const earliest = (at: string) => {
    changedRules.add(current);
    if (rulesFrom === null || at < rulesFrom) rulesFrom = at;
  };
  for (const id of new Set([...Object.keys(before.rules), ...Object.keys(after.rules)])) {
    const a = before.rules[id];
    const b = after.rules[id];
    current = Number(id);
    const known = new Set((a?.versions ?? []).map((v) => `${v.version}@${v.at}`));
    for (const v of b?.versions ?? []) if (!known.has(`${v.version}@${v.at}`)) earliest(v.at);
    for (const v of a?.versions ?? []) if (!(b?.versions ?? []).some((x) => x.version === v.version && x.at === v.at)) earliest(v.at);
    if ((a?.deletedAt ?? null) !== (b?.deletedAt ?? null)) {
      if (a?.deletedAt) earliest(a.deletedAt);
      if (b?.deletedAt) earliest(b.deletedAt);
    }
  }
  return {
    ids: [...ids],
    names: changedNames,
    rows: [...rows],
    formerNames: canonical(before.formerNames) !== canonical(after.formerNames),
    rulesFrom,
    rules: [...changedRules],
  };
}
