import { describe, expect, it } from "vitest";
import { dailyLoad, trainingLoad } from "../src/analytics/load.js";
import { hrvChart, hrZonesChart } from "../src/charts.js";
import type { HrvSummary, SummarizedActivity } from "../src/garmin/schemas.js";

function night(calendarDate: string, lastNightAvg: number, baseline?: HrvSummary["baseline"]): HrvSummary {
  return { calendarDate, lastNightAvg, ...(baseline ? { baseline } : {}) };
}

let nextActivityId = 1;

function activity(date: string, zoneMinutes: number[], load = 0): SummarizedActivity {
  const [z1, z2, z3, z4, z5] = zoneMinutes.map((minutes) => minutes * 60);
  return {
    activityId: nextActivityId++,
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

describe("hrvChart", () => {
  it("plots each night in the range with a 7-night mean that includes the nights before it", () => {
    const baseline = { lowUpper: 40, balancedLow: 45, balancedUpper: 60 };
    const chart = hrvChart(
      [night("2026-11-30", 40), night("2026-12-05", 50), night("2026-12-06", 60, baseline)],
      { start: "2026-12-06", end: "2026-12-07" },
    );
    expect(chart.nights).toEqual([
      { date: "2026-12-06", last_night_avg_ms: 60, rolling_7_night_mean_ms: 50, balanced_from_ms: 45, balanced_to_ms: 60 },
      { date: "2026-12-07", last_night_avg_ms: null, rolling_7_night_mean_ms: 55, balanced_from_ms: null, balanced_to_ms: null },
    ]);
  });
});

describe("hrZonesChart", () => {
  it("adds up minutes per zone for each Monday-to-Sunday week the range touches, counting the days it covers", () => {
    const chart = hrZonesChart(
      [activity("2026-12-02", [10, 20, 5, 0, 0]), activity("2026-12-06", [5, 30, 10, 8, 2]), activity("2026-12-08", [0, 45])],
      { start: "2026-12-02", end: "2026-12-08" },
    );
    expect(chart.weeks).toEqual([
      { week_start: "2026-11-30", days_in_range: 5, zone_minutes: [15, 50, 15, 8, 2] },
      { week_start: "2026-12-07", days_in_range: 2, zone_minutes: [0, 45, 0, 0, 0] },
    ]);
  });

  it("keeps weeks without activities as zero", () => {
    const chart = hrZonesChart([], { start: "2026-12-07", end: "2026-12-13" });
    expect(chart.weeks).toEqual([{ week_start: "2026-12-07", days_in_range: 7, zone_minutes: [0, 0, 0, 0, 0] }]);
  });
});

describe("dailyLoad", () => {
  it("gives one point per day of history that ends on the same fitness, fatigue and form as trainingLoad", () => {
    const inputs = {
      asOf: "2026-12-08",
      historyStart: "2026-12-01",
      activities: [activity("2026-12-01", [], 120), activity("2026-12-03", [], 80), activity("2026-12-07", [], 150)],
    };
    const days = dailyLoad(inputs);
    const status = trainingLoad(inputs);
    expect(days).toHaveLength(8);
    expect(days[0]).toMatchObject({ date: "2026-12-01", load: 120, form_tsb: 0 });
    expect(days.at(-1)).toEqual({
      date: "2026-12-08",
      load: 0,
      fitness_ctl: status.fitness_ctl,
      fatigue_atl: status.fatigue_atl,
      form_tsb: status.form_tsb,
    });
  });
});
