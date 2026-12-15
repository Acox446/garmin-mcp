import { Encoder, Profile, type FileIdMesg, type RecordMesg, type SessionMesg } from "@garmin/fitsdk";
import type { Client } from "@modelcontextprotocol/client";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays, eachDate } from "../src/dates.js";
import { dailySummaryBriefView, sleepBriefView } from "../src/views.js";
import { connect, dailySummary, freezeMadridEvening, sleepNight, stubGarmin, TODAY, YESTERDAY } from "./support.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const HISTORY_START = "2026-09-01";
const ACTIVITY_NAME = "Retiro loop";
const START_LATITUDE = 40.41528;

type GarminActivity = { activityId: number; startTimeGMT: string } & Record<string, unknown>;

function activity(activityId: number, date: string, typeKey: string, fields: Record<string, unknown>): GarminActivity {
  return {
    activityId,
    activityName: ACTIVITY_NAME,
    startTimeGMT: `${date} 07:00:00`,
    startLatitude: START_LATITUDE,
    startLongitude: -3.68444,
    activityType: { typeKey },
    ...fields,
  };
}

const RECENT_ACTIVITIES = [
  activity(1, "2026-11-22", "running", {
    duration: 2580,
    distance: 10000,
    averageSpeed: 3.876,
    averageHR: 174,
    maxHR: 186,
    activityTrainingLoad: 210,
    eventType: { typeKey: "race" },
  }),
  activity(2, "2026-11-28", "running", { duration: 6300, distance: 18000, averageSpeed: 2.857, averageHR: 148, activityTrainingLoad: 165 }),
  activity(3, "2026-12-02", "cycling", { duration: 5400, distance: 42500, averageSpeed: 7.87, averageHR: 131, activityTrainingLoad: 96 }),
  activity(4, "2026-12-05", "lap_swimming", { duration: 2700, distance: 2000, averageHR: 128, activityTrainingLoad: 45 }),
  activity(5, YESTERDAY, "strength_training", { duration: 2700, averageHR: 112, maxHR: 148, calories: 310, activityTrainingLoad: 38 }),
  activity(6, TODAY, "running", {
    duration: 3060,
    distance: 10200,
    averageSpeed: 3.333,
    averageHR: 152,
    maxHR: 171,
    calories: 720,
    activityTrainingLoad: 142.3,
    aerobicTrainingEffect: 3.4,
    anaerobicTrainingEffect: 1.2,
  }),
];

const EARLIER_ACTIVITIES = eachDate({ start: "2026-09-02", end: "2026-11-06" })
  .filter((_, index) => index % 5 === 0)
  .map((date, index) =>
    activity(100 + index, date, index % 2 === 0 ? "cycling" : "running", {
      duration: 3600,
      distance: index % 2 === 0 ? 30000 : 10000,
      averageHR: 140,
      activityTrainingLoad: 90,
    }),
  );

const ACTIVITIES = [...EARLIER_ACTIVITIES, ...RECENT_ACTIVITIES];

function hrvNight(calendarDate: string) {
  return {
    calendarDate,
    lastNightAvg: 52 + (Number(calendarDate.slice(-2)) % 7),
    weeklyAvg: 55,
    lastNight5MinHigh: 78,
    status: "BALANCED",
    feedbackPhrase: "HRV_BALANCED_2",
    baseline: { lowUpper: 44, balancedLow: 49, balancedUpper: 63 },
  };
}

const VO2MAX = [
  { generic: { calendarDate: "2026-11-22", vo2MaxPreciseValue: 53.8, vo2MaxValue: 54 }, cycling: null },
  { generic: { calendarDate: "2026-12-05", vo2MaxPreciseValue: 54.3, vo2MaxValue: 54 }, cycling: null },
];

const HR_ZONES = [
  {
    sport: "DEFAULT",
    trainingMethod: "HR_MAX",
    zone1Floor: 95,
    zone2Floor: 114,
    zone3Floor: 133,
    zone4Floor: 152,
    zone5Floor: 171,
    maxHeartRateUsed: 190,
    restingHeartRateUsed: 55,
    lactateThresholdHeartRateUsed: 170,
  },
  {
    sport: "RUNNING",
    trainingMethod: "LACTATE_THRESHOLD",
    zone1Floor: 129,
    zone2Floor: 145,
    zone3Floor: 155,
    zone4Floor: 165,
    zone5Floor: 175,
    maxHeartRateUsed: 190,
    restingHeartRateUsed: 55,
    lactateThresholdHeartRateUsed: 170,
  },
];

function steadyRunArchive(): Uint8Array {
  const start = Date.parse(`${TODAY}T07:00:00Z`);
  const encoder = new Encoder();
  const fileId: FileIdMesg = { type: "activity", manufacturer: "garmin", timeCreated: new Date(start) };
  encoder.onMesg(Profile.MesgNum["FILE_ID"] ?? 0, fileId);
  for (let second = 0; second <= 3000; second++) {
    const record: RecordMesg = { timestamp: new Date(start + second * 1000), enhancedSpeed: 3.6, distance: second * 3.6, heartRate: 152 };
    encoder.onMesg(Profile.MesgNum["RECORD"] ?? 0, record);
  }
  const session: SessionMesg = { sport: "running", timestamp: new Date(start) };
  encoder.onMesg(Profile.MesgNum["SESSION"] ?? 0, session);
  return zipSync({ "run.fit": encoder.close() });
}

const RUN_ARCHIVE = steadyRunArchive();

function requestedDays(url: URL): (date: string) => boolean {
  const [start = "", end = ""] = url.searchParams.has("startDate")
    ? [url.searchParams.get("startDate") ?? "", url.searchParams.get("endDate") ?? ""]
    : url.pathname.split("/").slice(-2);
  return (date) => start <= date && date <= end;
}

function stubAccount(days: string[], activities: GarminActivity[]): string[] {
  const requests: string[] = [];
  stubGarmin((url) => {
    requests.push(url.pathname);
    const requested = requestedDays(url);
    const recorded = days.filter(requested);
    if (url.pathname.startsWith("/sleep-service")) return Response.json(recorded.map(sleepNight));
    if (url.pathname.startsWith("/hrv-service")) return Response.json({ hrvSummaries: recorded.map(hrvNight) });
    if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: recorded.map(dailySummary) });
    if (url.pathname.startsWith("/activitylist-service")) {
      return Response.json(activities.filter((listed) => requested(listed.startTimeGMT.slice(0, 10))));
    }
    if (url.pathname.startsWith("/metrics-service")) {
      return Response.json(VO2MAX.filter(({ generic }) => recorded.includes(generic.calendarDate)));
    }
    if (url.pathname.startsWith("/biometric-service")) return Response.json(HR_ZONES);
    if (url.pathname.startsWith("/download-service")) return new Response(RUN_ARCHIVE);
    return Response.json([]);
  });
  return requests;
}

function historyThrough(end: string): string[] {
  return eachDate({ start: HISTORY_START, end });
}

async function answer(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { text: string }[];
  return JSON.parse(content?.text ?? "null") as Record<string, unknown>;
}

describe("get_today", () => {
  it("answers every part on a synced day with the fields and values of the focused tools", async () => {
    freezeMadridEvening();
    stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    const today = await answer(client, "get_today");
    expect(Object.keys(today)).toEqual([
      "date",
      "watch_data_through",
      "sleep",
      "hrv",
      "day",
      "readiness",
      "load",
      "recent_activities",
      "next_race",
      "notes",
    ]);
    expect(today["date"]).toBe(TODAY);
    expect(today["sleep"]).toEqual(sleepBriefView(sleepNight(TODAY)));
    expect(today["day"]).toEqual(dailySummaryBriefView(dailySummary(TODAY)));
    expect(today["hrv"]).toEqual({
      last_night_avg_ms: 52,
      rolling_7_night_mean_ms: 55,
      status: "BALANCED",
      garmin_baseline: { low_below_ms: 44, balanced_from_ms: 49, balanced_to_ms: 63 },
    });

    const sleepList = await answer(client, "get_sleep", { start_date: TODAY });
    expect(today["watch_data_through"]).toBe(sleepList["watch_data_through"]);
    const readiness = await answer(client, "get_readiness");
    expect(today["readiness"]).toEqual({
      verdict: readiness["verdict"],
      flags: readiness["flags"],
      illness_watch: readiness["illness_watch"],
      sleep_debt_7d_min: (readiness["sleep"] as Record<string, unknown>)["debt_7d_min"],
    });
    const load = await answer(client, "get_training_load");
    expect(Object.keys(today["load"] as object)).toEqual([
      "fitness_ctl",
      "fatigue_atl",
      "form_tsb",
      "ramp_7d",
      "acute_chronic_ratio",
      "load_spike",
      "load_7d",
    ]);
    expect(load).toMatchObject(today["load"] as object);
    const listed = await answer(client, "list_activities", { start_date: YESTERDAY });
    expect(today["recent_activities"]).toEqual(listed["activities"]);
    expect((today["recent_activities"] as { id: number }[]).map((item) => item.id)).toEqual([5, 6]);

    const text = JSON.stringify(today);
    expect(text).not.toContain(ACTIVITY_NAME);
    expect(text).not.toContain(String(START_LATITUDE));
  });

  it("still answers in the morning before the watch has synced last night", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${TODAY}T05:00:00Z`));
    stubAccount(historyThrough(YESTERDAY), ACTIVITIES.filter((listed) => !listed.startTimeGMT.startsWith(TODAY)));
    const today = await answer(await connect(), "get_today");
    expect(today).toMatchObject({ date: TODAY, watch_data_through: null, sleep: null, hrv: null, day: null });
    expect(today["readiness"]).toHaveProperty("verdict", expect.stringMatching(/^(green|amber|red)$/) as unknown);
    expect((today["recent_activities"] as { id: number }[]).map((item) => item.id)).toEqual([5]);
  });

  it("answers for a brand-new account and says what history is missing", async () => {
    freezeMadridEvening();
    stubAccount([], []);
    expect(await answer(await connect(), "get_today")).toEqual({
      date: TODAY,
      watch_data_through: null,
      sleep: null,
      hrv: null,
      day: null,
      readiness: {
        verdict: "insufficient_data",
        flags: [],
        illness_watch: { triggered: null, evidence: ["Resting HR baseline not ready"] },
        sleep_debt_7d_min: null,
      },
      load: {
        fitness_ctl: 0,
        fatigue_atl: 0,
        form_tsb: 0,
        ramp_7d: null,
        acute_chronic_ratio: null,
        load_spike: null,
        load_7d: 0,
      },
      recent_activities: [],
      next_race: null,
      notes: [
        "Personal baselines need at least 14 days of data before the last 7; there are 0, so comparisons and most flags are not available yet.",
        "Fitness (CTL) and form (TSB) need about 42 days of history to be stable; there are 1.",
        "The acute:chronic ratio and load-spike flag need 28 days of history; there are 1.",
      ],
    });
  });

  it("names the nearest upcoming race and ignores past ones", async () => {
    freezeMadridEvening();
    stubAccount([], []);
    const client = await connect();
    await answer(client, "set_race_goal", { name: "Spring marathon", date: "2027-04-11", distance_km: 42.195 });
    await answer(client, "set_race_goal", { name: "Autumn 10k", date: "2026-11-22", distance_km: 10 });
    await answer(client, "set_race_goal", { name: "January half", date: "2027-01-10", distance_km: 21.0975, target_time: "1:39:00" });
    expect((await answer(client, "get_today"))["next_race"]).toEqual({
      id: 3,
      name: "January half",
      date: "2027-01-10",
      distance_km: 21.098,
      target_time: "1:39:00",
      target_pace: "4:42/km",
      days_to_go: 34,
    });
  });

  it("asks Garmin once each for activities, daily summaries, HRV and sleep when the history is cached", async () => {
    freezeMadridEvening();
    const requests = stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await answer(client, "get_today");
    vi.setSystemTime(Date.now() + 600_000);
    requests.length = 0;
    await answer(client, "get_today");
    expect(requests.sort()).toEqual([
      "/activitylist-service/activities/search/activities",
      `/hrv-service/hrv/daily/${addDays(TODAY, -7)}/${TODAY}`,
      "/sleep-service/sleep/dailySleepSummariesByDate",
      "/usersummary-service/v2/dailysummaries",
    ]);
  });
});

describe("get_athlete_context", () => {
  it("answers every part with the fields and values of the focused tools", async () => {
    freezeMadridEvening();
    stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await answer(client, "set_race_goal", { name: "Autumn 10k", date: "2026-11-22", distance_km: 10 });
    await answer(client, "set_race_goal", { name: "January half", date: "2027-01-10", distance_km: 21.0975, target_time: "1:39:00" });
    const context = await answer(client, "get_athlete_context");
    expect(Object.keys(context)).toEqual([
      "as_of",
      "time_zone",
      "data_since",
      "heart_rate",
      "vo2max",
      "training_load",
      "running",
      "sport_mix_28d",
      "race_goals",
      "notes",
    ]);
    expect(context).toMatchObject({
      as_of: TODAY,
      time_zone: "Europe/Madrid",
      data_since: { history_start: HISTORY_START, history_days: 98 },
      vo2max: { date: "2026-12-05", running_or_generic: 54.3, cycling: null },
      race_goals: [{ name: "January half", days_to_go: 34 }],
    });
    expect(context["race_goals"]).toHaveLength(1);
    expect(context["heart_rate"]).toEqual({ hr_zones: await answer(client, "get_hr_zones"), resting_hr_30d_avg: 48 });

    const load = await answer(client, "get_training_load");
    expect(Object.keys(context["training_load"] as object)).toEqual([
      "fitness_ctl",
      "fatigue_atl",
      "form_tsb",
      "ramp_7d",
      "load_7d",
      "load_28d",
      "intensity_28d",
    ]);
    expect(load).toMatchObject(context["training_load"] as object);

    const running = (await answer(client, "get_running_performance")) as {
      vdot: number;
      fitness: { used_for_predictions: string };
      predictions: { distance: string; time: string; pace: string }[];
      training_paces: Record<string, string>;
      best_efforts: { distance: string; time: string; date: string }[];
    };
    expect(running.fitness.used_for_predictions).toBe("race");
    expect(running.best_efforts).not.toHaveLength(0);
    expect(context["running"]).toEqual({
      vdot: running.vdot,
      vdot_source: running.fitness.used_for_predictions,
      predictions: running.predictions.map(({ distance, time, pace }) => ({ distance, time, pace })),
      training_paces: running.training_paces,
      best_efforts: running.best_efforts.map(({ distance, time, date }) => ({ distance, time, date })),
    });

    const text = JSON.stringify(context);
    expect(text).not.toContain(ACTIVITY_NAME);
    expect(text).not.toContain(String(START_LATITUDE));
  });

  it("sums the last 28 days per sport and shares out the load", async () => {
    freezeMadridEvening();
    stubAccount([], [
      activity(1, addDays(TODAY, -28), "running", { duration: 3600, distance: 10000, activityTrainingLoad: 999 }),
      activity(2, addDays(TODAY, -27), "cycling", { duration: 1080, distance: 8000, activityTrainingLoad: 20 }),
      activity(3, addDays(TODAY, -10), "running", { duration: 1800, distance: 5200, activityTrainingLoad: 50 }),
      activity(4, YESTERDAY, "strength_training", { duration: 2880, activityTrainingLoad: 30 }),
      activity(5, TODAY, "running", { duration: 3600, distance: 10000, activityTrainingLoad: 100 }),
    ]);
    expect((await answer(await connect(), "get_athlete_context"))["sport_mix_28d"]).toEqual([
      { type: "running", sessions: 2, hours: 1.5, distance_km: 15.2, load: 150, load_pct: 75 },
      { type: "strength_training", sessions: 1, hours: 0.8, distance_km: null, load: 30, load_pct: 15 },
      { type: "cycling", sessions: 1, hours: 0.3, distance_km: 8, load: 20, load_pct: 10 },
    ]);
  });

  it("leaves the load share out when no session has a training load", async () => {
    freezeMadridEvening();
    stubAccount([], [activity(1, TODAY, "walking", { duration: 1800, distance: 2500 })]);
    expect((await answer(await connect(), "get_athlete_context"))["sport_mix_28d"]).toEqual([
      { type: "walking", sessions: 1, hours: 0.5, distance_km: 2.5, load: 0, load_pct: null },
    ]);
  });

  it("gives the measured resting heart rate even when no zone has a max heart rate", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/biometric-service")) {
        return Response.json([{ sport: "DEFAULT", trainingMethod: "HR_MAX", zone1Floor: 95, restingHeartRateUsed: 60 }]);
      }
      if (url.pathname.startsWith("/usersummary-service")) {
        const day = (calendarDate: string, restingValue: number) => ({ calendarDate, heartRate: { restingValue } });
        return Response.json({ data: [day(addDays(TODAY, -30), 80), day(YESTERDAY, 50), day(TODAY, 53)] });
      }
      return Response.json([]);
    });
    const context = await answer(await connect(), "get_athlete_context");
    expect(context["heart_rate"]).toHaveProperty("resting_hr_30d_avg", 51.5);
  });

  it("answers for a brand-new account and says what history is missing", async () => {
    freezeMadridEvening();
    stubAccount([], []);
    const client = await connect();
    expect(await answer(client, "get_athlete_context")).toEqual({
      as_of: TODAY,
      time_zone: "Europe/Madrid",
      data_since: { history_start: TODAY, history_days: 1 },
      heart_rate: { hr_zones: await answer(client, "get_hr_zones"), resting_hr_30d_avg: null },
      vo2max: null,
      training_load: {
        fitness_ctl: 0,
        fatigue_atl: 0,
        form_tsb: 0,
        ramp_7d: null,
        load_7d: 0,
        load_28d: 0,
        intensity_28d: { minutes: 0, low_pct: null, moderate_pct: null, high_pct: null },
      },
      running: { vdot: null, vdot_source: null, predictions: [], training_paces: null, best_efforts: [] },
      sport_mix_28d: [],
      race_goals: [],
      notes: [
        "Fitness (CTL) and form (TSB) need about 42 days of history to be stable; there are 1.",
        "The acute:chronic ratio and load-spike flag need 28 days of history; there are 1.",
        "No runs in the last 90 days.",
      ],
    });
  });

  it("asks Garmin for each kind of data once, and for heart-rate zones twice, when the history is cached", async () => {
    freezeMadridEvening();
    const requests = stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await answer(client, "get_athlete_context");
    vi.setSystemTime(Date.now() + 600_000);
    requests.length = 0;
    await answer(client, "get_athlete_context");
    expect(requests.sort()).toEqual([
      "/activitylist-service/activities/search/activities",
      "/biometric-service/heartRateZones/v2",
      "/biometric-service/heartRateZones/v2",
      `/metrics-service/metrics/maxmet/daily/${addDays(TODAY, -7)}/${TODAY}`,
      "/usersummary-service/v2/dailysummaries",
    ]);
  });

  it("reuses what get_today just fetched", async () => {
    freezeMadridEvening();
    const requests = stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await answer(client, "get_today");
    await answer(client, "get_athlete_context");
    vi.setSystemTime(Date.now() + 600_000);
    requests.length = 0;
    await answer(client, "get_today");
    await answer(client, "get_athlete_context");
    expect(requests.sort()).toEqual([
      "/activitylist-service/activities/search/activities",
      "/biometric-service/heartRateZones/v2",
      "/biometric-service/heartRateZones/v2",
      `/hrv-service/hrv/daily/${addDays(TODAY, -7)}/${TODAY}`,
      `/metrics-service/metrics/maxmet/daily/${addDays(TODAY, -7)}/${TODAY}`,
      "/sleep-service/sleep/dailySleepSummariesByDate",
      "/usersummary-service/v2/dailysummaries",
    ]);
  });
});
