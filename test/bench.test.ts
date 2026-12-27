import { describe, expect, it } from "vitest";
import { recategorize } from "../src/server/actions.js";
import { CategoryIndex, renameCategory } from "../src/server/categories.js";
import { deleteCategory } from "../src/server/category-delete.js";
import { appendDecision } from "../src/server/decisions.js";
import { commitAndProject, materialize, projectionStatus, rebuild, type MaterializeStats } from "../src/server/projection/materialize.js";
import { saveRule } from "../src/server/rules.js";
import { taxonomySeed } from "../src/shared/taxonomy.js";
import { descriptionKeyRule, giftRule, merchantKeyRule } from "../src/shared/rules.js";
import { freshDb } from "./helpers.js";

/**
 * The materializer at scale: `npm run bench` (BENCH=1; BENCH_TXNS sets the size, 100k by
 * default). Prints how long each kind of write takes to project, and how much it projects.
 * Skipped in the ordinary test run.
 */
const N = Number(process.env.BENCH_TXNS ?? 100_000);
const ME = "owner@example.com";

describe.skipIf(!process.env.BENCH)(`the projection over ${N} transactions`, async () => {
  const db = await freshDb();
  const leaves = taxonomySeed().filter((c) => c.parentId !== null && c.plaidDetailed);
  // 2000 merchants, each with a Plaid category; a tenth of the rows labelled in the backend.
  await db.query(
    `INSERT INTO txn_import (backend, external_id, date, amount, type, description, account_name, backend_merchant,
       source_merchant, plaid_primary, plaid_detailed, backend_category, backend_category_from_plaid, rules_input_at)
     SELECT 'sample', 'b' || g, date '2024-01-01' + (g % 900), -((g % 9000) / 100.0 + 1), 'withdrawal',
       'MERCHANT ' || (g % 2000) || ' #' || (g % 97), 'Card', 'Merchant ' || (g % 2000), 'Merchant ' || (g % 2000),
       l.primary_, l.detailed,
       CASE WHEN g % 10 = 0 THEN 'Groceries' ELSE initcap(replace(lower(l.primary_), '_', ' ')) END, g % 10 <> 0,
       now() - interval '1 day'
     FROM generate_series(1, $1) g
     JOIN (SELECT ordinality - 1 AS i, p AS primary_, d AS detailed FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS u(p, d)) l
       ON l.i = (g % 2000) % $4`,
    [N, leaves.map((l) => l.plaidPrimary), leaves.map((l) => l.plaidDetailed), leaves.length],
  );
  const categories = await CategoryIndex.load(db);
  // 60 rules: category rules for 50 merchants, 9 naming merchants, a gift rule; a few backfilled.
  await commitAndProject(db, async (c) => {
    for (let i = 0; i < 50; i += 1) {
      await saveRule(c, { definition: merchantKeyRule(`merchant ${i * 7}`, leaves[i % leaves.length]!.id), applyToPast: false, actor: ME, categories });
    }
    for (let i = 0; i < 9; i += 1) {
      await saveRule(c, { definition: descriptionKeyRule(`merchant ${1000 + i}`, { merchant: `Shop ${i}` }), applyToPast: false, actor: ME, categories });
    }
    await saveRule(c, { definition: giftRule({ from: "2024-12-01", to: "2024-12-24" }), applyToPast: false, actor: ME, categories });
  });
  // 5000 picks.
  await commitAndProject(db, async (c) => {
    const ids = (await c.query<{ id: number }>("SELECT id FROM txn_import ORDER BY id LIMIT 5000")).rows;
    for (const [i, r] of ids.entries()) {
      await appendDecision(c, { actor: ME, action: "recategorize", txnId: r.id, newCategoryId: leaves[i % leaves.length]!.id, newProvenance: "manual" });
    }
  });

  const results: Array<{ what: string; ms: number; projected: number; changed: number }> = [];
  /** Times a write and the projection run it ends with (its own, or the one it returns). */
  const time = async (what: string, fn: () => Promise<MaterializeStats | void>) => {
    const t = performance.now();
    const stats = await fn();
    const ms = Math.round(performance.now() - t);
    const s = projectionStatus();
    results.push({ what, ms, projected: stats?.projected ?? s.lastProjected ?? 0, changed: stats?.changed ?? s.lastChanged ?? 0 });
  };

  it("projects, rebuilds and keeps up with every kind of write", { timeout: 600_000 }, async () => {
    await time("full rebuild", () => rebuild(db));
    await time("nothing new", () => materialize(db));
    const [one] = (await db.query<{ id: number }>("SELECT id FROM txn_import ORDER BY id DESC LIMIT 1")).rows;
    await time("a pick (end to end)", async () => {
      await recategorize(db, one!.id, { categoryId: "food-and-drink.coffee" }, ME);
    });
    await time("a sync updating 1,000 imports", async () => {
      await db.query(
        `UPDATE txn_import SET amount = amount - 1, rules_input_at = now(), input_xid = pg_current_xact_id()
         WHERE id IN (SELECT id FROM txn_import ORDER BY id DESC LIMIT 1000)`,
      );
      return materialize(db);
    });
    await time("a sync inserting 1,000 imports", async () => {
      await db.query(
        `INSERT INTO txn_import (backend, external_id, date, amount, type, description, backend_merchant, source_merchant)
         SELECT 'sample', 'new' || g, date '2026-01-01', -5, 'withdrawal', 'MERCHANT ' || g, 'Merchant ' || g, 'Merchant ' || g
         FROM generate_series(1, 1000) g`,
      );
      return materialize(db);
    });
    await time("a rule saved, not backfilled", async () => {
      await commitAndProject(db, (c) => saveRule(c, { definition: merchantKeyRule("merchant 3", "travel.flights"), applyToPast: false, actor: ME, categories }));
    });
    await time("a rule saved, backfilled", async () => {
      await commitAndProject(db, (c) => saveRule(c, { definition: merchantKeyRule("merchant 5", "travel.lodging"), applyToPast: true, actor: ME, categories }));
    });
    const [big] = (
      await db.query<{ category_id: string; n: number }>(
        "SELECT category_id, count(*)::int AS n FROM txn_derived WHERE category_id IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 1",
      )
    ).rows;
    await time(`a rename (of a category with ${big!.n} transactions)`, async () => {
      await commitAndProject(db, (c) => renameCategory(c, big!.category_id, "Renamed", ME));
    });
    await time(`a delete into another (${big!.n} transactions)`, async () => {
      await deleteCategory(db, big!.category_id, "food-and-drink.coffee", { actor: ME });
    });
    const incremental = await db.query("SELECT * FROM txn_derived ORDER BY txn_id");
    await time("full rebuild, again", () => rebuild(db));
    expect((await db.query("SELECT * FROM txn_derived ORDER BY txn_id")).rows.map(({ projected_at: _, category_set_at: __, ...r }) => r)).toEqual(
      incremental.rows.map(({ projected_at: _, category_set_at: __, ...r }) => r),
    );

    console.log(
      [`\nProjection over ${N.toLocaleString("en")} transactions:\n`, "| Write | ms | Projected | Changed |", "| --- | ---: | ---: | ---: |"]
        .concat(results.map((r) => `| ${r.what} | ${r.ms} | ${r.projected} | ${r.changed} |`))
        .join("\n"),
    );
  });
});
