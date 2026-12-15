import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { compareActivities, similarActivities } from "./activity-comparison.js";
import type { GarminData } from "./data.js";
import { TIME_ZONE } from "./dates.js";
import { historyStart } from "./insights.js";
import { dataStart, previousPeriod, periodComparison, readPeriods } from "./periods.js";
import { detailLevel, isoDate, json, pastRange, READ_ONLY, toRange } from "./tools.js";
import { trend, trendMetric } from "./trend.js";

const TREND_DEFAULT_DAYS = 28;

export function registerCompareTools(server: McpServer, data: GarminData): void {
  server.registerTool(
    "compare_periods",
    {
      title: "Compare periods",
      description:
        "Call when the user asks whether a stretch of days was better or worse than the one before (this week against last). Returns training totals (sessions, hours, load, runs, running km, low/moderate/high intensity minutes) and daily averages (sleep hours and score, resting HR, HRV, stress, steps, Body Battery max) as current, previous, change and change_pct; per-sport sessions, hours and load; notes. Defaults to the last 7 days against the 7 before; at most 92, not past today. For this week so far against those days last week, pass start_date (this Monday) and previous_start_date (last Monday).",
      inputSchema: pastRange.extend({
        previous_start_date: isoDate
          .optional()
          .describe(
            "First day of the period to compare with, YYYY-MM-DD; it has as many days as the current one and must end before start_date; defaults to the days just before start_date",
          ),
      }),
      annotations: READ_ONLY,
    },
    async ({ previous_start_date, ...args }) => {
      const current = toRange(args);
      const previous = previousPeriod(current, previous_start_date);
      const wellnessStart = await historyStart(data, current.end);
      const [now, before] = await readPeriods(data, current, previous);
      const start = dataStart(data, wellnessStart, current.end);
      return json(periodComparison({ current, previous, historyStart: start }, now, before));
    },
  );

  server.registerTool(
    "get_trend",
    {
      title: "Get trend",
      description:
        'Call when the user asks whether one metric is rising, falling or flat (is my resting HR coming down? am I running more?). Returns its mean, min and max with dates, latest value, slope_per_week (null under 5 values), total for training_load and running_km, the mean of the period before with change and change_pct, and notes. training_load and running_km count rest days as 0 and leave out days before the data starts; other metrics use only days with a value. detail "full" adds every daily value. Defaults to the last 28 days; at most 92, not past today.',
      inputSchema: z.object({
        metric: trendMetric.describe(
          "resting_hr (bpm), hrv (nightly average, ms), sleep_hours, sleep_score, stress (daily average), steps, body_battery_max, vo2max (running/generic), training_load (daily sum of Garmin training load), running_km (daily running distance)",
        ),
        start_date: isoDate
          .optional()
          .describe(`First day, inclusive, YYYY-MM-DD in ${TIME_ZONE}; defaults to ${String(TREND_DEFAULT_DAYS - 1)} days before end_date`),
        end_date: pastRange.shape.end_date,
        detail: detailLevel,
      }),
      annotations: READ_ONLY,
    },
    async ({ metric, detail, ...args }) => {
      return json(await trend(data, metric, toRange(args, TREND_DEFAULT_DAYS), detail));
    },
  );

  server.registerTool(
    "compare_activities",
    {
      title: "Compare activities",
      description:
        "Call when the user wants 2 to 5 given workouts side by side (Sunday's long run against the one two weeks ago). Returns each activity's list_activities fields in the order given, plus efficiency factor, decoupling %, heart-rate drift and pace variability % for running, walking and hiking, with a note saying why any is missing; then differences_from_first, each later activity minus the first for every number both have, where a negative avg_pace_slower_s_per_km is faster. To find comparable runs first, use find_similar_activities.",
      inputSchema: z.object({
        ids: z
          .array(z.number().int().positive())
          .min(2)
          .max(5)
          .refine((ids) => new Set(ids).size === ids.length, "ids must not repeat an activity; list each activity once")
          .describe("2 to 5 Garmin activity IDs from list_activities; differences are against the first"),
      }),
      annotations: READ_ONLY,
    },
    async ({ ids }) => json(await compareActivities(data, ids)),
  );

  server.registerTool(
    "find_similar_activities",
    {
      title: "Find similar activities",
      description:
        "Call when the user asks how one workout compares with others like it (was that my fastest 10k-ish run?). Similar means the same type and a distance within 20%, or, under 500 m, a duration within 20%. Returns the reference activity, the criteria, matches_total, up to 20 matches newest first (date, duration, distance, pace, average HR, training load, and efficiency factor once analysed) and, for running, walking and hiking, pace_rank (1 = fastest) among the reference and all matches. Searches the last 180 days by default (days: 14 to 365).",
      inputSchema: z.object({
        id: z.number().int().positive().describe("Garmin activity ID from list_activities"),
        days: z.number().int().min(14).max(365).default(180).describe("How many days back from today to search, 14 to 365; defaults to 180"),
      }),
      annotations: READ_ONLY,
    },
    async ({ id, days }) => json(await similarActivities(data, id, days)),
  );
}
