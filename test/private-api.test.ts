import { mkdtempSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, eachDate } from "../src/dates.js";
import { openDatabase } from "../src/db.js";
import { GoalStore } from "../src/goals.js";
import { createPrivateApi } from "../src/private-api.js";
import { activity, dailySummary, freezeMadridEvening, garminData, sleepNight, stubGarmin, TODAY } from "./support.js";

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
  return Response.json(url.pathname.startsWith("/hrv-service") ? null : []);
}

let server: Server;

function get(path: string, host = "127.0.0.1"): Promise<{ status: number | undefined; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    request({ port, host: "127.0.0.1", path, headers: { host } }, (res) => {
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
  await new Promise<void>((resolve) => {
    server = createPrivateApi(garminData(db), new GoalStore(db)).listen(0, "127.0.0.1", () => {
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
    const { status, body } = await get("/today");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      date: TODAY,
      readiness: { baselines: { resting_hr: { mean_7d: 48, status: "within" } } },
      load: { load_7d: 154, previous_weeks_load: [105, 56] },
    });
  });

  it("returns the days asked for, ending today", async () => {
    const { status, body } = await get("/history?days=7");
    expect(status).toBe(200);
    const history = JSON.parse(body) as Record<string, unknown[]>;
    expect(history["range"]).toEqual({ start: addDays(TODAY, -6), end: TODAY });
    expect(history["sleep"]).toHaveLength(7);
  });

  it("lists the last 7 days' activities without names or coordinates", async () => {
    const { body } = await get("/today");
    const { last_7_days_activities } = JSON.parse(body) as { last_7_days_activities: { date: string }[] };
    expect(last_7_days_activities.map((item) => item.date)).toEqual(DAYS.slice(-7));
    expect(body).not.toContain(PRIVATE_NAME);
    expect(body).not.toMatch(/latitude/i);
  });

  it("answers patterns without activity names or coordinates", async () => {
    const { status, body } = await get("/patterns");
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ history_days: 25, usual_load: { days: 25 }, running_performance: { runs_considered: 25 } });
    expect(body).not.toContain(PRIVATE_NAME);
    expect(body).not.toMatch(/latitude/i);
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
    const history = JSON.parse((await get("/history?days=7")).body) as { trends: { resting_hr: unknown[] } };
    const today = JSON.parse((await get("/today")).body) as { readiness: { baselines: { resting_hr: { mean_7d: number } } } };
    expect(history.trends.resting_hr[0]).toEqual({ date: addDays(TODAY, -6), value: 58, mean_7d: 55 });
    expect(history.trends.resting_hr[6]).toEqual({ date: TODAY, value: 64, mean_7d: today.readiness.baselines.resting_hr.mean_7d });
  });

  it.each(["/history", "/history?days=6", "/history?days=93", "/history?days=x"])("refuses %s", async (path) => {
    expect((await get(path)).status).toBe(400);
  });

  it("refuses a request addressed to another host name", async () => {
    expect((await get("/today", "garmin.example.com")).status).toBe(403);
  });

  it("answers 503 with the reason when Garmin is temporarily failing", async () => {
    stubGarmin(() => new Response("", { status: 429 }));
    const { status, body } = await get("/today");
    expect(status).toBe(503);
    expect(body).toContain("HTTP 429");
  });
});
