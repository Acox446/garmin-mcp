import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, eachDate } from "../src/dates.js";
import { dailySummaryBriefView, sleepBriefView } from "../src/views.js";
import { runFile, steadyRun } from "./fit-files.js";
import { callJsonOn, connect, dailySummary, FITNESS_AGE, freezeMadridEvening, sleepNight, stubGarmin, TODAY, YESTERDAY } from "./support.js";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "garmin-mcp-overview-"));
  vi.stubEnv("GARMIN_MCP_DATA_DIR", dataDir);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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

const RUN_ARCHIVE = zipSync({ "run.fit": runFile(steadyRun(50, 152, 152)) });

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
    if (url.pathname.startsWith("/fitnessage-service")) return Response.json(FITNESS_AGE);
    if (url.pathname.startsWith("/download-service")) return new Response(RUN_ARCHIVE);
    return Response.json([]);
  });
  return requests;
}

function historyThrough(end: string): string[] {
  return eachDate({ start: HISTORY_START, end });
}

describe("get_today", () => {
  it("answers every part on a synced day with the fields and values of the focused tools", async () => {
    freezeMadridEvening();
    stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    const today = await callJsonOn(client, "get_today");
    expect(Object.keys(today)).toEqual([
      "date",
      "watch_data_through",
      "sleep",
      "hrv",
      "day",
      "readiness",
      "load",
      "recent_activities",
      "planned_today",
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

    const sleepList = await callJsonOn(client, "get_sleep", { start_date: TODAY });
    expect(today["watch_data_through"]).toBe(sleepList["watch_data_through"]);
    const readiness = await callJsonOn(client, "get_readiness");
    expect(today["readiness"]).toEqual({
      verdict: readiness["verdict"],
      flags: readiness["flags"],
      illness_watch: readiness["illness_watch"],
      sleep_debt_7d_min: (readiness["sleep"] as Record<string, unknown>)["debt_7d_min"],
    });
    const load = await callJsonOn(client, "get_training_load");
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
    const listed = await callJsonOn(client, "list_activities", { start_date: YESTERDAY });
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
    const today = await callJsonOn(await connect(), "get_today");
    expect(today).toMatchObject({ date: TODAY, watch_data_through: null, sleep: null, hrv: null, day: null });
    expect(today["readiness"]).toHaveProperty("verdict", expect.stringMatching(/^(green|amber|red)$/) as unknown);
    expect((today["recent_activities"] as { id: number }[]).map((item) => item.id)).toEqual([5]);
  });

  it("answers for a brand-new account and says what history is missing", async () => {
    freezeMadridEvening();
    stubAccount([], []);
    expect(await callJsonOn(await connect(), "get_today")).toEqual({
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
      planned_today: [],
      next_race: null,
      notes: [
        "Personal baselines need at least 14 days of data before the last 7; there are 0, so comparisons and most flags are not available yet.",
        "Fitness (CTL) and form (TSB) need about 42 days of history to be stable; there are 0.",
        "The 7-day ramp, acute:chronic ratio and load-spike flag need 28 days of history; there are 0.",
      ],
    });
  });

  it("names the nearest upcoming race and ignores past ones", async () => {
    freezeMadridEvening();
    stubAccount([], []);
    const client = await connect();
    await callJsonOn(client, "set_race_goal", { name: "Spring marathon", date: "2027-04-11", distance_km: 42.195 });
    await callJsonOn(client, "set_race_goal", { name: "Autumn 10k", date: "2026-11-22", distance_km: 10 });
    await callJsonOn(client, "set_race_goal", { name: "January half", date: "2027-01-10", distance_km: 21.0975, target_time: "1:39:00" });
    expect((await callJsonOn(client, "get_today"))["next_race"]).toEqual({
      id: 3,
      name: "January half",
      date: "2027-01-10",
      distance_km: 21.098,
      target_time: "1:39:00",
      target_pace: "4:42/km",
      days_to_go: 34,
    });
  });

  it("warns from 30 days before the Garmin key's recorded expiry date, in the words of server_status", async () => {
    freezeMadridEvening();
    stubAccount([], []);
    writeFileSync(join(dataDir, "garmin-key-expiry"), "2027-01-06\n");
    const client = await connect();
    const [warning] = (await callJsonOn(client, "get_today"))["notes"] as string[];
    expect(warning).toMatch(/^The Garmin API key expires on 2027-01-06 \(days left: 30\)\. .*set-garmin-key\.sh/);
    expect((await callJsonOn(client, "server_status"))["notes"]).toContain(warning);
  });

  it.each([
    ["31 days away", "2027-01-07\n"],
    ["not recorded", null],
    ["not a calendar date", "2027-02-30\n"],
  ])("says nothing about the Garmin key when its expiry date is %s", async (_, recorded) => {
    freezeMadridEvening();
    stubAccount([], []);
    if (recorded !== null) writeFileSync(join(dataDir, "garmin-key-expiry"), recorded);
    const notes = (await callJsonOn(await connect(), "get_today"))["notes"] as string[];
    expect(notes.join(" ")).not.toContain("Garmin API key");
  });

  it.each([
    ["has no read permission", (path: string) => {
      writeFileSync(path, "2026-12-10\n");
      chmodSync(path, 0o000);
    }],
    ["is a folder", (path: string) => {
      mkdirSync(path);
    }],
  ])("answers and says nothing about the Garmin key when its expiry file %s", async (_, breakFile) => {
    freezeMadridEvening();
    stubAccount([], []);
    breakFile(join(dataDir, "garmin-key-expiry"));
    const result = await (await connect()).callTool({ name: "get_today", arguments: {} });
    const [content] = result.content as { type: string; text: string }[];
    expect(result.isError).toBeFalsy();
    expect(content?.text).not.toContain(dataDir);
    expect(content?.text).not.toContain("Garmin API key");
  });

  it("asks Garmin once each for activities, daily summaries, HRV and sleep when the history is cached", async () => {
    freezeMadridEvening();
    const requests = stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await callJsonOn(client, "get_today");
    vi.setSystemTime(Date.now() + 600_000);
    requests.length = 0;
    await callJsonOn(client, "get_today");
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
    await callJsonOn(client, "set_race_goal", { name: "Autumn 10k", date: "2026-11-22", distance_km: 10 });
    await callJsonOn(client, "set_race_goal", { name: "January half", date: "2027-01-10", distance_km: 21.0975, target_time: "1:39:00" });
    const context = await callJsonOn(client, "get_athlete_context");
    expect(Object.keys(context)).toEqual([
      "as_of",
      "time_zone",
      "data_since",
      "heart_rate",
      "vo2max",
      "fitness_age",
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
      vo2max: { running_or_generic: 54.3, running_or_generic_date: "2026-12-05", cycling: null, cycling_date: null },
      race_goals: [{ name: "January half", days_to_go: 34 }],
    });
    expect(context["race_goals"]).toHaveLength(1);
    expect(context["heart_rate"]).toEqual({ hr_zones: await callJsonOn(client, "get_hr_zones"), resting_hr_30d_avg: 48 });

    const load = await callJsonOn(client, "get_training_load");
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

    const running = (await callJsonOn(client, "get_running_performance")) as {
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
    expect((await callJsonOn(await connect(), "get_athlete_context"))["sport_mix_28d"]).toEqual([
      { type: "running", sessions: 2, hours: 1.5, distance_km: 15.2, load: 150, load_pct: 75 },
      { type: "strength_training", sessions: 1, hours: 0.8, distance_km: null, load: 30, load_pct: 15 },
      { type: "cycling", sessions: 1, hours: 0.3, distance_km: 8, load: 20, load_pct: 10 },
    ]);
  });

  it("leaves the load share out when no session has a training load", async () => {
    freezeMadridEvening();
    stubAccount([], [activity(1, TODAY, "walking", { duration: 1800, distance: 2500 })]);
    expect((await callJsonOn(await connect(), "get_athlete_context"))["sport_mix_28d"]).toEqual([
      { type: "walking", sessions: 1, hours: 0.5, distance_km: 2.5, load: 0, load_pct: null },
    ]);
  });

  it("gives the measured resting heart rate even when no zone has a max heart rate", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/biometric-service")) {
        return Response.json([{ sport: "DEFAULT", trainingMethod: "HR_MAX", zone1Floor: 95, restingHeartRateUsed: 60 }]);
      }
      if (url.pathname.startsWith("/fitnessage-service")) return Response.json({});
      if (url.pathname.startsWith("/usersummary-service")) {
        const day = (calendarDate: string, restingValue: number) => ({ calendarDate, heartRate: { restingValue } });
        return Response.json({ data: [day(addDays(TODAY, -30), 80), day(YESTERDAY, 50), day(TODAY, 53)] });
      }
      return Response.json([]);
    });
    const context = await callJsonOn(await connect(), "get_athlete_context");
    expect(context["heart_rate"]).toHaveProperty("resting_hr_30d_avg", 51.5);
  });

  it("gives the latest running VO2 max when a cycling-only reading is newer", async () => {
    freezeMadridEvening();
    const day1 = addDays(TODAY, -6);
    const day5 = addDays(TODAY, -2);
    stubGarmin((url) => {
      if (url.pathname.startsWith("/metrics-service")) {
        return Response.json([
          { generic: { calendarDate: day1, vo2MaxPreciseValue: 53.8 }, cycling: null },
          { generic: null, cycling: { calendarDate: day5, vo2MaxPreciseValue: 58.1 } },
        ]);
      }
      if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
      if (url.pathname.startsWith("/fitnessage-service")) return Response.json({});
      return Response.json([]);
    });
    expect((await callJsonOn(await connect(), "get_athlete_context"))["vo2max"]).toEqual({
      running_or_generic: 53.8,
      running_or_generic_date: day1,
      cycling: 58.1,
      cycling_date: day5,
    });
  });

  it("answers for a brand-new account and says what history is missing", async () => {
    freezeMadridEvening();
    stubAccount([], []);
    const client = await connect();
    expect(await callJsonOn(client, "get_athlete_context")).toEqual({
      as_of: TODAY,
      time_zone: "Europe/Madrid",
      data_since: { history_start: TODAY, history_days: 0 },
      heart_rate: { hr_zones: await callJsonOn(client, "get_hr_zones"), resting_hr_30d_avg: null },
      vo2max: null,
      fitness_age: {
        fitness_age: 29.5,
        chronological_age: 35,
        previous: 30.1,
        achievable: 27,
        based_on: {
          vigorous_days_avg: { value: 2.1, target: 3, potential_age: 28.2, out_of_date: false },
          rhr: { value: 50, target: null, potential_age: null, out_of_date: false },
        },
      },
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
        "Fitness (CTL) and form (TSB) need about 42 days of history to be stable; there are 0.",
        "The 7-day ramp, acute:chronic ratio and load-spike flag need 28 days of history; there are 0.",
        "No runs in the last 90 days.",
      ],
    });
  });

  it("asks Garmin once each for activities, daily summaries, VO2 max and heart-rate zones when the history is cached", async () => {
    freezeMadridEvening();
    const requests = stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await callJsonOn(client, "get_athlete_context");
    vi.setSystemTime(Date.now() + 600_000);
    requests.length = 0;
    await callJsonOn(client, "get_athlete_context");
    expect(requests.sort()).toEqual([
      "/activitylist-service/activities/search/activities",
      "/biometric-service/heartRateZones/v2",
      `/metrics-service/metrics/maxmet/daily/${addDays(TODAY, -7)}/${TODAY}`,
      "/usersummary-service/v2/dailysummaries",
    ]);
  });

  it("asks Garmin for the fitness age once an hour, and leaves it out while Garmin has none", async () => {
    freezeMadridEvening();
    const requests = stubAccount([], []);
    const client = await connect();
    const fitnessAgeRequests = () => requests.filter((path) => path.startsWith("/fitnessage-service"));
    await callJsonOn(client, "get_athlete_context");
    await callJsonOn(client, "get_athlete_context");
    expect(fitnessAgeRequests()).toEqual([`/fitnessage-service/fitnessage/v2/${TODAY}`]);
    stubGarmin((url) => Response.json(/usersummary/.test(url.pathname) ? { data: [] } : /fitnessage/.test(url.pathname) ? { chronologicalAge: 35 } : []));
    vi.setSystemTime(new Date(`${addDays(TODAY, 1)}T10:00:00Z`));
    expect((await callJsonOn(client, "get_athlete_context"))["fitness_age"]).toBeNull();
  });

  it.each([
    ["an error", () => new Response("", { status: 404 })],
    ["nothing", () => new Response("")],
  ])("still answers, with a note, when Garmin gives %s for the fitness age", async (_, answer) => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/fitnessage-service")) return answer();
      return Response.json(url.pathname.startsWith("/usersummary-service") ? { data: [] } : []);
    });
    expect(await callJsonOn(await connect(), "get_athlete_context")).toMatchObject({
      fitness_age: null,
      race_goals: [],
      notes: expect.arrayContaining([expect.stringMatching(/did not give the fitness age/)]) as unknown,
    });
  });

  it("reuses what get_today just fetched", async () => {
    freezeMadridEvening();
    const requests = stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await callJsonOn(client, "get_today");
    await callJsonOn(client, "get_athlete_context");
    vi.setSystemTime(Date.now() + 600_000);
    requests.length = 0;
    await callJsonOn(client, "get_today");
    await callJsonOn(client, "get_athlete_context");
    expect(requests.sort()).toEqual([
      "/activitylist-service/activities/search/activities",
      "/biometric-service/heartRateZones/v2",
      `/hrv-service/hrv/daily/${addDays(TODAY, -7)}/${TODAY}`,
      `/metrics-service/metrics/maxmet/daily/${addDays(TODAY, -7)}/${TODAY}`,
      "/sleep-service/sleep/dailySleepSummariesByDate",
      "/usersummary-service/v2/dailysummaries",
    ]);
  });

  it("shares what get_today fetches when both are called at the same time", async () => {
    freezeMadridEvening();
    const requests = stubAccount(historyThrough(TODAY), ACTIVITIES);
    const client = await connect();
    await callJsonOn(client, "get_today");
    await callJsonOn(client, "get_athlete_context");
    vi.setSystemTime(Date.now() + 600_000);
    requests.length = 0;
    await Promise.all([callJsonOn(client, "get_today"), callJsonOn(client, "get_athlete_context")]);
    expect(requests.sort()).toEqual([
      "/activitylist-service/activities/search/activities",
      "/biometric-service/heartRateZones/v2",
      `/hrv-service/hrv/daily/${addDays(TODAY, -7)}/${TODAY}`,
      `/metrics-service/metrics/maxmet/daily/${addDays(TODAY, -7)}/${TODAY}`,
      "/sleep-service/sleep/dailySleepSummariesByDate",
      "/usersummary-service/v2/dailysummaries",
    ]);
  });
});
