import { describe, expect, it } from "vitest";
import {
  addDays,
  eachDate,
  isIsoDate,
  madridDate,
  madridDateTime,
  madridMidnight,
  parseGarminGmt,
  splitDateRange,
} from "../src/dates.js";

describe("splitDateRange", () => {
  it("keeps a range within the limit as a single chunk", () => {
    expect(splitDateRange({ start: "2026-11-01", end: "2026-11-28" })).toEqual([
      { start: "2026-11-01", end: "2026-11-28" },
    ]);
  });

  it("splits a 29-day range into 28 days plus one", () => {
    expect(splitDateRange({ start: "2026-11-01", end: "2026-11-29" })).toEqual([
      { start: "2026-11-01", end: "2026-11-28" },
      { start: "2026-11-29", end: "2026-11-29" },
    ]);
  });

  it("covers every day exactly once across year and leap-day boundaries", () => {
    const range = { start: "2027-12-15", end: "2028-03-10" };
    const chunks = splitDateRange(range);
    expect(chunks.flatMap(eachDate)).toEqual(eachDate(range));
    for (const chunk of chunks) expect(eachDate(chunk).length).toBeLessThanOrEqual(28);
    expect(chunks.flatMap(eachDate)).toContain("2028-02-29");
  });

  it("returns a single-day chunk for a single day", () => {
    expect(splitDateRange({ start: "2026-12-06", end: "2026-12-06" })).toEqual([
      { start: "2026-12-06", end: "2026-12-06" },
    ]);
  });

  it("rejects a reversed range", () => {
    expect(() => splitDateRange({ start: "2026-12-07", end: "2026-12-06" })).toThrow(RangeError);
  });

  it("honours a custom chunk size", () => {
    expect(splitDateRange({ start: "2026-01-01", end: "2026-01-05" }, 2)).toEqual([
      { start: "2026-01-01", end: "2026-01-02" },
      { start: "2026-01-03", end: "2026-01-04" },
      { start: "2026-01-05", end: "2026-01-05" },
    ]);
  });
});

describe("calendar helpers", () => {
  it("validates real calendar dates only", () => {
    expect(isIsoDate("2028-02-29")).toBe(true);
    expect(isIsoDate("2027-02-29")).toBe(false);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("2026-1-01")).toBe(false);
  });

  it("adds days across month ends", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

describe("Europe/Madrid conversion", () => {
  it("formats winter and summer times with the right offset", () => {
    expect(madridDateTime(parseGarminGmt("2026-01-15 06:30:00"))).toBe("2026-01-15T07:30:00+01:00");
    expect(madridDateTime(parseGarminGmt("2026-07-15 06:30:00"))).toBe("2026-07-15T08:30:00+02:00");
  });

  it("parses the activity-detail timestamp format too", () => {
    expect(madridDateTime(parseGarminGmt("2026-12-06T23:30:00.0"))).toBe("2026-12-07T00:30:00+01:00");
  });

  it("assigns a late-evening UTC time to the next Madrid day", () => {
    expect(madridDate(parseGarminGmt("2026-08-31 22:30:00"))).toBe("2026-09-01");
  });

  it("finds Madrid midnight on both sides of the DST switch", () => {
    expect(new Date(madridMidnight("2026-03-29")).toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(new Date(madridMidnight("2026-03-30")).toISOString()).toBe("2026-03-29T22:00:00.000Z");
    expect(new Date(madridMidnight("2026-10-25")).toISOString()).toBe("2026-10-24T22:00:00.000Z");
  });
});
