import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runFile, steadyRun } from "./fit-files.js";
import { activity, callError, callJson, callJsonOn, connect, freezeMadridEvening, stubGarmin, TODAY, YESTERDAY } from "./support.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Dated = { calendarDate: string } & Record<string, unknown>;
type Account = {
  activities?: Record<string, unknown>[];
  sleep?: Dated[];
  days?: Dated[];
  hrv?: Dated[];
  vo2max?: { generic: Dated; cycling?: Dated }[];
  files?: Map<number, Uint8Array>;
};

function between(date: string, start: string | null, end: string | null): boolean {
  return start !== null && end !== null && date >= start && date <= end;
}

function stubAccount({ activities = [], sleep = [], days = [], hrv = [], vo2max = [], files = new Map() }: Account): string[] {
  const requests: string[] = [];
  stubGarmin((url) => {
    requests.push(`${url.pathname}${url.search}`);
    const start = url.searchParams.get("startDate");
    const end = url.searchParams.get("endDate");
    if (url.pathname.startsWith("/activitylist-service")) {
      return Response.json(activities.filter((activity) => between(String(activity["startTimeGMT"]).slice(0, 10), start, end)));
    }
    if (url.pathname.startsWith("/sleep-service")) return Response.json(sleep.filter((night) => between(night.calendarDate, start, end)));
    if (url.pathname.startsWith("/usersummary-service")) {
      return Response.json({ data: days.filter((day) => between(day.calendarDate, start, end)) });
    }
    const [from = null, to = null] = url.pathname.split("/").slice(-2);
    if (url.pathname.startsWith("/activity-service")) {
      const found = activities.find((activity) => String(activity["activityId"]) === to);
      if (found === undefined) return new Response("{}", { status: 404 });
      const startTimeGMT = `${String(found["startTimeGMT"]).replace(" ", "T")}.0`;
      return Response.json({ activityId: found["activityId"], activityTypeDTO: found["activityType"], summaryDTO: { startTimeGMT } });
    }
    if (url.pathname.startsWith("/download-service")) {
      const fit = files.get(Number(to));
      return fit === undefined ? new Response("{}", { status: 404 }) : new Response(zipSync({ "activity.fit": fit }));
    }
    if (url.pathname.startsWith("/hrv-service")) {
      return Response.json({ hrvSummaries: hrv.filter((night) => between(night.calendarDate, from, to)) });
    }
    if (url.pathname.startsWith("/metrics-service")) {
      return Response.json(vo2max.filter((record) => between(record.generic.calendarDate, from, to)));
    }
    return Response.json([]);
  });
  return requests;
}

describe("compare_periods", () => {
  const account: Account = {
    activities: [
      activity(1, "2026-12-02", "running", {
        duration: 3600,
        distance: 10_000,
        activityTrainingLoad: 100,
        hrTimeInZone_2: 1800,
        hrTimeInZone_3: 1200,
        hrTimeInZone_4: 600,
      }),
      activity(2, "2026-12-04", "cycling", { duration: 5400, activityTrainingLoad: 80, hrTimeInZone_1: 5400 }),
      activity(3, "2026-11-25", "running", { duration: 1800, distance: 5000, activityTrainingLoad: 50, hrTimeInZone_2: 1800 }),
      activity(4, "2026-11-27", "strength_training", { duration: 2700, activityTrainingLoad: 30 }),
    ],
    sleep: [
      { calendarDate: "2026-12-03", sleepTimeSeconds: 27_000 },
      { calendarDate: "2026-11-26", sleepTimeSeconds: 25_200 },
    ],
    days: [
      { calendarDate: "2026-12-01", heartRate: { restingValue: 50 } },
      { calendarDate: "2026-12-03", heartRate: { restingValue: 52 } },
      { calendarDate: "2026-12-05" },
      { calendarDate: "2026-11-24", heartRate: { restingValue: 53 } },
      { calendarDate: "2026-11-25", heartRate: { restingValue: 55 } },
      { calendarDate: "2026-11-26" },
      { calendarDate: "2026-11-28", heartRate: { restingValue: 54 } },
    ],
    hrv: [
      { calendarDate: "2026-11-24", lastNightAvg: 40 },
      { calendarDate: "2026-11-30", lastNightAvg: 50 },
    ],
  };

  it("compares the last 7 days with the 7 days before by default", async () => {
    freezeMadridEvening();
    stubAccount(account);
    const answer = await callJson("compare_periods", {});
    expect(Object.keys(answer)).toEqual(["period", "previous", "training", "daily_averages", "by_sport", "notes"]);
    expect(answer["period"]).toEqual({ start: "2026-12-01", end: TODAY, days: 7 });
    expect(answer["previous"]).toEqual({ start: "2026-11-24", end: "2026-11-30", days: 7 });
  });

  it("works out change_pct from the unrounded values, so 9 minutes against 6 is +50%", async () => {
    freezeMadridEvening();
    stubAccount({
      activities: [
        activity(1, "2026-12-02", "running", { duration: 540 }),
        activity(2, "2026-11-25", "running", { duration: 360 }),
      ],
    });
    expect((await callJson("compare_periods", {}))["training"]).toMatchObject({
      hours: { current: 0.2, previous: 0.1, change: 0.1, change_pct: 50 },
    });
  });

  it("totals training with change and change_pct, and gives no change_pct against 0", async () => {
    freezeMadridEvening();
    stubAccount(account);
    expect((await callJson("compare_periods", {}))["training"]).toEqual({
      sessions: { current: 2, previous: 2, change: 0, change_pct: 0 },
      hours: { current: 2.5, previous: 1.3, change: 1.2, change_pct: 100 },
      load: { current: 180, previous: 80, change: 100, change_pct: 125 },
      runs: { current: 1, previous: 1, change: 0, change_pct: 0 },
      running_km: { current: 10, previous: 5, change: 5, change_pct: 100 },
      low_intensity_min: { current: 120, previous: 30, change: 90, change_pct: 300 },
      moderate_intensity_min: { current: 20, previous: 0, change: 20, change_pct: null },
      high_intensity_min: { current: 10, previous: 0, change: 10, change_pct: null },
    });
  });

  it("averages only the days that have a value, and gives null rather than 0 for a period with none", async () => {
    freezeMadridEvening();
    stubAccount(account);
    const averages = (await callJson("compare_periods", {}))["daily_averages"] as Record<string, unknown>;
    expect(averages["resting_hr"]).toEqual({ current: 51, previous: 54, change: -3, change_pct: -5.6, days_current: 2, days_previous: 3 });
    expect(averages["sleep_hours"]).toEqual({ current: 7.5, previous: 7, change: 0.5, change_pct: 7.1, days_current: 1, days_previous: 1 });
    expect(averages["hrv_ms"]).toEqual({ current: null, previous: 45, change: null, change_pct: null, days_current: 0, days_previous: 2 });
  });

  it("leaves today out of the steps, stress and Body Battery averages but keeps today's resting heart rate", async () => {
    freezeMadridEvening();
    const day = (calendarDate: string, restingValue: number, value: number, avgLevel: number, maxValue: number) => ({
      calendarDate,
      heartRate: { restingValue },
      movement: { steps: { value } },
      stress: { avgLevel },
      bodyBattery: { maxValue },
    });
    stubAccount({
      days: [
        day("2026-11-25", 54, 9000, 30, 80),
        day("2026-12-01", 50, 10_000, 20, 90),
        day("2026-12-03", 52, 12_000, 30, 70),
        day(TODAY, 46, 300, 90, 10),
      ],
    });
    const averages = (await callJson("compare_periods", {}))["daily_averages"] as Record<string, unknown>;
    expect(averages["steps"]).toEqual({ current: 11_000, previous: 9000, change: 2000, change_pct: 22.2, days_current: 2, days_previous: 1 });
    expect(averages["stress"]).toMatchObject({ current: 25, days_current: 2 });
    expect(averages["body_battery_max"]).toMatchObject({ current: 80, days_current: 2 });
    expect(averages["resting_hr"]).toEqual({ current: 49.3, previous: 54, change: -4.7, change_pct: -8.6, days_current: 3, days_previous: 1 });
  });

  it("lists every sport from either period, by current load", async () => {
    freezeMadridEvening();
    stubAccount(account);
    expect((await callJson("compare_periods", {}))["by_sport"]).toEqual([
      { type: "running", sessions: { current: 1, previous: 1 }, hours: { current: 1, previous: 0.5 }, load: { current: 100, previous: 50 } },
      { type: "cycling", sessions: { current: 1, previous: 0 }, hours: { current: 1.5, previous: 0 }, load: { current: 80, previous: 0 } },
      {
        type: "strength_training",
        sessions: { current: 0, previous: 1 },
        hours: { current: 0, previous: 0.8 },
        load: { current: 0, previous: 30 },
      },
    ]);
  });

  it("says when the current period includes today and when a period has no data", async () => {
    freezeMadridEvening();
    stubAccount({ days: [{ calendarDate: "2026-06-15", includesWellnessData: true }, { calendarDate: TODAY }] });
    expect((await callJson("compare_periods", {}))["notes"]).toEqual([
      "Today is not over: today's training totals are partial, and the steps, stress and Body Battery averages leave today out.",
      "Garmin has no data at all for the previous period (2026-11-24 to 2026-11-30).",
    ]);
    expect((await callJson("compare_periods", { end_date: "2026-11-30" }))["notes"]).toEqual([
      "Garmin has no data at all for the current period (2026-11-24 to 2026-11-30).",
      "Garmin has no data at all for the previous period (2026-11-17 to 2026-11-23).",
    ]);
  });

  it("compares with a period of the same length starting on previous_start_date", async () => {
    freezeMadridEvening();
    stubAccount(account);
    const answer = await callJson("compare_periods", { start_date: "2026-12-04", previous_start_date: "2026-11-25" });
    expect(answer["previous"]).toEqual({ start: "2026-11-25", end: "2026-11-28", days: 4 });
    expect(answer["training"]).toMatchObject({ load: { current: 80, previous: 80 } });
  });

  it("refuses a previous period that overlaps the current one, saying what to pass", async () => {
    freezeMadridEvening();
    stubAccount(account);
    expect(await callError("compare_periods", { previous_start_date: "2026-11-28" })).toBe(
      "previous_start_date 2026-11-28 gives a previous period of 2026-11-28 to 2026-12-04, which does not end before the current period 2026-12-01 to 2026-12-07 starts. Pass a previous_start_date on or before 2026-11-24, or leave it out to compare with 2026-11-24 to 2026-11-30.",
    );
  });

  it("refuses a previous period after the current one, saying what to pass", async () => {
    freezeMadridEvening();
    stubAccount(account);
    expect(await callError("compare_periods", { previous_start_date: "2026-12-09" })).toBe(
      "previous_start_date 2026-12-09 gives a previous period of 2026-12-09 to 2026-12-15, which does not end before the current period 2026-12-01 to 2026-12-07 starts. Pass a previous_start_date on or before 2026-11-24, or leave it out to compare with 2026-11-24 to 2026-11-30.",
    );
  });

  it("accepts a previous period that ends the day before the current one starts", async () => {
    freezeMadridEvening();
    stubAccount(account);
    const answer = await callJson("compare_periods", { start_date: "2026-12-04", previous_start_date: "2026-11-30" });
    expect(answer["previous"]).toEqual({ start: "2026-11-30", end: "2026-12-03", days: 4 });
  });

  it("asks Garmin for each kind of data once across two adjacent periods, and once per period otherwise", async () => {
    freezeMadridEvening();
    const requests = stubAccount(account);
    await callJson("compare_periods", {});
    expect(requests).toEqual([
      ...[
        ["2026-06-11", "2026-07-08"],
        ["2026-07-09", "2026-08-05"],
        ["2026-08-06", "2026-09-02"],
        ["2026-09-03", "2026-09-30"],
        ["2026-10-01", "2026-10-28"],
        ["2026-10-29", "2026-11-25"],
        ["2026-11-26", "2026-12-07"],
      ].map(([start = "", end = ""]) => `/usersummary-service/v2/dailysummaries?startDate=${start}&endDate=${end}`),
      "/activitylist-service/activities/search/activities?start=0&limit=99&startDate=2026-11-23&endDate=2026-12-08&sortOrder=asc",
      "/sleep-service/sleep/dailySleepSummariesByDate?startDate=2026-11-24&endDate=2026-12-07",
      "/hrv-service/hrv/daily/2026-11-24/2026-12-07",
    ]);
    requests.length = 0;
    await callJson("compare_periods", { start_date: "2026-12-04", previous_start_date: "2026-11-01" });
    expect(requests.filter((request) => !request.startsWith("/usersummary-service"))).toHaveLength(6);
    expect(new Set(requests).size).toBe(requests.length);
  });
});

describe("get_trend", () => {
  const restingDays = [
    { calendarDate: "2026-10-20", heartRate: { restingValue: 55 } },
    { calendarDate: "2026-11-02", heartRate: { restingValue: 57 } },
    { calendarDate: "2026-11-27", heartRate: { restingValue: 54 } },
    { calendarDate: "2026-11-28" },
    { calendarDate: "2026-11-29", heartRate: { restingValue: 53 } },
    { calendarDate: "2026-12-01", heartRate: { restingValue: 52 } },
    { calendarDate: "2026-12-03", heartRate: { restingValue: 51 } },
    { calendarDate: "2026-12-05", heartRate: { restingValue: 50 } },
  ];

  it("summarises the last 28 days of a measured metric against the 28 days before, counting only days with a value", async () => {
    freezeMadridEvening();
    stubAccount({ days: restingDays });
    expect(await callJson("get_trend", { metric: "resting_hr" })).toEqual({
      metric: "resting_hr",
      unit: "bpm",
      range: { start: "2026-11-10", end: TODAY },
      days_with_data: 5,
      mean: 52,
      min: { value: 50, date: "2026-12-05" },
      max: { value: 54, date: "2026-11-27" },
      latest: { value: 50, date: "2026-12-05" },
      slope_per_week: -3.5,
      previous: { range: { start: "2026-10-13", end: "2026-11-09" }, days_with_data: 2, mean: 56 },
      change: -4,
      change_pct: -7.1,
      notes: [],
    });
  });

  it("leaves today's unfinished steps out of every number but keeps today's resting heart rate", async () => {
    freezeMadridEvening();
    const day = (calendarDate: string, value: number) => ({ calendarDate, heartRate: { restingValue: 50 }, movement: { steps: { value } } });
    stubAccount({ days: [day("2026-12-05", 10_000), day(YESTERDAY, 12_001), day(TODAY, 250)] });
    expect(await callJson("get_trend", { metric: "steps", start_date: "2026-12-05", detail: "full" })).toMatchObject({
      days_with_data: 2,
      mean: 11_001,
      min: { value: 10_000, date: "2026-12-05" },
      latest: { value: 12_001, date: YESTERDAY },
      notes: ["Today is not over, so today's steps value is left out.", "slope_per_week needs at least 5 days with a value; there are 2."],
      values: [
        { date: "2026-12-05", value: 10_000 },
        { date: YESTERDAY, value: 12_001 },
      ],
    });
    expect(await callJson("get_trend", { metric: "resting_hr", start_date: "2026-12-05" })).toMatchObject({
      days_with_data: 3,
      latest: { value: 50, date: TODAY },
      notes: ["slope_per_week needs at least 5 days with a value; there are 3."],
    });
  });

  it("counts every day up to today for a daily total, 0 on rest days, and lists the values on request", async () => {
    freezeMadridEvening();
    stubAccount({
      activities: [
        activity(1, "2026-12-02", "running", { activityTrainingLoad: 100 }),
        activity(2, "2026-12-02", "cycling", { activityTrainingLoad: 50 }),
        activity(3, TODAY, "running", { activityTrainingLoad: 30 }),
      ],
      days: [{ calendarDate: "2026-07-01", includesWellnessData: true }],
    });
    expect(await callJson("get_trend", { metric: "training_load", start_date: "2026-12-01", detail: "full" })).toEqual({
      metric: "training_load",
      unit: "Garmin training load",
      range: { start: "2026-12-01", end: TODAY },
      days_with_data: 7,
      mean: 25.7,
      total: 180,
      min: { value: 0, date: "2026-12-01" },
      max: { value: 150, date: "2026-12-02" },
      latest: { value: 30, date: TODAY },
      slope_per_week: -52.5,
      previous: { range: { start: "2026-11-24", end: "2026-11-30" }, days_with_data: 7, mean: 0 },
      change: 25.7,
      change_pct: null,
      notes: ["Today is not over, so today's training_load is partial."],
      values: [0, 150, 0, 0, 0, 0, 30].map((value, index) => ({ date: `2026-12-0${String(index + 1)}`, value })),
    });
  });

  it("counts only runs in running_km", async () => {
    freezeMadridEvening();
    stubAccount({
      activities: [
        activity(1, "2026-12-02", "trail_running", { distance: 12_340 }),
        activity(2, "2026-12-03", "cycling", { distance: 40_000 }),
      ],
      days: [{ calendarDate: "2026-07-01", includesWellnessData: true }],
    });
    expect(await callJson("get_trend", { metric: "running_km", start_date: "2026-12-01" })).toMatchObject({ total: 12.34 });
  });

  it("reads the running/generic VO2 max, and gives no slope with fewer than 5 values", async () => {
    freezeMadridEvening();
    stubAccount({
      vo2max: [
        { generic: { calendarDate: "2026-11-20", vo2MaxPreciseValue: 52.4 }, cycling: { calendarDate: "2026-11-20", vo2MaxValue: 60 } },
        { generic: { calendarDate: "2026-12-02", vo2MaxValue: 53 } },
      ],
    });
    expect(await callJson("get_trend", { metric: "vo2max" })).toMatchObject({
      days_with_data: 2,
      mean: 52.7,
      latest: { value: 53, date: "2026-12-02" },
      slope_per_week: null,
      notes: ["slope_per_week needs at least 5 days with a value; there are 2."],
    });
  });

  it("asks Garmin once per 28-day chunk of the range and the period before", async () => {
    freezeMadridEvening();
    const requests = stubAccount({ days: restingDays });
    await callJson("get_trend", { metric: "resting_hr" });
    expect(requests).toEqual([
      "/usersummary-service/v2/dailysummaries?startDate=2026-10-13&endDate=2026-11-09",
      "/usersummary-service/v2/dailysummaries?startDate=2026-11-10&endDate=2026-12-07",
    ]);
  });
});

describe("compare_activities", () => {
  const runs = [
    activity(11, "2026-11-22", "running", {
      duration: 3600,
      distance: 10_000,
      averageSpeed: 1000 / 300,
      averageHR: 150,
      maxHR: 170,
      activityTrainingLoad: 120,
    }),
    activity(12, "2026-12-06", "running", {
      duration: 3300,
      distance: 10_000,
      averageSpeed: 1000 / 285,
      averageHR: 152,
      activityTrainingLoad: 110.5,
    }),
    activity(13, "2026-12-03", "strength_training", {
      duration: 2700,
      averageHR: 100,
      activityTrainingLoad: 30,
      manualActivity: true,
    }),
  ];
  const files = new Map([
    [11, runFile(steadyRun(30, 150, 150))],
    [12, runFile(steadyRun(30, 144, 144))],
  ]);

  it("lists the activities in the order given, with the file analysis for those that have one", async () => {
    freezeMadridEvening();
    stubAccount({ activities: runs, files });
    const { activities } = (await callJson("compare_activities", { ids: [12, 11, 13] })) as { activities: Record<string, unknown>[] };
    expect(activities.map((item) => item["id"])).toEqual([12, 11, 13]);
    expect(activities[0]).toMatchObject({
      date: "2026-12-06",
      type: "running",
      avg_pace: "4:45/km",
      efficiency_factor: 1.25,
      decoupling_pct: 0,
      hr_drift_bpm: 0,
      pace_variability_pct: 0,
    });
    expect(activities[2]).not.toHaveProperty("efficiency_factor");
  });

  it("gives each later activity minus the first for the numbers both have, with pace named so that negative is faster", async () => {
    freezeMadridEvening();
    stubAccount({ activities: runs, files });
    expect((await callJson("compare_activities", { ids: [11, 12, 13] }))["differences_from_first"]).toEqual([
      { id: 12, duration_s: -300, distance_km: 0, avg_pace_slower_s_per_km: -15, avg_hr: 2, training_load: -9.5, efficiency_factor: 0.05 },
      { id: 13, duration_s: -900, avg_hr: -50, training_load: -90 },
    ]);
  });

  it("refuses an activity listed twice", async () => {
    stubAccount({ activities: runs, files });
    expect(await callError("compare_activities", { ids: [11, 12, 11] })).toContain("ids must not repeat an activity");
  });

  it("passes on the data layer's error for an unknown activity", async () => {
    freezeMadridEvening();
    stubAccount({ activities: runs, files });
    expect(await callError("compare_activities", { ids: [11, 99] })).toBe(
      "Garmin has no activity 99 in this account. Use list_activities to find activity IDs.",
    );
  });

  it("asks Garmin for each activity's day, detail and file once, and never downloads a manual activity", async () => {
    freezeMadridEvening();
    const requests = stubAccount({ activities: runs, files });
    await callJson("compare_activities", { ids: [11, 12, 13] });
    expect(requests.filter((request) => request.startsWith("/download-service"))).toEqual([
      "/download-service/files/activity/11",
      "/download-service/files/activity/12",
    ]);
    expect(requests).toHaveLength(8);
    expect(new Set(requests).size).toBe(8);
  });

  it("asks Garmin only for the files once list_activities has cached the activities", async () => {
    freezeMadridEvening();
    const requests = stubAccount({ activities: runs, files });
    const client = await connect();
    await callJsonOn(client, "list_activities", { start_date: "2026-11-22" });
    requests.length = 0;
    await callJsonOn(client, "compare_activities", { ids: [11, 12, 13] });
    expect(requests).toEqual(["/download-service/files/activity/11", "/download-service/files/activity/12"]);
  });

  it("still compares when a file cannot be read, says why each analysis is missing, and downloads no file for other sports", async () => {
    freezeMadridEvening();
    const requests = stubAccount({
      activities: [
        activity(21, "2026-12-01", "running", { duration: 900 }),
        activity(22, "2026-12-02", "running", { duration: 1800 }),
        activity(23, "2026-12-03", "cycling", { duration: 3600 }),
      ],
      files: new Map([[21, runFile(steadyRun(15, 150, 150))]]),
    });
    const { activities } = (await callJson("compare_activities", { ids: [21, 22, 23] })) as { activities: Record<string, unknown>[] };
    expect(activities[0]).toMatchObject({
      efficiency_factor: 1.2,
      decoupling_pct: null,
      note: "Decoupling needs at least 20 minutes of moving time.",
    });
    expect(activities[1]).toMatchObject({
      efficiency_factor: null,
      decoupling_pct: null,
      hr_drift_bpm: null,
      pace_variability_pct: null,
      note: "The activity file could not be read, so there is no run analysis.",
    });
    expect(activities[2]).not.toHaveProperty("note");
    expect(requests.filter((request) => request.startsWith("/download-service"))).toEqual([
      "/download-service/files/activity/21",
      "/download-service/files/activity/22",
    ]);
  });
});

describe("find_similar_activities", () => {
  const reference = activity(100, "2026-12-06", "running", { distance: 10_000, duration: 2830, averageSpeed: 1000 / 283 });

  function run(activityId: number, date: string, distance: number, paceSeconds = 300) {
    return activity(activityId, date, "running", { distance, duration: (distance / 1000) * paceSeconds, averageSpeed: 1000 / paceSeconds });
  }

  function ids(answer: Record<string, unknown>): unknown[] {
    return (answer["matches"] as Record<string, unknown>[]).map((match) => match["id"]);
  }

  it("matches the same type within 20% of the distance, newest first, leaving the reference out", async () => {
    freezeMadridEvening();
    const requests = stubAccount({
      activities: [
        reference,
        run(1, "2026-11-01", 8000),
        run(2, "2026-11-03", 12_000),
        run(3, "2026-11-05", 7900),
        run(4, "2026-11-07", 12_100),
        activity(5, "2026-11-09", "cycling", { distance: 10_000 }),
      ],
    });
    const answer = await callJson("find_similar_activities", { id: 100 });
    expect(answer["reference"]).toMatchObject({ id: 100, distance_km: 10 });
    expect(answer["criteria"]).toEqual({
      type: "running",
      distance_km: { min: 8, max: 12 },
      window: { start: "2026-06-11", end: TODAY },
    });
    expect(answer["matches_total"]).toBe(2);
    expect((answer["matches"] as unknown[])[0]).toEqual({
      id: 2,
      date: "2026-11-03",
      duration: "1:00:00",
      distance_km: 12,
      avg_pace: "5:00/km",
      avg_hr: null,
      training_load: null,
    });
    expect(ids(answer)).toEqual([2, 1]);
    expect(requests.every((request) => request.startsWith("/activitylist-service"))).toBe(true);
    expect(new Set(requests).size).toBe(requests.length);
  });

  it("matches on duration within 20% when the activity covers under 500 m", async () => {
    freezeMadridEvening();
    const strength = (activityId: number, date: string, duration: number) =>
      activity(activityId, date, "strength_training", { duration, distance: 0 });
    stubAccount({
      activities: [
        strength(200, "2026-12-05", 2700),
        strength(1, "2026-11-01", 2160),
        strength(2, "2026-11-02", 3240),
        strength(3, "2026-11-03", 3300),
      ],
    });
    const answer = await callJson("find_similar_activities", { id: 200, days: 60 });
    expect(answer["criteria"]).toEqual({
      type: "strength_training",
      duration_s: { min: 2160, max: 3240 },
      window: { start: "2026-10-09", end: TODAY },
    });
    expect(ids(answer)).toEqual([2, 1]);
    expect(answer).not.toHaveProperty("pace_rank");
  });

  it("returns at most 20 matches but counts and ranks pace among all of them", async () => {
    freezeMadridEvening();
    const others = Array.from({ length: 25 }, (_, index) =>
      run(index + 1, `2026-11-${String(index + 1).padStart(2, "0")}`, 10_000, 280 + index),
    );
    stubAccount({ activities: [reference, ...others] });
    const answer = await callJson("find_similar_activities", { id: 100 });
    expect(answer["matches_total"]).toBe(25);
    expect(ids(answer)).toEqual(Array.from({ length: 20 }, (_, index) => 25 - index));
    expect(answer["pace_rank"]).toEqual({ rank: 4, of: 26 });
  });

  it("adds the efficiency factor of matches whose file is already analysed, without downloading any file", async () => {
    freezeMadridEvening();
    const requests = stubAccount({
      activities: [reference, run(1, "2026-11-01", 10_000), run(2, "2026-11-02", 10_000)],
      files: new Map([[1, runFile(steadyRun(30, 150, 150))]]),
    });
    const client = await connect();
    await client.callTool({ name: "get_activity_laps", arguments: { id: 1 } });
    const downloads = requests.filter((request) => request.startsWith("/download-service")).length;
    const { matches } = (await callJsonOn(client, "find_similar_activities", { id: 100 })) as { matches: Record<string, unknown>[] };
    expect(matches.map((match) => match["efficiency_factor"])).toEqual([undefined, 1.2]);
    expect(requests.filter((request) => request.startsWith("/download-service"))).toHaveLength(downloads);
  });

  it("finds a reference from before the window", async () => {
    freezeMadridEvening();
    const old = activity(300, "2026-01-10", "running", { distance: 10_000 });
    stubAccount({ activities: [old, run(1, "2026-11-20", 10_000), run(2, "2026-11-01", 10_000)] });
    const answer = await callJson("find_similar_activities", { id: 300, days: 30 });
    expect(answer["reference"]).toMatchObject({ id: 300, date: "2026-01-10" });
    expect(ids(answer)).toEqual([1]);
  });
});

describe("days before the first day with Garmin data", () => {
  function wellnessFrom(start: string, end: string = TODAY) {
    const days = [];
    for (let day = new Date(`${start}T00:00:00Z`); day <= new Date(`${end}T00:00:00Z`); day.setUTCDate(day.getUTCDate() + 1)) {
      days.push({ calendarDate: day.toISOString().slice(0, 10), includesWellnessData: true });
    }
    return days;
  }

  it("start with the first activity when there are no wellness summaries", async () => {
    freezeMadridEvening();
    stubAccount({
      activities: [
        activity(1, "2026-12-01", "running", { distance: 10_000 }),
        activity(2, "2026-12-03", "running", { distance: 10_000 }),
        activity(3, "2026-12-05", "running", { distance: 10_000 }),
      ],
    });
    expect(await callJson("get_trend", { metric: "running_km", start_date: "2026-12-01" })).toMatchObject({
      days_with_data: 7,
      total: 30,
      notes: [
        "Today is not over, so today's running_km is partial.",
        "Garmin data starts on 2026-12-01, so days before it are not counted: 7 of 7 days in range and 0 of 7 days in the previous period.",
      ],
    });
  });

  it("start with an activity recorded before the first wellness day", async () => {
    freezeMadridEvening();
    stubAccount({
      days: wellnessFrom("2026-12-01"),
      activities: [
        activity(1, "2026-11-27", "running", { distance: 5000 }),
        activity(2, "2026-12-03", "running", { distance: 10_000 }),
      ],
    });
    expect(await callJson("get_trend", { metric: "running_km" })).toMatchObject({
      days_with_data: 11,
      mean: 1.36,
      total: 15,
      notes: [
        "Today is not over, so today's running_km is partial.",
        "Garmin data starts on 2026-11-27, so days before it are not counted: 11 of 28 days in range and 0 of 28 days in the previous period.",
      ],
    });
    expect((await callJson("compare_periods", {}))["notes"]).toContain(
      "Garmin data starts on 2026-11-27, so it covers 4 of the previous period's 7 days; its totals are not like-for-like.",
    );
  });

  it("leave a daily total's series, so the mean and slope cover only real days and an earlier previous period has no mean", async () => {
    freezeMadridEvening();
    stubAccount({
      days: wellnessFrom("2026-12-01"),
      activities: [
        activity(1, "2026-12-02", "running", { activityTrainingLoad: 70 }),
        activity(2, "2026-12-04", "running", { activityTrainingLoad: 35 }),
      ],
    });
    expect(await callJson("get_trend", { metric: "training_load", start_date: "2026-11-28" })).toEqual({
      metric: "training_load",
      unit: "Garmin training load",
      range: { start: "2026-11-28", end: TODAY },
      days_with_data: 7,
      mean: 15,
      total: 105,
      min: { value: 0, date: "2026-12-01" },
      max: { value: 70, date: "2026-12-02" },
      latest: { value: 0, date: TODAY },
      slope_per_week: -35,
      previous: { range: { start: "2026-11-18", end: "2026-11-27" }, days_with_data: 0, mean: null },
      change: null,
      change_pct: null,
      notes: [
        "Today is not over, so today's training_load is partial.",
        "Garmin data starts on 2026-12-01, so days before it are not counted: 7 of 10 days in range and 0 of 10 days in the previous period.",
      ],
    });
  });

  it("change nothing when data reaches back past the whole lookback", async () => {
    freezeMadridEvening();
    stubAccount({
      days: [{ calendarDate: "2026-06-11", includesWellnessData: true }],
      activities: [activity(1, "2026-10-20", "running", { activityTrainingLoad: 56 })],
    });
    expect(await callJson("get_trend", { metric: "training_load" })).toMatchObject({
      days_with_data: 28,
      mean: 0,
      previous: { days_with_data: 28, mean: 2 },
      notes: ["Today is not over, so today's training_load is partial."],
    });
    expect((await callJson("compare_periods", { previous_start_date: "2026-05-01" }))["notes"]).toEqual([
      "Today is not over: today's training totals are partial, and the steps, stress and Body Battery averages leave today out.",
      "Garmin has no data at all for the current period (2026-12-01 to 2026-12-07).",
      "Garmin has no data at all for the previous period (2026-05-01 to 2026-05-07).",
    ]);
  });

  it("are named in compare_periods for a period that starts before them", async () => {
    freezeMadridEvening();
    stubAccount({ days: wellnessFrom("2026-11-27") });
    expect((await callJson("compare_periods", {}))["notes"]).toEqual([
      "Today is not over: today's training totals are partial, and the steps, stress and Body Battery averages leave today out.",
      "Garmin data starts on 2026-11-27, so it covers 4 of the previous period's 7 days; its totals are not like-for-like.",
    ]);
    expect((await callJson("compare_periods", { end_date: "2026-11-28" }))["notes"]).toEqual([
      "Garmin data starts on 2026-11-27, so it covers 2 of the current period's 7 days; its totals are not like-for-like.",
      "Garmin data starts on 2026-11-27, so it covers 0 of the previous period's 7 days; its totals are not like-for-like.",
      "Garmin has no data at all for the previous period (2026-11-15 to 2026-11-21).",
    ]);
  });
});

describe("ranges that run past today", () => {
  const AFTER_TODAY =
    "end_date cannot be after today (Europe/Madrid); this tool covers only days that have happened, so leave end_date out to end today";

  it("are refused by the comparison and trend tools with the chart tools' message", async () => {
    freezeMadridEvening();
    stubAccount({});
    for (const [name, args] of [
      ["compare_periods", { start_date: TODAY, end_date: "2026-12-13" }],
      ["get_trend", { metric: "steps", end_date: "2026-12-08" }],
      ["show_hr_zones_chart", { end_date: "2026-12-08" }],
    ] as const) {
      expect(await callError(name, args)).toContain(AFTER_TODAY);
    }
  });

  it("leave this week so far comparable with the same days of last week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T20:00:00Z"));
    stubAccount({
      activities: [
        activity(1, "2026-12-08", "running", { duration: 3600, activityTrainingLoad: 90 }),
        activity(2, "2026-12-01", "running", { duration: 2700, activityTrainingLoad: 60 }),
        activity(3, "2026-12-03", "running", { duration: 5400, activityTrainingLoad: 200 }),
      ],
    });
    const answer = await callJson("compare_periods", { start_date: TODAY, previous_start_date: "2026-11-30" });
    expect(answer["period"]).toEqual({ start: TODAY, end: "2026-12-09", days: 3 });
    expect(answer["previous"]).toEqual({ start: "2026-11-30", end: "2026-12-02", days: 3 });
    expect(answer["training"]).toMatchObject({
      sessions: { current: 1, previous: 1, change: 0, change_pct: 0 },
      load: { current: 90, previous: 60, change: 30, change_pct: 50 },
    });
  });
});
