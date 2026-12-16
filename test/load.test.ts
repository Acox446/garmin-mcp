import { describe, expect, it } from "vitest";
import { trainingLoad } from "../src/analytics/load.js";
import { eachDate } from "../src/dates.js";
import type { SummarizedActivity } from "../src/garmin/schemas.js";

function session(date: string, load: number, zoneMinutes: number[] = []): SummarizedActivity {
  const [z1, z2, z3, z4, z5] = zoneMinutes.map((minutes) => minutes * 60);
  return {
    activityId: Math.floor(Math.random() * 1e9),
    startTimeGMT: `${date} 07:00:00`,
    activityType: { typeKey: "running" },
    activityTrainingLoad: load,
    hrTimeInZone_1: z1,
    hrTimeInZone_2: z2,
    hrTimeInZone_3: z3,
    hrTimeInZone_4: z4,
    hrTimeInZone_5: z5,
  };
}

const CTL_STEP = 1 - Math.exp(-1 / 42);
const ATL_STEP = 1 - Math.exp(-1 / 7);

describe("trainingLoad", () => {
  it("builds fitness and fatigue as bias-corrected exponential averages from the first day of history", () => {
    const result = trainingLoad({ asOf: "2026-12-02", loadThrough: "2026-12-02", historyStart: "2026-12-01", activities: [session("2026-12-01", 100)] });
    const corrected = (step: number) => (100 * step * (1 - step)) / (1 - (1 - step) ** 2);
    expect(result.fitness_ctl).toBeCloseTo(corrected(CTL_STEP), 1);
    expect(result.fatigue_atl).toBeCloseTo(corrected(ATL_STEP), 1);
    expect(result.form_tsb).toBe(0);
    expect(result.history_days).toBe(2);
  });

  it("does not report a load spike or deep fatigue while history is still short but training is steady", () => {
    const week = [5.9, 82.4, 137.7, 138.5, 11.7, 127.1, 134];
    for (let days = 28; days <= 50; days++) {
      const activities = Array.from({ length: days }, (_, day) =>
        session(new Date(Date.UTC(2026, 10, 30 + day)).toISOString().slice(0, 10), week[day % 7] ?? 0),
      );
      const asOf = new Date(Date.UTC(2026, 10, 30 + days - 1)).toISOString().slice(0, 10);
      const result = trainingLoad({ asOf, loadThrough: asOf, historyStart: "2026-11-30", activities });
      expect(result.load_spike, `day ${String(days)}`).toBe(false);
      expect(result.form_tsb, `day ${String(days)}`).toBeGreaterThan(-30);
    }
  });

  it("converges on a steady daily load", () => {
    const activities = Array.from({ length: 400 }, (_, day) =>
      session(new Date(Date.UTC(2025, 9, 1 + day)).toISOString().slice(0, 10), 50),
    );
    const result = trainingLoad({ asOf: "2026-11-04", loadThrough: "2026-11-04", historyStart: "2025-10-01", activities });
    expect(result.fitness_ctl).toBeCloseTo(50, 0);
    expect(result.fatigue_atl).toBeCloseTo(50, 0);
    expect(result.acute_chronic_ratio).toBeCloseTo(1, 1);
    expect(result.load_spike).toBe(false);
    expect(result.notes).toEqual([]);
  });

  it("sums several sessions on one day and counts rest days as zero", () => {
    const result = trainingLoad({
      asOf: "2026-12-07",
      loadThrough: "2026-12-07",
      historyStart: "2026-12-01",
      activities: [session("2026-12-01", 100), session("2026-12-03", 60), session("2026-12-03", 40), session("2026-12-05", 100)],
    });
    expect(result.last_14_days.map((day) => day.load)).toEqual([100, 0, 100, 0, 100, 0, 0]);
    expect(result.load_7d).toBe(300);
  });

  it("computes Foster monotony and strain over the last 7 days", () => {
    const result = trainingLoad({
      asOf: "2026-12-07",
      loadThrough: "2026-12-07",
      historyStart: "2026-12-01",
      activities: ["2026-12-01", "2026-12-03", "2026-12-05", "2026-12-07"].map((date) => session(date, 100)),
    });
    const mean = 400 / 7;
    const sd = Math.sqrt((4 * (100 - mean) ** 2 + 3 * mean ** 2) / 7);
    expect(result.monotony_7d).toBeCloseTo(mean / sd, 2);
    expect(result.strain_7d).toBeCloseTo(400 * (mean / sd), 0);
  });

  it("splits heart-rate time into low (zones 1-2), moderate (3) and high (4-5) intensity", () => {
    const result = trainingLoad({
      asOf: "2026-12-07",
      loadThrough: "2026-12-07",
      historyStart: "2026-12-01",
      activities: [session("2026-12-06", 100, [10, 50, 30, 8, 2])],
    });
    expect(result.intensity_7d).toEqual({ minutes: 100, low_pct: 60, moderate_pct: 30, high_pct: 10 });
  });

  it("withholds the ramp, the ratio and flags while history is too short, and says why", () => {
    const result = trainingLoad({ asOf: "2026-12-07", loadThrough: "2026-12-07", historyStart: "2026-11-30", activities: [session("2026-12-06", 134)] });
    expect(result.ramp_7d).toBeNull();
    expect(result.acute_chronic_ratio).toBeNull();
    expect(result.load_spike).toBeNull();
    expect(result.notes).toEqual([
      "Fitness (CTL) and form (TSB) need about 42 days of history to be stable; there are 8.",
      "The 7-day ramp, acute:chronic ratio and load-spike flag need 28 days of history; there are 8.",
    ]);
  });

  it("reports the 7-day change in fitness from 28 days of history, not from 27", () => {
    const dates = eachDate({ start: "2026-11-10", end: "2026-12-07" });
    const loads = dates.map((_, index) => (index < 21 ? 100 : 200));
    const activities = dates.map((date, index) => session(date, loads[index] ?? 0));
    expect(trainingLoad({ asOf: "2026-12-06", loadThrough: "2026-12-06", historyStart: "2026-11-10", activities }).ramp_7d).toBeNull();
    const result = trainingLoad({ asOf: "2026-12-07", loadThrough: "2026-12-07", historyStart: "2026-11-10", activities });
    const weights = loads.map((_, index) => (1 - CTL_STEP) ** (loads.length - 1 - index));
    const weightedMean =
      loads.reduce((sum, load, index) => sum + load * (weights[index] ?? 0), 0) / weights.reduce((sum, weight) => sum + weight, 0);
    expect(result.ramp_7d).toBeCloseTo(weightedMean - 100, 1);
  });

  it("leaves a day without training load yet out of every figure but form, and says so", () => {
    const activities = eachDate({ start: "2026-11-03", end: "2026-12-06" }).map((date, index) =>
      session(date, 40 + (index % 5) * 30, [10 + index, 0, index % 3, (index % 4) * 5]),
    );
    const inputs = { historyStart: "2026-11-03", activities };
    const evening = trainingLoad({ ...inputs, asOf: "2026-12-07", loadThrough: "2026-12-07" });
    const yesterday = trainingLoad({ ...inputs, asOf: "2026-12-06", loadThrough: "2026-12-06" });
    const { as_of, form_tsb, notes, ...figures } = trainingLoad({ ...inputs, asOf: "2026-12-07", loadThrough: "2026-12-06" });
    const { as_of: yesterdayAsOf, form_tsb: yesterdayForm, notes: yesterdayNotes, ...yesterdayFigures } = yesterday;
    expect(figures).toEqual(yesterdayFigures);
    expect(figures.ramp_7d).not.toBeNull();
    expect(figures.monotony_7d).not.toBeNull();
    expect(as_of).toBe("2026-12-07");
    expect(form_tsb).toBe(evening.form_tsb);
    expect(figures.fatigue_atl).toBeGreaterThan(evening.fatigue_atl);
    expect(notes).toEqual([
      "2026-12-07 has no training load yet, so every figure runs through 2026-12-06; 2026-12-07 is counted once it has an activity with training load or is over.",
      ...yesterdayNotes,
    ]);
  });

  it("ignores sessions before the first day of history", () => {
    const result = trainingLoad({ asOf: "2026-12-02", loadThrough: "2026-12-02", historyStart: "2026-12-02", activities: [session("2026-12-01", 500)] });
    expect(result.fitness_ctl).toBe(0);
  });
});
