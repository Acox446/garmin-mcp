import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { GarminData } from "./data.js";
import { addDays, eachDate, isIsoDate, todayInMadrid, type DateRange } from "./dates.js";
import { hrvBaselineRange, weekRange, weeklyReport } from "./reports.js";
import {
  activityListItem,
  activityView,
  dailySummaryView,
  hrvView,
  hrZonesView,
  sleepView,
  vo2maxView,
} from "./views.js";

const isoDate = z.string().refine(isIsoDate, "Expected a calendar date in YYYY-MM-DD format");

const dateRange = {
  start_date: isoDate.describe("First day, inclusive, YYYY-MM-DD in Europe/Madrid"),
  end_date: isoDate.describe("Last day, inclusive, YYYY-MM-DD in Europe/Madrid; at most 92 days after start_date"),
};

const activityId = { id: z.number().int().positive().describe("Garmin activity ID from list_activities") };

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

const MAX_RANGE_DAYS = 92;

function toRange({ start_date, end_date }: { start_date: string; end_date: string }): DateRange {
  if (start_date > end_date) throw new Error(`start_date ${start_date} is after end_date ${end_date}`);
  const range = { start: start_date, end: end_date };
  const days = eachDate(range).length;
  if (days > MAX_RANGE_DAYS) {
    throw new Error(
      `The range ${start_date}..${end_date} covers ${String(days)} days; tools accept at most ${String(MAX_RANGE_DAYS)} days per call. Split it into shorter ranges, or use get_weekly_report for week totals.`,
    );
  }
  return range;
}

const FRESHNESS_NOTE =
  "When the range reaches yesterday or today, watch_data_through says up to when the watch has uploaded data; a recent day missing before that time has no data, one after it may not be synced yet.";

async function freshness(data: GarminData, range: DateRange): Promise<{ watch_data_through?: string | null }> {
  if (range.end < addDays(todayInMadrid(), -1)) return {};
  return { watch_data_through: await data.watchDataThrough() };
}

function missingDates(range: DateRange, present: Set<string>): string[] {
  const today = todayInMadrid();
  return eachDate(range).filter((date) => date <= today && !present.has(date));
}

export function registerTools(server: McpServer, data: GarminData): void {
  server.registerTool(
    "list_activities",
    {
      title: "List activities",
      description:
        `Activities that started between two dates (Europe/Madrid): id, local date/time, type, duration, distance, average pace (running, walking and hiking only), average/max heart rate and calories. ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const activities = (await data.activities(range)).map(activityListItem);
      return json({ ...(await freshness(data, range)), activities });
    },
  );

  server.registerTool(
    "get_activity",
    {
      title: "Get activity",
      description:
        "Full summary of one activity, including time per heart-rate zone, strength sets/reps when present and Garmin's split summaries.",
      inputSchema: activityId,
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const { summary, detail } = await data.activity(id);
      return json(activityView(summary, detail));
    },
  );

  server.registerTool(
    "get_activity_laps",
    {
      title: "Get activity laps",
      description:
        "Per-lap splits parsed from the activity's original FIT file: index, lap trigger (manual, distance, time, sessionEnd, ...), duration, distance, average pace, average/max heart rate and average cadence.",
      inputSchema: activityId,
      annotations: READ_ONLY,
    },
    async ({ id }) => json({ id, laps: await data.laps(id) }),
  );

  server.registerTool(
    "get_sleep",
    {
      title: "Get sleep",
      description: `Per night, keyed by wake-up date: total, deep, light, REM and awake time, sleep score, and sleep start/end in Europe/Madrid. missing_dates lists requested nights with no record. ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const nights = await data.daily("sleep", range);
      return json({
        ...(await freshness(data, range)),
        missing_dates: missingDates(range, new Set(nights.map((night) => night.calendarDate))),
        days: nights.map(sleepView),
      });
    },
  );

  server.registerTool(
    "get_hrv",
    {
      title: "Get HRV",
      description:
        `Nightly average HRV (ms) per night, Garmin's HRV status and weekly average, plus a computed rolling mean over the 7 nights ending on each date. missing_dates lists requested nights with no record. ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const nights = await data.daily("hrv", { start: addDays(range.start, -6), end: range.end });
      const withLeadIn = eachDate({ start: addDays(range.start, -6), end: range.end });
      return json({
        ...(await freshness(data, range)),
        missing_dates: missingDates(range, new Set(nights.map((night) => night.calendarDate))),
        days: hrvView(nights, withLeadIn).slice(6),
      });
    },
  );

  server.registerTool(
    "get_daily_summary",
    {
      title: "Get daily summary",
      description: `Per day: resting heart rate, stress, Body Battery, steps and intensity minutes. missing_dates lists requested days with no record. ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const days = await data.daily("daily_summary", range);
      return json({
        ...(await freshness(data, range)),
        missing_dates: missingDates(range, new Set(days.map((day) => day.calendarDate))),
        days: days.map(dailySummaryView),
      });
    },
  );

  server.registerTool(
    "get_vo2max",
    {
      title: "Get VO2 max",
      description: `Daily VO2 max estimates (running/generic and cycling) for days where Garmin recorded one; Garmin updates it only after some activities, so most days have none. ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const days = (await data.daily("vo2max", range)).map(vo2maxView);
      return json({ ...(await freshness(data, range)), days });
    },
  );

  server.registerTool(
    "get_hr_zones",
    {
      title: "Get heart rate zones",
      description: "Configured heart rate zones per sport with min/max bpm, max HR, resting HR and lactate threshold HR.",
      annotations: READ_ONLY,
    },
    async () => json((await data.heartRateZones()).map(hrZonesView)),
  );

  server.registerTool(
    "get_weekly_report",
    {
      title: "Get weekly report",
      description:
        "Seven days starting at week_start: running km, run count, longest run (duration, average HR), time per HR zone across all activities, average sleep, average resting HR, and the week's average HRV compared with the previous 4 weeks.",
      inputSchema: { week_start: isoDate.describe("First day of the week, YYYY-MM-DD (usually a Monday)") },
      annotations: READ_ONLY,
    },
    async ({ week_start }) => {
      const week = weekRange(week_start);
      const [activities, sleep, dailySummaries, hrv] = await Promise.all([
        data.activities(week),
        data.daily("sleep", week),
        data.daily("daily_summary", week),
        data.daily("hrv", { start: hrvBaselineRange(week_start).start, end: week.end }),
      ]);
      return json(weeklyReport({ weekStart: week_start, activities, sleep, dailySummaries, hrv }));
    },
  );
}
