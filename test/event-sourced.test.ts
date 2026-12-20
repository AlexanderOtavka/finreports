import type pg from "pg";
import { describe, expect, it } from "vitest";
import { recategorize } from "../src/server/actions.js";
import { SampleAdapter } from "../src/server/adapters/sample.js";
import type { BackendAdapter, BackendTxn, ChangeSet } from "../src/server/adapters/types.js";
import { CategoryIndex, createCategory, renameCategory } from "../src/server/categories.js";
import { deleteCategory } from "../src/server/category-delete.js";
import { inTransaction, type Db } from "../src/server/db.js";
import { appendDecision } from "../src/server/decisions.js";
import { materialize, rebuild } from "../src/server/projection/materialize.js";
import { saveRule } from "../src/server/rules.js";
import { SyncService } from "../src/server/sync.js";
import { merchantKeyRule } from "../src/shared/rules.js";
import { BACKEND_DIRTY, freshDb, silentLog } from "./helpers.js";

/**
 * The event-sourced category model against a database: order independence between a sync
 * and a rename or delete, newest-wins between the backend and a pick here, the materializer
 * not missing a transaction that commits out of order, and incremental = full.
 */

const ME = "owner@example.com";
const COFFEE = "food-and-drink.coffee";
const RESTAURANT = "food-and-drink.restaurant";

class ScriptedAdapter implements BackendAdapter {
  readonly name = "scripted";
  next: ChangeSet = { txns: [], removed: [], cursor: "c", completeFrom: null };
  writes: Array<[string, string]> = [];
  failWrites = false;
  async listAccounts() {
    return [];
  }
  async listCategories() {
    return [];
  }
  async listChanges(): Promise<ChangeSet> {
    return this.next;
  }
  async setCategory(id: string, name: string) {
    if (this.failWrites) throw new Error("backend down");
    this.writes.push([id, name]);
  }
  async setMerchant() {}
  /** What the backend reports after our writes: the last name written wins. */
  echo(t: BackendTxn): BackendTxn {
    const written = this.writes.filter(([id]) => id === t.externalId).at(-1);
    return written ? { ...t, category: written[1], categoryFromPlaid: false } : t;
  }
}

function txn(externalId: string, overrides: Partial<BackendTxn> = {}): BackendTxn {
  return {
    externalId,
    groupId: null,
    date: "2026-09-20",
    amount: -4.5,
    currency: "USD",
    type: "withdrawal",
    pending: false,
    merchant: `Cafe ${externalId}`,
    description: `CAFE ${externalId.toUpperCase()}`,
    accountId: "a",
    accountName: "Card",
    counterparty: null,
    plaid: { primary: "FOOD_AND_DRINK", detailed: "COFFEE" },
    category: "Food and drink",
    categoryFromPlaid: true,
    updatedAt: "2026-09-20T12:00:00.000Z",
    ...overrides,
  };
}

/** Everything derived, in a form two databases can be compared by. */
async function derived(db: Db) {
  const txns = await db.query(
    `SELECT external_id, category_id, category_provenance, ${BACKEND_DIRTY} FROM txn WHERE deleted_at IS NULL ORDER BY external_id`,
  );
  const categories = await db.query("SELECT id, parent_id, name, kind, archived, replaced_by FROM category ORDER BY id");
  const aliases = await db.query("SELECT lower(name) AS name, category_id FROM category_alias ORDER BY 1");
  return { txns: txns.rows, categories: categories.rows, aliases: aliases.rows };
}

/**
 * A pool whose next transaction, just before it commits, lets `meanwhile` run (and commit) on
 * the real pool: a delete landing while a sync is part way through its transaction.
 */
function interleaving(db: Db, meanwhile: { run: (() => Promise<unknown>) | null }): Db {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "connect") return Reflect.get(target, prop, receiver);
      // (Pool.query connects with a callback: leave that alone.)
      return async (...args: unknown[]) => {
        if (args.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...args);
        const client = await target.connect();
        return new Proxy(client, {
          get(c, p, r) {
            if (p !== "query") return Reflect.get(c, p, r);
            return async (sql: unknown, ...rest: unknown[]) => {
              if (sql === "COMMIT" && meanwhile.run) {
                const run = meanwhile.run;
                meanwhile.run = null;
                await run();
              }
              return (c.query as (...a: unknown[]) => Promise<pg.QueryResult>)(sql, ...rest);
            };
          },
        });
      };
    },
  }) as Db;
}

type Order = "change first" | "sync first" | "change during the sync";

/**
 * A world with two coffee transactions (one Plaid's, one picked here and written back), then a
 * sync that brings two more (one Plaid's coffee, one the backend files under the name "Coffee")
 * racing a category change.
 */
async function race(order: Order, change: (db: Db) => Promise<unknown>) {
  const db = await freshDb();
  const adapter = new ScriptedAdapter();
  const meanwhile: { run: (() => Promise<unknown>) | null } = { run: null };
  const sync = new SyncService(interleaving(db, meanwhile), adapter, silentLog, { intervalMs: 1000, fullIntervalMs: 86_400_000 });
  adapter.next = { txns: [txn("a"), txn("b")], removed: [], cursor: "1", completeFrom: null };
  await sync.run();
  const b = (await db.query<{ id: number }>("SELECT id FROM txn WHERE external_id = 'b'")).rows[0]!.id;
  await recategorize(db, b, { categoryId: COFFEE }, ME);
  await sync.pushDirty();
  // The backend reports the write back. (Before the race: the racing sync then changes no row
  // the change's own materialization needs, which in the interleaved order would wait on the
  // sync's row lock while the sync waits on the change: a deadlock of this test's making.)
  adapter.next = { txns: [txn("a"), adapter.echo(txn("b"))], removed: [], cursor: "1b", completeFrom: null };
  await sync.run();

  adapter.next = {
    txns: [txn("a"), adapter.echo(txn("b")), txn("n1"), txn("n2", { plaid: null, category: "Coffee", categoryFromPlaid: false })],
    removed: [],
    cursor: "2",
    completeFrom: null,
  };
  if (order === "change first") {
    await change(db);
    await sync.run();
  } else if (order === "sync first") {
    await sync.run();
    await change(db);
  } else {
    meanwhile.run = () => change(db);
    await sync.run();
    expect(meanwhile.run).toBeNull();
  }
  await sync.pushDirty();
  // One more round trip: the backend reports our writes back.
  adapter.next = { ...adapter.next, txns: adapter.next.txns.map((t) => adapter.echo(t)), cursor: "3" };
  await sync.run();
  return { db, adapter, state: await derived(db) };
}

describe("a sync racing a category delete or rename", () => {
  const orders: Order[] = ["change first", "sync first", "change during the sync"];

  it("delete into a replacement: every order ends in the same state, nothing left in the deleted category", async () => {
    const del = (db: Db) => deleteCategory(db, COFFEE, RESTAURANT, { actor: ME });
    const worlds = await Promise.all(orders.map((o) => race(o, del)));
    for (const w of worlds.slice(1)) expect(w.state).toEqual(worlds[0]!.state);
    for (const w of worlds) expect(w.adapter.writes.at(-1)).toEqual(["b", "Restaurants"]);
    expect(worlds[0]!.state.txns).toEqual([
      { external_id: "a", category_id: RESTAURANT, category_provenance: "plaid", backend_dirty: false },
      { external_id: "b", category_id: RESTAURANT, category_provenance: "manual", backend_dirty: false },
      { external_id: "n1", category_id: RESTAURANT, category_provenance: "plaid", backend_dirty: false },
      { external_id: "n2", category_id: RESTAURANT, category_provenance: "backend", backend_dirty: false },
    ]);
  });

  it("rename: every order ends in the same state, the backend's old name still mapping here", async () => {
    const ren = (db: Db) => inTransaction(db, (c) => renameCategory(c, COFFEE, "Espresso", ME));
    const worlds = await Promise.all(orders.map((o) => race(o, ren)));
    for (const w of worlds.slice(1)) expect(w.state).toEqual(worlds[0]!.state);
    for (const w of worlds) expect(w.adapter.writes.at(-1)).toEqual(["b", "Espresso"]);
    expect(worlds[0]!.state.txns.map((t) => [t.external_id, t.category_id, t.category_provenance])).toEqual([
      ["a", COFFEE, "plaid"],
      ["b", COFFEE, "manual"],
      ["n1", COFFEE, "plaid"],
      ["n2", COFFEE, "backend"],
    ]);
    expect(worlds[0]!.state.aliases).toContainEqual({ name: "coffee", category_id: COFFEE });
  });
});

describe("the backend and a pick here: the newest decision wins", async () => {
  const db = await freshDb();
  const adapter = new ScriptedAdapter();
  const sync = new SyncService(db, adapter, silentLog, { intervalMs: 1000, fullIntervalMs: 86_400_000 });
  adapter.next = { txns: [txn("x"), txn("y")], removed: [], cursor: "1", completeFrom: null };
  await sync.run();
  const idOf = async (e: string) => (await db.query<{ id: number }>("SELECT id FROM txn WHERE external_id = $1", [e])).rows[0]!.id;
  const state = async (e: string) =>
    (await db.query(`SELECT category_id, category_provenance, ${BACKEND_DIRTY} FROM txn WHERE external_id = $1`, [e])).rows[0];
  const backendDecisions = async (e: string) =>
    Number(
      (await db.query("SELECT count(*) AS n FROM decision_event WHERE action = 'backend_recategorize' AND txn_id = $1", [await idOf(e)])).rows[0]
        .n,
    );

  it("our own write coming back is an echo, not a decision", async () => {
    await recategorize(db, await idOf("x"), { categoryId: RESTAURANT }, ME);
    await sync.pushDirty();
    adapter.next = { txns: [adapter.echo(txn("x"))], removed: [], cursor: "2", completeFrom: null };
    await sync.run();
    expect(await backendDecisions("x")).toBe(0);
    expect(await state("x")).toEqual({ category_id: RESTAURANT, category_provenance: "manual", backend_dirty: false });
  });

  it("an edit in the backend after the pick wins, and is not written over", async () => {
    adapter.next = { txns: [txn("x", { category: "Groceries", categoryFromPlaid: false, updatedAt: new Date().toISOString() })], removed: [], cursor: "3", completeFrom: null };
    const before = adapter.writes.length;
    await sync.run();
    expect(await backendDecisions("x")).toBe(1);
    expect(await state("x")).toEqual({ category_id: "food-and-drink.groceries", category_provenance: "backend", backend_dirty: false });
    expect(adapter.writes.length).toBe(before);
  });

  it("a pick after the backend's edit wins, even when a sync sees the edit only later, and is written back", async () => {
    const editedAt = new Date(Date.now() - 60_000).toISOString();
    adapter.failWrites = true;
    await recategorize(db, await idOf("y"), { categoryId: RESTAURANT }, ME);
    expect((await sync.pushDirty()).failed).toBe(1);
    // The edit was made a minute ago, before the pick; this sync is the first to see it.
    adapter.next = { txns: [txn("y", { category: "Travel", categoryFromPlaid: false, updatedAt: editedAt })], removed: [], cursor: "4", completeFrom: null };
    adapter.failWrites = false;
    const stats = await sync.run();
    expect(await backendDecisions("y")).toBe(1);
    expect(stats.pushed).toBe(1);
    expect(adapter.writes.at(-1)).toEqual(["y", "Restaurants"]);
    expect(await state("y")).toMatchObject({ category_id: RESTAURANT, category_provenance: "manual" });
  });
});

describe("the materializer", async () => {
  const db = await freshDb();
  const adapter = new ScriptedAdapter();
  const sync = new SyncService(db, adapter, silentLog, { intervalMs: 1000, fullIntervalMs: 86_400_000 });
  adapter.next = { txns: [txn("p"), txn("q")], removed: [], cursor: "1", completeFrom: null };
  await sync.run();
  const ids = (await db.query<{ id: number; external_id: string }>("SELECT id, external_id FROM txn ORDER BY external_id")).rows;
  const [p, q] = ids.map((r) => r.id) as [number, number];

  it("does not miss a transaction that took an earlier id but committed after a later one", async () => {
    const first = await db.connect();
    const second = await db.connect();
    try {
      await first.query("BEGIN");
      const early = await appendDecision(first, { actor: ME, action: "recategorize", txnId: p, newCategoryId: RESTAURANT, newProvenance: "manual" });
      await second.query("BEGIN");
      const late = await appendDecision(second, { actor: ME, action: "recategorize", txnId: q, newCategoryId: RESTAURANT, newProvenance: "manual" });
      expect(early).toBeLessThan(late);
      await second.query("COMMIT");
      await materialize(db);
      const mid = await db.query("SELECT id, category_provenance FROM txn WHERE id = ANY($1) ORDER BY id", [[p, q]]);
      expect(mid.rows.map((r) => r.category_provenance)).toEqual(["plaid", "manual"]);
      await first.query("COMMIT");
      await materialize(db);
      const after = await db.query("SELECT category_provenance FROM txn WHERE id = ANY($1) ORDER BY id", [[p, q]]);
      expect(after.rows.map((r) => r.category_provenance)).toEqual(["manual", "manual"]);
    } finally {
      first.release();
      second.release();
    }
  });

  it("projects only what changed", async () => {
    expect(await materialize(db)).toMatchObject({ projected: 0, changed: 0, full: false });
    await recategorize(db, p, { categoryId: COFFEE }, ME);
    // The pick was materialized on commit; a run now has nothing left to do.
    expect(await materialize(db)).toMatchObject({ projected: 0 });
  });
});

describe("incremental materialization equals a full rebuild", async () => {
  const db = await freshDb();
  const adapter = new SampleAdapter(db, { seed: 235, endDate: "2026-09-30" });
  const sync = new SyncService(db, adapter, silentLog, { intervalMs: 1000, fullIntervalMs: 86_400_000 });

  it("after syncs, picks, rules, backend edits, renames, deletes and new categories", async () => {
    await sync.run();
    const some = async (where: string, n = 1) =>
      (await db.query<{ id: number; external_id: string }>(`SELECT id, external_id FROM txn WHERE ${where} AND deleted_at IS NULL ORDER BY id LIMIT ${n}`)).rows;
    for (const r of await some("category_id = 'food-and-drink.coffee'", 3)) await recategorize(db, r.id, { categoryId: RESTAURANT }, ME);
    const [netflix] = await some("merchant = 'Netflix'");
    await adapter.setCategory(netflix!.external_id, "Music and audio");
    await inTransaction(db, async (c) =>
      saveRule(c, { definition: merchantKeyRule("blue bottle", COFFEE), applyToPast: true, actor: ME, categories: await CategoryIndex.load(c) }),
    );
    await inTransaction(db, async (c) =>
      saveRule(c, { definition: merchantKeyRule("netflix", "entertainment.tv-and-movies"), applyToPast: false, actor: ME, categories: await CategoryIndex.load(c) }),
    );
    await sync.run();
    await inTransaction(db, (c) => renameCategory(c, RESTAURANT, "Eating out", ME));
    const kids = await createCategory(db, { name: "Kids", parentId: null });
    for (const r of await some("category_id = 'general-merchandise.other-general-merchandise'", 2)) await recategorize(db, r.id, { categoryId: kids.id }, ME);
    await deleteCategory(db, COFFEE, "food-and-drink.other-food-and-drink", { actor: ME });
    await deleteCategory(db, "travel", null, { actor: ME });
    await sync.pushDirty();
    await sync.run({ full: true });

    const incremental = await derived(db);
    expect(incremental.txns.length).toBeGreaterThan(500);
    const stats = await rebuild(db);
    expect(stats).toMatchObject({ full: true, changed: 0 });
    expect(await derived(db)).toEqual(incremental);
  });
});
