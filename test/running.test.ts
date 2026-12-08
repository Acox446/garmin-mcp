import { describe, expect, it } from "vitest";
import { raceTimeForVdot, riegel, runningPerformance, trainingPaces, vdot } from "../src/analytics/running.js";
import type { SummarizedActivity } from "../src/garmin/schemas.js";
import type { RunAnalysis } from "../src/fit.js";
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

function analysis(movingMinutes: number, paceVariability: number, decoupling: number | null = 2): RunAnalysis {
  return {
    moving_minutes: movingMinutes,
    efficiency_factor: 1.1,
    ef_first_half: null,
    ef_second_half: null,
    decoupling_pct: decoupling,
    hr_drift_bpm: null,
    pace_variability_pct: paceVariability,
    note: null,
  };
}

const HEART_RATE = { maxHr: 200, restingHr: 51.6 };

function heartRateVdot(metersPerSecond: number, heartRate: number): number {
  const speed = metersPerSecond * 60;
  const cost = -4.6 + 0.182258 * speed + 0.000104 * speed ** 2;
  return (cost - 3.5) / ((heartRate - 51.6) / (200 - 51.6)) + 3.5;
}

describe("runningPerformance", () => {
  const training = [
    run(1, "2026-12-01", { distance: 5330, averageSpeed: 2.74, averageHR: 150, fastestSplit_1000: 320.96, fastestSplit_5000: 1801.46 }),
    run(2, "2026-12-02", { distance: 7280, averageSpeed: 2.91, averageHR: 156, fastestSplit_1000: 271, fastestSplit_5000: 1523.07 }),
    run(3, "2026-12-06", { distance: 13085, averageSpeed: 2.891, averageHR: 156, fastestSplit_1000: 309.96, fastestSplit_10000: 3503.08 }),
    run(4, "2026-12-05", { fastestSplit_1000: 200 }, "walking"),
    run(5, "2026-12-05", { fastestSplit_1000: 100 }, "paddelball"),
  ];
  const analyses = new Map([
    [1, analysis(31.8, 12.8)],
    [2, analysis(41.3, 29)],
    [3, analysis(76, 5)],
  ]);
  const inputs = { asOf: "2026-12-07", activities: training, goals: [], analyses, heartRate: HEART_RATE };

  it("takes the fastest Garmin split per distance from steady runs only, leaving out interval sessions", () => {
    const result = runningPerformance(inputs);
    expect(result.best_efforts.map((effort) => [effort.distance, effort.time, effort.activity_id, effort.from_race])).toEqual([
      ["1k", "0:05:10", 3, false],
      ["5k", "0:30:01", 1, false],
      ["10k", "0:58:23", 3, false],
    ]);
    expect(result.runs_considered).toBe(3);
    expect(result.notes.join(" ")).toMatch(/1 of 3 runs left out of best efforts and the training floor: their moving pace varied more than 15%/);
  });

  it("leaves out runs whose file is not analysed yet, but always counts a race", () => {
    const race = run(6, "2026-11-20", { distance: 10000, duration: 2788, fastestSplit_1000: 250, eventType: { typeKey: "race" } });
    const unanalysed = run(7, "2026-12-03", { fastestSplit_1000: 240 });
    const result = runningPerformance({ ...inputs, activities: [...training, race, unanalysed] });
    expect(result.best_efforts.find((effort) => effort.distance === "1k")).toMatchObject({ activity_id: 6, from_race: true });
    expect(result.notes.join(" ")).toMatch(/2 of 5 runs left out/);
  });

  it("predicts from heart rate on steady runs, leaving out interval sessions", () => {
    const result = runningPerformance(inputs);
    const expected = (heartRateVdot(2.74, 150) + heartRateVdot(2.891, 156)) / 2;
    expect(result.fitness.used_for_predictions).toBe("heart_rate");
    expect(result.fitness.heart_rate).toMatchObject({ runs: 2, max_hr_used: 200, resting_hr_used: 51.6 });
    expect(result.vdot).toBeCloseTo(expected, 1);
    const tenK = result.predictions.find((prediction) => prediction.distance === "10k");
    expect(tenK?.time).toBe(formatClock(raceTimeForVdot(expected, 10000)));
    expect(tenK?.riegel).toBeNull();
    expect(result.notes[0]).toContain("max HR 200 and resting HR 51.6;");
  });

  it("keeps the training-floor prediction next to the main one, and it is slower", () => {
    const result = runningPerformance(inputs);
    const tenK = result.predictions.find((prediction) => prediction.distance === "10k");
    expect(result.fitness.training_floor).toMatchObject({ distance: "10k", time: "0:58:23" });
    expect(tenK?.training_floor).toBe(formatClock(raceTimeForVdot(vdot(10000, 3503.08), 10000)));
    expect(tenK?.training_floor && tenK.time && tenK.training_floor > tenK.time).toBe(true);
  });

  it("prefers a run marked as a race, with Riegel alongside VDOT", () => {
    const race = run(6, "2026-11-20", { distance: 10000, duration: 2788, averageSpeed: 3.587, averageHR: 178, eventType: { typeKey: "race" } });
    const result = runningPerformance({ ...inputs, activities: [...training, race] });
    expect(result.fitness.used_for_predictions).toBe("race");
    expect(result.fitness.race).toMatchObject({ activity_id: 6, distance_km: 10, time: "0:46:28" });
    expect(result.vdot).toBeCloseTo(vdot(10000, 2788), 1);
    const half = result.predictions.find((prediction) => prediction.distance === "half marathon");
    expect(half?.riegel).toBe(formatClock(riegel(2788, 10000, 21097.5)));
  });

  it("falls back to the training floor when there is no heart-rate data, and says so", () => {
    const result = runningPerformance({ ...inputs, heartRate: null });
    expect(result.fitness.used_for_predictions).toBe("training_floor");
    expect(result.notes.join(" ")).toMatch(/floor/);
  });

  it("compares upcoming goals with the prediction", () => {
    const goal: RaceGoal = { id: 1, name: "Spring half", date: "2027-03-21", distanceM: 21097.5, targetS: 6300 };
    const [comparison] = runningPerformance({ ...inputs, goals: [goal] }).goals;
    expect(comparison).toMatchObject({ id: 1, target_time: "1:45:00", days_to_go: 104 });
    expect(comparison?.vdot_needed).toBeCloseTo(vdot(21097.5, 6300), 1);
    expect(comparison?.gap_s).toBeGreaterThan(0);
  });

  it("lists efficiency and decoupling for runs of 20 minutes or more, oldest first", () => {
    const result = runningPerformance(inputs);
    expect(result.efficiency_trend.map((entry) => [entry.activity_id, entry.pace_variability_pct])).toEqual([
      [1, 12.8],
      [2, 29],
      [3, 5],
    ]);
  });

  it("says so when there are no runs to learn from", () => {
    const result = runningPerformance({ ...inputs, activities: [training[4] as SummarizedActivity] });
    expect(result).toMatchObject({ best_efforts: [], vdot: null, predictions: [], training_paces: null });
    expect(result.fitness.used_for_predictions).toBeNull();
    expect(result.notes).toContain("No runs in the last 90 days.");
  });
});

function formatClock(seconds: number): string {
  const total = Math.round(seconds);
  return `${String(Math.floor(total / 3600))}:${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
