import type { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHARTS_URI } from "../src/charts.js";
import { eachDate, localDateTime } from "../src/dates.js";
import { dailySummaryView, sleepView } from "../src/views.js";
import {
  callError,
  callJson,
  callJsonOn,
  CHART_HTML,
  connect,
  dailySummary,
  freezeMadridEvening,
  sleepNight,
  stubGarmin,
  TODAY,
  YESTERDAY,
} from "./support.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("range limits", () => {
  it("refuses ranges longer than 92 days and says how to narrow them", async () => {
    stubGarmin(() => new Response("[]"));
    const text = await callError("get_sleep", { start_date: "2026-01-01", end_date: "2026-12-07" });
    expect(text).toContain("341 days");
    expect(text).toContain("at most 92");
  });

  it("refuses a 93-day range", async () => {
    stubGarmin(() => Response.json([]));
    expect(await callError("get_vo2max", { start_date: "2026-06-01", end_date: "2026-09-01" })).toContain("93 days");
  });

  it("accepts a 92-day range", async () => {
    stubGarmin(() => Response.json([]));
    const result = await (await connect()).callTool({
      name: "get_vo2max",
      arguments: { start_date: "2026-06-01", end_date: "2026-08-31" },
    });
    expect(result.isError).toBeFalsy();
  });
});

describe("default dates", () => {
  function stubNoData(): void {
    stubGarmin((url) => {
      if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
      if (url.pathname.startsWith("/hrv-service")) return Response.json({ hrvSummaries: [] });
      return Response.json([]);
    });
  }

  it("answers for the last 7 days ending today when no dates are given, and says which days it used first", async () => {
    freezeMadridEvening();
    stubNoData();
    const sleep = await callJson("get_sleep", {});
    expect(Object.keys(sleep)[0]).toBe("range");
    expect(sleep["range"]).toEqual({ start: "2026-12-01", end: TODAY });
  });

  it("runs from start_date through today, or covers the 7 days ending on end_date", async () => {
    freezeMadridEvening();
    stubNoData();
    expect((await callJson("get_vo2max", { start_date: "2026-12-04" }))["range"]).toEqual({ start: "2026-12-04", end: TODAY });
    expect((await callJson("get_vo2max", { end_date: "2026-11-30" }))["range"]).toEqual({ start: "2026-11-24", end: "2026-11-30" });
  });

  it("names the end date it used when only start_date was given and the range is invalid", async () => {
    freezeMadridEvening();
    stubNoData();
    expect(await callError("get_vo2max", { start_date: "2026-12-09" })).toMatch(
      /start_date 2026-12-09 is after end_date 2026-12-07 \(today, as end_date was not given\).*end_date on or after 2026-12-09/,
    );
    expect(await callError("get_vo2max", { start_date: "2026-01-01" })).toContain(
      "start_date 2026-01-01 to end_date 2026-12-07 (today, as end_date was not given) covers 341 days",
    );
  });

  it("reports on the current week when week_start is not given", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T20:00:00Z"));
    stubNoData();
    expect((await callJson("get_weekly_report", {}))["week"]).toEqual({ start: TODAY, end: "2026-12-13" });
  });

  it("charts the last 7 days when no dates are given", async () => {
    freezeMadridEvening();
    stubNoData();
    const result = await (await connect()).callTool({ name: "show_hr_zones_chart", arguments: {} });
    expect(result.structuredContent).toMatchObject({ start_date: "2026-12-01", end_date: TODAY });
  });
});

describe("errors that tell the model what to do next", () => {
  it.each([403, 404])("points to list_activities when Garmin answers %i for an activity", async (status) => {
    stubGarmin(() => new Response("{}", { status }));
    expect(await callError("get_activity", { id: 123 })).toMatch(/no activity 123.*list_activities/i);
  });

  it("explains how to rotate the key when Garmin rejects it", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("Unauthorized", { status: 401 })));
    expect(await callError("get_hr_zones", {})).toContain("set-garmin-key.sh");
  });

  it("says Garmin did not answer in time and that trying again shortly is fine", async () => {
    stubGarmin(() => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    expect(await callError("get_hr_zones", {})).toBe(
      "Garmin did not answer within 30 seconds. This is usually temporary; try again in a minute.",
    );
  });

  it("says Garmin could not be reached rather than showing the network error", async () => {
    stubGarmin(() => Promise.reject(new TypeError("fetch failed")));
    expect(await callError("get_hr_zones", {})).toBe(
      "Garmin could not be reached (network error). This is usually temporary; try again in a minute.",
    );
  });

  it("says to wait when Garmin rate-limits the server", async () => {
    stubGarmin(() => new Response("Too Many Requests", { status: 429 }));
    expect(await callError("get_hr_zones", {})).toMatch(/HTTP 429.*Wait a few minutes/);
  });

  it("puts a Garmin server error on Garmin's side and leaves out the page it returned", async () => {
    stubGarmin(() => new Response("<html>Service Unavailable</html>", { status: 503 }));
    const text = await callError("get_hr_zones", {});
    expect(text).toMatch(/HTTP 503.*on Garmin's side, not this server.*Try again in a few minutes/);
    expect(text).not.toContain("Service Unavailable");
  });

  it.each([
    ["a page that is not JSON", () => new Response("<html>Maintenance</html>")],
    ["JSON in a shape this server does not know", () => Response.json({ zones: "none" })],
  ])("says the server needs an update when Garmin answers with %s", async (_shape, answer) => {
    stubGarmin(answer);
    const text = await callError("get_hr_zones", {});
    expect(text).toBe(
      "Garmin answered /biometric-service/heartRateZones/v2 with data this server cannot read; Garmin may have changed its API. Retrying will not help; tell the user the server needs an update.",
    );
  });

  it("says the server needs an update when the token endpoint answers with something other than a token", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("not a token")));
    expect(await callError("get_hr_zones", {})).toMatch(/personal-api-key\/token with data this server cannot read/);
  });

  function stubActivity(listed: () => boolean): void {
    stubGarmin((url) => {
      if (url.pathname.startsWith("/activity-service")) {
        return Response.json({ activityId: 9, activityTypeDTO: { typeKey: "running" }, summaryDTO: { startTimeGMT: `${TODAY}T17:00:00.0` } });
      }
      return Response.json(listed() ? [{ activityId: 9, startTimeGMT: `${TODAY} 17:00:00`, activityType: { typeKey: "running" } }] : []);
    });
  }

  it("points to list_activities when an activity is missing from its day's list", async () => {
    freezeMadridEvening();
    stubActivity(() => false);
    expect(await callError("get_activity", { id: 9 })).toMatch(/activity 9 .*may have just been deleted.*list_activities/);
  });

  it("points to list_activities when an activity was deleted after it was first fetched", async () => {
    freezeMadridEvening();
    let listed = true;
    stubActivity(() => listed);
    const client = await connect();
    await client.callTool({ name: "get_activity", arguments: { id: 9 } });
    listed = false;
    vi.setSystemTime(Date.now() + 61_000);
    const result = await client.callTool({ name: "get_activity", arguments: { id: 9 } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Activity 9 is no longer in Garmin Connect. Use list_activities to find current activity IDs." },
    ]);
  });
});

describe("data freshness", () => {
  const uploadedAt = localDateTime(Date.parse(`${TODAY}T05:30:00Z`));

  function stubDailyData(todaySummary: Record<string, unknown> | null): void {
    stubGarmin((url) => {
      if (url.pathname.startsWith("/sleep-service")) {
        return Response.json([{ calendarDate: YESTERDAY, sleepTimeSeconds: 27000 }, { calendarDate: null }]);
      }
      if (url.pathname.startsWith("/usersummary-service")) {
        const yesterday = {
          calendarDate: YESTERDAY,
          includesWellnessData: true,
          wellnessChronology: { endTimestampGmt: `${YESTERDAY}T23:00:00.0` },
        };
        return Response.json({ data: todaySummary === null ? [yesterday] : [yesterday, todaySummary] });
      }
      return Response.json([]);
    });
  }

  const syncedToday = {
    calendarDate: TODAY,
    includesWellnessData: true,
    wellnessChronology: { endTimestampGmt: `${TODAY}T05:30:00.0` },
  };

  it("reports when the watch last uploaded today and which recent nights have no record", async () => {
    freezeMadridEvening();
    stubDailyData(syncedToday);
    const sleep = await callJson("get_sleep", { start_date: YESTERDAY, end_date: TODAY });
    expect(sleep["watch_data_through"]).toBe(uploadedAt);
    expect(sleep["missing_dates"]).toEqual([TODAY]);
    expect(sleep["days"]).toMatchObject([{ date: YESTERDAY, total_s: 27000 }]);
  });

  it("returns null rather than yesterday's day boundary when the watch has not uploaded today", async () => {
    freezeMadridEvening();
    stubDailyData(null);
    expect((await callJson("get_sleep", { start_date: YESTERDAY, end_date: TODAY }))["watch_data_through"]).toBeNull();
  });

  it("ignores today's summary while it holds no wellness data", async () => {
    freezeMadridEvening();
    stubDailyData({ ...syncedToday, includesWellnessData: false });
    expect((await callJson("get_sleep", { start_date: YESTERDAY, end_date: TODAY }))["watch_data_through"]).toBeNull();
  });

  it("includes the upload time for a range ending yesterday but not for one ending the day before", async () => {
    freezeMadridEvening();
    stubDailyData(syncedToday);
    expect(await callJson("get_sleep", { start_date: YESTERDAY, end_date: YESTERDAY })).toHaveProperty(
      "watch_data_through",
      uploadedAt,
    );
    expect(await callJson("get_sleep", { start_date: "2026-12-04", end_date: "2026-12-05" })).toEqual({
      range: { start: "2026-12-04", end: "2026-12-05" },
      missing_dates: ["2026-12-04", "2026-12-05"],
      days: [],
    });
  });

  it("reports the same 7-night HRV mean from get_hrv and get_readiness", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/hrv-service")) {
        return Response.json({
          hrvSummaries: [
            { calendarDate: "2026-12-04", lastNightAvg: 20 },
            { calendarDate: "2026-12-05", lastNightAvg: 80 },
            { calendarDate: YESTERDAY, lastNightAvg: 80 },
          ],
        });
      }
      if (url.pathname.startsWith("/usersummary-service")) {
        return Response.json({ data: [{ calendarDate: "2026-12-01", includesWellnessData: true }] });
      }
      return Response.json([]);
    });
    const hrv = await callJson("get_hrv", { start_date: YESTERDAY, end_date: YESTERDAY });
    const readiness = await callJson("get_readiness", { date: YESTERDAY, detail: "full" });
    expect(hrv["days"]).toMatchObject([{ rolling_7_night_mean_ms: 50.4 }]);
    expect(readiness["baselines"]).toMatchObject({ hrv: { mean_7d: 50.4 } });
  });

  it("leaves days that have not happened out of get_hrv", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/hrv-service")) {
        return Response.json({ hrvSummaries: [{ calendarDate: YESTERDAY, lastNightAvg: 60 }] });
      }
      return Response.json({ data: [] });
    });
    const hrv = await callJson("get_hrv", { start_date: YESTERDAY, end_date: "2026-12-09" });
    expect(hrv["range"]).toEqual({ start: YESTERDAY, end: "2026-12-09" });
    expect(hrv["missing_dates"]).toEqual([TODAY]);
    expect(hrv["days"]).toMatchObject([
      { date: YESTERDAY, last_night_avg_ms: 60, rolling_7_night_mean_ms: null },
      { date: TODAY, last_night_avg_ms: null, rolling_7_night_mean_ms: null },
    ]);
    expect(await callJson("get_hrv", { start_date: "2026-12-08", end_date: "2026-12-09" })).toMatchObject({ days: [] });
  });

  it("wraps the activity list with the upload time", async () => {
    freezeMadridEvening();
    stubDailyData(syncedToday);
    const list = await callJson("list_activities", { start_date: YESTERDAY, end_date: TODAY });
    expect(list).toEqual({ range: { start: YESTERDAY, end: TODAY }, watch_data_through: uploadedAt, activities: [] });
  });
});

describe("get_activity on a recent activity", () => {
  it("picks up a type changed in Garmin Connect a minute after the first call", async () => {
    freezeMadridEvening();
    let typeKey = "other";
    stubGarmin((url) => {
      const activityType = { typeKey };
      if (url.pathname.startsWith("/activity-service")) {
        return Response.json({
          activityId: 9,
          activityTypeDTO: activityType,
          summaryDTO: { startTimeGMT: `${TODAY}T17:00:00.0` },
        });
      }
      return Response.json([{ activityId: 9, startTimeGMT: `${TODAY} 17:00:00`, activityType }]);
    });
    const client = await connect();
    const typeOf = async (): Promise<unknown> => {
      const result = await client.callTool({ name: "get_activity", arguments: { id: 9 } });
      const [content] = result.content as { text: string }[];
      return (JSON.parse(content?.text ?? "{}") as { type?: unknown }).type;
    };
    expect(await typeOf()).toBe("other");
    typeKey = "paddelball";
    vi.setSystemTime(Date.now() + 61_000);
    expect(await typeOf()).toBe("paddelball");
  });
});

describe("analytics tools on a new account", () => {
  it("report how much history there is and withhold verdicts until baselines exist", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/usersummary-service")) {
        return Response.json({
          data: [YESTERDAY, TODAY].map((calendarDate) => ({ calendarDate, includesWellnessData: true, heartRate: { restingValue: 50 } })),
        });
      }
      if (url.pathname.startsWith("/hrv-service")) return new Response(null, { status: 204 });
      return Response.json([]);
    });
    const load = await callJson("get_training_load", {});
    expect(load).toMatchObject({ as_of: TODAY, history_start: YESTERDAY, history_days: 1, fitness_ctl: 0 });
    const readiness = await callJson("get_readiness", { date: TODAY });
    expect(readiness).toMatchObject({ as_of: TODAY, verdict: "insufficient_data", flags: [] });
  });
});

describe("detail levels", () => {
  function stubFullDays(): void {
    stubGarmin((url) => {
      if (url.pathname.startsWith("/sleep-service")) return Response.json([sleepNight(YESTERDAY), sleepNight(TODAY)]);
      if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [dailySummary(YESTERDAY), dailySummary(TODAY)] });
      if (url.pathname.startsWith("/hrv-service")) return Response.json({ hrvSummaries: [] });
      return Response.json([]);
    });
  }

  function firstDay(answer: Record<string, unknown>): Record<string, unknown> {
    return (answer["days"] as Record<string, unknown>[])[0] ?? {};
  }

  it("give the main sleep fields per night by default, with the same names and values as detail full", async () => {
    freezeMadridEvening();
    stubFullDays();
    const range = { start_date: YESTERDAY, end_date: TODAY };
    const full = firstDay(await callJson("get_sleep", { ...range, detail: "full" }));
    const summary = firstDay(await callJson("get_sleep", range));
    expect(full).toEqual(sleepView(sleepNight(YESTERDAY)));
    expect(Object.keys(summary)).toEqual([
      "date",
      "total_s",
      "total",
      "deep_s",
      "light_s",
      "rem_s",
      "awake_s",
      "score",
      "score_quality",
      "sleep_start",
      "sleep_end",
      "sleep_need_min",
    ]);
    expect(full).toMatchObject(summary);
  });

  it("give the main daily summary fields per day by default, with the same names and values as detail full", async () => {
    freezeMadridEvening();
    stubFullDays();
    const range = { start_date: YESTERDAY, end_date: TODAY };
    const full = firstDay(await callJson("get_daily_summary", { ...range, detail: "full" }));
    const summary = firstDay(await callJson("get_daily_summary", range));
    expect(full).toEqual(dailySummaryView(dailySummary(YESTERDAY)));
    expect(Object.keys(summary)).toEqual([
      "date",
      "resting_hr",
      "stress_avg",
      "body_battery_min",
      "body_battery_max",
      "body_battery_latest",
      "steps",
      "intensity_minutes_moderate",
      "intensity_minutes_vigorous",
      "calories_active",
      "calories_total",
    ]);
    expect(full).toMatchObject(summary);
  });

  it("leave the method and the daily load list out of the analysis summaries", async () => {
    freezeMadridEvening();
    stubFullDays();
    const { last_14_days, method: loadMethod, ...load } = await callJson("get_training_load", { detail: "full" });
    expect(last_14_days).toHaveLength(1);
    expect(loadMethod).toEqual(expect.any(String));
    expect(await callJson("get_training_load", {})).toEqual(load);
    const { method: readinessMethod, ...readiness } = await callJson("get_readiness", { detail: "full" });
    expect(readinessMethod).toEqual(expect.any(String));
    expect(await callJson("get_readiness", {})).toEqual(readiness);
  });
});

describe("race goals", () => {
  async function text(client: Client, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { text: string }[];
    return result.isError ? { error: content?.text } : (JSON.parse(content?.text ?? "null") as unknown);
  }

  it("saves a goal, lists it with a countdown and deletes it", async () => {
    freezeMadridEvening();
    const client = await connect();
    const saved = await text(client, "set_race_goal", {
      name: "Spring half",
      date: "2027-03-21",
      distance_km: 21.0975,
      target_time: "1:45:00",
    });
    expect(saved).toMatchObject({ id: 1, name: "Spring half", date: "2027-03-21", distance_km: 21.098, target_time: "1:45:00" });
    expect(await text(client, "list_race_goals")).toEqual({
      upcoming: [
        {
          id: 1,
          name: "Spring half",
          date: "2027-03-21",
          distance_km: 21.098,
          target_time: "1:45:00",
          target_pace: "4:59/km",
          days_to_go: 104,
        },
      ],
      past: [],
    });
    expect(await text(client, "delete_race_goal", { id: 1 })).toEqual({ deleted: 1 });
    expect(await text(client, "list_race_goals")).toEqual({ upcoming: [], past: [] });
  });

  it("accepts a goal without a target time and rejects a malformed one", async () => {
    freezeMadridEvening();
    const client = await connect();
    expect(await text(client, "set_race_goal", { date: "2027-01-10", distance_km: 10 })).toMatchObject({
      name: null,
      target_time: null,
      target_pace: null,
    });
    expect(await text(client, "set_race_goal", { date: "2027-01-10", distance_km: 10, target_time: "fast" })).toMatchObject({
      error: expect.stringMatching(/h:mm:ss/) as unknown,
    });
  });

  it("refuses a target time that reads as minutes when hours were meant", async () => {
    freezeMadridEvening();
    const client = await connect();
    expect(await text(client, "set_race_goal", { date: "2027-03-21", distance_km: 21.0975, target_time: "1:45" })).toMatchObject({
      error: expect.stringMatching(/1:45:00/) as unknown,
    });
    expect(await text(client, "list_race_goals")).toEqual({ upcoming: [], past: [] });
  });

  it("says when a goal to delete does not exist", async () => {
    const client = await connect();
    expect(await text(client, "delete_race_goal", { id: 42 })).toMatchObject({
      error: expect.stringMatching(/no race goal 42.*list_race_goals/i) as unknown,
    });
  });
});

describe("analysis dates", () => {
  it("refuses a day after today", async () => {
    freezeMadridEvening();
    stubGarmin(() => Response.json([]));
    expect(await callError("get_training_load", { date: "2026-12-08" })).toMatch(/after today.*leave it out to use today/);
  });
});

describe("get_running_performance with activity files to download", () => {
  function stubRuns(count: number): { downloads: () => number } {
    let downloads = 0;
    const runs = Array.from({ length: count }, (_, index) => ({
      activityId: 1000 + index,
      startTimeGMT: `${TODAY} 0${String(index % 10)}:00:00`,
      activityType: { typeKey: "running" },
      fastestSplit_1000: 300 + index,
    }));
    stubGarmin((url) => {
      if (url.pathname.startsWith("/download-service")) {
        downloads++;
        return new Response("not an archive");
      }
      if (url.pathname.startsWith("/activitylist-service")) return Response.json(runs);
      if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
      return Response.json([]);
    });
    return { downloads: () => downloads };
  }

  it("still answers when a run file cannot be read, and says so", async () => {
    freezeMadridEvening();
    stubRuns(1);
    const result = await callJson("get_running_performance", {});
    expect(result["runs_considered"]).toBe(1);
    expect(result["best_efforts"]).toEqual([]);
    expect(result["notes"]).toContain("1 run file could not be read, so it is missing from best efforts and efficiency_trend.");
  });

  it("downloads a run file it cannot read only once, and keeps saying so", async () => {
    freezeMadridEvening();
    const garmin = stubRuns(1);
    const client = await connect();
    await callJsonOn(client, "get_running_performance", {});
    const again = await callJsonOn(client, "get_running_performance", {});
    expect(garmin.downloads()).toBe(1);
    expect(again["notes"]).toContain("1 run file could not be read, so it is missing from best efforts and efficiency_trend.");
    const laps = await client.callTool({ name: "get_activity_laps", arguments: { id: 1000 } });
    expect(laps.isError).toBe(true);
    const [lapsError] = laps.content as { text: string }[];
    expect(lapsError?.text).toMatch(/file for activity 1000 cannot be read.*will not download it again/);
    expect(garmin.downloads()).toBe(1);
  });

  it("keeps its 12 downloads per call for run files it has not tried yet", async () => {
    freezeMadridEvening();
    const garmin = stubRuns(15);
    const client = await connect();
    await callJsonOn(client, "get_running_performance", {});
    const again = await callJsonOn(client, "get_running_performance", {});
    expect(garmin.downloads()).toBe(15);
    expect(again["notes"]).toEqual(
      expect.arrayContaining(["15 run files could not be read, so they are missing from best efforts and efficiency_trend."]),
    );
  });

  it("downloads at most 12 run files per call and reports the rest as pending", async () => {
    freezeMadridEvening();
    const garmin = stubRuns(15);
    const result = await callJson("get_running_performance", {});
    expect(garmin.downloads()).toBe(12);
    expect(result["notes"]).toContain(
      "3 runs are not analysed yet; the nightly sync parses them, or ask again to continue.",
    );
  });
});

describe("chart tools", () => {
  it("link each chart tool to the chart view, which the server serves as an MCP App", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const charts = tools.filter((tool) => tool.name.startsWith("show_"));
    expect(charts.map((tool) => [tool.name, tool._meta?.["ui"]])).toEqual([
      ["show_hrv_chart", { resourceUri: CHARTS_URI }],
      ["show_training_load_chart", { resourceUri: CHARTS_URI }],
      ["show_hr_zones_chart", { resourceUri: CHARTS_URI }],
    ]);
    const { contents } = await client.readResource({ uri: CHARTS_URI });
    expect(contents).toEqual([{ uri: CHARTS_URI, mimeType: "text/html;profile=mcp-app", text: CHART_HTML }]);
  });

  it("return the plotted numbers to the view and, as text, to the model", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/activitylist-service")) {
        return Response.json([
          { activityId: 1, startTimeGMT: `${YESTERDAY} 07:00:00`, activityType: { typeKey: "running" }, hrTimeInZone_2: 1800 },
        ]);
      }
      return Response.json([]);
    });
    const result = await (await connect()).callTool({
      name: "show_hr_zones_chart",
      arguments: { start_date: YESTERDAY, end_date: TODAY },
    });
    const expected = {
      chart: "hr_zones",
      start_date: YESTERDAY,
      end_date: TODAY,
      weeks: [
        { week_start: "2026-11-30", days_in_range: 1, zone_minutes: [0, 30, 0, 0, 0] },
        { week_start: "2026-12-07", days_in_range: 1, zone_minutes: [0, 0, 0, 0, 0] },
      ],
    };
    expect(result.structuredContent).toEqual(expected);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
  });

  it("compute the first nights' 7-night mean from the nights before the range", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/hrv-service")) {
        return Response.json({
          hrvSummaries: [
            { calendarDate: "2026-11-30", lastNightAvg: 40 },
            { calendarDate: "2026-12-03", lastNightAvg: 50 },
            { calendarDate: YESTERDAY, lastNightAvg: 60 },
          ],
        });
      }
      return Response.json({ data: [] });
    });
    const result = await (await connect()).callTool({
      name: "show_hrv_chart",
      arguments: { start_date: YESTERDAY, end_date: TODAY },
    });
    expect(result.structuredContent).toMatchObject({
      nights: [
        { date: YESTERDAY, last_night_avg_ms: 60, rolling_7_night_mean_ms: 49.3 },
        { date: TODAY, last_night_avg_ms: null, rolling_7_night_mean_ms: null },
      ],
    });
  });

  it("plot load only inside the range, with fitness built up from the first day of history", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/usersummary-service")) {
        return Response.json({ data: [{ calendarDate: "2026-12-01", includesWellnessData: true }] });
      }
      if (url.pathname.startsWith("/activitylist-service")) {
        return Response.json([
          { activityId: 1, startTimeGMT: "2026-12-01 07:00:00", activityType: { typeKey: "running" }, activityTrainingLoad: 100 },
        ]);
      }
      return Response.json([]);
    });
    const result = await (await connect()).callTool({
      name: "show_training_load_chart",
      arguments: { start_date: YESTERDAY, end_date: TODAY },
    });
    const chart = result.structuredContent as { history_start: string; days: { date: string; load: number; fitness_ctl: number }[] };
    expect(chart.history_start).toBe("2026-12-01");
    expect(chart.days.map((day) => day.date)).toEqual([YESTERDAY, TODAY]);
    expect(chart.days[0]?.fitness_ctl).toBeGreaterThan(0);
  });

  it("plot the fitness, fatigue and form that get_training_load reports for the same day", async () => {
    freezeMadridEvening();
    const datesBetween = (url: URL): string[] =>
      eachDate({ start: url.searchParams.get("startDate") ?? "", end: url.searchParams.get("endDate") ?? "" });
    stubGarmin((url) => {
      if (url.pathname.startsWith("/usersummary-service")) {
        return Response.json({ data: datesBetween(url).map((calendarDate) => ({ calendarDate, includesWellnessData: true })) });
      }
      if (url.pathname.startsWith("/activitylist-service")) {
        return Response.json(
          datesBetween(url).map((date) => ({
            activityId: Number(date.replaceAll("-", "")),
            startTimeGMT: `${date} 07:00:00`,
            activityType: { typeKey: "running" },
            activityTrainingLoad: date < "2026-08-01" ? 150 : 30,
          })),
        );
      }
      return Response.json([]);
    });
    const client = await connect();
    const chart = await client.callTool({
      name: "show_training_load_chart",
      arguments: { start_date: "2026-09-07", end_date: TODAY },
    });
    const { days } = chart.structuredContent as { days: Record<string, unknown>[] };
    expect(days).toHaveLength(92);
    for (const day of [days[0], days[45]]) {
      const { fitness_ctl, fatigue_atl, form_tsb } = await callJsonOn(client, "get_training_load", { date: day?.["date"] });
      expect(day).toMatchObject({ fitness_ctl, fatigue_atl, form_tsb });
    }
  });

  it("leave today out of the load figures until it has training load, count past rest days, and plot today as get_training_load reports it", async () => {
    freezeMadridEvening();
    const session = (date: string) => ({
      activityId: Number(date.replaceAll("-", "")),
      startTimeGMT: `${date} 07:00:00`,
      activityType: { typeKey: "running" },
      activityTrainingLoad: 100,
    });
    let trainedToday = false;
    stubGarmin((url) => {
      if (url.pathname.startsWith("/usersummary-service")) {
        return Response.json({ data: [{ calendarDate: "2026-12-01", includesWellnessData: true }] });
      }
      if (url.pathname.startsWith("/activitylist-service")) {
        const walk = { ...session(TODAY), activityId: 1, activityTrainingLoad: null };
        return Response.json([session("2026-12-01"), session(YESTERDAY), walk, ...(trainedToday ? [session(TODAY)] : [])]);
      }
      return Response.json([]);
    });
    const figures = ({ fitness_ctl, fatigue_atl, load_7d }: Record<string, unknown>) => ({ fitness_ctl, fatigue_atl, load_7d });

    const resting = await connect();
    const today = await callJsonOn(resting, "get_training_load", {});
    expect(figures(today)).toEqual(figures(await callJsonOn(resting, "get_training_load", { date: YESTERDAY })));
    expect(today).toMatchObject({ as_of: TODAY, history_days: 6 });
    expect((today["notes"] as string[]).join(" ")).toMatch(/has no training load yet/);

    const restDay = await callJsonOn(resting, "get_training_load", { date: "2026-12-03" });
    const dayBefore = await callJsonOn(resting, "get_training_load", { date: "2026-12-02" });
    expect(restDay).toMatchObject({ history_days: 3 });
    expect(restDay["fatigue_atl"]).toBeLessThan(dayBefore["fatigue_atl"] as number);
    expect((restDay["notes"] as string[]).join(" ")).not.toMatch(/has no training load yet/);
    const chart = await resting.callTool({ name: "show_training_load_chart", arguments: { start_date: YESTERDAY, end_date: TODAY } });
    const { days } = chart.structuredContent as { days: Record<string, unknown>[] };
    expect(days[1]).toEqual({
      date: TODAY,
      load: 0,
      fitness_ctl: today["fitness_ctl"],
      fatigue_atl: today["fatigue_atl"],
      form_tsb: today["form_tsb"],
    });

    trainedToday = true;
    const trained = await callJsonOn(await connect(), "get_training_load", {});
    expect(trained).toMatchObject({ history_days: 7, load_7d: 300 });
    expect((trained["notes"] as string[]).join(" ")).not.toMatch(/has no training load yet/);
  });

  it("plot the end date alone, as get_training_load reports it, when the watch has recorded no day", async () => {
    freezeMadridEvening();
    stubGarmin((url) => {
      if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
      if (url.pathname.startsWith("/activitylist-service")) {
        return Response.json([
          { activityId: 1, startTimeGMT: `${TODAY} 07:00:00`, activityType: { typeKey: "cycling" }, activityTrainingLoad: 80 },
        ]);
      }
      return Response.json([]);
    });
    const client = await connect();
    const chart = await client.callTool({ name: "show_training_load_chart", arguments: {} });
    const { fitness_ctl, fatigue_atl, form_tsb } = await callJsonOn(client, "get_training_load", {});
    expect(chart.structuredContent).toMatchObject({
      history_start: TODAY,
      days: [{ date: TODAY, load: 80, fitness_ctl, fatigue_atl, form_tsb }],
    });
  });

  it("refuse a range that ends after today", async () => {
    freezeMadridEvening();
    expect(await callError("show_training_load_chart", { start_date: YESTERDAY, end_date: "2026-12-08" })).toMatch(
      /end_date cannot be after today.*leave end_date out to end today/,
    );
  });

  it("apply the same 92-day limit as the data tools", async () => {
    freezeMadridEvening();
    expect(await callError("show_training_load_chart", { start_date: "2026-01-01", end_date: "2026-12-01" })).toContain(
      "at most 92 days",
    );
  });
});

describe("server instructions", () => {
  it("reach the client, name the time zone and mention only tools the server registers", async () => {
    const client = await connect();
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("YYYY-MM-DD in Europe/Madrid");
    const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
    const mentioned = instructions.match(/\b[a-z0-9]+(?:_(?:[a-z0-9]+|\*))+/g) ?? [];
    expect(mentioned.length).toBeGreaterThan(5);
    for (const name of mentioned) {
      const pattern = new RegExp(`^${name.replaceAll("*", "[a-z0-9_]+")}$`);
      expect([...names].some((registered) => pattern.test(registered)), name).toBe(true);
    }
  });
});
