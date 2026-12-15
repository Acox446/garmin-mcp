import type { McpServer } from "@modelcontextprotocol/server";
import { registerChartTools } from "./charts.js";
import { registerCompareTools } from "./compare.js";
import type { GarminData } from "./data.js";
import type { GoalStore } from "./goals.js";
import { registerOverviewTools } from "./overview.js";
import { registerStatusTools } from "./status.js";
import { registerTools } from "./tools.js";

type ToolDependencies = { data: GarminData; goals: GoalStore; chartsHtml: string };

export function registerAllTools(server: McpServer, { data, goals, chartsHtml }: ToolDependencies): void {
  registerOverviewTools(server, data, goals);
  registerTools(server, data, goals);
  registerCompareTools(server, data);
  registerChartTools(server, data, chartsHtml);
  registerStatusTools(server, data);
}
