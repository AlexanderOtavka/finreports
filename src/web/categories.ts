import type { CategoryDto } from "../shared/api.js";

/** The category tree, indexed for the UI. */
export class CategoryTree {
  readonly byId: Map<string, CategoryDto>;
  readonly tops: CategoryDto[];
  readonly children: Map<string, CategoryDto[]>;

  /**
   * `all` are the categories to pick from; `retired` are ones deleted here this session, kept
   * only so that what still names them (until the server's answer) reads.
   */
  constructor(
    readonly all: CategoryDto[],
    private readonly retired: CategoryDto[] = [],
  ) {
    this.byId = new Map([...retired, ...all].map((c) => [c.id, c]));
    this.tops = all.filter((c) => !c.parentId);
    this.children = new Map();
    for (const c of all) {
      if (!c.parentId) continue;
      const list = this.children.get(c.parentId) ?? [];
      list.push(c);
      this.children.set(c.parentId, list);
    }
  }

  /** A category to pick from: not one deleted this session. */
  live(id: string | null): boolean {
    return id !== null && this.all.some((c) => c.id === id);
  }

  /** The tree with one more category in it. */
  with(c: CategoryDto): CategoryTree {
    const at = this.all.findIndex((x) => x.id === c.id);
    return new CategoryTree(at < 0 ? [...this.all, c] : this.all.map((x, i) => (i === at ? c : x)), this.retired);
  }

  /** The tree without these categories (deleted). */
  without(ids: ReadonlySet<string>): CategoryTree {
    return new CategoryTree(
      this.all.filter((c) => !ids.has(c.id)),
      [...this.retired, ...this.all.filter((c) => ids.has(c.id))],
    );
  }

  /** The category named `name`, case aside: names are unique across the tree. */
  named(name: string, except?: string): CategoryDto | undefined {
    const want = name.trim().toLowerCase();
    return want ? this.all.find((c) => c.id !== except && c.name.toLowerCase() === want) : undefined;
  }

  /** A category and its subcategories: what deleting it takes with it. */
  family(id: string): Set<string> {
    return new Set([id, ...(this.children.get(id) ?? []).map((c) => c.id)]);
  }

  name(id: string | null): string {
    if (!id) return "Uncategorized";
    return this.byId.get(id)?.name ?? id;
  }

  /** "Food and Drink › Groceries" */
  path(id: string | null): string {
    if (!id) return "Uncategorized";
    const c = this.byId.get(id);
    if (!c) return id;
    const parent = c.parentId ? this.byId.get(c.parentId) : undefined;
    return parent ? `${parent.name} › ${c.name}` : c.name;
  }

  parentName(id: string | null): string | null {
    const c = id ? this.byId.get(id) : undefined;
    return c?.parentId ? (this.byId.get(c.parentId)?.name ?? null) : null;
  }

  /** Categories whose name (or parent's name) contains every word of `query`. */
  search(query: string): CategoryDto[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    return this.all.filter((c) => {
      const hay = `${c.name} ${c.parentId ? this.name(c.parentId) : ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }
}
