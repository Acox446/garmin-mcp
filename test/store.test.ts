import { describe, expect, it } from "vitest";
import { madridMidnight } from "../src/dates.js";
import { openDatabase } from "../src/db.js";
import { Store } from "../src/store.js";

const range = { start: "2026-12-01", end: "2026-12-05" };

function storeWith(fetched: Record<string, number>): Store {
  const store = new Store(openDatabase(":memory:"));
  for (const [date, fetchedAt] of Object.entries(fetched)) store.markFetched("sleep", { start: date, end: date }, fetchedAt);
  return store;
}

describe("Store.staleRanges", () => {
  it("treats a never-fetched range as one stale range", () => {
    expect(storeWith({}).staleRanges("sleep", range)).toEqual([range]);
  });

  it("serves days fetched after they ended in Madrid from the cache", () => {
    const afterEnd = madridMidnight("2026-12-06") + 1;
    const store = storeWith({ "2026-12-01": afterEnd, "2026-12-02": afterEnd, "2026-12-03": afterEnd });
    expect(store.staleRanges("sleep", range)).toEqual([{ start: "2026-12-04", end: "2026-12-05" }]);
  });

  it("refetches a day that was fetched while it was still in progress", () => {
    const afterEnd = madridMidnight("2026-12-06") + 1;
    const store = storeWith({
      "2026-12-01": afterEnd,
      "2026-12-02": madridMidnight("2026-12-02") + 3_600_000,
      "2026-12-03": afterEnd,
      "2026-12-04": afterEnd,
      "2026-12-05": afterEnd,
    });
    expect(store.staleRanges("sleep", range)).toEqual([{ start: "2026-12-02", end: "2026-12-02" }]);
  });

  it("keeps fetch bookkeeping separate per data kind", () => {
    const store = storeWith({ "2026-12-01": madridMidnight("2026-12-06") });
    expect(store.staleRanges("hrv", { start: "2026-12-01", end: "2026-12-01" })).toHaveLength(1);
  });
});
