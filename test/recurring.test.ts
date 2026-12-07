import { describe, expect, it } from "vitest";
import type { TxnDto } from "../src/shared/api.js";
import { generateSample } from "../src/server/sample/generate.js";
import { merchantDisplay, merchantKey } from "../src/shared/merchant.js";
import {
  checkIns,
  detectRecurring,
  guessCadence,
  marks,
  recurringSpend,
  ruleIndex,
  seriesOf,
  stillDueThisMonth,
  SUGGEST_AT,
  type Cadence,
  type RecurringRule,
} from "../src/web/recurring.js";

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
/** The sample dataset, as the app sees it. */
const sample = (seed: number, end: string): TxnDto[] =>
  generateSample(seed, end).map((t, i) => ({
    ...charge("", t.date, 0),
    id: i + 1,
    amount: t.type === "deposit" ? Math.abs(t.amount) : -Math.abs(t.amount),
    merchant: merchantDisplay(t.merchant, t.description),
    merchantKey: merchantKey(t.merchant, t.description),
    description: t.description,
    type: t.type,
    pending: t.pending,
  }));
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

  describe("a payment split in two", () => {
    // Rent and utilities, $3,850 a month: paid together, except in March, June, September and
    // November, when the rent went on the 1st and the utilities $200 balance on the 4th.
    const SPLIT = ["03", "06", "09", "11"];
    const rentAndUtilities = (to = "2026-12") =>
      monthly("rent", 1, 3850, "2026-01", to).flatMap((t) =>
        SPLIT.includes(t.date.slice(5, 7)) ? [{ ...t, amount: -3650 }, charge("rent", `${t.date.slice(0, 8)}04`, 200)] : [t],
      );
    const r = rules(["rent", "monthly"]);

    it("averages a month by its payments, not by its charges", () => {
      const txns = rentAndUtilities();
      expect(txns).toHaveLength(16);
      const [item] = recurringSpend(txns, txns, r, "2026-01-01", "2026-12-04");
      // 16 charges averaged $2,887.50; 12 payments are $3,850 each.
      expect(item).toMatchObject({ count: 12, total: 46_200, perCharge: 3850, perMonth: 3850 });
    });

    it("is one payment, at its whole amount, to the series", () => {
      const s = seriesOf("rent", rentAndUtilities("2026-11"), "2026-11-20", "monthly")!;
      expect(s.payments).toHaveLength(11);
      expect(s.txns).toHaveLength(15);
      expect(s).toMatchObject({ typical: 3850, varies: false, last: "2026-11-01", next: "2026-12-01", perMonth: 3850 });
    });

    it("projects the whole payment still due", () => {
      // Most months split: the median charge would be the $3,650 rent alone, or the $200.
      const often = monthly("rent", 1, 3850, "2026-01", "2026-11").flatMap((t, i) =>
        i % 3 === 0 ? [t] : [{ ...t, amount: -3650 }, charge("rent", `${t.date.slice(0, 8)}04`, 200)],
      );
      expect(stillDueThisMonth(often, r, "2026-11-30")).toBe(0);
      expect(stillDueThisMonth(often.filter((t) => t.date < "2026-11-01"), r, "2026-11-01")).toBe(3850);
    });

    it("is still detected as monthly", () => {
      const [s] = detectRecurring(rentAndUtilities("2026-11"), "2026-11-20");
      expect(s).toMatchObject({ key: "rent", cadence: "monthly", typical: 3850 });
      expect(s!.confidence).toBeGreaterThanOrEqual(SUGGEST_AT);
    });

    it("does not count the rest of a payment begun before the range", () => {
      // Paid Oct 30 and Nov 2: November's range holds only the $200 rest of it.
      const txns = [charge("rent", "2026-09-30", 3850), charge("rent", "2026-10-30", 3650), charge("rent", "2026-11-02", 200)];
      const inRange = txns.filter((t) => t.date >= "2026-11-01");
      expect(recurringSpend(inRange, txns, r, "2026-11-01", "2026-11-25")).toEqual([
        expect.objectContaining({ count: 0, total: 200, perCharge: 3850, perMonth: 3850 }),
      ]);
    });
  });

  describe("detects a large bill whose amount moves 5-10%", () => {
    /** What the Rules tab would suggest. */
    const suggested = (txns: TxnDto[], today: string) => detectRecurring(txns, today).filter((s) => !s.lapsed && s.confidence >= SUGGEST_AT);

    it("monthly, at the edges of 10% and with one charge a week late", () => {
      // 860 ± 10%, low and high in turn: no two charges within 20% of each other's extremes.
      const amounts = [774, 946, 790, 930, 812, 901, 946, 774, 880, 820];
      const dates = ["2026-02-26", "2026-03-26", "2026-04-27", "2026-05-26", "2026-06-26", "2026-07-27", "2026-08-26", "2026-09-28", "2026-10-26", "2026-11-26"];
      // The September one came a week late (Oct 5): one long gap and one short.
      dates[7] = "2026-10-05";
      const txns = dates.map((d, i) => charge("cleaners", d, amounts[i]!));
      const [s] = suggested(txns, "2026-12-03");
      expect(s).toMatchObject({ key: "cleaners", cadence: "monthly", varies: true });
      // Only a few months of history: still suggested.
      expect(suggested(txns.slice(-4), "2026-12-03")).toEqual([expect.objectContaining({ key: "cleaners", cadence: "monthly" })]);
    });

    it("every other month, on the next business day", () => {
      const charges = [
        ["2026-01-15", 1223.41],
        ["2026-03-16", 1089.36],
        ["2026-05-15", 1246.03],
        ["2026-07-15", 1104.93],
        ["2026-09-15", 1187.54],
        ["2026-11-16", 1155.32],
      ] as const;
      const txns = charges.map(([d, a]) => charge("lessons", d, a));
      const [s] = suggested(txns, "2026-12-03");
      expect(s).toMatchObject({ key: "lessons", cadence: "bimonthly", next: "2027-01-16" });
      expect(s!.perMonth).toBeCloseTo(s!.typical / 2, 2);
      // Three are enough, as for any cadence of a month or more.
      expect(suggested(txns.slice(0, 3), "2026-06-01")).toEqual([expect.objectContaining({ key: "lessons", cadence: "bimonthly" })]);
      // A rule at that cadence expects the next one in January, not December.
      const r = rules(["lessons", "bimonthly"]);
      expect(stillDueThisMonth(txns, r, "2026-12-03")).toBe(0);
      expect(stillDueThisMonth(txns, r, "2027-01-03")).toBe(s!.typical);
    });

    it("in the sample data, without suggesting the household's habits", () => {
      const end = "2026-12-03";
      const txns = sample(235, end);
      const found = new Map(suggested(txns, end).map((s) => [s.label, s.cadence]));
      expect(found.get("Brightwell Cleaning")).toBe("monthly");
      expect(found.get("Brooklyn Music School")).toBe("bimonthly");
      // The rent, though paid in two now and then.
      expect(found.get("Bergen St Properties")).toBe("monthly");
      // Groceries, restaurants, coffee and the barber come often, but not like a bill.
      for (const habit of ["Trader Joe's", "Whole Foods Market", "Park Slope Deli Grocery", "Uber", "Fresh Cuts Barbershop", "Slope Cellars", "Amazon"]) {
        expect(found.has(habit), habit).toBe(false);
      }
    });
  });

  describe("by hand", () => {
    const rule = (key: string, cadence: Cadence, more: Partial<RecurringRule> = {}): RecurringRule => ({ id: key, merchantKey: key, label: key, cadence, createdAt: "", ...more });

    it("guesses a cadence from any number of charges", () => {
      expect(guessCadence([charge("prime", "2026-03-14", 139)])).toBe("monthly");
      expect(guessCadence([charge("prime", "2025-03-14", 139), charge("prime", "2026-03-14", 139)])).toBe("yearly");
      const uneven = [0, 21, 55, 70, 108, 134].map((d) => charge("walker", new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10), 69));
      expect(guessCadence(uneven)).toBe("monthly");
    });

    it("marks a merchant's other names, up to its end, near its amount", () => {
      const r = ruleIndex([rule("gym", "monthly", { aliases: ["gym2"], endedOn: "2026-08-02", amount: 185 })]);
      expect(marks(r, charge("gym", "2026-08-02", 185))).toBe(true);
      expect(marks(r, charge("gym2", "2026-07-02", 190))).toBe(true);
      // After it ended; a class pack far from $185.
      expect(marks(r, charge("gym", "2026-09-02", 185))).toBe(false);
      expect(marks(r, charge("gym", "2026-07-15", 40))).toBe(false);
      expect(marks(r, charge("other", "2026-07-02", 185))).toBe(false);
    });

    it("expects nothing of a bill that ended, and averages it over the months it ran", () => {
      const gym = monthly("gym", 2, 185, "2026-01", "2026-12");
      const r = ruleIndex([rule("gym", "monthly", { endedOn: "2026-06-02" })]);
      expect(stillDueThisMonth(gym.filter((t) => t.date <= "2026-06-30"), r, "2026-06-20")).toBe(0);
      // Its charges after the end aren't marked: 6 of the 11 a year surely holds, as for any that stopped.
      const [item] = recurringSpend(gym, gym, r, "2026-01-01", "2026-12-31");
      expect(item).toMatchObject({ count: 6, perMonth: 100.91 });
      // A short range after it ended holds nothing of it, even between two of its charges.
      expect(recurringSpend([], gym.filter((t) => t.date <= "2026-06-30"), r, "2026-10-03", "2026-10-31")).toEqual([]);
    });

    it("asks whether an overdue bill ended, and not again until a cycle later once told it hasn't", () => {
      const gym = monthly("gym", 2, 185, "2026-01", "2026-08");
      const rules = [rule("gym", "monthly")];
      const [c] = checkIns(gym, rules, "2026-12-03", {});
      expect(c).toMatchObject({ kind: "overdue", id: "overdue:gym@2026-08-02", series: { last: "2026-08-02", next: "2026-09-02" } });
      expect(checkIns(gym, rules, "2026-12-03", { [c!.id]: "2027-01-03" })).toEqual([]);
      expect(checkIns(gym, rules, "2027-01-03", { [c!.id]: "2027-01-03" })).toHaveLength(1);
      // Not overdue yet: a monthly bill is late after about 55 days.
      expect(checkIns(gym, rules, "2026-09-20", {})).toEqual([]);
      // Ended: nothing to ask, until it charges again.
      const ended = [rule("gym", "monthly", { endedOn: "2026-08-02" })];
      expect(checkIns(gym, ended, "2026-12-03", {})).toEqual([]);
      expect(checkIns([...gym, charge("gym", "2026-11-30", 185)], ended, "2026-12-03", {})).toEqual([
        expect.objectContaining({ kind: "restarted", charge: expect.objectContaining({ date: "2026-11-30" }) }),
      ]);
    });

    it("asks whether a new merchant at the same price is the same bill", () => {
      const txns = [...monthly("hulu", 20, 18.99, "2026-01", "2026-09"), ...monthly("disney", 20, 18.99, "2026-10", "2026-11")];
      const [c] = checkIns(txns, [rule("hulu", "monthly")], "2026-12-03", {});
      expect(c).toMatchObject({ kind: "renamed", to: { key: "disney" } });
      // Told no: it asks whether it ended instead.
      expect(checkIns(txns, [rule("hulu", "monthly")], "2026-12-03", { [c!.id]: "9999-12-31" })).toEqual([expect.objectContaining({ kind: "overdue" })]);
      // One charge at the same price is a coincidence; so is a price 20% off.
      const once = [...monthly("hulu", 20, 18.99, "2026-01", "2026-09"), charge("shop", "2026-10-20", 18.99)];
      expect(checkIns(once, [rule("hulu", "monthly")], "2026-12-03", {})[0]).toMatchObject({ kind: "overdue" });
      const pricier = [...monthly("hulu", 20, 18.99, "2026-01", "2026-09"), ...monthly("disney", 20, 22.99, "2026-10", "2026-11")];
      expect(checkIns(pricier, [rule("hulu", "monthly")], "2026-12-03", {})[0]).toMatchObject({ kind: "overdue" });
    });

    it("asks about an uneven monthly charge, once", () => {
      const days = [0, 21, 55, 70, 108, 134, 146, 177, 217, 236, 265, 286, 320];
      const walker = days.map((d, i) => charge("walker", new Date(Date.UTC(2026, 0, 10 + d)).toISOString().slice(0, 10), i % 3 ? 69 : 92));
      const today = "2026-12-03";
      expect(detectRecurring(walker, today).filter((s) => s.confidence >= SUGGEST_AT)).toEqual([]);
      expect(checkIns(walker, [], today, {})).toEqual([expect.objectContaining({ kind: "maybe", id: "maybe:walker", series: expect.objectContaining({ cadence: "monthly" }) })]);
      expect(checkIns(walker, [], today, { "maybe:walker": "9999-12-31" })).toEqual([]);
      expect(checkIns(walker, [rule("walker", "monthly")], today, {})).toEqual([]);
      // A habit's visits clump: two a few days apart are not a bill's.
      const clumped = [...walker, charge("walker", "2026-01-12", 69)];
      expect(checkIns(clumped, [], today, {})).toEqual([]);
    });

    it("in the sample data: the dog walker, the cancelled gym and Hulu's new name", () => {
      for (const seed of [235, 1, 2, 3, 4, 5]) {
        for (const end of ["2026-06-15", "2026-12-03", "2027-03-01"]) {
          const txns = sample(seed, end);
          const exclude = new Set(detectRecurring(txns, end).filter((s) => !s.lapsed && s.confidence >= SUGGEST_AT).map((s) => s.key));
          const maybes = checkIns(txns, [], end, {}, exclude).map((c) => (c.kind === "maybe" ? c.series.label : c.kind));
          expect(maybes, `${seed} ${end}`).toContain("Rover");
          expect(maybes.length).toBeLessThanOrEqual(3);
          for (const habit of ["Trader Joe's", "Whole Foods Market", "Park Slope Deli Grocery", "Uber", "Lyft", "Amazon", "Fresh Cuts Barbershop"]) expect(maybes).not.toContain(habit);
          if (end === "2026-06-15") continue;
          const marked = [rule(merchantKey("Hulu", ""), "monthly"), rule(merchantKey("Brooklyn Boulders", ""), "monthly")];
          const asked = checkIns(txns, marked, end, {}, exclude).filter((c) => c.kind !== "maybe");
          expect(asked.map((c) => c.kind).sort()).toEqual(["overdue", "renamed"]);
          expect(asked.find((c) => c.kind === "renamed")).toMatchObject({ to: { label: "Disney+" } });
        }
      }
    });
  });
});
