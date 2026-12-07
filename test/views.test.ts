import { describe, expect, it } from "vitest";
import type { SummarizedActivity } from "../src/garmin/schemas.js";
import { weeklyReport } from "../src/reports.js";
import { activityListItem, hrvView, metricFields } from "../src/views.js";

function activity(overrides: Partial<SummarizedActivity> & Pick<SummarizedActivity, "activityId">): SummarizedActivity {
  return {
    startTimeGMT: "2026-12-01 06:00:00",
    activityType: { typeKey: "running" },
    ...overrides,
  };
}

describe("metricFields", () => {
  it("keeps numeric metrics and known labels, dropping coordinates, free text and nested objects", () => {
    const summary = {
      distance: 5000,
      averageHR: 150,
      isDecoDive: false,
      startLatitude: 49.4,
      endLongitude: 2.6,
      startLat: 49.4,
      activityName: "Morning run",
      description: "Ran past my house",
      startTimeLocal: "2026-12-06T12:33:10.0",
      trainingEffectLabel: "AEROBIC_BASE",
      unitOfPoolLength: { unitKey: "meter" },
      photos: ["https://example.com/me.jpg"],
    };
    expect(metricFields(summary)).toEqual({
      distance: 5000,
      averageHR: 150,
      isDecoDive: false,
      trainingEffectLabel: "AEROBIC_BASE",
    });
  });
});

describe("activityListItem", () => {
  it("renders Madrid local time, km and pace without the activity name", () => {
    const item = activityListItem(
      activity({
        activityId: 7,
        startTimeGMT: "2026-12-06 11:33:10",
        duration: 4525.7,
        distance: 13085.74,
        averageSpeed: 2.891,
        averageHR: 156,
        maxHR: 172,
        calories: 900,
        activityName: "Private name",
      }),
    );
    expect(item).toEqual({
      id: 7,
      date: "2026-12-06",
      start_time: "2026-12-06T12:33:10+01:00",
      type: "running",
      duration_s: 4526,
      duration: "1:15:26",
      distance_km: 13.09,
      avg_pace: "5:46/km",
      avg_hr: 156,
      max_hr: 172,
      calories: 900,
    });
  });
});

describe("activity pace", () => {
  it("gives pace for running, walking and hiking types", () => {
    for (const typeKey of ["running", "trail_running", "treadmill_running", "walking", "hiking"]) {
      const item = activityListItem(
        activity({ activityId: 1, activityType: { typeKey }, distance: 5000, averageSpeed: 2.5 }),
      );
      expect(item.avg_pace, typeKey).toBe("6:40/km");
    }
  });

  it("omits pace for sports where it is meaningless, such as padel", () => {
    const padel = activityListItem(
      activity({ activityId: 2, activityType: { typeKey: "paddelball" }, distance: 480, averageSpeed: 0.099 }),
    );
    expect(padel).toMatchObject({ distance_km: 0.48, avg_pace: null });
  });
});

describe("hrvView", () => {
  it("computes the rolling mean over the 7 calendar nights ending each date, skipping missing nights", () => {
    const dates = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"];
    const nights = [
      { calendarDate: "2026-12-01", lastNightAvg: 60 },
      { calendarDate: "2026-12-02", lastNightAvg: 70 },
      { calendarDate: "2026-12-04", lastNightAvg: 80 },
      { calendarDate: "2026-12-08", lastNightAvg: 90 },
    ];
    const view = hrvView(nights, dates);
    expect(view.map((night) => night.rolling_7_night_mean_ms)).toEqual([60, 65, 65, 70, 70, 70, 70, 80]);
    expect(view[7]?.rolling_7_night_count).toBe(3);
    expect(view[2]?.last_night_avg_ms).toBeNull();
  });
});

describe("weeklyReport", () => {
  const report = weeklyReport({
    weekStart: "2026-11-30",
    activities: [
      activity({ activityId: 1, duration: 1800, distance: 5000, averageHR: 150, hrTimeInZone_2: 600, hrTimeInZone_3: 1200 }),
      activity({
        activityId: 2,
        startTimeGMT: "2026-12-03 07:00:00",
        activityType: { typeKey: "trail_running" },
        duration: 4000,
        distance: 12000,
        averageHR: 145,
        hrTimeInZone_2: 4000,
      }),
      activity({ activityId: 3, activityType: { typeKey: "strength_training" }, duration: 3000, hrTimeInZone_1: 3000 }),
    ],
    sleep: [
      { calendarDate: "2026-12-01", sleepTimeSeconds: 25200, sleepScores: { overall: { value: 80 } } },
      { calendarDate: "2026-12-02", sleepTimeSeconds: 28800, sleepScores: { overall: { value: 90 } } },
    ],
    dailySummaries: [
      { calendarDate: "2026-12-01", heartRate: { restingValue: 50 } },
      { calendarDate: "2026-12-02", heartRate: { restingValue: 52 } },
    ],
    hrv: [
      { calendarDate: "2026-11-10", lastNightAvg: 60 },
      { calendarDate: "2026-11-20", lastNightAvg: 70 },
      { calendarDate: "2026-12-01", lastNightAvg: 72 },
      { calendarDate: "2026-12-02", lastNightAvg: 78 },
    ],
  });

  it("counts only running activity types toward running totals", () => {
    expect(report.running.run_count).toBe(2);
    expect(report.running.distance_km).toBe(17);
  });

  it("picks the longest run by duration with its average HR", () => {
    expect(report.running.longest_run).toMatchObject({ id: 2, duration: "1:06:40", avg_hr: 145 });
  });

  it("sums time per HR zone across all activities", () => {
    expect(report.hr_zones.map((zone) => zone.seconds)).toEqual([3000, 4600, 1200, 0, 0]);
  });

  it("averages sleep and resting HR", () => {
    expect(report.sleep).toMatchObject({ nights: 2, avg_duration: "7:30:00", avg_score: 85 });
    expect(report.avg_resting_hr).toBe(51);
  });

  it("compares this week's HRV with the previous four weeks", () => {
    expect(report.hrv).toEqual({
      this_week_avg_ms: 75,
      previous_4_weeks_avg_ms: 65,
      change_ms: 10,
      change_pct: 15.4,
      nights_this_week: 2,
      nights_previous_4_weeks: 2,
    });
  });
});
