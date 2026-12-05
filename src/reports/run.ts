/**
 * Runs reports over transactions held in memory: the web app runs them on every change of the
 * report, range, accounts or drill path, from the same list of every transaction, so the chart
 * and the list under it always describe the same selection.
 */
import type { Breadcrumb, CategoryDto, MonthProjection, ReportData, ReportRow, TxnDto } from "../shared/api.js";
import { PROJECTION_MONTHS, projectMonth } from "./projection.js";
import type { ReportContext, ReportDefinition, ReportTxn } from "./types.js";

/** `txn` with its category's place in the tree and its spending. */
export function toReportTxn(txn: TxnDto, categories: ReadonlyMap<string, CategoryDto>): ReportTxn {
  const c = txn.categoryId ? categories.get(txn.categoryId) : undefined;
  const top = c ? (c.parentId ? categories.get(c.parentId) : c) : undefined;
  const kind = c?.kind ?? "expense";
  return {
    ...txn,
    topId: top?.id ?? "uncategorized",
    topName: top?.name ?? "Uncategorized",
    leafId: c?.id ?? "uncategorized",
    leafName: !c ? "Uncategorized" : c.parentId ? c.name : `${c.name} (unspecified)`,
    kind,
    spend: txn.type === "transfer" || kind !== "expense" ? 0 : -txn.amount,
  };
}

/** The transactions the report counts in the range and accounts, before any drilling. */
export function inScope(report: ReportDefinition, txns: ReportTxn[], ctx: ReportContext): ReportTxn[] {
  const accounts = ctx.accounts ? new Set(ctx.accounts) : null;
  return txns.filter(
    (t) => t.date >= ctx.from && t.date <= ctx.to && (!accounts || (t.accountId !== null && accounts.has(t.accountId))) && report.baseFilter(t),
  );
}

/** Clamps the drill path to the report's depth. */
export function normalizePath(report: ReportDefinition, path: string[]): string[] {
  return path.slice(0, report.levels.length);
}

/** `txns` under the first `depth` keys of `path`. */
function under(report: ReportDefinition, txns: ReportTxn[], path: string[], depth: number): ReportTxn[] {
  let out = txns;
  for (let i = 0; i < depth; i += 1) {
    const level = report.levels[i]!;
    out = out.filter((t) => level.key(t) === path[i]);
  }
  return out;
}

/**
 * The chart data for the drill path, over `scoped` (from `inScope`). With a key tapped at every
 * level, the last level stays on screen with that key selected. The breadcrumbs are named from
 * `labelScope`: under a filter, the unfiltered transactions, so a level the filter leaves empty
 * is still "Restaurants", not its id.
 */
export function runReport(report: ReportDefinition, scoped: ReportTxn[], drillPath: string[], labelScope: ReportTxn[] = scoped): ReportData {
  const path = normalizePath(report, drillPath);
  const level = Math.min(path.length, report.levels.length - 1);
  const rows = report.levels[level]!.rows(under(report, scoped, path, level));
  const breadcrumbs: Breadcrumb[] = [{ key: null, label: report.rootLabel }];
  for (let i = 0; i < path.length; i += 1) {
    const labelRows = i === level && labelScope === scoped ? rows : report.levels[i]!.rows(under(report, labelScope, path, i));
    breadcrumbs.push({ key: path[i]!, label: labelRows.find((r) => r.key === path[i])?.label ?? path[i]! });
  }
  return {
    reportId: report.id,
    level,
    levels: report.levels.length,
    canDrill: level < report.levels.length - 1,
    breadcrumbs,
    rows,
    total: Math.round(rows.reduce((sum, r) => sum + r.value, 0) * 100) / 100,
  };
}

/** Under a filter, the projection needs matches in at least this many of the months before. */
export const FILTERED_PROJECTION_MONTHS = 3;

/**
 * Where the month of `today` is headed (`projection.ts`), for a report that projects it and a
 * range that runs from at least the 1st through today: over every transaction in `all` the
 * chart would count at the drill path, from the months before the range too. Null otherwise.
 *
 * `filtered`: `all` is only what a filter matched. Its history then has to show the matches as
 * a habit (spending in at least 3 of the months before), or there is no projection: `blue
 * bottle` projects, `trader sep` (one month a year) does not.
 */
export function projection(report: ReportDefinition, all: ReportTxn[], ctx: ReportContext, today: string, filtered = false): MonthProjection | null {
  const monthStart = `${today.slice(0, 8)}01`;
  if (!report.projectsMonth || ctx.from > monthStart || ctx.to < today) return null;
  const [y, m] = today.split("-").map(Number) as [number, number];
  const from = new Date(Date.UTC(y, m - 1 - PROJECTION_MONTHS, 1)).toISOString().slice(0, 10);
  const counted = inScope(report, all, { ...ctx, from: "0000-01-01", to: today });
  if (!counted.length) return null;
  const path = normalizePath(report, ctx.path);
  const level = Math.min(path.length, report.levels.length - 1);
  const scoped = under(report, counted.filter((t) => t.date >= from), path, level);
  // Where the data starts: a month before that has nothing to go on. That is where the last of
  // the accounts in use (with spending in those months) starts, so a month before the checking
  // account was connected, which has the cards but not the rent, does not count; unless that
  // leaves fewer than 3 months (a new card), and then wherever any data starts.
  const first = new Map<string | null, string>();
  for (const t of counted) if (t.date < (first.get(t.accountId) ?? "9999")) first.set(t.accountId, t.date);
  const inUse = new Set(counted.filter((t) => t.date >= from).map((t) => t.accountId));
  const allStart = [...first.values()].reduce((a, b) => (a < b ? a : b));
  const lastStart = [...inUse].map((a) => first.get(a)!).reduce((a, b) => (a > b ? a : b), allStart);
  const withAll = projectMonth(scoped, today, lastStart);
  const out = withAll && withAll.history.length >= 3 ? withAll : projectMonth(scoped, today, allStart);
  if (filtered && out && out.history.filter((h) => h.total > 0).length < FILTERED_PROJECTION_MONTHS) return null;
  return out;
}

/** The transactions behind the drill path, over `scoped` (from `inScope`), newest first. */
export function selection(report: ReportDefinition, scoped: ReportTxn[], drillPath: string[]): ReportTxn[] {
  const path = normalizePath(report, drillPath);
  return under(report, scoped, path, path.length).sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
}

/**
 * One row per key: the spending summed, the label the most common one among its transactions.
 * Rows that spent nothing or less (all refunds) are left out; the biggest come first.
 */
export function sumRows(txns: ReportTxn[], key: (t: ReportTxn) => string, label: (t: ReportTxn) => string): ReportRow[] {
  const groups = new Map<string, { value: number; labels: Map<string, number> }>();
  for (const t of txns) {
    const k = key(t);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { value: 0, labels: new Map() }));
    g.value += t.spend;
    const l = label(t);
    g.labels.set(l, (g.labels.get(l) ?? 0) + 1);
  }
  const rows: ReportRow[] = [];
  for (const [k, g] of groups) {
    const value = Math.round(g.value * 100) / 100;
    if (value <= 0) continue;
    // The most common label; ties go to the first in alphabetical order.
    const [best] = [...g.labels].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    rows.push({ key: k, label: best![0], value });
  }
  return rows.sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
}
