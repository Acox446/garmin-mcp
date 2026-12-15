import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { compareActivities, similarActivities } from "./activity-comparison.js";
import type { GarminData } from "./data.js";
import { TIME_ZONE } from "./dates.js";
import { previousPeriod, periodComparison, readPeriod } from "./periods.js";
import { dateRange, detailLevel, isoDate, json, READ_ONLY, toRange } from "./tools.js";
import { trend, trendMetric } from "./trend.js";

const TREND_DEFAULT_DAYS = 28;

export function registerCompareTools(server: McpServer, data: GarminData): void {
  server.registerTool(
    "compare_periods",
    {
      title: "Compare periods",
      description:
        "Call to judge whether a stretch of days was better or worse than the one before (this week vs last week, a training block vs the previous one). Returns training totals (sessions, hours, load, runs, running km, low/moderate/high intensity minutes), daily averages (sleep hours and score, resting HR, HRV, stress, steps, Body Battery max) and per-sport sessions, hours and load, each with current and previous values, change and change_pct. Defaults to the last 7 days against the 7 days before.",
      inputSchema: dateRange.extend({
        previous_start_date: isoDate
          .optional()
          .describe(
            "First day of the period to compare with, YYYY-MM-DD; it has as many days as the current one and must not overlap it; defaults to the days just before start_date",
          ),
      }),
      annotations: READ_ONLY,
    },
    async ({ previous_start_date, ...args }) => {
      const current = toRange(args);
      const previous = previousPeriod(current, previous_start_date);
      const [now, before] = await Promise.all([readPeriod(data, current), readPeriod(data, previous)]);
      return json(periodComparison(current, previous, now, before));
    },
  );

  server.registerTool(
    "get_trend",
    {
      title: "Get trend",
      description:
        'Call to see whether one metric is rising, falling or flat (is my resting HR trending down? am I running more?). Returns its mean, min and max with dates, latest value, slope per week (least squares; null under 5 values), total for training_load and running_km, and the mean of the same-length period before with change and change_pct. training_load and running_km count every day, 0 on rest days; other metrics only days with a value. detail "full" adds every daily value. Defaults to the last 28 days.',
      inputSchema: z.object({
        metric: trendMetric.describe(
          "resting_hr (bpm), hrv (nightly average, ms), sleep_hours, sleep_score, stress (daily average), steps, body_battery_max, vo2max (running/generic), training_load (daily sum of Garmin training load), running_km (daily running distance)",
        ),
        start_date: isoDate
          .optional()
          .describe(`First day, inclusive, YYYY-MM-DD in ${TIME_ZONE}; defaults to ${String(TREND_DEFAULT_DAYS - 1)} days before end_date`),
        end_date: dateRange.shape.end_date,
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
        "Call to compare 2 to 5 given activities side by side (Sunday's long run against the one two weeks ago). Returns, in the order given, each activity's list_activities fields plus, for running, walking and hiking, efficiency factor, decoupling %, heart-rate drift and pace variability % from its FIT file; then differences_from_first: each later activity minus the first for every number both have, with avg_pace_slower_s_per_km negative when faster.",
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
        "Call to set one activity against comparable ones (was that my fastest 10k-ish run?). Similar means the same type and a distance within ±20%, or a duration within ±20% when the activity covers under 500 m. Returns the reference activity, the criteria used, matches_total, up to 20 matches newest first with id, date, duration, distance, pace, average HR and training load (plus efficiency factor when the file is already analysed), and for paced sports pace_rank (1 = fastest) among the reference and all matches. Defaults to the last 180 days.",
      inputSchema: z.object({
        id: z.number().int().positive().describe("Garmin activity ID from list_activities"),
        days: z.number().int().min(14).max(365).default(180).describe("How many days back from today to search, 14 to 365; defaults to 180"),
      }),
      annotations: READ_ONLY,
    },
    async ({ id, days }) => json(await similarActivities(data, id, days)),
  );
}
