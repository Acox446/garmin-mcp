import type { McpServer } from "@modelcontextprotocol/server";
import type { GarminData } from "./data.js";
import { previousPeriod, periodComparison, readPeriod } from "./periods.js";
import { dateRange, isoDate, json, READ_ONLY, toRange } from "./tools.js";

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
}
