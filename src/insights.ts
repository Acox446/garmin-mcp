import { trainingLoad } from "./analytics/load.js";
import { READINESS_WINDOW_DAYS, readiness } from "./analytics/readiness.js";
import { isAnalysableRun, RUNNING_WINDOW_DAYS, runningPerformance } from "./analytics/running.js";
import type { GarminData } from "./data.js";
import type { RunAnalysis } from "./fit.js";
import type { GoalStore } from "./goals.js";
import { addDays, type DateRange } from "./dates.js";

const LOOKBACK_DAYS = 180;

function lookback(asOf: string): DateRange {
  return { start: addDays(asOf, -(LOOKBACK_DAYS - 1)), end: asOf };
}

async function historyStart(data: GarminData, asOf: string): Promise<string> {
  const days = await data.daily("daily_summary", lookback(asOf));
  return days.find((day) => day.includesWellnessData)?.calendarDate ?? asOf;
}

export async function trainingLoadReport(data: GarminData, asOf: string) {
  const [activities, start] = await Promise.all([data.activities(lookback(asOf)), historyStart(data, asOf)]);
  return trainingLoad({ asOf, historyStart: start, activities });
}

export async function readinessReport(data: GarminData, asOf: string) {
  const window = { start: addDays(asOf, -(READINESS_WINDOW_DAYS - 1)), end: asOf };
  const [load, hrv, sleep, days] = await Promise.all([
    trainingLoadReport(data, asOf),
    data.daily("hrv", window),
    data.daily("sleep", window),
    data.daily("daily_summary", window),
  ]);
  return readiness({ asOf, historyStart: load.history_start, hrv, sleep, days, load });
}

export async function runningReport(data: GarminData, goals: GoalStore, asOf: string) {
  const activities = await data.activities({ start: addDays(asOf, -(RUNNING_WINDOW_DAYS - 1)), end: asOf });
  const analyses = new Map<number, RunAnalysis | null>();
  for (const run of activities.filter(isAnalysableRun)) {
    analyses.set(run.activityId, (await data.activityFile(run.activityId)).analysis);
  }
  return runningPerformance({ asOf, activities, goals: goals.all(), analyses });
}
