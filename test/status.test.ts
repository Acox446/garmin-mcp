import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type Db } from "../src/db.js";
import { statusReport, type StatusFacts } from "../src/status.js";
import { Store } from "../src/store.js";
import { activity, callJson, connect, dailySummary, freezeMadridEvening, sleepNight, stubGarmin, TODAY, YESTERDAY } from "./support.js";

const NOW = Date.parse(`${TODAY}T20:00:00Z`);
const HOUR_MS = 3_600_000;
const SYNC_STARTED = Date.parse(`${TODAY}T03:30:00Z`);
const SYNC_FINISHED = Date.parse(`${TODAY}T03:31:12Z`);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Store sync run bookkeeping", () => {
  it("has no sync run before a sync records one", () => {
    expect(new Store(openDatabase(":memory:")).lastSyncRun()).toBeUndefined();
  });

  it("keeps only the latest record of the latest run", () => {
    const store = new Store(openDatabase(":memory:"));
    const started = { startedAt: 1_000, finishedAt: null, failures: 0, error: null };
    store.recordSyncRun(started);
    expect(store.lastSyncRun()).toEqual(started);
    store.recordSyncRun({ ...started, error: "Garmin could not be reached (network error)." });
    store.recordSyncRun({ ...started, startedAt: 2_000 });
    expect(store.lastSyncRun()).toEqual({ ...started, startedAt: 2_000 });
  });
});

function healthyFacts(): StatusFacts {
  return {
    now: NOW,
    garmin: { reachable: true },
    watchDataThrough: `${TODAY}T21:00:00+01:00`,
    newestData: { activity: TODAY, sleep: TODAY, hrv: TODAY, daily_summary: TODAY, vo2max: YESTERDAY },
    dataSince: "2024-03-02",
    lastSync: { startedAt: SYNC_STARTED, finishedAt: SYNC_FINISHED, failures: 0, error: null },
    keyExpiry: { state: "recorded", date: "2027-06-30" },
  };
}

describe("statusReport", () => {
  it("reports a healthy pipeline without notes", () => {
    expect(statusReport(healthyFacts())).toEqual({
      server_time: `${TODAY}T21:00:00+01:00`,
      time_zone: "Europe/Madrid",
      garmin: { reachable: true },
      watch_data_through: `${TODAY}T21:00:00+01:00`,
      newest_data: { activity: TODAY, sleep: TODAY, hrv: TODAY, daily_summary: TODAY, vo2max: YESTERDAY },
      data_since: "2024-03-02",
      last_sync: {
        started_at: `${TODAY}T04:30:00+01:00`,
        finished_at: `${TODAY}T04:31:12+01:00`,
        ok: true,
        failures: 0,
        error: null,
      },
      garmin_key: { expires_on: "2027-06-30", days_left: 205 },
      notes: [],
    });
  });

  it("warns 30 days before the key's recorded expiry date but not 31", () => {
    const at = (date: string) => statusReport({ ...healthyFacts(), keyExpiry: { state: "recorded", date } });
    expect(at("2027-01-06").garmin_key).toEqual({ expires_on: "2027-01-06", days_left: 30 });
    expect(at("2027-01-06").notes).toEqual([expect.stringMatching(/expires on 2027-01-06 \(days left: 30\).*set-garmin-key\.sh/)]);
    expect(at("2027-01-07").notes).toEqual([]);
  });

  it("says the key expires today on its last day, and counts the day before as one day left", () => {
    const at = (date: string) => statusReport({ ...healthyFacts(), keyExpiry: { state: "recorded", date } });
    expect(at(TODAY).notes).toEqual([expect.stringMatching(/expires today, 2026-12-07.*set-garmin-key\.sh/)]);
    expect(at("2026-12-08").notes).toEqual([expect.stringContaining("expires on 2026-12-08 (days left: 1)")]);
  });

  it("says the key passed its recorded expiry date", () => {
    const report = statusReport({ ...healthyFacts(), keyExpiry: { state: "recorded", date: YESTERDAY } });
    expect(report.garmin_key.days_left).toBe(-1);
    expect(report.notes).toEqual([expect.stringMatching(/passed its recorded expiry date.*set-garmin-key\.sh/)]);
  });

  it("names the script that records the expiry date when none is recorded or the file is unreadable", () => {
    for (const keyExpiry of [{ state: "missing" }, { state: "invalid" }, { state: "unreadable" }] as const) {
      const report = statusReport({ ...healthyFacts(), keyExpiry });
      expect(report.garmin_key).toEqual({ expires_on: null, days_left: null });
      expect(report.notes).toEqual([expect.stringContaining("scripts/set-garmin-key-expiry.sh YYYY-MM-DD")]);
    }
  });

  it("warns when the last sync finished more than 36 hours ago, not at exactly 36", () => {
    const finishedAgo = (ms: number) =>
      statusReport({ ...healthyFacts(), lastSync: { startedAt: NOW - ms - 60_000, finishedAt: NOW - ms, failures: 0, error: null } });
    expect(finishedAgo(36 * HOUR_MS).notes).toEqual([]);
    expect(finishedAgo(36 * HOUR_MS + 1).notes).toEqual([expect.stringMatching(/more than 36 hours ago.*logs\/sync\.log/)]);
  });

  it("reports a run that started and never finished as not ok", () => {
    const report = statusReport({ ...healthyFacts(), lastSync: { startedAt: SYNC_STARTED, finishedAt: null, failures: 0, error: null } });
    expect(report.last_sync).toMatchObject({ finished_at: null, ok: false });
    expect(report.notes).toEqual([expect.stringMatching(/has not finished.*logs\/sync\.err\.log/)]);
  });

  it("reports a run stopped by an error with that error", () => {
    const error = "Garmin could not be reached (network error). This is usually temporary; try again in a minute.";
    const report = statusReport({ ...healthyFacts(), lastSync: { startedAt: SYNC_STARTED, finishedAt: null, failures: 0, error } });
    expect(report.last_sync).toMatchObject({ ok: false, error });
    expect(report.notes).toEqual([expect.stringMatching(/stopped with the error in last_sync\.error/)]);
  });

  it("reports a finished run that could not read everything as not ok", () => {
    const report = statusReport({ ...healthyFacts(), lastSync: { startedAt: SYNC_STARTED, finishedAt: SYNC_FINISHED, failures: 2, error: null } });
    expect(report.last_sync).toMatchObject({ ok: false, failures: 2 });
    expect(report.notes).toEqual([expect.stringMatching(/could not read 2 data types or activity files.*FAILED/)]);
  });

  it("says when no sync has been recorded", () => {
    const report = statusReport({ ...healthyFacts(), lastSync: undefined });
    expect(report.last_sync).toBeNull();
    expect(report.notes).toEqual([expect.stringContaining("No nightly sync has been recorded")]);
  });

  it("says the watch has not uploaded today only when Garmin answered", () => {
    const notUploaded = { ...healthyFacts(), watchDataThrough: null };
    expect(statusReport(notUploaded).notes).toEqual([expect.stringContaining("has not uploaded anything")]);
    expect(statusReport({ ...notUploaded, garmin: { reachable: false, error: "down" } }).notes).toEqual([]);
  });
});

describe("server_status", () => {
  let dataDir: string;

  beforeEach(() => {
    freezeMadridEvening();
    dataDir = mkdtempSync(join(tmpdir(), "garmin-mcp-status-"));
    vi.stubEnv("GARMIN_MCP_DATA_DIR", dataDir);
    writeFileSync(join(dataDir, "garmin-key-expiry"), "2027-06-30\n");
  });

  function seededDb(): Db {
    const db = openDatabase(":memory:");
    const store = new Store(db);
    store.replaceActivities({ start: "2026-11-01", end: TODAY }, [activity(1, "2026-11-03", "running"), activity(2, YESTERDAY, "running")]);
    const cached = { start: "2026-11-01", end: TODAY };
    store.replaceDaily("daily_summary", cached, [
      { date: "2026-11-01", data: { calendarDate: "2026-11-01", includesWellnessData: false } },
      { date: "2026-11-02", data: dailySummary("2026-11-02") },
      { date: YESTERDAY, data: dailySummary(YESTERDAY) },
    ]);
    store.replaceDaily("sleep", cached, [{ date: TODAY, data: sleepNight(TODAY) }]);
    store.replaceDaily("hrv", cached, [{ date: YESTERDAY, data: { calendarDate: YESTERDAY, lastNightAvg: 52 } }]);
    store.recordSyncRun({ startedAt: SYNC_STARTED, finishedAt: SYNC_FINISHED, failures: 0, error: null });
    return db;
  }

  function stubTodaySummary(summary: object): { requests: string[] } {
    const seen = { requests: [] as string[] };
    stubGarmin((url) => {
      seen.requests.push(url.pathname);
      return Response.json({ data: [summary] });
    });
    return seen;
  }

  it("asks Garmin exactly once, for today's daily summary, and reports a healthy pipeline", async () => {
    const seen = stubTodaySummary(dailySummary(TODAY));
    const status = await callJson("server_status", {}, seededDb());
    expect(seen.requests).toEqual(["/usersummary-service/v2/dailysummaries"]);
    expect(status).toEqual({
      server_time: `${TODAY}T21:00:00+01:00`,
      time_zone: "Europe/Madrid",
      garmin: { reachable: true },
      watch_data_through: `${TODAY}T22:00:00+01:00`,
      newest_data: { activity: YESTERDAY, sleep: TODAY, hrv: YESTERDAY, daily_summary: TODAY, vo2max: null },
      data_since: "2026-11-02",
      last_sync: {
        started_at: `${TODAY}T04:30:00+01:00`,
        finished_at: `${TODAY}T04:31:12+01:00`,
        ok: true,
        failures: 0,
        error: null,
      },
      garmin_key: { expires_on: "2027-06-30", days_left: 205 },
      notes: [],
    });
  });

  it("asks Garmin again on every call instead of reusing a fetch from seconds ago", async () => {
    const seen = stubTodaySummary(dailySummary(TODAY));
    const db = seededDb();
    await callJson("server_status", {}, db);
    await callJson("server_status", {}, db);
    expect(seen.requests).toHaveLength(2);
  });

  it("still answers with what it knows locally when Garmin cannot be reached", async () => {
    stubGarmin(() => Promise.reject(new TypeError("fetch failed")));
    const status = await callJson("server_status", {}, seededDb());
    expect(status).toMatchObject({
      garmin: {
        reachable: false,
        error: "Garmin could not be reached (network error). This is usually temporary; try again in a minute.",
      },
      watch_data_through: null,
      newest_data: { activity: YESTERDAY, daily_summary: YESTERDAY },
      last_sync: { ok: true },
      garmin_key: { expires_on: "2027-06-30" },
      notes: [],
    });
  });

  it("counts only days with watch data as the newest and earliest daily summaries", async () => {
    stubTodaySummary({ calendarDate: TODAY, includesWellnessData: false });
    const status = await callJson("server_status", {}, seededDb());
    expect(status["watch_data_through"]).toBeNull();
    expect(status["newest_data"]).toMatchObject({ daily_summary: YESTERDAY });
    expect(status["data_since"]).toBe("2026-11-02");
    expect(status["notes"]).toEqual([expect.stringContaining("has not uploaded anything")]);
  });

  it("reports an empty cache with null dates", async () => {
    stubTodaySummary({ calendarDate: TODAY, includesWellnessData: false });
    const status = await callJson("server_status", {}, openDatabase(":memory:"));
    expect(status["newest_data"]).toEqual({ activity: null, sleep: null, hrv: null, daily_summary: null, vo2max: null });
    expect(status["data_since"]).toBeNull();
  });

  it("reports an expiry file without a calendar date as a mistake to fix, not as a missing date", async () => {
    stubTodaySummary(dailySummary(TODAY));
    writeFileSync(join(dataDir, "garmin-key-expiry"), "2027-02-30\n");
    const status = await callJson("server_status", {}, seededDb());
    expect(status["garmin_key"]).toEqual({ expires_on: null, days_left: null });
    expect(status["notes"]).toEqual([expect.stringMatching(/does not hold a YYYY-MM-DD date.*set-garmin-key-expiry\.sh/)]);
  });

  it("says no expiry date is recorded when the file does not exist", async () => {
    stubTodaySummary(dailySummary(TODAY));
    vi.stubEnv("GARMIN_MCP_DATA_DIR", mkdtempSync(join(tmpdir(), "garmin-mcp-status-")));
    const status = await callJson("server_status", {}, seededDb());
    expect(status["notes"]).toEqual([expect.stringMatching(/No Garmin API key expiry date is recorded.*set-garmin-key-expiry\.sh/)]);
  });

  it.each([
    ["has no read permission", (path: string) => {
      chmodSync(path, 0o000);
    }],
    ["is a folder", (path: string) => {
      rmSync(path);
      mkdirSync(path);
    }],
  ])("says the expiry file cannot be read, without naming its path, when it %s", async (_, breakFile) => {
    stubTodaySummary(dailySummary(TODAY));
    breakFile(join(dataDir, "garmin-key-expiry"));
    const result = await (await connect(seededDb())).callTool({ name: "server_status", arguments: {} });
    const [content] = result.content as { type: string; text: string }[];
    expect(result.isError).toBeFalsy();
    expect(content?.text).not.toContain(dataDir);
    const status = JSON.parse(content?.text ?? "null") as Record<string, unknown>;
    expect(status["garmin_key"]).toEqual({ expires_on: null, days_left: null });
    expect(status["notes"]).toEqual([expect.stringMatching(/garmin-key-expiry exists but this server cannot read it.*set-garmin-key-expiry\.sh/)]);
  });
});
