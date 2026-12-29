import type { McpServer } from "@modelcontextprotocol/server";
import { registerChartTools } from "./charts.js";
import { registerCompareTools } from "./compare.js";
import type { GarminData } from "./data.js";
import { TIME_ZONE } from "./dates.js";
import type { GoalStore } from "./goals.js";
import { registerOverviewTools } from "./overview.js";
import { registerPlanTools } from "./plan-tools.js";
import type { PlanStore } from "./plans.js";
import { registerRefreshTools } from "./refresh.js";
import { registerStatusTools } from "./status.js";
import { registerTools } from "./tools.js";

export const SERVER_INSTRUCTIONS = `These tools read the user's own Garmin watch data and never change anything in Garmin. Dates are YYYY-MM-DD in ${TIME_ZONE}. Start with get_today when the user asks how they are today or whether to train, and call get_athlete_context once per training conversation. Date ranges default to the last 7 days (get_trend: 28; list_planned_workouts: the next 7) and span at most 92 days; tools that take detail answer with a summary unless it is "full". Prefer compare_periods, get_trend, compare_activities and find_similar_activities to fetching raw ranges and doing the arithmetic yourself. Use the show_*_chart tools when the user wants to see a trend. Call server_status when data looks missing or stale or a tool fails, and refresh_data when a day more than a week old still shows what it did before an edit in Garmin Connect. Race goals and planned workouts are stored on this server only and never written to Garmin.`;

type ToolDependencies = { data: GarminData; goals: GoalStore; plans: PlanStore; chartsHtml: string };

export function registerAllTools(server: McpServer, { data, goals, plans, chartsHtml }: ToolDependencies): void {
  registerOverviewTools(server, data, goals, plans);
  registerTools(server, data, goals, plans);
  registerPlanTools(server, data, plans);
  registerCompareTools(server, data);
  registerChartTools(server, data, chartsHtml);
  registerStatusTools(server, data);
  registerRefreshTools(server, data);
}
