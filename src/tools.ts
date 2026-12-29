import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GarminData } from "./data.js";
import { addDays, dayCount, eachDate, isIsoDate, localToday, mondayOf, TIME_ZONE, type DateRange } from "./dates.js";
import { parseDuration, raceGoalView, type GoalStore } from "./goals.js";
import {
  followedWorkoutReport,
  patternsReport,
  readinessReport,
  readinessSummary,
  runningReport,
  runningSummary,
  trainingLoadReport,
  trainingLoadSummary,
} from "./insights.js";
import { outcomesBetween, planOfActivity, type PlanStore } from "./plans.js";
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
    .describe(`Last day, inclusive, YYYY-MM-DD in ${TIME_ZONE}; defaults to today`),
});

export const pastRange = dateRange.extend({
  end_date: isoDate
    .refine(
      (date) => date <= localToday(),
      `end_date cannot be after today (${TIME_ZONE}); this tool covers only days that have happened, so leave end_date out to end today`,
    )
    .optional()
    .describe(`Last day, inclusive, YYYY-MM-DD in ${TIME_ZONE}, not after today; defaults to today`),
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
  "If the range reaches yesterday, watch_data_through says how far today's upload reaches (null: none yet).";
const MISSING_NOTE = "missing_dates lists days up to today with no record.";
const DEFAULT_RANGE = "Defaults to the last 7 days; at most 92.";

async function freshness(data: GarminData, range: DateRange): Promise<{ watch_data_through?: string | null }> {
  if (range.end < addDays(localToday(), -1)) return {};
  return { watch_data_through: await data.watchDataThrough() };
}

function missingDates(range: DateRange, present: Set<string>): string[] {
  const today = localToday();
  return eachDate(range).filter((date) => date <= today && !present.has(date));
}

export const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
export const LOCAL_DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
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
        "Call when the user names a race they are training for. Saves its date, distance and optional target time and name on this server only; nothing is written to Garmin. Returns the goal with its id, target pace and days to go.",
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
      description:
        "Call when the user asks which races they are training for, or to find a goal's id. Returns upcoming goals with days to go, then past ones, each with target time and pace.",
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
      description: "Call when the user drops a saved race goal. Deletes it by its id from list_race_goals.",
      inputSchema: z.object({ id: z.number().int().positive().describe("Race goal id from list_race_goals") }),
      annotations: LOCAL_DELETE,
    },
    ({ id }) => {
      if (!goals.remove(id)) throw new Error(`There is no race goal ${String(id)}. Use list_race_goals to see goal ids.`);
      return json({ deleted: id });
    },
  );
}

export function registerTools(server: McpServer, data: GarminData, goals: GoalStore, plans: PlanStore): void {
  registerGoalTools(server, goals);
  server.registerTool(
    "list_activities",
    {
      title: "List activities",
      description:
        `Call when the user asks which workouts they did on given days, or to find an activity's id. Returns per activity: id, date and start time, type, duration, distance, average pace (running, walking, hiking), average and max HR, calories, Garmin training load and aerobic/anaerobic training effect. ${FRESHNESS_NOTE} ${DEFAULT_RANGE} For totals against an earlier period, use compare_periods.`,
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
        "Call when the user asks about one workout in detail. Returns its list_activities fields plus time per HR zone; moving (foot and cycling) and elapsed time; strength sets and reps; training effect label, and the RPE (1-10) and feel entered in Garmin Connect; power; cycling speed (km/h); for running, walking and hiking grade-adjusted pace, running dynamics and Garmin's fastest 1k to marathon within it; elevation; Body Battery change; sweat loss; event type (race or not); set_personal_record (which record is not known); Garmin's splits; followed_workout: null without a Garmin compliance score, else for the structured workout followed on the watch its name, Garmin's compliance score (0-100) and per step the planned length, target and reps against each rep done, with result on_target, faster, slower, above or below, or a note saying why the steps are missing; plan: null, or the set_planned_workout entry this activity fulfils, with its planned steps against the laps in the same form. For laps, use get_activity_laps.",
      inputSchema: activityId,
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const { summary, detail } = await data.activity(id);
      return json({
        ...activityView(summary, detail),
        followed_workout: await followedWorkoutReport(data, detail),
        plan: await planOfActivity(data, plans, summary, localToday()),
      });
    },
  );

  server.registerTool(
    "get_activity_laps",
    {
      title: "Get activity laps and run analysis",
      description:
        "Call when the user asks about the laps or intervals of one workout, or how steady a run was. Returns laps (trigger, duration, distance, pace, average and max HR, cadence, power, step of the followed workout) and, for running, walking and hiking, analysis: efficiency factor (speed per heartbeat) overall and per half, aerobic decoupling % (under 5% steady, over 10% large; meaningful only for steady efforts of 20+ minutes), heart-rate drift, pace variability % (high means intervals or stops, so ignore decoupling) and best_efforts (fastest seconds per distance in meters, with no rest inside). analysis is null for other sports.",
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
      description:
        `Call when the user asks how they slept over given nights. Returns per night, keyed by wake-up date: total, deep, light, REM and awake time, score and rating, sleep start and end, Garmin's sleep need (minutes). detail "full" adds score feedback and factors, breathing rate, sleep stress, average HR, awakenings, naps and next night's need. ${MISSING_NOTE} ${FRESHNESS_NOTE} ${DEFAULT_RANGE} For last night alone, get_today is enough.`,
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
        `Call when the user asks about heart-rate variability over given nights. Returns per night: average HRV (ms), 5-minute high, Garmin's status, weekly average and feedback, Garmin's baseline for the weekly average (LOW below low_below_ms, BALANCED from balanced_from_ms to balanced_to_ms, else UNBALANCED; null for about 3 weeks) and rolling_7_night_mean_ms, the mean of the 7 nights ending that date on the log scale (null under 3 nights), computed like get_readiness's HRV mean_7d. ${MISSING_NOTE} ${FRESHNESS_NOTE} ${DEFAULT_RANGE} To see it as a chart, use show_hrv_chart.`,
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
        days: hrvDays(nights, range).filter((day) => day.date <= localToday()),
      });
    },
  );

  server.registerTool(
    "get_daily_summary",
    {
      title: "Get daily summary",
      description:
        `Call when the user asks about resting HR, stress, Body Battery or steps on given days. Returns per day: resting HR, average stress, Body Battery min/max/latest, steps, moderate and vigorous intensity minutes, active and total calories. detail "full" adds max stress, minutes per stress level, Body Battery charged and drained with their causes, breathing rate and goals. ${MISSING_NOTE} ${FRESHNESS_NOTE} ${DEFAULT_RANGE} For a trend, use get_trend.`,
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
      description:
        `Call when the user asks about their VO2 max estimates. Returns running/generic and cycling VO2 max for each day Garmin recorded one; it updates only after some activities, so most days have none. ${FRESHNESS_NOTE} ${DEFAULT_RANGE} For the direction over weeks, use get_trend.`,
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
      description:
        "Call when the user asks about their heart-rate zones. Returns the zones configured in Garmin per sport with min and max bpm, and the max, resting and lactate threshold HR behind them. get_athlete_context adds the measured resting HR.",
      annotations: READ_ONLY,
    },
    async () => json((await data.heartRateZones()).map(hrZonesView)),
  );

  server.registerTool(
    "get_training_load",
    {
      title: "Get training load",
      description:
        `Call when the user asks about fitness, fatigue, form or whether load is rising too fast. Returns for one day, from the Garmin training load of all activities: history_days, fitness (CTL), fatigue (ATL), form (TSB), 7-day ramp, acute:chronic ratio with a load-spike flag, monotony and strain, 7- and 28-day load and intensity split, and notes on numbers that need more history. detail "full" adds the last 14 days' load and a method string with the formulas. Defaults to today; today is counted once it has an activity with training load, and until then the figures run through yesterday. To show it over time, use show_training_load_chart.`,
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
        `Call when the user asks in depth whether they have recovered or are ready to train; get_today has the verdict alone. Returns a green/amber/red verdict (insufficient_data while baselines build) with each flag and its rule; HRV, resting HR, sleep, breathing and stress as 7-day mean against the 60 days before (below, within or above); sleep debt against Garmin's sleep need over 7 and 14 nights, and bedtime and wake-time regularity; an illness watch; form and load spike. Rule-based, not medical. detail "full" adds a method string. Defaults to today.`,
      inputSchema: analysisInput,
      annotations: READ_ONLY,
    },
    async ({ date, detail }) => {
      const report = await readinessReport(data, date ?? localToday());
      return json(detail === "full" ? report : readinessSummary(report));
    },
  );

  server.registerTool(
    "get_patterns",
    {
      title: "Get patterns",
      description:
        `Call when the user asks what affects their sleep or recovery, what a kind of session costs them, when to go to bed, how much training is usual for them, or what stands out lately. Returns, from up to 90 days: usual sleep times, tonight's bedtime for Garmin's sleep need and the weekend shift; the training load that keeps the week in the user's usual range; Body Battery cost per sport; hard-day spacing; the 28-day easy/moderate/hard split of running and the longest run; how nights after hard days and late finishes, and days after short nights, differ, each with a likely range and result null until there are enough days; unusual days. These are associations in one person's data, never causes. detail "full" adds a method string. Defaults to today.`,
      inputSchema: analysisInput,
      annotations: READ_ONLY,
    },
    async ({ date, detail }) => {
      const { method, ...report } = await patternsReport(data, date ?? localToday());
      return json(detail === "full" ? { ...report, method } : report);
    },
  );

  server.registerTool(
    "get_running_performance",
    {
      title: "Get running performance",
      description:
        `Call when the user asks about running fitness, race predictions, training paces or a race goal. Returns, from the last 90 days of runs: VDOT and which source predictions use (race, heart_rate or best_effort); predicted 5k to marathon times and paces; training paces; best efforts per distance; efficiency and decoupling of the 5 latest runs of 20+ minutes; per upcoming race goal the predicted time, gap_s (positive = slower than target) and VDOT needed; notes. Times can differ from the watch's own predictor. detail "full" lists every such run and adds a method string. Defaults to today.`,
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
        "Call when the user asks how a calendar week went. Returns for the 7 days from week_start: running km, run count, longest run, time per HR zone across all activities, average sleep, average resting HR, the week's HRV against the 4 weeks before, and planned_workouts (null if none): how many were done, moved to another day of the same Monday-to-Sunday week, skipped or still to do. Defaults to the current week, from Monday. To compare any two stretches of days, use compare_periods.",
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
      const [activities, sleep, dailySummaries, hrv, planOutcomes] = await Promise.all([
        data.activities(week),
        data.daily("sleep", week),
        data.daily("daily_summary", week),
        data.daily("hrv", { start: hrvBaselineRange(weekStart).start, end: week.end }),
        outcomesBetween(data, plans, week, localToday()),
      ]);
      return json(weeklyReport({ weekStart, activities, sleep, dailySummaries, hrv, planOutcomes }));
    },
  );
}
