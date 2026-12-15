import { describe, expect, it } from "vitest";
import { raceTimeForVdot, riegel, runningPerformance, trainingPaces, vdot } from "../src/analytics/running.js";
import type { SummarizedActivity } from "../src/garmin/schemas.js";
import type { RunAnalysis } from "../src/fit.js";
import type { RaceGoal } from "../src/goals.js";
import { runningSummary } from "../src/insights.js";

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

function analysis(movingMinutes: number, paceVariability: number, efforts: Record<number, number> = {}): RunAnalysis {
  return {
    moving_minutes: movingMinutes,
    efficiency_factor: 1.1,
    ef_first_half: null,
    ef_second_half: null,
    decoupling_pct: 2,
    hr_drift_bpm: null,
    pace_variability_pct: paceVariability,
    best_efforts: Object.entries(efforts).map(([meters, seconds]) => ({ meters: Number(meters), seconds })),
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
    run(1, "2026-12-01", { distance: 5330, averageSpeed: 2.74, averageHR: 150 }),
    run(2, "2026-12-02", { distance: 7280, averageSpeed: 2.91, averageHR: 156 }),
    run(3, "2026-12-06", { distance: 13085, averageSpeed: 2.891, averageHR: 156 }),
    run(4, "2026-12-05", {}, "walking"),
    run(5, "2026-12-05", {}, "paddelball"),
  ];
  const analyses = new Map([
    [1, analysis(31.8, 12.8, { 1000: 320.96, 5000: 1801.46 })],
    [2, analysis(41.3, 29, { 1000: 270.66 })],
    [3, analysis(76, 5, { 1000: 309.96, 5000: 1731.53, 10000: 3503.08 })],
    [4, analysis(30, 3, { 1000: 200, 5000: 1000 })],
  ]);
  const inputs = { asOf: "2026-12-07", activities: training, goals: [], analyses, heartRate: HEART_RATE };
  const tempo = run(6, "2026-12-07", { distance: 10446, averageSpeed: 3.19, averageHR: 160 });
  const withTempo = {
    ...inputs,
    activities: [...training, tempo],
    analyses: new Map([...analyses, [6, analysis(55, 21.3, { 1000: 254.36, 5000: 1308.66 })]]),
  };

  it("takes each distance's fastest rest-free stretch from the runs' files, including a rep inside an interval session", () => {
    const result = runningPerformance(inputs);
    expect(result.best_efforts.map((effort) => [effort.distance, effort.time, effort.activity_id, effort.from_race])).toEqual([
      ["1k", "0:04:31", 2, false],
      ["5k", "0:28:52", 3, false],
      ["10k", "0:58:23", 3, false],
    ]);
    expect(result.runs_considered).toBe(3);
  });

  it("predicts from heart rate on steady runs when that beats the best effort, leaving out interval sessions", () => {
    const result = runningPerformance(inputs);
    const expected = (heartRateVdot(2.74, 150) + heartRateVdot(2.891, 156)) / 2;
    expect(result.fitness.used_for_predictions).toBe("heart_rate");
    expect(result.fitness.heart_rate).toMatchObject({ runs: 2, max_hr_used: 200, resting_hr_used: 51.6 });
    expect(result.vdot).toBeCloseTo(expected, 1);
    const tenK = result.predictions.find((prediction) => prediction.distance === "10k");
    expect(tenK?.time).toBe(formatClock(raceTimeForVdot(expected, 10000)));
    expect(tenK?.from_heart_rate).toBe(tenK?.time);
    expect(tenK?.from_best_effort).toBe(formatClock(raceTimeForVdot(vdot(10000, 3503.08), 10000)));
    expect(tenK?.riegel).toBeNull();
    expect(result.notes[0]).toContain("max HR 200 and resting HR 51.6;");
  });

  it("predicts from the best continuous effort of 5 km or more when it beats heart rate", () => {
    const result = runningPerformance(withTempo);
    expect(result.fitness.used_for_predictions).toBe("best_effort");
    expect(result.fitness.best_effort).toMatchObject({ distance: "5k", time: "0:21:49", activity_id: 6 });
    expect(result.vdot).toBeCloseTo(vdot(5000, 1308.66), 1);
    const tenK = result.predictions.find((prediction) => prediction.distance === "10k");
    expect(tenK?.time).toBe(formatClock(raceTimeForVdot(vdot(5000, 1308.66), 10000)));
    expect(tenK?.from_heart_rate && tenK.time && tenK.from_heart_rate > tenK.time).toBe(true);
    expect(result.notes[0]).toBe(
      "Predictions come from your fastest continuous 5k (0:21:49 on 2026-12-07), which beats the heart-rate estimate. A training effort is rarely all-out, so you can likely race a little faster.",
    );
  });

  it("does not predict from a best effort shorter than 5 km", () => {
    const result = runningPerformance({ ...inputs, activities: [training[1] as SummarizedActivity], heartRate: null });
    expect(result.best_efforts).toHaveLength(1);
    expect(result.fitness.used_for_predictions).toBeNull();
    expect(result.predictions).toEqual([]);
  });

  it("prefers a run marked as a race, with Riegel alongside VDOT", () => {
    const race = run(7, "2026-11-20", { distance: 10000, duration: 2788, averageSpeed: 3.587, averageHR: 178, eventType: { typeKey: "race" } });
    const result = runningPerformance({
      ...withTempo,
      activities: [...withTempo.activities, race],
      analyses: new Map([...withTempo.analyses, [7, analysis(46.5, 2, { 10000: 2788 })]]),
    });
    expect(result.best_efforts.find((effort) => effort.distance === "10k")).toMatchObject({ activity_id: 7, from_race: true });
    expect(result.fitness.used_for_predictions).toBe("race");
    expect(result.fitness.race).toMatchObject({ activity_id: 7, distance_km: 10, time: "0:46:28" });
    expect(result.vdot).toBeCloseTo(vdot(10000, 2788), 1);
    const half = result.predictions.find((prediction) => prediction.distance === "half marathon");
    expect(half?.riegel).toBe(formatClock(riegel(2788, 10000, 21097.5)));
  });

  it("falls back to the best effort when there is no heart-rate data", () => {
    const result = runningPerformance({ ...inputs, heartRate: null });
    expect(result.fitness.used_for_predictions).toBe("best_effort");
    expect(result.fitness.best_effort).toMatchObject({ distance: "10k", time: "0:58:23" });
    expect(result.notes[0]).toBe(
      "Predictions come from your fastest continuous 10k (0:58:23 on 2026-12-06). A training effort is rarely all-out, so you can likely race a little faster.",
    );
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

  it("keeps the 5 most recent runs of the efficiency trend in the summary, counts them all, and drops the method", () => {
    const runs = Array.from({ length: 7 }, (_, index) => run(10 + index, `2026-11-2${String(index)}`, { distance: 8000 }));
    const report = runningPerformance({
      ...inputs,
      activities: runs,
      analyses: new Map(runs.map((entry) => [entry.activityId, analysis(40, 5)])),
    });
    const { efficiency_trend_runs, ...summary } = runningSummary(report);
    expect(summary.efficiency_trend.map((entry) => entry.activity_id)).toEqual([12, 13, 14, 15, 16]);
    expect(efficiency_trend_runs).toBe(7);
    expect({ ...summary, efficiency_trend: report.efficiency_trend, method: report.method }).toEqual(report);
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
