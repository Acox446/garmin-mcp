import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GarminData } from "./data.js";
import { addDays, dayCount, eachDate, isIsoDate, localToday, mondayOf, TIME_ZONE, type DateRange } from "./dates.js";
import { parseDuration, raceGoalView, type GoalStore } from "./goals.js";
import {
  readinessReport,
  readinessSummary,
  runningReport,
  runningSummary,
  trainingLoadReport,
  trainingLoadSummary,
} from "./insights.js";
import { hrvBaselineRange, weekRange, weeklyReport } from "./reports.js";
import {
  activityListItem,
  activityView,
  dailySummaryBriefView,
  dailySummaryView,
  hrvDays,
  hrvFetchRange,
  hrZonesView,
  sleepBriefView,
  sleepView,
  vo2maxView,
} from "./views.js";

export const isoDate = z.string().refine(isIsoDate, "Expected a calendar date in YYYY-MM-DD format");

export const dateRange = z.object({
  start_date: isoDate
    .optional()
    .describe(`First day, inclusive, YYYY-MM-DD in ${TIME_ZONE}; defaults to 6 days before end_date`),
  end_date: isoDate
    .optional()
    .describe(`Last day, inclusive, YYYY-MM-DD in ${TIME_ZONE}; at most 92 days after start_date; defaults to today`),
});

export const detailLevel = z
  .enum(["summary", "full"])
  .default("summary")
  .describe('"summary" (default) for the main numbers, or "full" for every field the tool description lists');

const rangeWithDetail = dateRange.extend({ detail: detailLevel });

const analysisInput = z.object({
  date: isoDate
    .refine((date) => date <= localToday(), `date cannot be after today (${TIME_ZONE}); leave it out to use today`)
    .optional()
    .describe(`Day to evaluate, YYYY-MM-DD in ${TIME_ZONE}, not after today; defaults to today`),
  detail: detailLevel,
});

const activityId = z.object({ id: z.number().int().positive().describe("Garmin activity ID from list_activities") });

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

const MAX_RANGE_DAYS = 92;
const DEFAULT_RANGE_DAYS = 7;

export function toRange({ start_date, end_date }: z.infer<typeof dateRange>, defaultDays = DEFAULT_RANGE_DAYS): DateRange {
  const end = end_date ?? localToday();
  const range = { start: start_date ?? addDays(end, -(defaultDays - 1)), end };
  const endUsed = end_date === undefined ? `end_date ${end} (today, as end_date was not given)` : `end_date ${end}`;
  if (range.start > end) {
    throw new Error(
      `start_date ${range.start} is after ${endUsed}. Pass a start_date on or before ${end}, or an end_date on or after ${range.start}.`,
    );
  }
  const days = dayCount(range);
  if (days > MAX_RANGE_DAYS) {
    throw new Error(
      `The range from start_date ${range.start} to ${endUsed} covers ${String(days)} days; tools accept at most ${String(MAX_RANGE_DAYS)} days per call. Split it into shorter ranges, or use get_weekly_report for week totals.`,
    );
  }
  return range;
}

const FRESHNESS_NOTE =
  "When the range reaches yesterday or today, watch_data_through is the time up to which the watch has uploaded today's data, or null if it has not uploaded anything today; recent data after that time may simply not be synced yet.";
const MISSING_NOTE = "missing_dates lists requested dates up to today with no record.";
const DEFAULT_RANGE = "Defaults to the last 7 days.";

async function freshness(data: GarminData, range: DateRange): Promise<{ watch_data_through?: string | null }> {
  if (range.end < addDays(localToday(), -1)) return {};
  return { watch_data_through: await data.watchDataThrough() };
}

function missingDates(range: DateRange, present: Set<string>): string[] {
  const today = localToday();
  return eachDate(range).filter((date) => date <= today && !present.has(date));
}

const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const LOCAL_DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
const LOCAL_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const FASTEST_PLAUSIBLE_PACE_S_PER_KM = 150;

const raceGoalInput = z.object({
  name: z.string().trim().min(1).max(80).optional().describe("Optional label, e.g. the race name"),
  date: isoDate.describe("Race day, YYYY-MM-DD"),
  distance_km: z.number().positive().max(1000).describe("Race distance in km, e.g. 5, 10, 21.0975, 42.195"),
  target_time: z
    .string()
    .refine((value) => parseDuration(value) !== null, "target_time must look like h:mm:ss or mm:ss")
    .optional()
    .describe("Optional goal finish time, h:mm:ss or mm:ss"),
});

function registerGoalTools(server: McpServer, goals: GoalStore): void {
  server.registerTool(
    "set_race_goal",
    {
      title: "Set race goal",
      description:
        "Saves a race goal (date, distance, optional target time and name) on this server only; nothing is written to Garmin. Returns it with its id, target pace and days to go.",
      inputSchema: raceGoalInput,
      annotations: LOCAL_WRITE,
    },
    ({ name, date, distance_km, target_time }) => {
      const targetS = target_time === undefined ? null : parseDuration(target_time);
      if (targetS !== null && targetS / distance_km < FASTEST_PLAUSIBLE_PACE_S_PER_KM) {
        throw new Error(
          `target_time ${String(target_time)} for ${String(distance_km)} km would be faster than 2:30/km. Write hours as h:mm:ss, for example ${String(target_time)}:00.`,
        );
      }
      const goal = goals.add({ name: name ?? null, date, distanceM: distance_km * 1000, targetS });
      return json(raceGoalView(goal, localToday()));
    },
  );

  server.registerTool(
    "list_race_goals",
    {
      title: "List race goals",
      description: "Saved race goals, split into upcoming (with days to go) and past, each with target time and pace.",
      annotations: LOCAL_READ,
    },
    () => {
      const today = localToday();
      const views = goals.all().map((goal) => raceGoalView(goal, today));
      return json({ upcoming: views.filter((goal) => goal.days_to_go >= 0), past: views.filter((goal) => goal.days_to_go < 0) });
    },
  );

  server.registerTool(
    "delete_race_goal",
    {
      title: "Delete race goal",
      description: "Deletes one saved race goal by id (from list_race_goals).",
      inputSchema: z.object({ id: z.number().int().positive().describe("Race goal id from list_race_goals") }),
      annotations: LOCAL_DELETE,
    },
    ({ id }) => {
      if (!goals.remove(id)) throw new Error(`There is no race goal ${String(id)}. Use list_race_goals to see goal ids.`);
      return json({ deleted: id });
    },
  );
}

export function registerTools(server: McpServer, data: GarminData, goals: GoalStore): void {
  registerGoalTools(server, goals);
  server.registerTool(
    "list_activities",
    {
      title: "List activities",
      description:
        `Activities that started between two dates (${TIME_ZONE}): id, local date/time, type, duration, distance, average pace (running, walking and hiking only), average/max heart rate, calories, Garmin training load and aerobic/anaerobic training effect. ${DEFAULT_RANGE} ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const [activities, fresh] = await Promise.all([data.activities(range), freshness(data, range)]);
      return json({ range, ...fresh, activities: activities.map(activityListItem) });
    },
  );

  server.registerTool(
    "get_activity",
    {
      title: "Get activity",
      description:
        "One activity in detail: elapsed time, and moving time for foot and cycling sports; time per heart-rate zone; strength sets/reps; training load, training effect and its label, and the RPE (1-10) and feel entered in Garmin Connect; power when recorded; average speed in km/h for cycling; for running, walking and hiking also grade-adjusted pace, running dynamics and Garmin's fastest 1k/mile/5k/10k/half/marathon within the activity; elevation, Body Battery change, estimated sweat loss, event type (race or not), set_personal_record (true when the activity set at least one Garmin personal record; which one is not available), and Garmin's split summaries.",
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
      title: "Get activity laps and run analysis",
      description:
        "Parsed from the activity's original FIT file. laps: index, lap trigger (manual, distance, time, sessionEnd, ...), duration, distance, average pace, average/max heart rate and average cadence. analysis (running, walking and hiking; null otherwise), weighted by time over moving periods: efficiency factor (speed in m/min per heartbeat), the same for each half, aerobic decoupling % between halves (under 5% steady, 5-10% moderate drift, over 10% large; only meaningful for steady efforts of 20+ minutes), heart-rate drift and pace variability % (high values mean intervals or stops, so decoupling does not apply), and best_efforts: the fastest time in seconds for each distance in meters (1k to marathon) over a stretch with no rest, a rest being 30+ seconds in a row covering distance slower than 9:00/km.",
      inputSchema: activityId,
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const { laps, analysis } = await data.activityFile(id);
      return json({ id, laps, analysis });
    },
  );

  server.registerTool(
    "get_sleep",
    {
      title: "Get sleep",
      description: `Per night, keyed by wake-up date: total, deep, light, REM and awake time, sleep score and its rating, sleep start/end in ${TIME_ZONE}, and Garmin's sleep need for that night (minutes); detail "full" adds Garmin's feedback and rating of each score factor, breathing rate, sleep stress, average heart rate, awakenings, naps taken on that date, and the sleep need for the next night. ${DEFAULT_RANGE} ${MISSING_NOTE} ${FRESHNESS_NOTE}`,
      inputSchema: rangeWithDetail,
      annotations: READ_ONLY,
    },
    async ({ detail, ...args }) => {
      const range = toRange(args);
      const [nights, fresh] = await Promise.all([data.daily("sleep", range), freshness(data, range)]);
      return json({
        range,
        ...fresh,
        missing_dates: missingDates(range, new Set(nights.map((night) => night.calendarDate))),
        days: nights.map(detail === "full" ? sleepView : sleepBriefView),
      });
    },
  );

  server.registerTool(
    "get_hrv",
    {
      title: "Get HRV",
      description:
        `Nightly average HRV (ms) per night, Garmin's HRV status, weekly average and feedback, Garmin's personal baseline for the weekly average (below low_below_ms is LOW; from balanced_from_ms to balanced_to_ms is BALANCED; between low_below_ms and balanced_from_ms, or above balanced_to_ms, is UNBALANCED; null until Garmin has about 3 weeks of nights), plus a computed rolling mean over the 7 nights ending on each date. ${DEFAULT_RANGE} ${MISSING_NOTE} ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const [nights, fresh] = await Promise.all([data.daily("hrv", hrvFetchRange(range)), freshness(data, range)]);
      return json({
        range,
        ...fresh,
        missing_dates: missingDates(range, new Set(nights.map((night) => night.calendarDate))),
        days: hrvDays(nights, range),
      });
    },
  );

  server.registerTool(
    "get_daily_summary",
    {
      title: "Get daily summary",
      description: `Per day: resting heart rate; average stress; Body Battery (min, max, latest); steps; moderate and vigorous intensity minutes; active and total calories. detail "full" adds max stress and minutes in rest/low/medium/high/activity/uncategorized stress, Body Battery charged and drained and what each sleep, activity or stressful period charged or drained, breathing rate, and the step and weekly intensity-minute goals. ${DEFAULT_RANGE} ${MISSING_NOTE} ${FRESHNESS_NOTE}`,
      inputSchema: rangeWithDetail,
      annotations: READ_ONLY,
    },
    async ({ detail, ...args }) => {
      const range = toRange(args);
      const [days, fresh] = await Promise.all([data.daily("daily_summary", range), freshness(data, range)]);
      return json({
        range,
        ...fresh,
        missing_dates: missingDates(range, new Set(days.map((day) => day.calendarDate))),
        days: days.map(detail === "full" ? dailySummaryView : dailySummaryBriefView),
      });
    },
  );

  server.registerTool(
    "get_vo2max",
    {
      title: "Get VO2 max",
      description: `Daily VO2 max estimates (running/generic and cycling) for days where Garmin recorded one; Garmin updates it only after some activities, so most days have none. ${DEFAULT_RANGE} ${FRESHNESS_NOTE}`,
      inputSchema: dateRange,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      const [days, fresh] = await Promise.all([data.daily("vo2max", range), freshness(data, range)]);
      return json({ range, ...fresh, days: days.map(vo2maxView) });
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
    "get_training_load",
    {
      title: "Get training load",
      description:
        `Training load status on a day, computed from Garmin training load of all activities: fitness (CTL), fatigue (ATL), form (TSB), 7-day ramp, acute:chronic ratio with a load-spike flag, monotony and strain, 7- and 28-day load, and low/moderate/high intensity split. notes says which numbers are not yet meaningful because history is short. detail "full" adds the last 14 days of daily load and method, which states every formula.`,
      inputSchema: analysisInput,
      annotations: READ_ONLY,
    },
    async ({ date, detail }) => {
      const report = await trainingLoadReport(data, date ?? localToday());
      return json(detail === "full" ? report : trainingLoadSummary(report));
    },
  );

  server.registerTool(
    "get_readiness",
    {
      title: "Get readiness",
      description:
        `Morning readiness check for a day: a green/amber/red verdict (or insufficient_data while baselines build) with every flag and the rule behind it; personal baselines for HRV, resting HR, sleep hours, overnight breathing and stress (7-day mean vs the 60 days before, normal band ± 0.5 SD, status below/within/above); sleep debt against Garmin's sleep need over 7 and 14 nights and bedtime/wake-time regularity; an illness watch (resting HR up 2 days with HRV down or breathing up); and current form and load-spike status. Rule-based, not a medical assessment. detail "full" adds method, which states how baselines, flags and the verdict are computed.`,
      inputSchema: analysisInput,
      annotations: READ_ONLY,
    },
    async ({ date, detail }) => {
      const report = await readinessReport(data, date ?? localToday());
      return json(detail === "full" ? report : readinessSummary(report));
    },
  );

  server.registerTool(
    "get_running_performance",
    {
      title: "Get running performance",
      description:
        `Running fitness from the last 90 days. fitness gives a VDOT from up to three sources and which one predictions use: race (fastest run marked as a race in Garmin; used whenever there is one), otherwise the higher of heart_rate (from pace vs heart rate on steady runs; states the max and resting HR it assumes) and best_effort (fastest continuous stretch of 5 km or more in any run). Also predicted 5k/10k/half/marathon times with pace (plus Riegel when from a race, and what heart rate and the best effort each predict on their own), Daniels-style training paces, best efforts per distance (fastest stretch with no rest inside, found in the activity files, so interval sessions count only for reps run without a break; flagged when from a race), an efficiency/decoupling trend for the 5 most recent runs of 20+ minutes (efficiency_trend_runs counts them all), and for each upcoming race goal the predicted time, gap to target in seconds (positive = slower than target) and the VDOT the target needs. Garmin's own race predictor is not available in the API, so numbers can differ from the watch. detail "full" lists every run in efficiency_trend and adds method, which states every formula.`,
      inputSchema: analysisInput,
      annotations: READ_ONLY,
    },
    async ({ date, detail }) => {
      const report = await runningReport(data, goals, date ?? localToday());
      return json(detail === "full" ? report : runningSummary(report));
    },
  );

  server.registerTool(
    "get_weekly_report",
    {
      title: "Get weekly report",
      description:
        "Seven days starting at week_start: running km, run count, longest run (duration, average HR), time per HR zone across all activities, average sleep, average resting HR, and the week's average HRV compared with the previous 4 weeks.",
      inputSchema: z.object({
        week_start: isoDate
          .optional()
          .describe("First day of the week, YYYY-MM-DD (usually a Monday); defaults to the Monday of the current week"),
      }),
      annotations: READ_ONLY,
    },
    async ({ week_start }) => {
      const weekStart = week_start ?? mondayOf(localToday());
      const week = weekRange(weekStart);
      const [activities, sleep, dailySummaries, hrv] = await Promise.all([
        data.activities(week),
        data.daily("sleep", week),
        data.daily("daily_summary", week),
        data.daily("hrv", { start: hrvBaselineRange(weekStart).start, end: week.end }),
      ]);
      return json(weeklyReport({ weekStart, activities, sleep, dailySummaries, hrv }));
    },
  );
}
