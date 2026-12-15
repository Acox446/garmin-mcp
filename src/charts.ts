import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { ChartData, HrvChart, HrZonesChart } from "./chart-types.js";
import type { GarminData } from "./data.js";
import { eachDate, localDateOfGarminGmt, localToday, mondayOf, TIME_ZONE, type DateRange } from "./dates.js";
import type { HrvSummary, SummarizedActivity } from "./garmin/schemas.js";
import { dailyLoadReport } from "./insights.js";
import { dateRange, READ_ONLY, toRange } from "./tools.js";
import { round } from "./units.js";
import { hrvDays, hrvFetchRange, totalZoneSeconds } from "./views.js";

export const CHARTS_URI = "ui://garmin/charts.html";

export function hrvChart(nights: HrvSummary[], range: DateRange): HrvChart {
  return {
    chart: "hrv",
    start_date: range.start,
    end_date: range.end,
    nights: hrvDays(nights, range).map((night) => ({
      date: night.date,
      last_night_avg_ms: night.last_night_avg_ms,
      rolling_7_night_mean_ms: night.rolling_7_night_mean_ms,
      balanced_from_ms: night.garmin_baseline?.balanced_from_ms ?? null,
      balanced_to_ms: night.garmin_baseline?.balanced_to_ms ?? null,
    })),
  };
}

export function hrZonesChart(activities: SummarizedActivity[], range: DateRange): HrZonesChart {
  const daysPerWeek = new Map<string, number>();
  for (const date of eachDate(range)) {
    const week = mondayOf(date);
    daysPerWeek.set(week, (daysPerWeek.get(week) ?? 0) + 1);
  }
  const activitiesPerWeek = new Map<string, SummarizedActivity[]>();
  for (const activity of activities) {
    const week = mondayOf(localDateOfGarminGmt(activity.startTimeGMT));
    activitiesPerWeek.set(week, [...(activitiesPerWeek.get(week) ?? []), activity]);
  }
  return {
    chart: "hr_zones",
    start_date: range.start,
    end_date: range.end,
    weeks: [...daysPerWeek].map(([weekStart, days]) => ({
      week_start: weekStart,
      days_in_range: days,
      zone_minutes: totalZoneSeconds(activitiesPerWeek.get(weekStart) ?? []).map((seconds) => round(seconds / 60)),
    })),
  };
}

function chartResult(chart: ChartData): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(chart) }], structuredContent: chart };
}

const SHOWS = "Shows an interactive chart in Claude and returns the plotted numbers.";

const pastRange = dateRange.refine(
  ({ end_date }) => end_date === undefined || end_date <= localToday(),
  `end_date cannot be after today (${TIME_ZONE}); charts show only days that have happened, so leave end_date out to end today`,
);

export function registerChartTools(server: McpServer, data: GarminData, html: string): void {
  registerAppResource(
    server,
    "Garmin charts",
    CHARTS_URI,
    { description: "Chart view for the show_*_chart tools" },
    () => ({ contents: [{ uri: CHARTS_URI, mimeType: RESOURCE_MIME_TYPE, text: html }] }),
  );
  const ui = { ui: { resourceUri: CHARTS_URI } };

  registerAppTool(
    server,
    "show_hrv_chart",
    {
      title: "Show HRV chart",
      description: `${SHOWS} Nightly average HRV (ms), its rolling 7-night mean and Garmin's balanced baseline range, per night between two dates (${TIME_ZONE}); defaults to the last 7 days. Use when the user wants to see their HRV trend; use get_hrv for the numbers alone.`,
      inputSchema: pastRange,
      annotations: READ_ONLY,
      _meta: ui,
    },
    async (args) => {
      const range = toRange(args);
      const nights = await data.daily("hrv", hrvFetchRange(range));
      return chartResult(hrvChart(nights, range));
    },
  );

  registerAppTool(
    server,
    "show_training_load_chart",
    {
      title: "Show training load chart",
      description: `${SHOWS} Daily Garmin training load with fitness (CTL) and fatigue (ATL) lines, and form (TSB) below, per day between two dates (${TIME_ZONE}), by default the last 7 days; computed with get_training_load's method from history_start, the first day with data in the 180 days before end_date. Use when the user wants to see their load trend; use get_training_load for today's status.`,
      inputSchema: pastRange,
      annotations: READ_ONLY,
      _meta: ui,
    },
    async (args) => {
      const range = toRange(args);
      const { history_start, days } = await dailyLoadReport(data, range);
      return chartResult({ chart: "training_load", start_date: range.start, end_date: range.end, history_start, days });
    },
  );

  registerAppTool(
    server,
    "show_hr_zones_chart",
    {
      title: "Show heart-rate zones chart",
      description: `${SHOWS} Minutes in each heart-rate zone (1-5) per week (Monday start) across all activities between two dates (${TIME_ZONE}), by default the last 7 days; days_in_range says how much of a week at either end the range covers.`,
      inputSchema: pastRange,
      annotations: READ_ONLY,
      _meta: ui,
    },
    async (args) => {
      const range = toRange(args);
      return chartResult(hrZonesChart(await data.activities(range), range));
    },
  );
}
