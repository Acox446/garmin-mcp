import { mkdtempSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, eachDate } from "../src/dates.js";
import { openDatabase } from "../src/db.js";
import { GoalStore } from "../src/goals.js";
import { PlanStore } from "../src/plans.js";
import { createPrivateApi } from "../src/private-api.js";
import { activity, dailySummary, FITNESS_AGE, freezeMadridEvening, garminData, sleepNight, stubGarmin, TODAY, YESTERDAY } from "./support.js";

const HISTORY_START = addDays(TODAY, -24);
const DAYS = eachDate({ start: HISTORY_START, end: TODAY });
const PRIVATE_NAME = "Retiro loop";

const ACTIVITIES = DAYS.map((date, index) =>
  activity(index + 1, date, "running", {
    activityName: PRIVATE_NAME,
    startLatitude: 40.41528,
    duration: 1800,
    activityTrainingLoad: index + 1,
  }),
);

function within(url: URL, date: string): boolean {
  return date >= (url.searchParams.get("startDate") ?? "") && date <= (url.searchParams.get("endDate") ?? "");
}

function garmin(url: URL): Response {
  const days = DAYS.filter((date) => within(url, date));
  if (url.pathname.startsWith("/activitylist-service")) {
    return Response.json(ACTIVITIES.filter((item) => within(url, item.startTimeGMT.slice(0, 10))));
  }
  if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: days.map(dailySummary) });
  if (url.pathname.startsWith("/sleep-service")) return Response.json(days.map(sleepNight));
  if (url.pathname.startsWith("/fitnessage-service")) return Response.json(FITNESS_AGE);
  return Response.json(url.pathname.startsWith("/hrv-service") ? null : []);
}

let server: Server;
let plans: PlanStore;

function ask(path: string, host = "127.0.0.1", method = "GET"): Promise<{ status: number | undefined; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    request({ port, host: "127.0.0.1", path, method, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString()));
      res.on("end", () => {
        resolve({ status: res.statusCode, body });
      });
    })
      .on("error", reject)
      .end();
  });
}

beforeEach(async () => {
  freezeMadridEvening();
  vi.stubEnv("GARMIN_MCP_DATA_DIR", mkdtempSync(join(tmpdir(), "garmin-mcp-private-api-")));
  stubGarmin(garmin);
  const db = openDatabase(":memory:");
  plans = new PlanStore(db);
  await new Promise<void>((resolve) => {
    server = createPrivateApi(garminData(db), new GoalStore(db), plans).listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
});

afterEach(() => {
  server.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("private API", () => {
  it("compares the last 7 days of load with the complete weeks before them", async () => {
    const { status, body } = await ask("/today");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      date: TODAY,
      readiness: { baselines: { resting_hr: { mean_7d: 48, status: "within" } } },
      load: { load_7d: 154, previous_weeks_load: [105, 56] },
    });
  });

  it("returns the days asked for, ending today", async () => {
    const { status, body } = await ask("/history?days=7");
    expect(status).toBe(200);
    const history = JSON.parse(body) as Record<string, unknown[]>;
    expect(history["range"]).toEqual({ start: addDays(TODAY, -6), end: TODAY });
    expect(history["sleep"]).toHaveLength(7);
    expect(history["body_battery"]).toHaveLength(7);
    expect(history["body_battery"]?.[0]).toEqual({ date: addDays(TODAY, -6), body_battery_min: 22, body_battery_max: 88, body_battery_charged: 61, body_battery_drained: 58 });
  });

  it("lists the last 7 days' activities without names or coordinates", async () => {
    const { body } = await ask("/today");
    const { last_7_days_activities } = JSON.parse(body) as { last_7_days_activities: { date: string }[] };
    expect(last_7_days_activities.map((item) => item.date)).toEqual(DAYS.slice(-7));
    expect(body).not.toContain(PRIVATE_NAME);
    expect(body).not.toMatch(/latitude/i);
  });

  it("answers patterns without activity names or coordinates", async () => {
    const { status, body } = await ask("/patterns");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ history_days: 25, usual_load: { days: 25 }, running_performance: { runs_considered: 25 } });
    expect(body).not.toContain(PRIVATE_NAME);
    expect(body).not.toMatch(/latitude/i);
  });

  it("plans from this Monday to 13 days ahead, saying what became of each workout", async () => {
    const plan = (date: string, sport: "running" | "strength") => plans.add({ date, sport, title: "Session", note: null, steps: [] });
    const [sunday, monday, wednesday] = [YESTERDAY, TODAY, addDays(TODAY, 2)];
    vi.setSystemTime(new Date(`${wednesday}T20:00:00Z`));
    plan(sunday, "running");
    plan(monday, "running");
    plan(monday, "strength");
    plan(wednesday, "strength");
    plan(addDays(wednesday, 13), "strength");
    plan(addDays(wednesday, 14), "strength");
    const { planned } = JSON.parse((await ask("/today")).body) as { planned: { date: string; status: string }[] };
    expect(planned.map(({ date, status }) => [date, status])).toEqual([
      [monday, "done"],
      [monday, "skipped"],
      [wednesday, "planned"],
      [addDays(wednesday, 13), "planned"],
    ]);
  });

  it("answers patterns with the fitness age", async () => {
    expect(JSON.parse((await ask("/patterns")).body)).toMatchObject({ fitness: { vo2max: null, fitness_age: { fitness_age: 29.5, chronological_age: 35 } } });
  });

  it("answers patterns when Garmin does not give the fitness age", async () => {
    stubGarmin((url) => (url.pathname.startsWith("/fitnessage-service") ? new Response("", { status: 500 }) : garmin(url)));
    const { status, body } = await ask("/patterns");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ fitness: { fitness_age: null } });
  });

  it("answers one activity with the plan it fulfils, without its name or coordinates", async () => {
    plans.add({ date: TODAY, sport: "running", title: "Easy run", note: null, steps: [] });
    stubGarmin((url) =>
      url.pathname.startsWith("/activity-service")
        ? Response.json({ activityId: DAYS.length, activityName: PRIVATE_NAME, activityTypeDTO: { typeKey: "running" }, summaryDTO: { startTimeGMT: `${TODAY}T07:00:00.0`, startLatitude: 40.41528 } })
        : garmin(url),
    );
    const { status, body } = await ask(`/activities/${String(DAYS.length)}`);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ id: DAYS.length, date: TODAY, followed_workout: null, plan: { title: "Easy run", status: "done", steps: [] } });
    expect(body).not.toContain(PRIVATE_NAME);
    expect(body).not.toMatch(/latitude/i);
  });

  it("answers 404 for an activity Garmin does not have", async () => {
    stubGarmin((url) => (url.pathname.startsWith("/activity-service") ? new Response("", { status: 404 }) : garmin(url)));
    expect(await ask("/activities/999999")).toEqual({ status: 404, body: JSON.stringify({ error: "Garmin no longer has this activity." }) });
  });

  it("asks again for a fitness age that Garmin did not have yet", async () => {
    const fitnessAge = async () => (JSON.parse((await ask("/patterns")).body) as { fitness: { fitness_age: { fitness_age: number } | null } }).fitness.fitness_age;
    stubGarmin((url) => (url.pathname.startsWith("/fitnessage-service") ? Response.json({ chronologicalAge: 35 }) : garmin(url)));
    const early = await fitnessAge();
    vi.setSystemTime(new Date(`${TODAY}T21:30:00Z`));
    stubGarmin(garmin);
    expect(await fitnessAge()).toMatchObject({ fitness_age: 29.5 });
    expect(early).not.toMatchObject({ fitness_age: 29.5 });
  });

  it("averages each day over the 7 days ending on it, reaching back before the first day asked for", async () => {
    const restingHr = new Map(DAYS.map((date, index) => [date, 40 + index]));
    stubGarmin((url) =>
      url.pathname.startsWith("/usersummary-service")
        ? Response.json({
            data: DAYS.filter((date) => within(url, date)).map((date) => ({
              ...dailySummary(date),
              heartRate: { restingValue: restingHr.get(date) },
            })),
          })
        : garmin(url),
    );
    const history = JSON.parse((await ask("/history?days=7")).body) as { trends: { resting_hr: unknown[] } };
    const today = JSON.parse((await ask("/today")).body) as { readiness: { baselines: { resting_hr: { mean_7d: number } } } };
    expect(history.trends.resting_hr[0]).toEqual({ date: addDays(TODAY, -6), value: 58, mean_7d: 55 });
    expect(history.trends.resting_hr[6]).toEqual({ date: TODAY, value: 64, mean_7d: today.readiness.baselines.resting_hr.mean_7d });
  });

  describe("after midnight", () => {
    const at = (madridTime: string) => vi.setSystemTime(new Date(`${TODAY}T${madridTime}:00+01:00`));
    const sleepingUntil = (lastNight: string, nights = DAYS.length, hoursEarlier = 0) => {
      const night = (date: string) => {
        const { sleepStartTimestampGMT, sleepEndTimestampGMT, ...rest } = sleepNight(date);
        const shift = hoursEarlier * 3_600_000;
        return { ...rest, sleepStartTimestampGMT: sleepStartTimestampGMT - shift, sleepEndTimestampGMT: sleepEndTimestampGMT - shift };
      };
      stubGarmin((url) => {
        const days = DAYS.filter((date) => within(url, date));
        if (url.pathname.startsWith("/sleep-service")) {
          return Response.json(days.filter((date) => date <= lastNight && date > addDays(lastNight, -nights)).map(night));
        }
        if (url.pathname.startsWith("/usersummary-service")) {
          return Response.json({
            data: days.map((date) =>
              date === TODAY
                ? { ...dailySummary(date), wellnessChronology: { endTimestampGmt: `${YESTERDAY}T23:20:00.0` }, bodyBattery: { minValue: 14, maxValue: 15, latestValue: 14 } }
                : dailySummary(date),
            ),
          });
        }
        return garmin(url);
      });
    };
    const read = async (path: string) => JSON.parse((await ask(path)).body) as Record<string, unknown>;

    it("stays on the same day until the user has slept, with the newest reading from the watch", async () => {
      sleepingUntil(YESTERDAY);
      at("00:35");
      expect(await read("/today")).toMatchObject({
        date: YESTERDAY,
        day_ends_at: `${TODAY}T03:22:30+01:00`,
        watch_data_through: `${TODAY}T00:20:00+01:00`,
        day: { date: YESTERDAY, body_battery_min: 14, body_battery_max: 88, body_battery_latest: 14 },
      });
      expect(await read("/history?days=7")).toMatchObject({ range: { start: addDays(YESTERDAY, -6), end: YESTERDAY } });
      expect(await read("/patterns")).toMatchObject({ as_of: YESTERDAY });
    });

    it("keeps the last sync of the evening until the watch sends something newer", async () => {
      sleepingUntil(YESTERDAY);
      const fullStub = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: URL) => {
        const response = await fullStub(input);
        if (!input.pathname.startsWith("/usersummary-service")) return response;
        const { data } = (await response.json()) as { data: { calendarDate: string }[] };
        return Response.json({ data: data.filter(({ calendarDate }) => calendarDate !== TODAY) });
      });
      at("00:10");
      expect(await read("/today")).toMatchObject({ watch_data_through: `${YESTERDAY}T22:00:00+01:00`, day: { body_battery_latest: 31 } });
    });

    it("never ends the day before midnight for someone who sleeps early", async () => {
      sleepingUntil(YESTERDAY, DAYS.length, 6);
      vi.setSystemTime(new Date(`${YESTERDAY}T23:00:00+01:00`));
      expect(await read("/today")).toMatchObject({ date: YESTERDAY, day_ends_at: `${TODAY}T00:00:00+01:00` });
    });

    it.each([
      ["last night's sleep has arrived", TODAY, DAYS.length, "03:00"],
      ["half of the usual night has passed", YESTERDAY, DAYS.length, "03:30"],
      ["too few nights are known", YESTERDAY, 6, "00:35"],
    ])("moves to the new day when %s", async (_case, lastNight, nights, time) => {
      sleepingUntil(lastNight, nights);
      at(time);
      expect(await read("/today")).toMatchObject({ date: TODAY });
    });
  });

  it("asks Garmin again for yesterday and today when told to refresh, even right after reading them", async () => {
    await ask("/today");
    stubGarmin((url) => (url.pathname.startsWith("/sleep-service") ? Response.json([]) : garmin(url)));
    expect(JSON.parse((await ask("/today")).body)).toMatchObject({ sleep: { date: TODAY } });
    const { status, body } = await ask("/refresh", "127.0.0.1", "POST");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ sleep: 0, daily_summary: 2 });
    expect(JSON.parse((await ask("/today")).body)).toMatchObject({ sleep: null });
  });

  it.each(["/history", "/history?days=6", "/history?days=93", "/history?days=x", "/activities/x"])("refuses %s", async (path) => {
    expect((await ask(path)).status).toBe(400);
  });

  it("refuses a request addressed to another host name", async () => {
    expect((await ask("/today", "garmin.example.com")).status).toBe(403);
  });

  it("answers 503 with the reason when Garmin is temporarily failing", async () => {
    stubGarmin(() => new Response("", { status: 429 }));
    const { status, body } = await ask("/today");
    expect(status).toBe(503);
    expect(body).toContain("HTTP 429");
  });
});
