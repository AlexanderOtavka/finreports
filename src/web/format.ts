import type { RangePreset } from "../reports/types.js";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const moneyWhole = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export const formatMoney = (value: number): string => money.format(value);
/** Whole dollars, for totals and chart labels. */
export const formatMoneyShort = (value: number): string => moneyWhole.format(value);

export function formatDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const sameYear = d.getUTCFullYear() === new Date().getUTCFullYear();
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  });
}

export function formatRange(from: string, to: string): string {
  const f = new Date(`${from}T00:00:00Z`);
  const t = new Date(`${to}T00:00:00Z`);
  const opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" };
  return `${f.toLocaleDateString("en-US", opts)} – ${t.toLocaleDateString("en-US", opts)}`;
}

/**
 * Custom dates in as few characters as they can take, for the range bar: "Nov 21 – Dec 20",
 * "Dec 1 – 20" within a month, the year once when it isn't `asOf`'s ("Nov 21 – Dec 20, 2025"),
 * and on each side as "’25" when the range spans two. `numeric`, for a phone, spans two years
 * as "11/21/25 – 1/20/26".
 */
export function formatRangeShort(from: string, to: string, asOf: string, numeric = false): string {
  const f = new Date(`${from}T00:00:00Z`);
  const t = new Date(`${to}T00:00:00Z`);
  const fmt = (d: Date, o: Intl.DateTimeFormatOptions) => d.toLocaleDateString("en-US", { ...o, timeZone: "UTC" });
  const md = (d: Date) => fmt(d, { month: "short", day: "numeric" });
  const fy = f.getUTCFullYear();
  const ty = t.getUTCFullYear();
  if (fy !== ty && numeric) {
    const n = (d: Date) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${String(d.getUTCFullYear()).slice(2)}`;
    return `${n(f)} – ${n(t)}`;
  }
  if (fy !== ty) return `${md(f)} ’${String(fy).slice(2)} – ${md(t)} ’${String(ty).slice(2)}`;
  const year = fy === Number(asOf.slice(0, 4)) ? "" : `, ${fy}`;
  if (f.getUTCMonth() === t.getUTCMonth()) return `${md(f)} – ${t.getUTCDate()}${year}`;
  return `${md(f)} – ${md(t)}${year}`;
}

/**
 * What a date field's value comes to while it is typed in, or null to wait. A browser's field
 * holds each digit of the year as it comes ("0002", "0020", "0202", "2026"), so a date counts
 * once its year has four digits. `done` (the field left, or Enter): two digits are this
 * century's ("26" is 2026; "2" reads as "02", the field can't tell them apart); three are not
 * a date yet.
 */
export function typedDate(value: string, done: boolean, now = today()): string | null {
  const m = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  if (year >= 1000) return value;
  if (!done || year >= 100) return null;
  const century = Math.floor(Number(now.slice(0, 4)) / 100) * 100;
  return `${century + year}-${m[2]}-${m[3]}`;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** The day of `ms` (ms since the epoch) in the browser's zone, as an ISO date. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return iso(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())));
}

/** Today in the browser's zone, as an ISO date. */
export const today = (): string => localDate(Date.now());

/** Short, so all of them and "Custom" fit across a phone. */
export const RANGE_LABELS: Record<RangePreset, string> = {
  "30d": "30D",
  "90d": "90D",
  "3m": "3M",
  "6m": "6M",
  "12m": "1Y",
  ytd: "YTD",
};

/** In the calendar's menu. */
export const RANGE_NAMES: Record<RangePreset, string> = {
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "3m": "Last 3 months",
  "6m": "Last 6 months",
  "12m": "Last 12 months",
  ytd: "Year to date",
};

export const RANGE_TITLES: Record<RangePreset, string> = {
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "3m": "This month and the two before",
  "6m": "This month and the five before",
  "12m": "This month and the eleven before",
  ytd: "Since January 1",
};

/** Day ranges end today; calendar-month ranges end today and start on the 1st, so charts show whole months. */
export function presetRange(preset: RangePreset, end = today()): { from: string; to: string } {
  const e = new Date(`${end}T00:00:00Z`);
  const daysBack = (n: number) => iso(new Date(e.getTime() - n * 86_400_000));
  const monthsBack = (n: number) => iso(new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() - n, 1)));
  switch (preset) {
    case "30d":
      return { from: daysBack(29), to: end };
    case "90d":
      return { from: daysBack(89), to: end };
    case "3m":
      return { from: monthsBack(2), to: end };
    case "6m":
      return { from: monthsBack(5), to: end };
    case "12m":
      return { from: monthsBack(11), to: end };
    case "ytd":
      return { from: `${e.getUTCFullYear()}-01-01`, to: end };
  }
}

/**
 * The day the data on screen runs through: the day it was fetched (ms since the epoch), or
 * today before any has arrived.
 */
export const dataAsOf = (fetchedAt: number | null): string => (fetchedAt ? localDate(fetchedAt) : today());

/** A preset's dates, ending on `asOf` rather than today; a custom range as it is. */
export function rangeAsOf<V extends { range: RangePreset | null; from: string; to: string }>(view: V, asOf: string): V {
  return view.range ? { ...view, ...presetRange(view.range, asOf) } : view;
}

export const isPreset = (v: string | null): v is RangePreset => v !== null && Object.hasOwn(RANGE_LABELS, v);

/** When the data was fetched: the time today, else the date and time ("Oct 14, 2:05 PM"). */
export function formatSyncTime(ms: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}
