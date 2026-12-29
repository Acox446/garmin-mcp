import { describe, expect, it } from "vitest";
import type { SummarizedActivity } from "../src/garmin/schemas.js";
import { weeklyReport } from "../src/reports.js";
import { activityListItem, activityView, dailySummaryView, hrvView, metricFields, sleepView } from "../src/views.js";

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
      training_load: null,
      aerobic_te: null,
      anaerobic_te: null,
    });
  });

  it("adds Garmin's training load and training effect", () => {
    const item = activityListItem(
      activity({ activityId: 8, activityTrainingLoad: 134.0098, aerobicTrainingEffect: 3.9000001, anaerobicTrainingEffect: 0 }),
    );
    expect(item).toMatchObject({ training_load: 134, aerobic_te: 3.9, anaerobic_te: 0 });
  });
});

describe("activityView", () => {
  const run = activity({
    activityId: 25310231686,
    startTimeGMT: "2026-12-06 11:33:10",
    duration: 4525.7,
    distance: 13085.74,
    averageSpeed: 2.891,
    activityTrainingLoad: 134.0098,
    aerobicTrainingEffect: 3.9000001,
    anaerobicTrainingEffect: 0,
    trainingEffectLabel: "AEROBIC_BASE",
    aerobicTrainingEffectMessage: "IMPROVING_AEROBIC_ENDURANCE_9",
    eventType: { typeKey: "uncategorized" },
    pr: true,
    elevationGain: 27,
    elevationLoss: 33,
    avgGradeAdjustedSpeed: 2.89,
    averageRunningCadenceInStepsPerMinute: 157.67,
    avgStrideLength: 109.91,
    avgGroundContactTime: 283.3,
    avgVerticalOscillation: 9.83,
    avgVerticalRatio: 8.95,
    avgPower: 308,
    maxPower: 413,
    normPower: 310,
    movingDuration: 4522.06,
    elapsedDuration: 4563.45,
    differenceBodyBattery: -21,
    waterEstimated: 1256,
    fastestSplit_1000: 309.96,
    fastestSplit_1609: 528.56,
    fastestSplit_5000: 1731.53,
    fastestSplit_10000: 3503.08,
    ownerProfileImageUrlSmall: "https://connect.garmin.com/images/avatars/me.png",
  });
  const detail = {
    activityId: 25310231686,
    activityTypeDTO: { typeKey: "running" },
    summaryDTO: { startTimeGMT: "2026-12-06T11:33:10.0", directWorkoutRpe: 60, directWorkoutFeel: 25, startLatitude: 40.4 },
    splitSummaries: [],
  };

  it("groups training, running metrics and best efforts for a run", () => {
    const view = activityView(run, detail);
    expect(view).toMatchObject({ training_load: 134, aerobic_te: 3.9, anaerobic_te: 0 });
    expect(view.training).toEqual({
      label: "AEROBIC_BASE",
      aerobic_message: "IMPROVING_AEROBIC_ENDURANCE_9",
      anaerobic_message: null,
      rpe: 6,
      feel: "weak",
    });
    expect(view.running).toEqual({
      grade_adjusted_pace: "5:46/km",
      cadence_spm: 158,
      stride_length_m: 1.1,
      ground_contact_ms: 283,
      vertical_oscillation_cm: 9.8,
      vertical_ratio_pct: 9,
    });
    expect(view.power).toEqual({ avg_w: 308, max_w: 413, normalized_w: 310 });
    expect(view.best_efforts).toEqual({ "1k": "0:05:10", "1 mile": "0:08:49", "5k": "0:28:52", "10k": "0:58:23" });
    expect(view).toMatchObject({
      event_type: "uncategorized",
      set_personal_record: true,
      moving_duration: "1:15:22",
      elapsed_duration: "1:16:03",
      avg_speed_kmh: null,
      elevation_gain_m: 27,
      elevation_loss_m: 33,
      body_battery_change: -21,
      sweat_loss_ml: 1256,
    });
  });

  it("leaves out raw Garmin fields, coordinates and profile images", () => {
    const text = JSON.stringify(activityView(run, detail));
    expect(text).not.toMatch(/startLatitude|40\.4|avatars|summaryDTO/);
    expect(activityView(run, detail)).not.toHaveProperty("summary");
  });

  it("has no running block or best efforts for a strength session", () => {
    const strength = activity({ activityId: 3, activityType: { typeKey: "strength_training" }, activityTrainingLoad: 11.7 });
    const view = activityView(strength, { ...detail, summaryDTO: { startTimeGMT: "2026-12-04T19:05:05.0" } });
    expect(view).toMatchObject({
      running: null,
      best_efforts: null,
      power: null,
      set_personal_record: null,
      training_load: 11.7,
      training: { rpe: null, feel: null },
    });
  });

  it("gives speed in km/h and power for a ride", () => {
    const ride = activity({
      activityId: 4,
      activityType: { typeKey: "road_biking" },
      distance: 40000,
      averageSpeed: 7.5,
      avgPower: 190,
    });
    const view = activityView(ride, { ...detail, summaryDTO: { startTimeGMT: "2026-12-04T09:00:00.0" } });
    expect(view).toMatchObject({ avg_pace: null, avg_speed_kmh: 27, power: { avg_w: 190, max_w: null } });
  });

  it("gives no speed or moving time for padel, where the recorded distance is court drift", () => {
    const padel = activity({
      activityId: 5,
      activityType: { typeKey: "paddelball" },
      distance: 478.8,
      averageSpeed: 0.099,
      movingDuration: 382,
      elapsedDuration: 4819,
    });
    const view = activityView(padel, { ...detail, summaryDTO: { startTimeGMT: "2026-12-05T17:40:41.0" } });
    expect(view).toMatchObject({ avg_speed_kmh: null, moving_duration: null, elapsed_duration: "1:20:19" });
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
  it("gives the log-scale mean of the 7 calendar nights ending each date, once 3 of them have a value", () => {
    const dates = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"];
    const nights = [
      { calendarDate: "2026-12-01", lastNightAvg: 60 },
      { calendarDate: "2026-12-02", lastNightAvg: 70 },
      { calendarDate: "2026-12-04", lastNightAvg: 80 },
      { calendarDate: "2026-12-08", lastNightAvg: 90 },
    ];
    const view = hrvView(nights, dates);
    expect(view.map((night) => night.rolling_7_night_mean_ms)).toEqual([null, null, null, 69.5, 69.5, 69.5, 69.5, 79.6]);
    expect(view[7]?.rolling_7_night_count).toBe(3);
    expect(view[2]?.last_night_avg_ms).toBeNull();
  });
});

describe("weeklyReport", () => {
  const report = weeklyReport({
    weekStart: "2026-11-30",
    planOutcomes: [],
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

describe("sleepView", () => {
  const night = {
    calendarDate: "2026-12-07",
    sleepTimeSeconds: 27660,
    deepSleepSeconds: 6420,
    lightSleepSeconds: 16440,
    remSleepSeconds: 4800,
    awakeSleepSeconds: 540,
    sleepStartTimestampGMT: Date.parse("2026-12-06T22:55:58Z"),
    sleepEndTimestampGMT: Date.parse("2026-12-07T06:45:58Z"),
    napTimeSeconds: 0,
    averageRespirationValue: 14,
    lowestRespirationValue: 10,
    highestRespirationValue: 19,
    awakeCount: 1,
    avgSleepStress: 12,
    avgHeartRate: 54,
    sleepScoreFeedback: "POSITIVE_LONG_AND_DEEP",
    sleepScores: {
      overall: { value: 89, qualifierKey: "GOOD" },
      totalDuration: { qualifierKey: "EXCELLENT" },
      remPercentage: { value: 17, qualifierKey: "FAIR" },
      deepPercentage: { value: 23, qualifierKey: "EXCELLENT" },
    },
    sleepNeed: { baseline: 480, actual: 480, feedback: "NO_CHANGE_BALANCED", deviceId: 1234567890 },
    nextSleepNeed: { baseline: 480, actual: 460, feedback: "DECREASED" },
  };

  it("adds breathing, sleep stress, heart rate, Garmin's sleep need and score factors", () => {
    expect(sleepView(night)).toMatchObject({
      score: 89,
      score_quality: "GOOD",
      score_feedback: "POSITIVE_LONG_AND_DEEP",
      score_factors: { total_duration: "EXCELLENT", rem_percentage: "FAIR", deep_percentage: "EXCELLENT" },
      breathing_per_min: { avg: 14, min: 10, max: 19 },
      avg_sleep_stress: 12,
      avg_hr: 54,
      awake_count: 1,
      nap_s: 0,
      sleep_need_min: 480,
      sleep_need_feedback: "NO_CHANGE_BALANCED",
      next_night_sleep_need_min: 460,
    });
  });

  it("leaves device identifiers out", () => {
    expect(JSON.stringify(sleepView(night))).not.toContain("1234567890");
  });

  it("uses nulls when Garmin has no sleep need or breathing data for the night", () => {
    const bare = sleepView({ calendarDate: "2026-12-01", sleepTimeSeconds: 25000 });
    expect(bare).toMatchObject({
      breathing_per_min: null,
      sleep_need_min: null,
      next_night_sleep_need_min: null,
      score_factors: null,
    });
  });

  it("treats Garmin's NONE placeholder as no value", () => {
    const view = sleepView({
      calendarDate: "2026-12-01",
      sleepScoreFeedback: "NONE",
      sleepNeed: { actual: 480, feedback: "NONE" },
    });
    expect(view).toMatchObject({ score_feedback: null, sleep_need_feedback: null });
    const [hrv] = hrvView([{ calendarDate: "2026-12-01", status: "NONE", feedbackPhrase: "NONE" }], ["2026-12-01"]);
    expect(hrv).toMatchObject({ status: null, garmin_feedback: null });
  });
});

describe("dailySummaryView", () => {
  const day = {
    calendarDate: "2026-12-06",
    heartRate: { restingValue: 52 },
    stress: {
      avgLevel: 23,
      maxLevel: 88,
      qualifier: "calm",
      restDurationInMillis: 49_140_000,
      uncategorizedDurationInMillis: 8_640_000,
      lowStressDurationInMillis: 10_380_000,
      mediumStressDurationInMillis: 4_380_000,
      highStressDurationInMillis: 1_080_000,
      activityDurationInMillis: 12_660_000,
    },
    bodyBattery: {
      minValue: 17,
      maxValue: 82,
      chargedValue: 71,
      drainedValue: 48,
      latestValue: 42,
      activityEvents: [
        {
          eventType: "SLEEP",
          eventStartTimeGmt: "2026-12-05T23:51:49.0",
          durationInMillis: 32_040_000,
          bodyBatteryImpact: 65,
          shortFeedback: "NONE",
          deviceId: 1234567890,
        },
        {
          eventType: "ACTIVITY",
          eventStartTimeGmt: "2026-12-06T11:33:10.0",
          durationInMillis: 4_560_000,
          bodyBatteryImpact: -21,
          shortFeedback: "IMPROVING_AEROBIC_ENDURANCE",
        },
      ],
    },
    respiration: { avgValue: 14, minValue: 6, maxValue: 24 },
    calories: { burnedActive: 1038, burnedTotal: 3127 },
  };

  it("adds breathing, stress minutes per band, calories and Body Battery events", () => {
    expect(dailySummaryView(day)).toMatchObject({
      breathing_per_min: { avg: 14, min: 6, max: 24 },
      stress_minutes: { rest: 819, low: 173, medium: 73, high: 18, activity: 211, uncategorized: 144 },
      body_battery_latest: 42,
      body_battery_events: [
        { type: "SLEEP", start: "2026-12-06T00:51:49+01:00", duration_min: 534, impact: 65, feedback: null },
        {
          type: "ACTIVITY",
          start: "2026-12-06T12:33:10+01:00",
          duration_min: 76,
          impact: -21,
          feedback: "IMPROVING_AEROBIC_ENDURANCE",
        },
      ],
      calories_active: 1038,
      calories_total: 3127,
    });
    expect(JSON.stringify(dailySummaryView(day))).not.toContain("1234567890");
  });

  it("uses nulls and an empty event list for a day without that data", () => {
    expect(dailySummaryView({ calendarDate: "2026-12-01" })).toMatchObject({
      breathing_per_min: null,
      stress_minutes: null,
      body_battery_events: [],
      calories_total: null,
    });
  });
});

describe("hrvView with Garmin's baseline", () => {
  it("passes on Garmin's balanced range and feedback, or null while Garmin is still onboarding", () => {
    const nights = [
      {
        calendarDate: "2026-12-07",
        lastNightAvg: 71,
        feedbackPhrase: "ONBOARDING_1",
        baseline: null,
      },
      {
        calendarDate: "2026-12-28",
        lastNightAvg: 64,
        feedbackPhrase: "HRV_BALANCED_2",
        baseline: { lowUpper: 52, balancedLow: 58, balancedUpper: 74, markerValue: 0.41 },
      },
    ];
    const [onboarding, balanced] = hrvView(nights, ["2026-12-07", "2026-12-28"]);
    expect(onboarding).toMatchObject({ garmin_feedback: "ONBOARDING_1", garmin_baseline: null });
    expect(balanced).toMatchObject({
      garmin_feedback: "HRV_BALANCED_2",
      garmin_baseline: { low_below_ms: 52, balanced_from_ms: 58, balanced_to_ms: 74 },
    });
  });
});
