import { describe, expect, it } from "vitest";
import {
  diffCatalogs,
  foldCatalog,
  idForName,
  idForPlaid,
  knowsName,
  resolve,
  type Catalog,
  type CatalogEvent,
} from "../src/server/projection/catalog.js";
import { project, type ImportFacts, type TxnDecision } from "../src/server/projection/project.js";
import { merchantKeyRule } from "../src/shared/rules.js";

/** The pure half of the model: fold(log) → catalog, and project(import, decisions, catalog). */

let nextId = 0;
const ev = (action: string, fields: Partial<CatalogEvent> = {}): CatalogEvent => ({
  id: ++nextId,
  action,
  occurredAt: fields.occurredAt ?? new Date(Date.UTC(2026, 0, 1, 0, 0, nextId)).toISOString(),
  oldCategoryId: null,
  newCategoryId: null,
  ruleId: null,
  ruleVersion: null,
  ruleDefinition: null,
  payload: null,
  ...fields,
});
const create = (id: string, name: string, parentId: string | null = null, extra: Record<string, unknown> = {}) =>
  ev("category_create", { newCategoryId: id, payload: { name, parentId, kind: "expense", ...extra } });
const rename = (id: string, name: string) => ev("category_rename", { newCategoryId: id, payload: { name } });
const remove = (id: string, replacement: string | null) => ev("category_delete", { oldCategoryId: id, newCategoryId: replacement });

const base = () => [
  create("food-and-drink", "Food", null, { plaidPrimary: "FOOD_AND_DRINK" }),
  create("food-and-drink.coffee", "Coffee", "food-and-drink", { plaidPrimary: "FOOD_AND_DRINK", plaidDetailed: "COFFEE" }),
  create("food-and-drink.restaurant", "Restaurants", "food-and-drink", { plaidPrimary: "FOOD_AND_DRINK", plaidDetailed: "RESTAURANT" }),
  create("travel", "Travel"),
  create("travel.flights", "Flights", "travel"),
];

describe("fold(log): the catalog", () => {
  it("renames in place and keeps the old name mapping to the category", () => {
    const c = foldCatalog([...base(), rename("food-and-drink.coffee", "Espresso")]);
    expect(c.categories["food-and-drink.coffee"]!.name).toBe("Espresso");
    expect(idForName(c, "coffee")).toBe("food-and-drink.coffee");
    expect(idForName(c, "ESPRESSO")).toBe("food-and-drink.coffee");
  });

  it("deletes with a replacement: ids, names and Plaid categories all resolve to it, through chains", () => {
    const c = foldCatalog([...base(), remove("food-and-drink.coffee", "food-and-drink.restaurant"), remove("food-and-drink.restaurant", "travel")]);
    expect(resolve(c, "food-and-drink.coffee")).toBe("travel");
    expect(idForName(c, "Coffee")).toBe("travel");
    expect(idForPlaid(c, { primary: "FOOD_AND_DRINK", detailed: "COFFEE" })).toBe("travel");
    expect(knowsName(c, "Coffee")).toBe(true);
  });

  it("deletes a parent with its children; a child created under it afterwards is skipped", () => {
    const c = foldCatalog([...base(), remove("travel", null), create("travel.trains", "Trains", "travel")]);
    expect(c.categories["travel.flights"]).toMatchObject({ archived: true, replacedBy: null });
    expect(c.categories["travel.trains"]).toBeUndefined();
    expect(idForName(c, "Flights")).toBeNull();
  });

  it("skips what the catalog has moved past: a create of a live name, a rename onto one", () => {
    const c = foldCatalog([...base(), create("coffee-2", "coffee"), rename("travel", "Food")]);
    expect(c.categories["coffee-2"]).toBeUndefined();
    expect(c.categories.travel!.name).toBe("Travel");
  });

  it("frees a deleted category's name for a new one, which then takes it over", () => {
    const c = foldCatalog([...base(), remove("food-and-drink.coffee", "food-and-drink.restaurant"), create("coffee", "Coffee")]);
    expect(idForName(c, "Coffee")).toBe("coffee");
  });

  it("folds incrementally to the same catalog as from scratch", () => {
    const log = [...base(), rename("food-and-drink.coffee", "Espresso"), remove("travel", "food-and-drink"), create("kids", "Kids"), rename("kids", "Children")];
    for (let cut = 0; cut <= log.length; cut += 1) {
      expect(foldCatalog(log.slice(cut), foldCatalog(log.slice(0, cut)))).toEqual(foldCatalog(log));
    }
  });

  it("diffs nothing against itself read back from jsonb (keys reordered)", () => {
    const c = foldCatalog([...base(), rename("travel", "Trips"), remove("travel.flights", null)]);
    const reordered = JSON.parse(JSON.stringify(c, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)));
    expect(diffCatalogs(reordered, c)).toEqual({ ids: [], names: [], rows: [], formerNames: false, rulesFrom: null });
  });

  it("diffs: which ids and names now resolve elsewhere, and from when rules changed", () => {
    const before = foldCatalog(base());
    const ruleAt = "2026-02-01T00:00:00.000Z";
    const after = foldCatalog([
      ...base(),
      remove("food-and-drink.coffee", "food-and-drink.restaurant"),
      ev("rule_create", { ruleId: 1, ruleVersion: 1, ruleDefinition: merchantKeyRule("x", "food-and-drink.restaurant"), occurredAt: ruleAt }),
    ]);
    const d = diffCatalogs(before, after);
    expect(d.ids).toEqual(["food-and-drink.coffee"]);
    expect(d.names).toEqual(["coffee"]);
    expect(d.rulesFrom).toBe(ruleAt);
  });
});

describe("project(import, decisions, catalog)", () => {
  const catalog: Catalog = foldCatalog([
    ...base(),
    ev("rule_create", { ruleId: 7, ruleVersion: 1, ruleDefinition: merchantKeyRule("blue bottle", "food-and-drink.coffee"), occurredAt: "2026-03-01T00:00:00.000Z" }),
  ]);
  const imp = (f: Partial<ImportFacts> = {}): ImportFacts => ({
    id: 1,
    type: "withdrawal",
    merchant: "Blue Bottle",
    backend_merchant: "Blue Bottle",
    description: "BLUE BOTTLE 123",
    account_name: "Card",
    amount: -5,
    date: "2026-03-10",
    plaid_primary: "FOOD_AND_DRINK",
    plaid_detailed: "RESTAURANT",
    backend_category: "Food",
    backend_category_from_plaid: true,
    rules_input_at: "2026-03-10T00:00:00.000Z",
    ...f,
  });
  const pick = (id: number, at: string, categoryId: string): TxnDecision => ({ id, at, kind: "pick", categoryId });
  const backend = (id: number, at: string, name: string): TxnDecision => ({ id, at, kind: "backend", name });

  it("rule in force when the inputs changed, else Plaid's category", () => {
    expect(project(imp(), [], catalog)).toEqual({ categoryId: "food-and-drink.coffee", provenance: "rule:7" });
    // Imported before the rule: it does not reach back unless backfilled.
    expect(project(imp({ rules_input_at: "2026-02-01T00:00:00.000Z" }), [], catalog)).toEqual({
      categoryId: "food-and-drink.restaurant",
      provenance: "plaid",
    });
  });

  it("the backend's own (non-Plaid) category is left alone by rules", () => {
    expect(project(imp({ backend_category: "Travel", backend_category_from_plaid: false }), [], catalog)).toEqual({
      categoryId: "travel",
      provenance: "backend",
    });
  });

  it("newest explicit decision wins, a pick here or an edit in the backend, in either order logged", () => {
    const a = pick(10, "2026-03-11T00:00:00.000Z", "travel.flights");
    const b = backend(11, "2026-03-12T00:00:00.000Z", "Restaurants");
    expect(project(imp(), [a, b], catalog)).toEqual({ categoryId: "food-and-drink.restaurant", provenance: "backend" });
    expect(project(imp(), [b, a], catalog)).toEqual({ categoryId: "food-and-drink.restaurant", provenance: "backend" });
    // The backend's edit was made earlier, even if logged (seen by a sync) later.
    const late = { ...b, id: 12, at: "2026-03-10T12:00:00.000Z" };
    expect(project(imp(), [a, late], catalog)).toEqual({ categoryId: "travel.flights", provenance: "manual" });
  });

  it("a backfill overrides a backend edit older than it, never a pick", () => {
    const fill: TxnDecision = { id: 20, at: "2026-03-13T00:00:00.000Z", kind: "backfill", categoryId: "food-and-drink.coffee", ruleId: 7 };
    expect(project(imp(), [backend(11, "2026-03-12T00:00:00.000Z", "Travel"), fill], catalog).provenance).toBe("rule:7");
    expect(project(imp(), [pick(10, "2026-03-11T00:00:00.000Z", "travel"), fill], catalog).provenance).toBe("manual");
  });

  it("resolves decisions through deletions, and falls through when one resolves to nothing", () => {
    const deleted = foldCatalog([remove("travel", null), remove("food-and-drink.coffee", "food-and-drink.restaurant")], catalog);
    expect(project(imp({ merchant: "Other", backend_merchant: "Other" }), [pick(10, "2026-03-11T00:00:00.000Z", "travel.flights")], deleted)).toEqual({
      categoryId: "food-and-drink.restaurant",
      provenance: "plaid",
    });
    // The rule's category was deleted into Restaurants: the rule goes there now.
    expect(project(imp(), [], deleted)).toEqual({ categoryId: "food-and-drink.restaurant", provenance: "rule:7" });
  });
});
