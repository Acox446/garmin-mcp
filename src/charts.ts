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

const CHART_RANGE = "Defaults to the last 7 days; at most 92, ending today at the latest.";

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
      description:
        `Call when the user wants to see their HRV trend. Shows an interactive chart of nightly HRV, its 7-night mean and Garmin's balanced range, and returns the plotted numbers. ${CHART_RANGE} For the numbers alone, use get_hrv.`,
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
      description:
        `Call when the user wants to see how fitness, fatigue and form developed. Shows an interactive chart of daily Garmin training load with fitness (CTL), fatigue (ATL) and form (TSB), and returns the plotted numbers; fitness builds up from history_start, the first day with data in the 180 days before end_date. ${CHART_RANGE} For one day's status, use get_training_load.`,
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
      description:
        `Call when the user wants to see how their training time splits across heart-rate zones. Shows an interactive chart of minutes in each heart-rate zone (1-5) per Monday-start week across all activities, and returns the plotted numbers; days_in_range says how much of a week at either end the range covers. ${CHART_RANGE}`,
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
