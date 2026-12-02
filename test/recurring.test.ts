import { describe, expect, it } from "vitest";
import type { TxnDto } from "../src/shared/api.js";
import { recurringSpend, seriesOf, stillDueThisMonth, type Cadence, type RecurringRule } from "../src/web/recurring.js";

let nextId = 1;
const charge = (merchantKey: string, date: string, amount: number, pending = false): TxnDto => ({
  id: nextId++,
  date,
  amount: -amount,
  currency: "USD",
  merchant: merchantKey,
  merchantKey,
  description: merchantKey,
  accountId: "checking",
  accountName: "Checking",
  counterparty: null,
  type: "withdrawal",
  pending,
  plaidPrimary: null,
  plaidDetailed: null,
  website: null,
  location: null,
  notes: null,
  tags: [],
  categoryId: null,
  provenance: null,
  merchantSource: "backend",
  gift: false,
  giftSource: null,
});
const rules = (...rs: Array<[string, Cadence]>) =>
  new Map<string, RecurringRule>(rs.map(([k, cadence]) => [k, { id: k, merchantKey: k, label: k, cadence, createdAt: "" }]));
/** A charge of `amount` on the `day` of each month from `from` (YYYY-MM) through `to`. */
const monthly = (key: string, day: number, amount: number, from: string, to: string) => {
  const out: TxnDto[] = [];
  for (let [y, m] = from.split("-").map(Number) as [number, number]; `${y}-${String(m).padStart(2, "0")}` <= to; m === 12 ? ((m = 1), y++) : m++) {
    out.push(charge(key, `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`, amount));
  }
  return out;
};

describe("recurring", () => {
  it("brings a monthly charge back on the same day of the month", () => {
    const rent = monthly("rent", 1, 3650, "2026-01", "2026-12");
    expect(seriesOf("rent", rent, "2026-12-02", "monthly")!.next).toBe("2027-01-01");
    const gym = monthly("gym", 31, 50, "2026-01", "2026-01");
    expect(seriesOf("gym", gym, "2026-02-01", "monthly")!.next).toBe("2026-02-28");
  });

  it("estimates what is still due this month, without counting what has landed", () => {
    const txns = [...monthly("rent", 1, 3650, "2026-01", "2026-12"), ...monthly("phone", 9, 90, "2026-01", "2026-11")];
    const r = rules(["rent", "monthly"], ["phone", "monthly"]);
    // Rent landed on Dec 1 (its next is Jan 1, not Dec 31); the phone bill is due on the 9th.
    expect(stillDueThisMonth(txns, r, "2026-12-02")).toBe(90);
    // A charge that is late is still due; one paid is not.
    expect(stillDueThisMonth(txns, r, "2026-12-20")).toBe(90);
    expect(stillDueThisMonth([...txns, charge("phone", "2026-12-09", 90, true)], r, "2026-12-10")).toBe(0);
    // Weekly: every one still to come this month.
    const laundry = [3, 10, 17, 24].map((d) => charge("laundry", `2026-11-${String(d).padStart(2, "0")}`, 30));
    const w = rules(["laundry", "weekly"]);
    expect(stillDueThisMonth([...laundry, charge("laundry", "2026-12-01", 30)], w, "2026-12-02")).toBe(120);
  });

  it("averages a month by the charge's cadence, not by the range's months", () => {
    const rent = monthly("rent", 1, 3650, "2026-01", "2026-12");
    const r = rules(["rent", "monthly"]);
    // Jan 1 – Dec 2 holds 12 rent payments in 11 months and a day.
    const [item] = recurringSpend(rent, rent, r, "2026-01-01", "2026-12-02");
    expect(item).toMatchObject({ count: 12, perCharge: 3650, perMonth: 3650 });
    // A subscription cancelled half way through costs about half: 6 of the 11 charges a year
    // surely holds (whole cycles only, so a clipped month never counts against a charge).
    const stopped = monthly("tv", 5, 20, "2026-01", "2026-06");
    const [tv] = recurringSpend(stopped, stopped, rules(["tv", "monthly"]), "2026-01-01", "2026-12-31");
    expect(tv!.perMonth).toBe(10.91);
  });

  it("keeps a charge that falls between two of a short range's", () => {
    const rent = monthly("rent", 1, 3650, "2026-01", "2026-11");
    const r = rules(["rent", "monthly"]);
    // The last 30 days of October hold no rent: it was paid Oct 1 and is next due Nov 1.
    const inRange = rent.filter((t) => t.date >= "2026-10-02" && t.date <= "2026-10-31");
    const history = rent.filter((t) => t.date <= "2026-10-31");
    expect(recurringSpend(inRange, history, r, "2026-10-02", "2026-10-31")).toEqual([
      expect.objectContaining({ count: 0, total: 0, perCharge: 3650, perMonth: 3650 }),
    ]);
    // But not one that has stopped.
    const old = monthly("old", 1, 10, "2026-01", "2026-05");
    expect(recurringSpend([], old, rules(["old", "monthly"]), "2026-10-02", "2026-10-31")).toEqual([]);
  });
});
