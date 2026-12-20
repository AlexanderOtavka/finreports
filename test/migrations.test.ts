import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { appRoot, migrate } from "../src/server/db.js";
import { appendDecision } from "../src/server/decisions.js";
import { materialize } from "../src/server/projection/materialize.js";
import { taxonomySeed } from "../src/shared/taxonomy.js";
import { freshDb } from "./helpers.js";

describe("migrations", async () => {
  const db = await freshDb();

  it("creates the schema and is idempotent", async () => {
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(
      expect.arrayContaining(["category", "txn", "rule", "rule_version", "decision_event", "app_state", "web_session", "report_txn"]),
    );
    expect(await migrate(db)).toEqual([]);
  });

  it("seeds the Plaid taxonomy as a two-level tree", async () => {
    const res = await db.query<{ n: number; tops: number }>(
      "SELECT count(*)::int AS n, count(*) FILTER (WHERE parent_id IS NULL)::int AS tops FROM category",
    );
    expect(res.rows[0]!.n).toBe(taxonomySeed().length);
    expect(res.rows[0]!.tops).toBe(18);
    const groceries = await db.query("SELECT parent_id, name FROM category WHERE id = 'food-and-drink.groceries'");
    expect(groceries.rows[0]).toEqual({ parent_id: "food-and-drink", name: "Groceries" });
  });

  it("rejects bad provenance values", async () => {
    await expect(
      db.query(
        `INSERT INTO txn (backend, external_id, date, amount, type, merchant_key, description, category_provenance)
         VALUES ('t', 'x', '2026-01-01', -1, 'withdrawal', 'x', 'x', 'rule:abc')`,
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it("derives recurring from its source, and refuses to store it", async () => {
    await expect(
      db.query(
        `INSERT INTO txn (backend, external_id, date, amount, type, merchant_key, description, recurring_source)
         VALUES ('t', 'r0', '2026-01-01', -1, 'withdrawal', 'x', 'x', 'rule:monthly')`,
      ),
    ).rejects.toThrow(/check constraint/);
    for (const [i, source] of [null, "manual", "manual:off", "rule:7"].entries()) {
      await db.query(
        `INSERT INTO txn (backend, external_id, date, amount, type, merchant_key, description, recurring_source)
         VALUES ('t', $1, '2026-01-01', -1, 'withdrawal', 'x', 'x', $2)`,
        [`r${i + 1}`, source],
      );
    }
    const res = await db.query("SELECT recurring_source, recurring FROM txn WHERE external_id LIKE 'r_' ORDER BY external_id");
    expect(res.rows).toEqual([
      { recurring_source: null, recurring: false },
      { recurring_source: "manual", recurring: true },
      { recurring_source: "manual:off", recurring: false },
      { recurring_source: "rule:7", recurring: true },
    ]);
    await expect(db.query("UPDATE txn SET recurring = true")).rejects.toThrow(/can only be updated to DEFAULT/);
    await db.query("DELETE FROM txn WHERE external_id LIKE 'r_'");
  });

  describe("decision_event is append-only", () => {
    it("accepts inserts", async () => {
      const id = await appendDecision(db, { actor: "test", action: "recategorize", newCategoryId: "food-and-drink.coffee" });
      expect(id).toBeGreaterThan(0);
    });

    it("refuses UPDATE", async () => {
      await expect(db.query("UPDATE decision_event SET actor = 'mallory'")).rejects.toThrow(/append-only \(UPDATE refused\)/);
    });

    it("refuses DELETE", async () => {
      await expect(db.query("DELETE FROM decision_event")).rejects.toThrow(/append-only \(DELETE refused\)/);
    });

    it("refuses TRUNCATE", async () => {
      await expect(db.query("TRUNCATE decision_event")).rejects.toThrow(/append-only \(TRUNCATE refused\)/);
    });

    it("still has the row", async () => {
      const res = await db.query("SELECT actor FROM decision_event WHERE actor NOT LIKE 'system:%'");
      expect(res.rows).toEqual([{ actor: "test" }]);
    });
  });

  it("report_txn computes spend and the top-level category", async () => {
    await db.query(
      `INSERT INTO txn (backend, external_id, date, amount, type, merchant_key, description, category_id, category_provenance) VALUES
       ('t', 'a', '2026-01-02', -10, 'withdrawal', 'a', 'a', 'food-and-drink.coffee', 'plaid'),
       ('t', 'b', '2026-01-02', 4, 'deposit', 'b', 'refund', 'food-and-drink.coffee', 'plaid'),
       ('t', 'c', '2026-01-02', 100, 'deposit', 'c', 'pay', 'income.salary', 'plaid'),
       ('t', 'd', '2026-01-02', -50, 'transfer', 'd', 'card payment', 'loan-payments.credit-card-payment', 'plaid'),
       ('t', 'e', '2026-01-02', -7, 'withdrawal', 'e', 'mystery', NULL, NULL)`,
    );
    const res = await db.query("SELECT external_id, top_id, leaf_id, spend FROM report_txn t JOIN txn x USING (id) ORDER BY external_id");
    expect(res.rows).toEqual([
      { external_id: "a", top_id: "food-and-drink", leaf_id: "food-and-drink.coffee", spend: 10 },
      { external_id: "b", top_id: "food-and-drink", leaf_id: "food-and-drink.coffee", spend: -4 },
      { external_id: "c", top_id: "income", leaf_id: "income.salary", spend: 0 },
      { external_id: "d", top_id: "loan-payments", leaf_id: "loan-payments.credit-card-payment", spend: 0 },
      { external_id: "e", top_id: "uncategorized", leaf_id: "uncategorized", spend: 7 },
    ]);
  });
});

describe("migrating flags to their sources", async () => {
  // Up to just before the gifts got a source, so the rows can be in the states it replaces.
  const dir = mkdtempSync(join(tmpdir(), "finreports-migrations-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const all = readdirSync(join(appRoot(), "migrations")).filter((f) => f.endsWith(".sql")).sort();
  const copy = (files: string[]) => files.forEach((f) => copyFileSync(join(appRoot(), "migrations", f), join(dir, f)));
  copy(all.filter((f) => f < "008"));
  // Seeded as it was then: straight into `category` (seeding logs the taxonomy since 014).
  const db = await freshDb({ migrations: dir, seed: false });
  for (const c of taxonomySeed()) {
    await db.query(
      "INSERT INTO category (id, parent_id, name, kind, plaid_primary, plaid_detailed, sort) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [c.id, c.parentId, c.name, c.kind, c.plaidPrimary, c.plaidDetailed, c.sort],
    );
  }

  const insert = (id: string, gift: boolean, provenance: string) =>
    db.query(
      `INSERT INTO txn (backend, external_id, date, amount, type, merchant_key, description, gift, gift_provenance)
       VALUES ('t', $1, '2026-01-01', -1, 'withdrawal', 'k', 'd', $2, $3)`,
      [id, gift, provenance],
    );

  it("gives every gift a source, keeping what is marked marked", async () => {
    // As the code of then logged it (appendDecision writes today's columns).
    await db.query(`INSERT INTO decision_event (actor, action, txn_snapshot) VALUES ('test', 'gift', '{"gift": true, "giftProvenance": "manual"}')`);
    await insert("none", false, "none");
    await insert("manual", true, "manual");
    await insert("manual-off", false, "manual");
    await insert("rule", true, "rule:7");
    // Neither can be stored any more: a gift from nowhere, and a rule's mark that marks nothing.
    await insert("gift-from-nowhere", true, "none");
    await insert("rule-not-gift", false, "rule:7");
    // And categories: none, one the backend has that maps to none of ours, and one of ours.
    await db.query(
      `INSERT INTO txn (backend, external_id, date, amount, type, merchant_key, description, category_id, category_provenance) VALUES
       ('t', 'cat-none', '2026-01-01', -1, 'withdrawal', 'k', 'd', NULL, 'none'),
       ('t', 'cat-unmapped', '2026-01-01', -1, 'withdrawal', 'k', 'd', NULL, 'plaid'),
       ('t', 'cat-plaid', '2026-01-01', -1, 'withdrawal', 'k', 'd', 'food-and-drink.coffee', 'plaid')`,
    );
    // For 014: what each kind of category came from, as the old model kept it.
    await db.query(
      `UPDATE txn SET plaid_primary = 'FOOD_AND_DRINK', plaid_detailed = 'COFFEE', backend_category = 'Food and drink'
       WHERE external_id = 'cat-plaid'`,
    );
    await db.query(
      `INSERT INTO txn (backend, external_id, date, amount, type, merchant_key, description, category_id, category_provenance,
         backend_category, category_set_at) VALUES
       ('t', 'cat-manual', '2026-01-01', -1, 'withdrawal', 'k', 'd', 'food-and-drink.restaurant', 'manual', 'Restaurants', now()),
       ('t', 'cat-backend', '2026-01-01', -1, 'withdrawal', 'k', 'd', 'food-and-drink.groceries', 'backend', 'Groceries', now())`,
    );
    await db.query(
      `INSERT INTO decision_event (actor, action, txn_id, new_category_id, new_provenance)
       SELECT 'test', 'recategorize', id, 'food-and-drink.restaurant', 'manual' FROM txn WHERE external_id = 'cat-manual'`,
    );
    copy(all.filter((f) => f >= "008"));
    expect(await migrate(db, dir)).toEqual(all.filter((f) => f >= "008"));

    const rows = await db.query("SELECT external_id, gift, gift_source FROM txn WHERE external_id NOT LIKE 'cat-%' ORDER BY id");
    expect(rows.rows).toEqual([
      { external_id: "none", gift: false, gift_source: null },
      { external_id: "manual", gift: true, gift_source: "manual" },
      { external_id: "manual-off", gift: false, gift_source: "manual:off" },
      { external_id: "rule", gift: true, gift_source: "rule:7" },
      { external_id: "gift-from-nowhere", gift: true, gift_source: "manual" },
      { external_id: "rule-not-gift", gift: false, gift_source: null },
    ]);
    // The log is as it was.
    const events = await db.query("SELECT schema_version, txn_snapshot FROM decision_event WHERE action = 'gift'");
    expect(events.rows).toEqual([{ schema_version: 2, txn_snapshot: { gift: true, giftProvenance: "manual" } }]);
  });

  it("gives a source only to a category", async () => {
    const rows = await db.query("SELECT external_id, category_provenance FROM txn WHERE external_id LIKE 'cat-%' ORDER BY id");
    expect(rows.rows).toEqual([
      { external_id: "cat-none", category_provenance: null },
      { external_id: "cat-unmapped", category_provenance: null },
      { external_id: "cat-plaid", category_provenance: "plaid" },
      { external_id: "cat-manual", category_provenance: "manual" },
      { external_id: "cat-backend", category_provenance: "backend" },
    ]);
    await expect(db.query("UPDATE txn SET category_provenance = 'none' WHERE external_id = 'cat-plaid'")).rejects.toThrow(
      /txn_category_provenance_check/,
    );
    await expect(db.query("UPDATE txn SET category_provenance = 'plaid' WHERE external_id = 'cat-none'")).rejects.toThrow(
      /txn_category_provenance_category_check/,
    );
    await expect(db.query("UPDATE txn SET category_provenance = NULL WHERE external_id = 'cat-plaid'")).rejects.toThrow(
      /txn_category_provenance_category_check/,
    );
  });

  it("derives gift and merchant_dirty, and refuses to store them", async () => {
    await expect(db.query("UPDATE txn SET gift = true")).rejects.toThrow(/can only be updated to DEFAULT/);
    await expect(db.query("UPDATE txn SET merchant_dirty = true")).rejects.toThrow(/can only be updated to DEFAULT/);
    await expect(db.query("UPDATE txn SET gift_source = 'none'")).rejects.toThrow(/check constraint/);
    await db.query("UPDATE txn SET merchant = 'Y', backend_merchant = 'X' WHERE external_id = 'none'");
    const dirty = await db.query("SELECT merchant_dirty FROM txn WHERE external_id = 'none'");
    expect(dirty.rows).toEqual([{ merchant_dirty: true }]);
  });

  it("logs what the old model kept in tables, so the projection gives the same categories back", async () => {
    const state = async () =>
      (await db.query("SELECT external_id, category_id, category_provenance FROM txn WHERE external_id LIKE 'cat-%' ORDER BY id")).rows;
    const before = await state();
    const categories = Number((await db.query("SELECT count(*) AS n FROM category")).rows[0].n);
    const logged = await db.query("SELECT action, txn_id IS NOT NULL AS for_txn FROM decision_event WHERE actor = 'system:migration' ORDER BY id");
    expect(logged.rows).toEqual([
      { action: "category_snapshot", for_txn: false },
      { action: "backend_recategorize", for_txn: true },
    ]);

    const stats = await materialize(db);
    expect(stats.full).toBe(true);
    expect(await state()).toEqual(before);
    expect(Number((await db.query("SELECT count(*) AS n FROM category")).rows[0].n)).toBe(categories);
    // `backend_dirty` is derived now: the manual one's name is the backend's already.
    expect((await db.query("SELECT txn_id FROM category_writeback_pending")).rows).toEqual([]);
  });
});
