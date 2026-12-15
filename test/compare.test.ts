import { afterEach, describe, expect, it, vi } from "vitest";
import { callError, callJson, freezeMadridEvening, stubGarmin, TODAY } from "./support.js";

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
};

function between(date: string, start: string | null, end: string | null): boolean {
  return start !== null && end !== null && date >= start && date <= end;
}

function stubAccount({ activities = [], sleep = [], days = [], hrv = [] }: Account): string[] {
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
    if (url.pathname.startsWith("/hrv-service")) {
      const [from = null, to = null] = url.pathname.split("/").slice(-2);
      return Response.json({ hrvSummaries: hrv.filter((night) => between(night.calendarDate, from, to)) });
    }
    return Response.json([]);
  });
  return requests;
}

function activity(activityId: number, date: string, typeKey: string, fields: Record<string, unknown> = {}) {
  return { activityId, startTimeGMT: `${date} 07:00:00`, activityType: { typeKey }, ...fields };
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

  it("totals training with change and change_pct, and gives no change_pct against 0", async () => {
    freezeMadridEvening();
    stubAccount(account);
    expect((await callJson("compare_periods", {}))["training"]).toEqual({
      sessions: { current: 2, previous: 2, change: 0, change_pct: 0 },
      hours: { current: 2.5, previous: 1.3, change: 1.2, change_pct: 92.3 },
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
    expect(averages["resting_hr"]).toEqual({ current: 49.3, previous: 54, change: -4.7, change_pct: -8.7, days_current: 3, days_previous: 1 });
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
    stubAccount({ days: [{ calendarDate: TODAY }] });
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

  it("refuses a previous period that overlaps the current one, naming the overlap and what to pass", async () => {
    freezeMadridEvening();
    stubAccount(account);
    expect(await callError("compare_periods", { previous_start_date: "2026-11-28" })).toBe(
      "previous_start_date 2026-11-28 gives a previous period of 2026-11-28 to 2026-12-04, which overlaps the current period 2026-12-01 to 2026-12-07 on 2026-12-01 to 2026-12-04. Pass a previous_start_date on or before 2026-11-24, or leave it out to compare with 2026-11-24 to 2026-11-30.",
    );
  });

  it("asks Garmin for each kind of data once per period", async () => {
    freezeMadridEvening();
    const requests = stubAccount(account);
    await callJson("compare_periods", {});
    expect(requests).toHaveLength(8);
    expect(new Set(requests).size).toBe(8);
  });
});
