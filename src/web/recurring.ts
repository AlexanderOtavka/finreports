/**
 * Recurring charges: subscriptions, rent, bills, memberships. Detection looks at each
 * merchant's money out (by merchant key, as rules see merchants) and asks whether the charges
 * come at a steady cadence; a recurring rule marks a merchant's charges, past and future, as
 * recurring, and the reports show what the marked ones cost on average over the range.
 *
 * PROTOTYPE: the rules live in this browser (localStorage), not on the server. The real thing
 * would be a schema 2 rule, `{"then": {"recurring": {"cadence": "monthly"}}}`, applied by the
 * sync like a gift rule, with `txn.recurring` + `recurringSource`.
 */
import { useCallback, useEffect, useState } from "react";
import type { TxnDto } from "../shared/api.js";

export type Cadence = "weekly" | "biweekly" | "monthly" | "bimonthly" | "quarterly" | "yearly";

/** `months`: a cadence of whole months comes back on the same day of the month, not every `days`. */
export const CADENCES: Record<Cadence, { label: string; days: number; months?: number; slack: number; perMonth: number }> = {
  weekly: { label: "Weekly", days: 7, slack: 2, perMonth: 52 / 12 },
  biweekly: { label: "Every 2 weeks", days: 14, slack: 3, perMonth: 26 / 12 },
  monthly: { label: "Monthly", days: 30.44, months: 1, slack: 5, perMonth: 1 },
  bimonthly: { label: "Every 2 months", days: 60.88, months: 2, slack: 8, perMonth: 1 / 2 },
  quarterly: { label: "Quarterly", days: 91.3, months: 3, slack: 10, perMonth: 1 / 3 },
  yearly: { label: "Yearly", days: 365.25, months: 12, slack: 15, perMonth: 1 / 12 },
};

export interface RecurringSeries {
  /** The merchant key. */
  key: string;
  label: string;
  cadence: Cadence;
  /** Charges, oldest first. */
  txns: TxnDto[];
  /** The charges as payments (a split payment is one), oldest first. */
  payments: Payment[];
  /** The usual payment (the median), as a positive number. */
  typical: number;
  /** Whether the amount moves around (a utility bill) rather than staying put (a subscription). */
  varies: boolean;
  /** What it costs a month at its cadence. */
  perMonth: number;
  first: string;
  last: string;
  /** When the next one is due. */
  next: string;
  /** No charge for well over a cycle: cancelled, or moved. */
  lapsed: boolean;
  /** 0–1: how steady the dates and amounts are. */
  confidence: number;
}

const DAY = 86_400_000;
export const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + Math.round(n) * DAY).toISOString().slice(0, 10);
/** `n` months after `iso`, on the same day, or the month's last day if it is shorter (Jan 31 → Feb 28). */
const addMonths = (iso: string, n: number) => {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};
/** The `n`th charge due after one on `last`, at `cadence`. */
export const dueAfter = (last: string, cadence: Cadence, n = 1) => {
  const c = CADENCES[cadence];
  return c.months ? addMonths(last, c.months * n) : addDays(last, c.days * n);
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/**
 * One payment of a bill: its charges, a few days apart at most. Rent is sometimes paid in two,
 * the rent on the 1st and the utilities balance a few days later; that is one month's rent,
 * not two charges of half of it. `date` is its first charge's, `amount` all of them, positive.
 */
export interface Payment {
  date: string;
  amount: number;
  txns: TxnDto[];
}

/**
 * How many days after a payment's first charge a charge is still part of it: the cadence's
 * slack for a bill of a month or more (5 days for a monthly one). Any longer, and a habit's two
 * visits in a week (the movies) would pass for one monthly bill. Weekly and every other week,
 * only the same day: those are visits.
 */
const splitWithin = (cadence: Cadence) => (CADENCES[cadence].months ? CADENCES[cadence].slack : 0);

const byDate = (a: TxnDto, b: TxnDto) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id);

/** One merchant's charges as payments at `cadence`, oldest first. */
export function paymentsOf(charges: readonly TxnDto[], cadence: Cadence): Payment[] {
  const within = splitWithin(cadence);
  const out: Payment[] = [];
  for (const t of [...charges].sort(byDate)) {
    const p = out.at(-1);
    if (p && days(p.date, t.date) <= within) {
      p.amount = Math.round((p.amount - t.amount) * 100) / 100;
      p.txns.push(t);
    } else out.push({ date: t.date, amount: -t.amount, txns: [t] });
  }
  return out;
}

/** A charge that counts: money out to a merchant, not a transfer, not a gift (which would give it away). */
export const isCharge = (t: TxnDto) => t.type === "withdrawal" && t.amount < 0 && !t.gift && !t.pending;

/** How sure a detection has to be to be suggested. */
export const SUGGEST_AT = 0.6;

/** One series per merchant key whose charges look recurring, the surest first. */
export function detectRecurring(txns: readonly TxnDto[], today: string): RecurringSeries[] {
  const byKey = new Map<string, TxnDto[]>();
  for (const t of txns) if (isCharge(t)) (byKey.get(t.merchantKey) ?? byKey.set(t.merchantKey, []).get(t.merchantKey)!).push(t);
  const out: RecurringSeries[] = [];
  for (const [key, all] of byKey) {
    const s = seriesOf(key, all, today);
    if (s) out.push(s);
  }
  return out.sort((a, b) => Number(a.lapsed) - Number(b.lapsed) || b.confidence - a.confidence || b.perMonth - a.perMonth);
}

/** `all` (one merchant's charges) as a series, or null if they don't look recurring. */
export function seriesOf(key: string, all: TxnDto[], today: string, force?: Cadence): RecurringSeries | null {
  const sorted = [...all].sort(byDate);
  // The cadence, from the days with a charge (two on the same day are one visit). A payment
  // split in two now and then makes a short gap and a long one, which leave the median be.
  let cadence = force;
  if (!cadence) {
    const visits = paymentsOf(sorted, "weekly");
    if (visits.length < 3) return null;
    const typicalGap = median(visits.slice(1).map((p, i) => days(visits[i]!.date, p.date)));
    cadence = (Object.keys(CADENCES) as Cadence[]).find((c) => Math.abs(typicalGap - CADENCES[c].days) <= CADENCES[c].slack);
    if (!cadence) return null;
  }
  // Then the dates and amounts are the payments', a split one counted once, in full.
  const charges = paymentsOf(sorted, cadence);
  if (charges.length < (force ? 1 : 3)) return null;
  const gaps = charges.slice(1).map((p, i) => days(charges[i]!.date, p.date));
  const { days: period, slack } = CADENCES[cadence];
  // Steady dates: most gaps are about one cycle (a skipped month is two cycles, and still steady).
  const onCycle = (g: number) => {
    const cycles = Math.max(1, Math.round(g / period));
    return cycles <= 2 && Math.abs(g - cycles * period) <= slack * cycles;
  };
  // A charge that came late (or early) makes one gap long and the next short, but the two
  // still add up to two cycles: the bill is on schedule, the one charge was not. Not by much (a
  // week or so for a monthly bill), and one such charge in six at most: a habit's visits come
  // long-short-long too.
  let steady = 0;
  let late = Math.max(1, Math.floor(charges.length / 6));
  for (let i = 0; i < gaps.length; i += 1) {
    const [g, h] = [gaps[i]!, gaps[i + 1]];
    if (onCycle(g)) steady += 1;
    else if (late > 0 && h !== undefined && !onCycle(h) && Math.abs(g - period) <= slack * 2 && Math.abs(h - period) <= slack * 2 && Math.abs(g + h - 2 * period) <= slack * 2) {
      steady += 2;
      late -= 1;
      i += 1;
    }
  }
  const dateScore = gaps.length ? steady / gaps.length : 0;
  // A weekly "subscription" to the corner deli is a habit, not a bill: weekly needs more proof.
  const minCount = cadence === "weekly" ? 8 : cadence === "biweekly" ? 5 : 3;
  if (!force && (dateScore < 0.8 || charges.length < minCount)) return null;

  const amounts = charges.map((p) => p.amount);
  const typical = median(amounts);
  const deviations = amounts.map((a) => Math.abs(a - typical) / typical).sort((a, b) => a - b);
  const varies = deviations.at(-1)! > 0.02;
  // A bill that moves around is still a bill, but a habit's amounts are all over the place.
  // Once a month or less, a moving amount is a bill (power, water); weekly, it is a habit.
  const billLike = period >= 28;
  // How far the amounts stray. A bill's one odd charge in six or more (a late fee, a short
  // month) says little about it; a weekly habit gets no such allowance.
  const spread = deviations.at(billLike && deviations.length >= 6 ? -2 : -1)!;
  // Within 15% either way is a steady bill whose amount moves a little (hours, usage, lessons).
  const amountScore = spread <= 0.02 ? 1 : spread <= 0.15 ? 0.95 : spread <= 0.35 ? 0.8 : spread <= 0.6 ? (billLike ? 0.75 : 0.55) : 0.25;
  if (!force && amountScore < 0.5) return null;
  const countScore = Math.min(1, 0.6 + charges.length * 0.06);
  const last = charges.at(-1)!.date;
  const lapsed = days(last, today) > period + slack * 2 + Math.min(period * 0.5, 20);

  const counts = new Map<string, number>();
  for (const t of sorted) counts.set(t.merchant, (counts.get(t.merchant) ?? 0) + 1);
  const label = [...counts].sort((a, b) => b[1] - a[1])[0]![0];
  return {
    key,
    label,
    cadence,
    txns: sorted,
    payments: charges,
    typical: Math.round(typical * 100) / 100,
    varies,
    perMonth: Math.round(typical * CADENCES[cadence].perMonth * 100) / 100,
    first: charges[0]!.date,
    last,
    next: dueAfter(last, cadence),
    lapsed,
    confidence: Math.round(dateScore * amountScore * countScore * 100) / 100,
  };
}

/** The cadence that `charges`' dates fit best: their usual gap, rounded to a cadence. Monthly with too few to tell. */
export function guessCadence(charges: readonly TxnDto[]): Cadence {
  const dates = [...new Set(charges.map((t) => t.date))].sort();
  if (dates.length < 2) return "monthly";
  const gap = median(dates.slice(1).map((d, i) => days(dates[i]!, d)));
  const fit = (c: Cadence) => Math.abs(Math.log(gap / CADENCES[c].days));
  return (Object.keys(CADENCES) as Cadence[]).reduce((best, c) => (fit(c) < fit(best) ? c : best));
}

// --- Rules (prototype: kept in this browser) -----------------------------------------------

export interface RecurringRule {
  id: string;
  /** Matches transactions with this merchant key. */
  merchantKey: string;
  /** Other merchant keys the same bill has come under since: the merchant was renamed. */
  aliases?: string[];
  label: string;
  cadence: Cadence;
  createdAt: string;
  /** The day of its last charge: the bill ended. Charges after it are not recurring. */
  endedOn?: string | null;
  /**
   * Marks only charges within `AMOUNT_BAND` of this: a merchant that bills a membership and
   * also sells one-offs. Null marks any amount.
   */
  amount?: number | null;
  /** Marked by hand, not from a suggestion. */
  manual?: boolean;
}

/** What a rule's settings can change, in its sheet. */
export interface RecurringSettings {
  cadence: Cadence;
  endedOn: string | null;
  amount: number | null;
}

/** How far a charge may stray from a rule's amount and still be the bill. */
export const AMOUNT_BAND = 0.25;

export const ruleKeys = (rule: Pick<RecurringRule, "merchantKey" | "aliases">) => [rule.merchantKey, ...(rule.aliases ?? [])];

/** Every merchant key a rule matches, to the rule. */
export const ruleIndex = (rules: readonly RecurringRule[]): Map<string, RecurringRule> => new Map(rules.flatMap((r) => ruleKeys(r).map((k) => [k, r] as const)));

/** Whether a rule (or its settings in the sheet) marks `t`, a charge from one of its merchants. */
export const markedBy = (rule: Pick<RecurringRule, "endedOn" | "amount">, t: TxnDto) =>
  t.type === "withdrawal" &&
  t.amount < 0 &&
  !t.gift &&
  (!rule.endedOn || t.date <= rule.endedOn) &&
  (!rule.amount || Math.abs(-t.amount - rule.amount) <= rule.amount * AMOUNT_BAND);

/** Whether `t` is a charge a recurring rule marks. */
/** Pending ones count: the report's totals count them too, and the posted one replaces it. */
export const marks = (rules: ReadonlyMap<string, RecurringRule>, t: TxnDto) => {
  const rule = rules.get(t.merchantKey);
  return rule !== undefined && markedBy(rule, t);
};

/** `txns`' posted charges from the rule's merchants: all of them, whatever the rule's end and amount. */
export const chargesOf = (rule: Pick<RecurringRule, "merchantKey" | "aliases">, txns: readonly TxnDto[]) => {
  const keys = new Set(ruleKeys(rule));
  return txns.filter((t) => keys.has(t.merchantKey) && t.type === "withdrawal" && t.amount < 0 && !t.pending && !t.gift);
};

/** The charges a rule marks (with `settings` in place of its own, for the sheet), as a series at its cadence. */
export function seriesForRule(rule: RecurringRule, charges: readonly TxnDto[], today: string, settings?: RecurringSettings): RecurringSeries | null {
  const s = settings ?? { cadence: rule.cadence, endedOn: rule.endedOn ?? null, amount: rule.amount ?? null };
  const series = seriesOf(rule.merchantKey, charges.filter((t) => markedBy(s, t)), today, s.cadence);
  return series && { ...series, label: rule.label };
}

const STORE = "finreports:recurring-rules";
const CHECKS = "finreports:recurring-checks";

function load<T>(key: string, fallback: T, ok: (v: unknown) => boolean): T {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : fallback;
    return ok(parsed) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}
function keep(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private window: it lasts as long as the page.
  }
}

/** The recurring rules, and setters that keep them in this browser. */
export function useRecurringRules() {
  const [rules, setRules] = useState<RecurringRule[]>(() => load(STORE, [], Array.isArray));
  useEffect(() => keep(STORE, rules), [rules]);
  /** Makes a rule for the merchant, or changes the one that matches it already. */
  const save = useCallback((rule: Omit<RecurringRule, "id" | "createdAt">) => {
    setRules((rs) => {
      const existing = rs.find((r) => ruleKeys(r).includes(rule.merchantKey));
      if (existing) return rs.map((r) => (r === existing ? { ...r, ...rule, merchantKey: r.merchantKey, aliases: r.aliases } : r));
      return [{ ...rule, id: `rec-${Date.now().toString(36)}`, createdAt: new Date().toISOString() }, ...rs];
    });
  }, []);
  const update = useCallback((id: string, patch: Partial<Omit<RecurringRule, "id">>) => setRules((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r))), []);
  const remove = useCallback((id: string) => setRules((rs) => rs.filter((r) => r.id !== id)), []);
  /** Stops marking the merchant: the rule made for it (as an alias, it stays). */
  const removeKey = useCallback((merchantKey: string) => setRules((rs) => rs.filter((r) => r.merchantKey !== merchantKey)), []);
  return { rules, save, update, remove, removeKey };
}

// --- Check-ins: the few questions that keep the rules true ----------------------------------

/**
 * A question about a recurring charge, answered with a tap:
 *
 * - overdue: a marked bill with no charge for well over a cycle. Ended, or still going?
 * - renamed: an overdue bill, and a new merchant that started charging the same amount just as
 *   it stopped. The same bill under a new name?
 * - restarted: a bill marked ended has charged again. Started again?
 * - maybe: a merchant charging about once a cycle, too unevenly for the detector. Recurring?
 */
export type CheckIn =
  | { kind: "overdue"; id: string; rule: RecurringRule; series: RecurringSeries }
  | { kind: "renamed"; id: string; rule: RecurringRule; series: RecurringSeries; to: RecurringSeries }
  | { kind: "restarted"; id: string; rule: RecurringRule; charge: TxnDto }
  | { kind: "maybe"; id: string; series: RecurringSeries };

/** Answers to check-ins: the id, to the day it may ask again ("9999-12-31": never). */
export type CheckAnswers = Readonly<Record<string, string>>;
export const NEVER = "9999-12-31";

/** The check-ins answered in this browser, and setters that keep them. */
export function useCheckAnswers() {
  const [answers, setAnswers] = useState<Record<string, string>>(() => load(CHECKS, {}, (v) => typeof v === "object" && v !== null && !Array.isArray(v)));
  useEffect(() => keep(CHECKS, answers), [answers]);
  const answer = useCallback((id: string, until = NEVER) => setAnswers((a) => ({ ...a, [id]: until })), []);
  const unanswer = useCallback((id: string) => setAnswers(({ [id]: _, ...rest }) => rest), []);
  return { answers, answer, unanswer };
}

/** "Still going": ask again once another charge is overdue, a cycle from now. */
export const snoozeUntil = (cadence: Cadence, today: string) => addDays(today, Math.ceil(CADENCES[cadence].days));

/** The most "maybe"s to ask about at once: the rest wait for those to be answered. */
const MAYBES = 3;

/**
 * A merchant whose charges come about once a month (or two, or three), every time, but too
 * unevenly to be suggested: a dog walker, a cleaner who comes when asked. Six charges at
 * least, averaging within a quarter of a cycle apart, none closer than a third of one or
 * further than two, gaps that don't stray far from their mean (a habit's come in clumps and
 * droughts), and amounts within about half of the usual. A shop visited about monthly can
 * pass too: a "No" keeps it from asking again.
 */
function maybeSeries(key: string, charges: TxnDto[], today: string): RecurringSeries | null {
  const dates = [...new Set(charges.map((t) => t.date))].sort();
  if (dates.length < 6) return null;
  const cadence = guessCadence(charges);
  const period = CADENCES[cadence].days;
  if (period < 28 || period > 100) return null;
  const gaps = dates.slice(1).map((d, i) => days(dates[i]!, d));
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  if (Math.abs(Math.log(mean / period)) > Math.log(1.25)) return null;
  const sd = Math.sqrt(gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length);
  if (sd / mean > 0.4 || Math.max(...gaps) > period * 2.2 || Math.min(...gaps) < period * 0.3) return null;
  const s = seriesOf(key, charges, today, cadence);
  if (!s || s.lapsed) return null;
  const deviations = s.payments.map((p) => Math.abs(p.amount - s.typical) / s.typical).sort((a, b) => a - b);
  if (deviations.at(-2)! > 0.6) return null;
  return s;
}

/** Two charges at least, about a cycle apart: a bill, not a one-off at the same price. */
function steady(charges: readonly TxnDto[], cadence: Cadence): boolean {
  const dates = [...new Set(charges.map((t) => t.date))].sort();
  if (dates.length < 2) return false;
  const gap = median(dates.slice(1).map((d, i) => days(dates[i]!, d)));
  return Math.abs(Math.log(gap / CADENCES[cadence].days)) <= Math.log(1.35);
}

/**
 * The questions worth asking now, the most pressing first. `exclude`: merchant keys already
 * suggested (they need no question). A question answered waits until its `answers` date.
 */
export function checkIns(txns: readonly TxnDto[], rules: readonly RecurringRule[], today: string, answers: CheckAnswers, exclude: ReadonlySet<string> = new Set()): CheckIn[] {
  const open = (id: string) => !answers[id] || answers[id]! <= today;
  const byKey = new Map<string, TxnDto[]>();
  for (const t of txns) if (isCharge(t)) (byKey.get(t.merchantKey) ?? byKey.set(t.merchantKey, []).get(t.merchantKey)!).push(t);
  const index = ruleIndex(rules);
  const out: CheckIn[] = [];
  const later: CheckIn[] = [];

  for (const rule of rules) {
    const all = ruleKeys(rule).flatMap((k) => byKey.get(k) ?? []);
    if (rule.endedOn) {
      const after = all.filter((t) => t.date > rule.endedOn! && markedBy({ amount: rule.amount }, t)).sort((a, b) => (a.date < b.date ? -1 : 1))[0];
      const id = `restarted:${rule.id}@${after?.date}`;
      if (after && open(id)) later.push({ kind: "restarted", id, rule, charge: after });
      continue;
    }
    const series = seriesForRule(rule, all, today);
    if (!series?.lapsed) continue;
    // A new merchant that started just as this one stopped, at its usual amount (within 10%).
    const until = dueAfter(series.last, rule.cadence, 3);
    const renamed = [...byKey]
      .filter(([k, cs]) => !index.has(k) && open(`renamed:${rule.id}>${k}`) && cs.every((t) => t.date > series.last) && cs.some((t) => t.date <= until) && steady(cs, rule.cadence))
      .map(([k, cs]) => seriesOf(k, cs, today, rule.cadence)!)
      .filter((to) => Math.abs(to.typical - series.typical) <= series.typical * 0.1)
      .sort((a, b) => (a.first < b.first ? -1 : 1))[0];
    if (renamed) out.push({ kind: "renamed", id: `renamed:${rule.id}>${renamed.key}`, rule, series, to: renamed });
    else if (open(`overdue:${rule.id}@${series.last}`)) out.push({ kind: "overdue", id: `overdue:${rule.id}@${series.last}`, rule, series });
  }

  const maybes: CheckIn[] = [];
  for (const [key, charges] of byKey) {
    if (index.has(key) || exclude.has(key) || !open(`maybe:${key}`)) continue;
    const s = maybeSeries(key, charges, today);
    if (s) maybes.push({ kind: "maybe", id: `maybe:${key}`, series: s });
  }
  maybes.sort((a, b) => (b as { series: RecurringSeries }).series.perMonth - (a as { series: RecurringSeries }).series.perMonth);
  return [...out.sort((a, b) => (b as { series: RecurringSeries }).series.perMonth - (a as { series: RecurringSeries }).series.perMonth), ...later, ...maybes.slice(0, MAYBES)];
}

/**
 * What the marked charges still due this month (the one `today` is in) should come to: for each
 * rule, its next charges at its cadence from the last one in `history` (the report's selection,
 * not limited to its range: a rule's charges outside the drill path or accounts don't count),
 * each at its usual payment (a split one in full). A charge due earlier this month that has not come yet is late, not
 * skipped: it counts. A rule that has lapsed, or ended, expects nothing. Pending charges have landed.
 */
export function stillDueThisMonth(history: readonly TxnDto[], rules: ReadonlyMap<string, RecurringRule>, today: string): number {
  const monthStart = `${today.slice(0, 8)}01`;
  const [y, m] = today.split("-").map(Number) as [number, number];
  const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const byRule = new Map<RecurringRule, TxnDto[]>();
  for (const t of history) {
    if (!marks(rules, t) || t.date > today) continue;
    const rule = rules.get(t.merchantKey)!;
    (byRule.get(rule) ?? byRule.set(rule, []).get(rule)!).push(t);
  }
  let total = 0;
  for (const [rule, charges] of byRule) {
    if (rule.endedOn) continue;
    const s = seriesOf(rule.merchantKey, charges, today, rule.cadence);
    if (!s || s.lapsed) continue;
    for (let n = 1, due = s.next; due <= monthEnd; due = dueAfter(s.last, s.cadence, ++n)) if (due >= monthStart) total += s.typical;
  }
  return Math.round(total * 100) / 100;
}
// --- What the reports show -----------------------------------------------------------------

export interface RecurringSpend {
  rule: RecurringRule;
  label: string;
  total: number;
  /** Payments in the range: a payment split in two is one. */
  count: number;
  /** Per payment, over the range. */
  perCharge: number;
  /**
   * What it costs a month: the payment, at its cadence, times the share of the range's charges
   * that came (a subscription cancelled half way through costs half). Not the total over the
   * range's months: a range clips months, so it can hold 12 monthly charges in 11 months.
   */
  perMonth: number;
}

/**
 * What each marked merchant cost over the range, from `txns` (the report's selection: the
 * range, accounts and drill path), the most a month first.
 *
 * A range shorter than a charge's cycle can fall between two of its charges (the last 30 days
 * of a 31-day month miss the rent paid on the 1st). Such a charge, still going, keeps its place
 * at its usual cost a month, with no charges in the range: `history` (the selection without its
 * start date) says which.
 */
export function recurringSpend(
  txns: readonly TxnDto[],
  history: readonly TxnDto[],
  rules: ReadonlyMap<string, RecurringRule>,
  from: string,
  to: string,
): RecurringSpend[] {
  const span = days(from, to) + 1;
  const inRange = new Map<RecurringRule, TxnDto[]>();
  for (const t of txns) {
    if (!marks(rules, t)) continue;
    const rule = rules.get(t.merchantKey)!;
    (inRange.get(rule) ?? inRange.set(rule, []).get(rule)!).push(t);
  }
  const by = new Map<RecurringRule, { count: number; total: number; paid: number; usual?: number }>();
  for (const [rule, charges] of inRange) {
    // A payment begun before the range (the rent on the 31st, the utilities on the 3rd) is not
    // one of the range's: its rest would pass for a whole, small payment.
    const lookback = addDays(from, -splitWithin(rule.cadence));
    const earlier = history.filter((t) => t.date < from && t.date >= lookback && marks(rules, t) && rules.get(t.merchantKey) === rule);
    const payments = paymentsOf([...earlier, ...charges], rule.cadence).filter((p) => p.date >= from);
    if (payments.length === 0) continue; // only the rest of one: as if none came, below
    by.set(rule, {
      count: payments.length,
      total: charges.reduce((s, t) => s - t.amount, 0),
      paid: payments.reduce((s, p) => s + p.amount, 0),
    });
  }
  const before = new Map<RecurringRule, TxnDto[]>();
  for (const t of history) {
    // All of it, up to the range's end: the rest of a payment begun before the range is part of it.
    if (!marks(rules, t) || t.date > to) continue;
    const rule = rules.get(t.merchantKey)!;
    if (by.has(rule)) continue;
    (before.get(rule) ?? before.set(rule, []).get(rule)!).push(t);
  }
  for (const [rule, charges] of before) {
    if (rule.endedOn) continue;
    const s = seriesOf(rule.merchantKey, charges, to, rule.cadence);
    if (s && !s.lapsed && s.next > to) by.set(rule, { count: 0, total: (inRange.get(rule) ?? []).reduce((sum, t) => sum - t.amount, 0), paid: 0, usual: s.typical });
  }
  return [...by]
    .map(([rule, g]) => {
      // Per payment, not per charge: a rent paid in two in some months is not a cheaper rent.
      const perCharge = g.usual ?? (g.count > 0 ? g.paid / g.count : 0);
      const cadence = CADENCES[rule.cadence];
      // Whole cycles the range surely holds a charge for; a clipped one may or may not have one.
      const expected = Math.max(1, Math.floor(span / cadence.days));
      return {
        rule,
        label: rule.label,
        count: g.count,
        total: Math.round(g.total * 100) / 100,
        perCharge: Math.round(perCharge * 100) / 100,
        perMonth: Math.round(perCharge * cadence.perMonth * (g.usual !== undefined ? 1 : Math.min(1, g.count / expected)) * 100) / 100,
      };
    })
    .sort((a, b) => b.perMonth - a.perMonth || a.label.localeCompare(b.label));
}
