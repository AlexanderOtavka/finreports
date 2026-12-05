import { describe, expect, it } from "vitest";
import { findReport } from "../src/reports/index.js";
import { inScope, projection, runReport, selection, toReportTxn } from "../src/reports/run.js";
import type { ReportTxn } from "../src/reports/types.js";
import type { CategoryDto, TxnDto } from "../src/shared/api.js";
import { CategoryTree } from "../src/web/categories.js";
import { parseQuery, TxnSearch } from "../src/web/search.js";

// A filter narrows the reports' input: the chart, the list and the projection are all of what
// it matched (App.tsx), and the drill path is named from everything.

const CATS: CategoryDto[] = [
  { id: "food", parentId: null, name: "Food and Drink", kind: "expense", sort: 0 },
  { id: "food.coffee", parentId: "food", name: "Coffee", kind: "expense", sort: 0 },
  { id: "food.groceries", parentId: "food", name: "Groceries", kind: "expense", sort: 1 },
  { id: "travel", parentId: null, name: "Travel", kind: "expense", sort: 1 },
] as CategoryDto[];
const tree = new CategoryTree(CATS);
const byId = new Map(CATS.map((c) => [c.id, c]));

let nextId = 1;
function txn(date: string, merchant: string, amount: number, categoryId: string): ReportTxn {
  const t = {
    id: nextId++,
    date,
    amount,
    currency: "USD",
    merchant,
    merchantKey: merchant.toLowerCase(),
    description: merchant.toUpperCase(),
    accountId: "jordan",
    accountName: "Jordan Visa",
    counterparty: null,
    type: "withdrawal",
    pending: false,
    plaidPrimary: null,
    plaidDetailed: null,
    website: null,
    location: null,
    notes: null,
    tags: [],
    categoryId,
    provenance: "plaid",
    gift: null,
  } as unknown as TxnDto;
  return toReportTxn(t, byId);
}

/** What App.tsx feeds the reports under a filter. */
function filter(all: ReportTxn[], query: string): ReportTxn[] {
  return new TxnSearch(all, tree).filter(parseQuery(query)) as ReportTxn[];
}

// Coffee twice a month and groceries weekly, from June; a flight in September.
const ALL: ReportTxn[] = [];
for (const month of ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]) {
  ALL.push(txn(`${month}-03`, "Blue Bottle Coffee", -6, "food.coffee"), txn(`${month}-17`, "Blue Bottle Coffee", -7, "food.coffee"));
  for (const day of ["05", "12", "19", "26"]) ALL.push(txn(`${month}-${day}`, "Trader Joe's", -80, "food.groceries"));
}
ALL.push(txn("2026-09-10", "Delta", -420, "travel"), txn("2026-09-24", "Trader Joe's", -55, "food.groceries"));

const categories = findReport("spending-by-category")!;
const monthly = findReport("monthly-trend")!;
const ctx = { from: "2026-09-01", to: "2026-11-20", path: [] as string[], accounts: null };

describe("a filter over the reports", () => {
  it("narrows the chart to what it matches, at every level", () => {
    const matched = filter(ALL, '"Blue Bottle Coffee"');
    const data = runReport(categories, inScope(categories, matched, ctx), [], inScope(categories, ALL, ctx));
    expect(data.rows).toEqual([{ key: "food", label: "Food and Drink", value: 39 }]);
    const sub = runReport(categories, inScope(categories, matched, ctx), ["food"], inScope(categories, ALL, ctx));
    expect(sub.rows.map((r) => r.label)).toEqual(["Coffee"]);
    expect(selection(categories, inScope(categories, matched, ctx), ["food"])).toHaveLength(6);
  });

  it("takes amounts and dates too, as the list's search did", () => {
    const matched = filter(ALL, "trader sep >60");
    const data = runReport(categories, inScope(categories, matched, ctx), ["food", "food.groceries"]);
    expect(data.rows).toEqual([{ key: "trader joe's", label: "Trader Joe's", value: 320 }]);
  });

  it("still names a level it leaves empty, from everything", () => {
    const matched = filter(ALL, "delta");
    const path = ["food", "food.coffee"];
    const data = runReport(categories, inScope(categories, matched, ctx), path, inScope(categories, ALL, ctx));
    expect(data.rows).toEqual([]);
    expect(data.breadcrumbs.map((b) => b.label)).toEqual(["All spending", "Food and Drink", "Coffee"]);
    // Without the unfiltered transactions to name it, the path would show its ids.
    expect(runReport(categories, inScope(categories, matched, ctx), path).breadcrumbs.map((b) => b.label)).toEqual(["All spending", "food", "food.coffee"]);
  });
});

describe("the projection under a filter", () => {
  const today = "2026-11-20";
  const range = { from: "2026-06-01", to: today, path: [] as string[], accounts: null };

  it("projects what the filter matches, when it is a habit", () => {
    const p = projection(monthly, filter(ALL, "blue bottle"), range, today, true)!;
    expect(p.spent).toBe(13);
    // Nothing more after the 20th in the months before.
    expect(p.remaining).toBe(0);
    // Unfiltered: the coffees and the three grocery runs by the 20th.
    expect(projection(monthly, ALL, range, today)!.spent).toBe(13 + 240);
  });

  it("leaves out a filter that matched only a month or two before", () => {
    const matched = filter(ALL, "delta");
    expect(matched).toHaveLength(1);
    expect(projection(monthly, matched, range, today, true)).toBeNull();
    // The same transactions, not called a filter, still project (as before).
    expect(projection(monthly, matched, range, today)).not.toBeNull();
  });
});
