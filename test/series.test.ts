import { describe, expect, it } from "vitest";
import { seriesSummary, slopePerWeek } from "../src/analytics/series.js";

function series(start: number, values: number[]) {
  return values.map((value, index) => ({ date: `2026-12-${String(start + index).padStart(2, "0")}`, value }));
}

describe("slopePerWeek", () => {
  it("is the least-squares slope per day times 7", () => {
    expect(slopePerWeek(series(1, [50, 51, 52, 53, 54]))).toBeCloseTo(7);
    expect(slopePerWeek(series(1, [1, 3, 2, 5, 4]))).toBeCloseTo(0.8 * 7);
  });

  it("uses the gap between dates as the x distance, not the position in the list", () => {
    const gappy = [
      { date: "2026-12-01", value: 10 },
      { date: "2026-12-02", value: 11 },
      { date: "2026-12-03", value: 12 },
      { date: "2026-12-04", value: 13 },
      { date: "2026-12-14", value: 23 },
    ];
    expect(slopePerWeek(gappy)).toBeCloseTo(7);
  });

  it("is null with fewer than 5 points", () => {
    expect(slopePerWeek(series(1, [50, 51, 52, 53]))).toBeNull();
  });
});

describe("seriesSummary", () => {
  it("gives the mean, the first lowest and highest values with their dates, the latest value and the slope", () => {
    const { slope_per_week, ...summary } = seriesSummary(series(1, [52, 49, 55, 49, 55, 51]));
    expect(summary).toEqual({
      days_with_data: 6,
      mean: 311 / 6,
      min: { date: "2026-12-02", value: 49 },
      max: { date: "2026-12-03", value: 55 },
      latest: { date: "2026-12-06", value: 51 },
    });
    expect(slope_per_week).toBeCloseTo((3.5 / 17.5) * 7);
  });

  it("is empty rather than 0 when there are no values", () => {
    expect(seriesSummary([])).toEqual({ days_with_data: 0, mean: null, min: null, max: null, latest: null, slope_per_week: null });
  });
});
