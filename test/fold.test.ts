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
import { isoUs } from "../src/server/projection/time.js";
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
    expect(diffCatalogs(reordered, c)).toEqual({ ids: [], names: [], rows: [], formerNames: false, rulesFrom: null, rules: [] });
  });

  it("diffs: which ids and names now resolve elsewhere, and from when rules changed", () => {
    const before = foldCatalog(base());
    const ruleAt = "2026-02-01T00:00:00.000000Z";
    const after = foldCatalog([
      ...base(),
      remove("food-and-drink.coffee", "food-and-drink.restaurant"),
      ev("rule_create", { ruleId: 1, ruleVersion: 1, ruleDefinition: merchantKeyRule("x", "food-and-drink.restaurant"), occurredAt: ruleAt }),
    ]);
    const d = diffCatalogs(before, after);
    expect(d.ids).toEqual(["food-and-drink.coffee"]);
    expect(d.names).toEqual(["coffee"]);
    expect(d.rulesFrom).toBe(ruleAt);
    expect(d.rules).toEqual([1]);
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
    source_merchant: "Blue Bottle",
    description: "BLUE BOTTLE 123",
    account_name: "Card",
    amount: -5,
    date: "2026-03-10",
    plaid_primary: "FOOD_AND_DRINK",
    plaid_detailed: "RESTAURANT",
    backend_category: "Food",
    backend_category_from_plaid: true,
    backend_category_ours: false,
    rules_input_at: "2026-03-10T00:00:00.000Z",
    ...f,
  });
  const pick = (id: number, at: string, categoryId: string): TxnDecision => ({ id, at, kind: "pick", categoryId });
  const backend = (id: number, at: string, name: string): TxnDecision => ({ id, at, kind: "backend", name, fromPlaid: false });
  /** The category part of a projection. */
  const category = (...args: Parameters<typeof project>) => {
    const p = project(...args);
    return { categoryId: p.categoryId, provenance: p.provenance };
  };

  it("rule in force when the inputs changed, else Plaid's category", () => {
    expect(category(imp(), [], catalog)).toEqual({ categoryId: "food-and-drink.coffee", provenance: "rule:7" });
    // Imported before the rule: it does not reach back unless backfilled.
    expect(category(imp({ rules_input_at: "2026-02-01T00:00:00.000Z" }), [], catalog)).toEqual({
      categoryId: "food-and-drink.restaurant",
      provenance: "plaid",
    });
  });

  it("the backend's own (non-Plaid) category is left alone by rules", () => {
    expect(category(imp({ backend_category: "Travel", backend_category_from_plaid: false }), [], catalog)).toEqual({
      categoryId: "travel",
      provenance: "backend",
    });
  });

  it("newest explicit decision wins, a pick here or an edit in the backend, in either order logged", () => {
    const a = pick(10, "2026-03-11T00:00:00.000Z", "travel.flights");
    const b = backend(11, "2026-03-12T00:00:00.000Z", "Restaurants");
    expect(category(imp(), [a, b], catalog)).toEqual({ categoryId: "food-and-drink.restaurant", provenance: "backend" });
    expect(category(imp(), [b, a], catalog)).toEqual({ categoryId: "food-and-drink.restaurant", provenance: "backend" });
    // The backend's edit was made earlier, even if logged (seen by a sync) later.
    const late = { ...b, id: 12, at: "2026-03-10T12:00:00.000Z" };
    expect(category(imp(), [a, late], catalog)).toEqual({ categoryId: "travel.flights", provenance: "manual" });
  });

  it("a backfill overrides a backend edit older than it, never a pick", () => {
    const fill: TxnDecision = { id: 20, at: "2026-03-13T00:00:00.000Z", kind: "backfill", categoryId: "food-and-drink.coffee", ruleId: 7 };
    expect(project(imp(), [backend(11, "2026-03-12T00:00:00.000Z", "Travel"), fill], catalog).provenance).toBe("rule:7");
    expect(project(imp(), [pick(10, "2026-03-11T00:00:00.000Z", "travel"), fill], catalog).provenance).toBe("manual");
  });

  it("resolves decisions through deletions, and falls through when one resolves to nothing", () => {
    const deleted = foldCatalog([remove("travel", null), remove("food-and-drink.coffee", "food-and-drink.restaurant")], catalog);
    expect(category(imp({ source_merchant: "Other" }), [pick(10, "2026-03-11T00:00:00.000Z", "travel.flights")], deleted)).toEqual({
      categoryId: "food-and-drink.restaurant",
      provenance: "plaid",
    });
    // The rule's category was deleted into Restaurants: the rule goes there now.
    expect(category(imp(), [], deleted)).toEqual({ categoryId: "food-and-drink.restaurant", provenance: "rule:7" });
  });
});

describe("fold(log): implicit categories give way to a person's", () => {
  const implicit = (id: string, name: string) => ({ ...create(id, name), actor: "system:backend" });

  it("a create or a rename onto an implicit category's name takes the name and its transactions, in either order", () => {
    // The backend brought "Espresso" first, then someone renamed Coffee to it…
    const synced = foldCatalog([...base(), implicit("espresso", "Espresso"), rename("food-and-drink.coffee", "Espresso")]);
    // …or the other way round (then the name was known, and nothing implicit was made).
    const renamed = foldCatalog([...base(), rename("food-and-drink.coffee", "Espresso")]);
    for (const c of [synced, renamed]) {
      expect(idForName(c, "espresso")).toBe("food-and-drink.coffee");
      expect(c.categories["food-and-drink.coffee"]!.name).toBe("Espresso");
    }
    expect(synced.categories.espresso).toMatchObject({ archived: true, replacedBy: "food-and-drink.coffee" });
    expect(resolve(synced, "espresso")).toBe("food-and-drink.coffee");

    const created = foldCatalog([...base(), implicit("pets", "Pets"), create("pets-2", "Pets")]);
    expect(idForName(created, "Pets")).toBe("pets-2");
    expect(resolve(created, "pets")).toBe("pets-2");
  });

  it("not once someone has renamed it, or given it subcategories", () => {
    const touched = foldCatalog([...base(), implicit("pets", "Pets"), rename("pets", "Animals"), create("pets-2", "animals")]);
    expect(touched.categories["pets-2"]).toBeUndefined();
    const parent = foldCatalog([...base(), implicit("pets", "Pets"), create("pets.food", "Pet food", "pets"), create("pets-2", "Pets")]);
    expect(parent.categories["pets-2"]).toBeUndefined();
  });
});

describe("fold(log): the migration's snapshot", () => {
  it("carries the rules' versions, superseding what came before it", () => {
    const def = merchantKeyRule("x", "travel");
    const c = foldCatalog([
      ev("rule_create", { ruleId: 1, ruleVersion: 1, ruleDefinition: merchantKeyRule("y", "travel") }),
      ev("category_snapshot", {
        payload: {
          categories: [{ id: "travel", parentId: null, name: "Travel", kind: "expense", sort: 1, archived: false, replacedBy: null }],
          aliases: [],
          rules: [{ id: 3, deletedAt: null, versions: [{ version: 1, at: "2026-01-01T00:00:00.123456Z", definition: def }] }],
        },
      }),
    ]);
    expect(Object.keys(c.rules)).toEqual(["3"]);
    expect(c.rules[3]!.versions[0]).toEqual({ version: 1, at: "2026-01-01T00:00:00.123456Z", definition: def });
  });
});

describe("project: merchants and gifts", () => {
  const at = (s: number) => isoUs(new Date(Date.UTC(2026, 3, 1, 0, 0, s)));
  const catalog = foldCatalog([
    ...base(),
    ev("rule_create", { ruleId: 1, ruleVersion: 1, occurredAt: at(0), ruleDefinition: { schema: 2, when: { description: { contains: "bb 9" } }, then: { merchant: "Blue Bottle" } } }),
    ev("rule_create", { ruleId: 2, ruleVersion: 1, occurredAt: at(1), ruleDefinition: merchantKeyRule("blue bottle", "food-and-drink.coffee") }),
    ev("rule_create", { ruleId: 3, ruleVersion: 1, occurredAt: at(2), ruleDefinition: { schema: 2, when: { date: { from: "2026-04-01", to: "2026-04-30" } }, then: { gift: true } } }),
  ]);
  const imp = (f: Partial<ImportFacts> = {}): ImportFacts => ({
    id: 1,
    type: "withdrawal",
    source_merchant: null,
    description: "SQ *BB 9",
    account_name: "Card",
    amount: -5,
    date: "2026-04-10",
    plaid_primary: null,
    plaid_detailed: null,
    backend_category: null,
    backend_category_from_plaid: false,
    backend_category_ours: false,
    rules_input_at: at(10),
    ...f,
  });

  it("a merchant rule names it; the category rule then sees that name; a gift rule marks it", () => {
    expect(project(imp(), [], catalog)).toMatchObject({
      merchant: "Blue Bottle",
      merchantKey: "blue bottle",
      merchantProvenance: "rule:1",
      categoryId: "food-and-drink.coffee",
      provenance: "rule:2",
      giftSource: "rule:3",
    });
  });

  it("newest wins between a rename here and one in the backend; a backfill never over a rename here", () => {
    const here: TxnDecision = { id: 5, at: at(20), kind: "merchant", merchant: "Ritual" };
    const there: TxnDecision = { id: 6, at: at(21), kind: "backendMerchant", merchant: "Sightglass" };
    expect(project(imp(), [here, there], catalog)).toMatchObject({ merchant: "Sightglass", merchantProvenance: "edited" });
    expect(project(imp(), [{ ...there, at: at(19) }, here], catalog)).toMatchObject({ merchant: "Ritual", merchantProvenance: "manual" });
    const fill: TxnDecision = { id: 7, at: at(30), kind: "backfill", ruleId: 1, merchant: "Blue Bottle" };
    expect(project(imp(), [here, fill], catalog)).toMatchObject({ merchant: "Ritual", merchantProvenance: "manual" });
    expect(project(imp(), [there, fill], catalog)).toMatchObject({ merchant: "Blue Bottle", merchantProvenance: "rule:1" });
  });

  it("a merchant renamed here is a new rule input: the category rules look again, as of then", () => {
    const later = foldCatalog([ev("rule_create", { ruleId: 4, ruleVersion: 1, occurredAt: at(25), ruleDefinition: merchantKeyRule("ritual", "travel") })], catalog);
    expect(project(imp(), [{ id: 5, at: at(30), kind: "merchant", merchant: "Ritual" }], later)).toMatchObject({ categoryId: "travel", provenance: "rule:4" });
    // Renamed before the rule was saved: as of then there was no such rule.
    expect(project(imp(), [{ id: 5, at: at(20), kind: "merchant", merchant: "Ritual" }], later)).toMatchObject({ categoryId: null, provenance: null });
  });

  it("a gift: by hand for good; a rule's until it is saved again in a version that no longer matches; kept when it is deleted", () => {
    expect(project(imp(), [{ id: 8, at: at(11), kind: "gift", on: false }], catalog).giftSource).toBe("manual:off");
    const moved = foldCatalog([ev("rule_update", { ruleId: 3, ruleVersion: 2, occurredAt: at(40), ruleDefinition: { schema: 2, when: { date: { from: "2026-04-20", to: "2026-04-30" } }, then: { gift: true } } })], catalog);
    expect(project(imp(), [], moved).giftSource).toBeNull();
    const kept = foldCatalog([ev("rule_update", { ruleId: 3, ruleVersion: 2, occurredAt: at(40), ruleDefinition: { schema: 2, when: { date: { from: "2026-04-05", to: "2026-04-30" } }, then: { gift: true } } })], catalog);
    expect(project(imp(), [], kept).giftSource).toBe("rule:3");
    const deleted = foldCatalog([ev("rule_delete", { ruleId: 3, occurredAt: at(40) })], catalog);
    expect(project(imp(), [], deleted).giftSource).toBe("rule:3");
    // A transfer is never a gift.
    expect(project(imp({ type: "transfer" }), [], catalog).giftSource).toBeNull();
  });

  it("a posted transaction inherits its pending one's gift and picks, however they were made", () => {
    const pending = { imp: imp({ id: 9, date: "2026-03-30" }), decisions: [{ id: 3, at: at(12), kind: "gift", on: true } as TxnDecision, { id: 4, at: at(13), kind: "pick", categoryId: "travel" } as TxnDecision] };
    // Posted in May: outside the gift rule's dates.
    expect(project(imp({ date: "2026-05-02" }), [], catalog, pending)).toMatchObject({ giftSource: "manual", categoryId: "travel", provenance: "manual" });
  });

  it("the migrated state holds as the old model's did: a person's for good, a rule's until the inputs change", () => {
    const migrated: TxnDecision = {
      id: 1,
      at: at(10),
      kind: "migrated",
      categoryId: "food-and-drink.restaurant",
      categoryProvenance: "rule:99",
      merchant: "Old Name",
      merchantProvenance: "manual",
      giftSource: null,
    };
    expect(project(imp(), [migrated], catalog)).toMatchObject({ categoryId: "food-and-drink.restaurant", provenance: "rule:99", merchant: "Old Name", merchantProvenance: "manual" });
    // New inputs: the rules look again at the category (as the old model's needs_rules did); the merchant set by hand stays.
    expect(project(imp({ rules_input_at: at(50) }), [migrated], catalog)).toMatchObject({ categoryId: null, merchant: "Old Name" });
    // Uncategorized stays uncategorized, even where a rule saved since would match.
    const none: TxnDecision = { ...migrated, categoryId: null, categoryProvenance: null, merchant: "Blue Bottle", merchantProvenance: "backend" };
    expect(project(imp(), [none], catalog)).toMatchObject({ categoryId: null, provenance: null });
  });

  it("orders decisions by the microsecond", () => {
    expect(isoUs("2026-04-01T00:00:00.1Z")).toBe("2026-04-01T00:00:00.100000Z");
    expect(isoUs(new Date("2026-04-01T00:00:00.123Z"))).toBe("2026-04-01T00:00:00.123000Z");
    const a: TxnDecision = { id: 2, at: "2026-04-01T00:01:00.000001Z", kind: "pick", categoryId: "travel" };
    const b: TxnDecision = { id: 1, at: "2026-04-01T00:01:00.000002Z", kind: "pick", categoryId: "food-and-drink" };
    expect(project(imp(), [b, a], catalog).categoryId).toBe("food-and-drink");
  });
});
