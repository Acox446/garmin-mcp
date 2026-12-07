import { describe, expect, it } from "vitest";
import { raceTimeForVdot, riegel, runningPerformance, trainingPaces, vdot } from "../src/analytics/running.js";
import type { SummarizedActivity } from "../src/garmin/schemas.js";
import type { RaceGoal } from "../src/goals.js";

function run(id: number, date: string, splits: Partial<SummarizedActivity>, typeKey = "running"): SummarizedActivity {
  return { activityId: id, startTimeGMT: `${date} 07:00:00`, activityType: { typeKey }, ...splits };
}

describe("Daniels-Gilbert VDOT", () => {
  it("matches Daniels' table for a 20:00 5k", () => {
    expect(vdot(5000, 1200)).toBeCloseTo(49.8, 1);
  });

  it("inverts to the race time it came from", () => {
    expect(raceTimeForVdot(vdot(5000, 1200), 5000)).toBeCloseTo(1200, 0);
  });

  it("gives Daniels-style training paces", () => {
    expect(trainingPaces(50)).toEqual({
      easy: "5:52/km-4:54/km",
      marathon: expect.stringMatching(/^4:3\d\/km$/) as unknown,
      threshold: "4:15/km",
      interval: "3:55/km",
      repetition: "3:41/km",
    });
  });
});

describe("Riegel", () => {
  it("scales a time with the 1.06 exponent", () => {
    expect(riegel(1200, 5000, 10000)).toBeCloseTo(1200 * 2 ** 1.06, 6);
  });
});

describe("runningPerformance", () => {
  const runs = [
    run(1, "2026-12-01", { fastestSplit_1000: 320.96, fastestSplit_1609: 540, fastestSplit_5000: 1801.46 }),
    run(2, "2026-12-06", { fastestSplit_1000: 309.96, fastestSplit_1609: 528.56, fastestSplit_5000: 1731.53, fastestSplit_10000: 3503.08 }),
    run(3, "2026-12-05", { fastestSplit_1000: 200 }, "walking"),
    run(4, "2026-12-05", { fastestSplit_1000: 100 }, "paddelball"),
  ];

  it("takes the fastest Garmin split per distance from runs only", () => {
    const result = runningPerformance({ asOf: "2026-12-07", activities: runs, goals: [], analyses: new Map() });
    expect(result.best_efforts.map((effort) => [effort.distance, effort.time, effort.activity_id])).toEqual([
      ["1k", "0:05:10", 2],
      ["1 mile", "0:08:49", 2],
      ["5k", "0:28:52", 2],
      ["10k", "0:58:23", 2],
    ]);
    expect(result.runs_considered).toBe(2);
  });

  it("predicts from the best effort of at least 5k, as a range across Riegel and VDOT", () => {
    const result = runningPerformance({ asOf: "2026-12-07", activities: runs, goals: [], analyses: new Map() });
    expect(result.source?.distance).toBe("10k");
    const half = result.predictions.find((prediction) => prediction.distance === "half marathon");
    const riegelHalf = riegel(3503.08, 10000, 21097.5);
    expect(half?.riegel).toBe(formatClock(riegelHalf));
    expect(half?.vdot).toBe(formatClock(raceTimeForVdot(vdot(10000, 3503.08), 21097.5)));
  });

  it("compares upcoming goals with the prediction", () => {
    const goal: RaceGoal = { id: 1, name: "Spring half", date: "2027-03-21", distanceM: 21097.5, targetS: 6300 };
    const result = runningPerformance({ asOf: "2026-12-07", activities: runs, goals: [goal], analyses: new Map() });
    const [comparison] = result.goals;
    expect(comparison).toMatchObject({ id: 1, target_time: "1:45:00", days_to_go: 104 });
    expect(comparison?.vdot_needed).toBeCloseTo(vdot(21097.5, 6300), 1);
    expect(comparison?.gap_s).toBeGreaterThan(0);
  });

  it("lists efficiency and decoupling for runs of 20 minutes or more, oldest first", () => {
    const analysis = (movingMinutes: number, efficiency: number, decoupling: number | null) => ({
      moving_minutes: movingMinutes,
      efficiency_factor: efficiency,
      ef_first_half: null,
      ef_second_half: null,
      decoupling_pct: decoupling,
      hr_drift_bpm: null,
      pace_variability_pct: 4.2,
      note: null,
    });
    const timed = [
      run(10, "2026-12-06", { distance: 13085 }),
      run(11, "2026-12-01", { distance: 5330 }),
      run(12, "2026-12-05", { distance: 1140 }),
    ];
    const result = runningPerformance({
      asOf: "2026-12-07",
      activities: timed,
      goals: [],
      analyses: new Map([
        [10, analysis(75.4, 1.11, 3.2)],
        [11, analysis(32.4, 1.07, 1.5)],
        [12, analysis(7.8, 1.02, null)],
      ]),
    });
    expect(result.efficiency_trend).toEqual([
      { date: "2026-12-01", activity_id: 11, distance_km: 5.33, moving_minutes: 32.4, efficiency_factor: 1.07, decoupling_pct: 1.5, pace_variability_pct: 4.2 },
      { date: "2026-12-06", activity_id: 10, distance_km: 13.09, moving_minutes: 75.4, efficiency_factor: 1.11, decoupling_pct: 3.2, pace_variability_pct: 4.2 },
    ]);
  });

  it("says so when there are no runs to learn from", () => {
    const result = runningPerformance({ asOf: "2026-12-07", activities: [runs[3] as SummarizedActivity], goals: [], analyses: new Map() });
    expect(result).toMatchObject({ best_efforts: [], source: null, vdot: null, predictions: [], training_paces: null });
    expect(result.notes).toContain("No runs with Garmin split times in the last 90 days.");
  });
});

function formatClock(seconds: number): string {
  const total = Math.round(seconds);
  return `${String(Math.floor(total / 3600))}:${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
