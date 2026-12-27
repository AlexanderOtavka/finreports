import { describe, expect, it } from "vitest";
import { recategorize } from "../src/server/actions.js";
import { SampleAdapter } from "../src/server/adapters/sample.js";
import { CategoryIndex, createCategory, listCategories, lockCategories, renameCategory } from "../src/server/categories.js";
import { deleteCategory } from "../src/server/category-delete.js";
import { inTransaction } from "../src/server/db.js";
import { loadActiveRules, saveRule } from "../src/server/rules.js";
import { SyncService } from "../src/server/sync.js";
import { descriptionKeyRule, merchantKeyRule } from "../src/shared/rules.js";
import { freshDb, silentLog } from "./helpers.js";

const END = "2026-09-30";
const ACTOR = "owner@example.com";

describe("renaming and deleting categories", async () => {
  const db = await freshDb();
  const adapter = new SampleAdapter(db, { seed: 235, endDate: END });
  const sync = new SyncService(db, adapter, silentLog, { intervalMs: 1000, fullIntervalMs: 86_400_000 });
  await sync.run();

  const one = async (where: string) =>
    (await db.query<{ id: number; external_id: string }>(`SELECT id, external_id FROM txn WHERE ${where} AND deleted_at IS NULL ORDER BY id LIMIT 1`)).rows[0]!;
  const txn = async (id: number) =>
    (
      await db.query<{ category_id: string | null; category_provenance: string | null; backend_dirty: boolean; backend_category: string | null }>(
        "SELECT category_id, category_provenance, backend_dirty, backend_category FROM txn WHERE id = $1",
        [id],
      )
    ).rows[0]!;
  const save = (definition: Parameters<typeof saveRule>[1]["definition"]) =>
    inTransaction(db, async (client) =>
      saveRule(client, { definition, applyToPast: false, actor: ACTOR, categories: await CategoryIndex.load(client) }),
    );
  const ruleTarget = async (id: number) => (await loadActiveRules(db)).find((r) => r.id === id)?.definition.then.categoryId;
  const categoryCount = async () => Number((await db.query("SELECT count(*) AS n FROM category")).rows[0].n);

  it("renames in place: rules follow, the backend gets the new name, the old one still maps here", async () => {
    const laundry = "personal-care.laundry-and-dry-cleaning";
    const row = await one("description LIKE 'SQ *SUDS%' AND account_id <> 'cap1'");
    await recategorize(db, row.id, { categoryId: laundry }, ACTOR);
    await sync.pushDirty();
    const rule = await save(merchantKeyRule("suds", laundry));

    const result = await inTransaction(db, (client) => renameCategory(client, laundry, "Wash and fold"));
    expect(result.category).toMatchObject({ id: laundry, name: "Wash and fold" });
    expect(result.rewriting).toBeGreaterThanOrEqual(1);
    expect(await ruleTarget(rule.id)).toBe(laundry);
    expect((await listCategories(db)).find((c) => c.id === laundry)?.name).toBe("Wash and fold");

    await sync.pushDirty();
    const write = await db.query("SELECT category_name FROM sample_backend_write WHERE external_id = $1", [row.external_id]);
    expect(write.rows[0]).toEqual({ category_name: "Wash and fold" });
    expect(await txn(row.id)).toMatchObject({ category_id: laundry, backend_dirty: false, backend_category: "Wash and fold" });

    // The backend (its own rules, say) still writing the old name: no new category, it lands here.
    const before = await categoryCount();
    const other = await one("merchant = 'Netflix'");
    await adapter.setCategory(other.external_id, "Laundry and dry cleaning");
    await sync.run({ full: true });
    expect(await categoryCount()).toBe(before);
    expect(await txn(other.id)).toMatchObject({ category_id: laundry, category_provenance: "backend" });
    expect((await CategoryIndex.load(db)).idForName("laundry and dry cleaning")).toBe(laundry);
  });

  it("refuses a name another category has, and frees an old name for a new category", async () => {
    await expect(inTransaction(db, (c) => renameCategory(c, "food-and-drink.coffee", "groceries"))).rejects.toMatchObject({ statusCode: 409 });
    const made = await createCategory(db, { name: "Laundry and dry cleaning", parentId: null });
    expect((await CategoryIndex.load(db)).idForName("Laundry and dry cleaning")).toBe(made.id);
  });

  it("deletes into a replacement: transactions, rules, and what comes later go there", async () => {
    const coffee = "food-and-drink.coffee";
    const restaurant = "food-and-drink.restaurant";
    const inCoffee = Number((await db.query("SELECT count(*) AS n FROM txn WHERE category_id = $1 AND deleted_at IS NULL", [coffee])).rows[0].n);
    expect(inCoffee).toBeGreaterThan(5);
    const byHand = await one(`category_id = '${coffee}' AND category_provenance = 'plaid'`);
    await recategorize(db, byHand.id, { categoryId: coffee }, ACTOR);
    await sync.pushDirty();
    const plaidRow = await one(`category_id = '${coffee}' AND category_provenance = 'plaid' AND id <> ${byHand.id}`);
    const rule = await save(merchantKeyRule("blue bottle", coffee));

    const result = await deleteCategory(db, coffee, restaurant, { actor: ACTOR });
    expect(result).toMatchObject({ removed: [coffee], replacementId: restaurant, moved: inCoffee, rulesUpdated: 1, rulesDeleted: 0 });
    expect(await ruleTarget(rule.id)).toBe(restaurant);
    expect((await listCategories(db)).some((c) => c.id === coffee)).toBe(false);
    // Chosen here: written through. Plaid's: moved, still Plaid's, and nothing to write.
    expect(await txn(byHand.id)).toMatchObject({ category_id: restaurant, category_provenance: "manual", backend_dirty: true });
    expect(await txn(plaidRow.id)).toMatchObject({ category_id: restaurant, category_provenance: "plaid", backend_dirty: false });
    await sync.pushDirty();
    expect((await txn(byHand.id)).backend_category).toBe("Restaurants");

    const index = await CategoryIndex.load(db);
    expect(index.has(coffee)).toBe(false);
    expect(index.idForPlaid({ primary: "FOOD_AND_DRINK", detailed: "COFFEE" })).toBe(restaurant);
    expect(index.idForName("Coffee")).toBe(restaurant);
    const logged = await db.query("SELECT count(*) AS n FROM decision_event WHERE action = 'category_delete' AND old_category_id = $1", [coffee]);
    expect(Number(logged.rows[0].n)).toBe(inCoffee);

    // A full sync leaves them where they went, and makes no new "Coffee".
    const before = await categoryCount();
    await sync.run({ full: true });
    expect(await categoryCount()).toBe(before);
    expect(await txn(plaidRow.id)).toMatchObject({ category_id: restaurant });
  });

  it("deletes a top-level category with its subcategories into nothing: uncategorized", async () => {
    const flights = "travel.flights";
    const flight = await one(`category_id = '${flights}'`);
    const onlyCategory = await save(merchantKeyRule("some airline", flights));
    const withMerchant = await save(descriptionKeyRule("airline thing", { merchant: "Airline", categoryId: flights }));

    await expect(deleteCategory(db, "travel", flights, { actor: ACTOR })).rejects.toMatchObject({ statusCode: 400 });
    const result = await deleteCategory(db, "travel", null, { actor: ACTOR });
    expect(result.removed).toEqual(expect.arrayContaining(["travel", flights, "travel.lodging"]));
    expect(result).toMatchObject({ replacementId: null, rulesDeleted: 1, rulesUpdated: 1 });
    const rules = await loadActiveRules(db);
    expect(rules.some((r) => r.id === onlyCategory.id)).toBe(false);
    expect(rules.find((r) => r.id === withMerchant.id)?.definition.then).toEqual({ merchant: "Airline" });
    expect(await txn(flight.id)).toMatchObject({ category_id: null, category_provenance: null, backend_dirty: false });
    const index = await CategoryIndex.load(db);
    expect(index.idForPlaid({ primary: "TRAVEL", detailed: "FLIGHTS" })).toBeNull();
    expect(index.idForName("Travel")).toBeNull();
    expect(index.knows("Travel")).toBe(true);
    await expect(deleteCategory(db, "travel", null, { actor: ACTOR })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("makes a delete wait for a sync (or pick, or rule save) already mapping onto the tree", async () => {
    const victim = await createCategory(db, { name: "Short-lived" });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const reader = inTransaction(db, async (client) => {
      await lockCategories(client, "shared");
      locked();
      await held;
    });
    await isLocked;
    let done = false;
    const deleting = deleteCategory(db, victim.id, null, { actor: ACTOR }).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 200));
    expect(done).toBe(false);
    release();
    await reader;
    await deleting;
    expect(done).toBe(true);
  });
});
