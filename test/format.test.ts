import { afterEach, describe, expect, it, vi } from "vitest";
import { dataAsOf, formatRangeShort, typedDate, localDate, rangeAsOf } from "../src/web/format.js";

describe("ranges as of the data on screen", () => {
  afterEach(() => vi.useRealTimers());

  it("ends a preset on the day the data was fetched, not today", () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 11, 9, 0) });
    const asOf = dataAsOf(new Date(2026, 9, 20, 18, 30).getTime());
    expect(asOf).toBe("2026-10-20");
    expect(rangeAsOf({ range: "30d", from: "x", to: "x" }, asOf)).toEqual({ range: "30d", from: "2026-09-21", to: "2026-10-20" });
    expect(rangeAsOf({ range: "3m", from: "x", to: "x" }, asOf)).toEqual({ range: "3m", from: "2026-08-01", to: "2026-10-20" });
  });

  it("uses today before any data has arrived", () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 11, 9, 0) });
    expect(dataAsOf(null)).toBe("2026-11-11");
  });

  it("leaves a custom range alone", () => {
    const view = { range: null, from: "2026-01-05", to: "2026-11-11", reportId: "r" };
    expect(rangeAsOf(view, "2026-10-20")).toBe(view);
  });

  it("takes the day in the browser's zone", () => {
    expect(localDate(new Date(2026, 0, 31, 23, 59).getTime())).toBe("2026-01-31");
    expect(localDate(new Date(2026, 1, 1, 0, 1).getTime())).toBe("2026-02-01");
  });
});

describe("custom dates on the range bar", () => {
  it("leaves out the year it is", () => {
    expect(formatRangeShort("2026-11-21", "2026-12-20", "2026-12-20")).toBe("Nov 21 – Dec 20");
  });
  it("names the month once within a month", () => {
    expect(formatRangeShort("2026-12-01", "2026-12-20", "2026-12-20")).toBe("Dec 1 – 20");
  });
  it("names another year once", () => {
    expect(formatRangeShort("2025-03-01", "2025-04-30", "2026-12-20")).toBe("Mar 1 – Apr 30, 2025");
  });
  it("names both years across a new year", () => {
    expect(formatRangeShort("2025-11-21", "2026-01-20", "2026-12-20")).toBe("Nov 21 ’25 – Jan 20 ’26");
    expect(formatRangeShort("2025-11-21", "2026-01-20", "2026-12-20", true)).toBe("11/21/25 – 1/20/26");
    expect(formatRangeShort("2026-11-21", "2026-12-20", "2026-12-20", true)).toBe("Nov 21 – Dec 20");
  });
});

describe("a date as it is typed", () => {
  it("waits for the year's four digits", () => {
    expect(typedDate("0002-01-01", false)).toBeNull();
    expect(typedDate("0020-01-01", false)).toBeNull();
    expect(typedDate("0202-01-01", false)).toBeNull();
    expect(typedDate("2026-01-01", false)).toBe("2026-01-01");
  });
  it("takes two digits as this century's once the field is left", () => {
    expect(typedDate("0026-01-01", true, "2026-12-20")).toBe("2026-01-01");
    expect(typedDate("0099-03-04", true, "2026-12-20")).toBe("2099-03-04");
  });
  it("is no date with three digits, or nothing", () => {
    expect(typedDate("0002-01-01", true, "2026-12-20")).toBe("2002-01-01");
    expect(typedDate("0202-01-01", true)).toBeNull();
    expect(typedDate("", true)).toBeNull();
  });
});
