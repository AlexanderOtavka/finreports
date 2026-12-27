import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { appRoot, migrate } from "../src/server/db.js";
import { appendDecision } from "../src/server/decisions.js";
import { dryRun, renderReport } from "../src/server/projection/dry-run.js";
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
      expect.arrayContaining([
        "category", "txn", "txn_import", "txn_derived", "rule", "rule_version", "decision_event", "app_state", "web_session", "report_txn",
      ]),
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
    const { id } = (
      await db.query<{ id: number }>(
        "INSERT INTO txn_import (backend, external_id, date, amount, type, description) VALUES ('t', 'x', '2026-01-01', -1, 'withdrawal', 'x') RETURNING id",
      )
    ).rows[0]!;
    await expect(
      db.query(
        `INSERT INTO txn_derived (txn_id, category_id, category_provenance, merchant_key, merchant_provenance)
         VALUES ($1, 'food-and-drink.coffee', 'rule:abc', 'x', 'backend')`,
        [id],
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.query("INSERT INTO txn_derived (txn_id, category_id, category_provenance, merchant_key, merchant_provenance) VALUES ($1, NULL, 'plaid', 'x', 'backend')", [id]),
    ).rejects.toThrow(/txn_derived_category_presence_check/);
    await db.query("DELETE FROM txn_import WHERE id = $1", [id]);
  });

  it("derives recurring from its source, and refuses to store it", async () => {
    await expect(
      db.query(
        `INSERT INTO txn_import (backend, external_id, date, amount, type, description, recurring_source)
         VALUES ('t', 'r0', '2026-01-01', -1, 'withdrawal', 'x', 'rule:monthly')`,
      ),
    ).rejects.toThrow(/check constraint/);
    for (const [i, source] of [null, "manual", "manual:off", "rule:7"].entries()) {
      await db.query(
        `INSERT INTO txn_import (backend, external_id, date, amount, type, description, recurring_source)
         VALUES ('t', $1, '2026-01-01', -1, 'withdrawal', 'x', $2)`,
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
    await expect(db.query("UPDATE txn_import SET recurring = true")).rejects.toThrow(/can only be updated to DEFAULT/);
    await db.query("DELETE FROM txn_import WHERE external_id LIKE 'r_'");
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
    // (Straight into the derived table: this is about the view.)
    await db.query(
      `WITH i AS (
         INSERT INTO txn_import (backend, external_id, date, amount, type, description) VALUES
         ('t', 'a', '2026-01-02', -10, 'withdrawal', 'a'),
         ('t', 'b', '2026-01-02', 4, 'deposit', 'refund'),
         ('t', 'c', '2026-01-02', 100, 'deposit', 'pay'),
         ('t', 'd', '2026-01-02', -50, 'transfer', 'card payment'),
         ('t', 'e', '2026-01-02', -7, 'withdrawal', 'mystery')
         RETURNING id, external_id)
       INSERT INTO txn_derived (txn_id, category_id, category_provenance, merchant_key, merchant_provenance)
       SELECT i.id, c.category_id, c.p, i.external_id, 'backend' FROM i JOIN (VALUES
         ('a', 'food-and-drink.coffee', 'plaid'), ('b', 'food-and-drink.coffee', 'plaid'), ('c', 'income.salary', 'plaid'),
         ('d', 'loan-payments.credit-card-payment', 'plaid'), ('e', NULL, NULL)) AS c(external_id, category_id, p)
       USING (external_id)`,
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

  it("gives every gift a source, keeping what is marked marked (008–013)", async () => {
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
    const upTo013 = all.filter((f) => f >= "008" && f < "014");
    copy(upTo013);
    expect(await migrate(db, dir)).toEqual(upTo013);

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
});

describe("migrating to the event-sourced model (014)", async () => {
  // Up to just before it, with rows in every state the old model could leave them in.
  const dir = mkdtempSync(join(tmpdir(), "finreports-migrations-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const all = readdirSync(join(appRoot(), "migrations")).filter((f) => f.endsWith(".sql")).sort();
  const copy = (files: string[]) => files.forEach((f) => copyFileSync(join(appRoot(), "migrations", f), join(dir, f)));
  copy(all.filter((f) => f < "014"));
  const db = await freshDb({ migrations: dir, seed: false });
  for (const c of taxonomySeed()) {
    await db.query(
      "INSERT INTO category (id, parent_id, name, kind, plaid_primary, plaid_detailed, sort) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [c.id, c.parentId, c.name, c.kind, c.plaidPrimary, c.plaidDetailed, c.sort],
    );
  }
  // A category the backend invented, deleted into Childcare; a renamed one's old name.
  await db.query("INSERT INTO category (id, name, kind, sort, archived, replaced_by) VALUES ('kids', 'Kids', 'expense', 99, true, 'general-services.childcare')");
  await db.query("INSERT INTO category_alias (name, category_id) VALUES ('Old Coffee', 'food-and-drink.coffee')");

  // Rules, as saveRule kept them: a merchant-and-category rule, a gift rule, and a deleted one.
  const rule = async (definition: object, deleted = false) => {
    const { id } = (await db.query<{ id: number }>("INSERT INTO rule (created_by, deleted_at) VALUES ('me', $1) RETURNING id", [deleted ? new Date() : null])).rows[0]!;
    await db.query("INSERT INTO rule_version (rule_id, version, definition, created_by) VALUES ($1, 1, $2, 'me')", [id, JSON.stringify(definition)]);
    await db.query(
      "INSERT INTO decision_event (actor, action, rule_id, rule_version, rule_definition, schema_version) VALUES ('me', 'rule_create', $1, 1, $2, 3)",
      [id, JSON.stringify(definition)],
    );
    return id;
  };
  const blue = await rule({ schema: 2, when: { description: { contains: "blue bottle" } }, then: { merchant: "Blue Bottle", categoryId: "food-and-drink.coffee" } });
  const gift = await rule({ schema: 2, when: { all: [{ date: { from: "2026-11-01", to: "2026-11-30" } }, { description: { contains: "etsy" } }] }, then: { gift: true } });
  const gone = await rule({ schema: 1, when: { description: { contains: "laundry" } }, then: { categoryId: "personal-care.laundry-and-dry-cleaning" } }, true);

  const rows: Array<Record<string, unknown>> = [
    // Plaid's, untouched.
    { x: "plaid", d: "CAFE 1", m: "Cafe", bm: "Cafe", c: "food-and-drink.coffee", p: "plaid", bc: "Food and drink", pp: "FOOD_AND_DRINK", pd: "COFFEE" },
    // Picked here and written back; picked and not written yet.
    { x: "manual", d: "DINER 1", m: "Diner", bm: "Diner", c: "food-and-drink.restaurant", p: "manual", bc: "Restaurants", pp: "FOOD_AND_DRINK", pd: "COFFEE" },
    { x: "manual-dirty", d: "DINER 2", m: "Diner", bm: "Diner", c: "food-and-drink.restaurant", p: "manual", bc: "Food and drink", dirty: true, pp: "FOOD_AND_DRINK", pd: "COFFEE" },
    // Chosen in the backend.
    { x: "backend", d: "GROCER 1", m: "Grocer", bm: "Grocer", c: "food-and-drink.groceries", p: "backend", bc: "Groceries" },
    // A rule's merchant and category, written back (so the backend has our names) and not.
    { x: "rule", d: "BLUE BOTTLE 1", m: "Blue Bottle", bm: "Blue Bottle", mp: `rule:${blue}`, c: "food-and-drink.coffee", p: `rule:${blue}`, bc: "Coffee", pp: "FOOD_AND_DRINK", pd: "RESTAURANT" },
    { x: "rule-dirty", d: "BLUE BOTTLE 2", m: "Blue Bottle", bm: null, mp: `rule:${blue}`, c: "food-and-drink.coffee", p: `rule:${blue}`, bc: "Food and drink", dirty: true, pp: "FOOD_AND_DRINK", pd: "RESTAURANT" },
    // A deleted rule's category; a merchant renamed in the backend; one renamed here, not written yet.
    { x: "rule-gone", d: "LAUNDRY 1", m: null, bm: null, c: "personal-care.laundry-and-dry-cleaning", p: `rule:${gone}`, bc: "Laundry and dry cleaning" },
    { x: "edited", d: "TRADER JOES 1", m: "TJs", bm: "TJs", mp: "edited", c: "food-and-drink.groceries", p: "plaid", bc: "Food and drink", pp: "FOOD_AND_DRINK", pd: "GROCERIES" },
    { x: "renamed-dirty", d: "TRADER JOES 2", m: "Trader Joe's", bm: "TJs", mp: "manual", c: null, p: null, bc: null },
    // Gifts: a rule's mark, and one taken off by hand.
    { x: "gift-rule", d: "ETSY 1", date: "2026-11-05", m: "Etsy", bm: "Etsy", g: `rule:${gift}`, c: null, p: null, bc: null },
    { x: "gift-off", d: "ETSY 2", date: "2026-11-06", m: "Etsy", bm: "Etsy", g: "manual:off", c: null, p: null, bc: null },
    // Uncategorized: Plaid's category is outside the taxonomy, and the backend has none. And a deleted one.
    { x: "unmapped", d: "MYSTERY", m: null, bm: null, c: null, p: null, bc: null, pp: "SOMETHING", pd: "ELSE" },
    { x: "deleted", d: "OLD 1", m: null, bm: null, c: "food-and-drink.restaurant", p: "manual", bc: "Restaurants", del: true },
    // A transfer.
    { x: "transfer", d: "CARD PAYMENT", type: "transfer", m: null, bm: null, c: "loan-payments.credit-card-payment", p: "plaid", bc: "Loan payments", pp: "LOAN_PAYMENTS", pd: "CREDIT_CARD_PAYMENT" },
  ];
  const { merchantKey } = await import("../src/shared/merchant.js");
  for (const r of rows) {
    await db.query(
      `INSERT INTO txn (backend, external_id, date, amount, type, merchant, backend_merchant, merchant_key, merchant_provenance,
         description, account_name, plaid_primary, plaid_detailed, backend_category, category_id, category_provenance,
         category_set_at, backend_dirty, needs_rules, gift_source, deleted_at)
       VALUES ('sample', $1, $2, -10, $3, $4, $5, $6, $7, $8, 'Card', $9, $10, $11, $12, $13, now() - interval '1 day', $14, false, $15, $16)`,
      [
        r.x,
        r.date ?? "2026-05-01",
        r.type ?? "withdrawal",
        r.m,
        r.bm,
        merchantKey((r.m as string | null) ?? null, r.d as string),
        r.mp ?? "backend",
        r.d,
        r.pp ?? null,
        r.pd ?? null,
        r.bc,
        r.c,
        r.p,
        r.dirty ?? false,
        r.g ?? null,
        r.del ? new Date() : null,
      ],
    );
  }
  // What the code of then logged for the picks.
  await db.query(
    `INSERT INTO decision_event (actor, action, txn_id, new_category_id, new_provenance, schema_version)
     SELECT 'me', 'recategorize', id, category_id, 'manual', 3 FROM txn WHERE category_provenance = 'manual'`,
  );

  it("projects every transaction as the old model left it, and a rebuild from the log agrees", async () => {
    copy(all.filter((f) => f >= "014"));
    const report = await dryRun(db, dir);
    expect(report.migrated).toEqual(all.filter((f) => f >= "014"));
    expect(report.migration.txns).toBe(rows.length);
    expect(report.migration.differences, renderReport(report)).toEqual([]);
    expect(report.rebuild.differences, renderReport(report)).toEqual([]);
    expect(renderReport(report)).toContain("No differences.");
  });

  it("logs the old state: one snapshot of the catalog, one state per transaction", async () => {
    const logged = await db.query<{ action: string; n: number }>(
      "SELECT action, count(*)::int AS n FROM decision_event WHERE actor = 'system:migration' GROUP BY action ORDER BY action",
    );
    expect(logged.rows).toEqual([
      { action: "category_snapshot", n: 1 },
      { action: "migrated_state", n: rows.length },
    ]);
    // Exported decisions leave the system's out.
    const { exportJsonl } = await import("../src/server/decisions.js");
    const { PassThrough } = await import("node:stream");
    const out = new PassThrough();
    let text = "";
    out.on("data", (c: Buffer) => (text += c.toString()));
    await exportJsonl(db, 0, out);
    expect(text).not.toContain("system:migration");
  });

  it("from then on, rules look again only at what changes, as before", async () => {
    // The rule-set one whose description changes in the backend: the rules look again, and
    // (now) none match, so Plaid's category it is.
    await db.query(
      "UPDATE txn_import SET description = 'CAFE 9', rules_input_at = now(), input_xid = pg_current_xact_id() WHERE external_id = 'rule'",
    );
    await materialize(db);
    const after = await db.query("SELECT merchant, merchant_provenance, category_id, category_provenance FROM txn WHERE external_id = 'rule'");
    expect(after.rows[0]).toEqual({ merchant: "Blue Bottle", merchant_provenance: "backend", category_id: "food-and-drink.restaurant", category_provenance: "plaid" });
    // The picked one does not move.
    const manual = await db.query("SELECT category_id, category_provenance FROM txn WHERE external_id = 'manual'");
    expect(manual.rows[0]).toEqual({ category_id: "food-and-drink.restaurant", category_provenance: "manual" });
  });
});
