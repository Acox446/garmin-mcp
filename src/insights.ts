import { loadOnDay, trainingLoad } from "./analytics/load.js";
import { READINESS_WINDOW_DAYS, readiness } from "./analytics/readiness.js";
import {
  isAnalysableRun,
  RUNNING_WINDOW_DAYS,
  runningPerformance,
  type HeartRateReference,
} from "./analytics/running.js";
import { PATTERN_WINDOW_DAYS, patterns } from "./analytics/patterns.js";
import { mean, present } from "./analytics/stats.js";
import type { GarminData } from "./data.js";
import type { ParsedActivityFile, RunAnalysis } from "./fit.js";
import type { ActivityDetail, SummarizedActivity } from "./garmin/schemas.js";
import type { GoalStore } from "./goals.js";
import { addDays, eachDate, localDateOfGarminGmt, localToday, within, type DateRange } from "./dates.js";
import { restingHr } from "./metrics.js";
import { effortsByStep, workoutComparison } from "./workout.js";

const LOOKBACK_DAYS = 180;

export function lookback(asOf: string): DateRange {
  return { start: addDays(asOf, -(LOOKBACK_DAYS - 1)), end: asOf };
}

export async function historyStart(data: GarminData, asOf: string): Promise<string> {
  const days = await data.daily("daily_summary", lookback(asOf));
  return days.find((day) => day.includesWellnessData)?.calendarDate ?? asOf;
}

function loadThrough(asOf: string, activities: SummarizedActivity[]): string {
  const hasLoad = activities.some(
    (activity) => localDateOfGarminGmt(activity.startTimeGMT) === asOf && (activity.activityTrainingLoad ?? 0) > 0,
  );
  return asOf === localToday() && !hasLoad ? addDays(asOf, -1) : asOf;
}

export async function trainingLoadReport(data: GarminData, asOf: string) {
  const [activities, start] = await Promise.all([data.activities(lookback(asOf)), historyStart(data, asOf)]);
  return trainingLoad({ asOf, loadThrough: loadThrough(asOf, activities), historyStart: start, activities });
}

export function trainingLoadSummary(report: Awaited<ReturnType<typeof trainingLoadReport>>) {
  const { last_14_days, method, ...summary } = report;
  return summary;
}

export async function dailyLoadReport(data: GarminData, range: DateRange) {
  const history = { start: lookback(range.start).start, end: range.end };
  const [activities, summaries] = await Promise.all([data.activities(history), data.daily("daily_summary", history)]);
  const watchDates = summaries.filter((day) => day.includesWellnessData).map((day) => day.calendarDate);
  const historyStartFor = (asOf: string) => watchDates.find((date) => within(lookback(asOf), date));
  const endHistoryStart = historyStartFor(range.end) ?? range.end;
  return {
    history_start: endHistoryStart,
    days: eachDate(range).flatMap((asOf) => {
      const start = asOf === range.end ? endHistoryStart : historyStartFor(asOf);
      if (start === undefined) return [];
      return [loadOnDay({ asOf, loadThrough: loadThrough(asOf, activities), historyStart: start, activities })];
    }),
  };
}

export async function readinessReport(data: GarminData, asOf: string) {
  const window = { start: addDays(asOf, -(READINESS_WINDOW_DAYS - 1)), end: asOf };
  const load = await trainingLoadReport(data, asOf);
  const [hrv, sleep, days] = await Promise.all([
    data.daily("hrv", window),
    data.daily("sleep", window),
    data.daily("daily_summary", window),
  ]);
  return readiness({ asOf, historyStart: load.history_start, hrv, sleep, days, load });
}

export function readinessSummary(report: Awaited<ReturnType<typeof readinessReport>>) {
  const { method, ...summary } = report;
  return summary;
}

export async function patternsReport(data: GarminData, asOf: string) {
  const window = { start: addDays(asOf, -(PATTERN_WINDOW_DAYS - 1)), end: asOf };
  const [days, sleep, hrv, activities] = await Promise.all([
    data.daily("daily_summary", window),
    data.daily("sleep", window),
    data.daily("hrv", window),
    data.activities(window),
  ]);
  const start = days.find((day) => day.includesWellnessData)?.calendarDate ?? asOf;
  return patterns({ asOf, historyStart: start, days, sleep, hrv, activities });
}

const MAX_FILE_DOWNLOADS_PER_CALL = 12;
const FILE_DOWNLOAD_CONCURRENCY = 4;

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

export const UNREADABLE = "unreadable";

export async function readableFile(data: GarminData, id: number): Promise<ParsedActivityFile | typeof UNREADABLE> {
  try {
    return await data.activityFile(id);
  } catch (error) {
    console.error(`${new Date().toISOString()} Activity file ${String(id)} could not be read:`, error);
    return UNREADABLE;
  }
}

export async function readableAnalysis(data: GarminData, id: number): Promise<RunAnalysis | null | typeof UNREADABLE> {
  const file = await readableFile(data, id);
  return file === UNREADABLE ? UNREADABLE : file.analysis;
}

export async function followedWorkoutReport(data: GarminData, { activityId, summaryDTO }: ActivityDetail) {
  const compliance_score = summaryDTO.directWorkoutComplianceScore ?? null;
  if (compliance_score === null) return null;
  const file = await readableFile(data, activityId);
  if (file === UNREADABLE) return { compliance_score, note: "The activity file could not be read, so the workout's steps are missing. Garmin may be failing temporarily; ask again later." };
  if (file.workout === null) return { compliance_score, note: "The activity file holds no single workout to compare with." };
  const { name, steps } = file.workout;
  if (file.laps.every((lap) => lap.workout_step === null)) {
    return { name, compliance_score, note: "The activity's laps do not say which step they belong to, so the steps cannot be compared." };
  }
  return { name, compliance_score, ...workoutComparison(steps, file.laps, effortsByStep(file.laps, steps)) };
}

async function runAnalyses(data: GarminData, runs: SummarizedActivity[]) {
  const analyses = new Map<number, RunAnalysis | null>();
  const missing: number[] = [];
  let unreadable = 0;
  for (const run of runs) {
    const { file, fileError } = data.cachedActivityFileState(run.activityId);
    if (file !== null) analyses.set(run.activityId, file.analysis);
    else if (fileError !== null) unreadable++;
    else missing.push(run.activityId);
  }
  const toDownload = missing.slice(-MAX_FILE_DOWNLOADS_PER_CALL).reverse();
  for (let index = 0; index < toDownload.length; index += FILE_DOWNLOAD_CONCURRENCY) {
    await Promise.all(
      toDownload.slice(index, index + FILE_DOWNLOAD_CONCURRENCY).map(async (id) => {
        const analysis = await readableAnalysis(data, id);
        if (analysis === UNREADABLE) unreadable++;
        else analyses.set(id, analysis);
      }),
    );
  }
  const notes: string[] = [];
  if (unreadable > 0) {
    notes.push(`${plural(unreadable, "run file", "run files")} could not be read, so ${unreadable === 1 ? "it is" : "they are"} missing from best efforts and efficiency_trend.`);
  }
  const pending = missing.length - toDownload.length;
  if (pending > 0) {
    notes.push(`${plural(pending, "run is", "runs are")} not analysed yet; the nightly sync parses them, or ask again to continue.`);
  }
  return { analyses, notes };
}

const RESTING_HR_DAYS = 30;

export async function restingHrAverage(data: GarminData, asOf: string): Promise<number | null> {
  const days = await data.daily("daily_summary", { start: addDays(asOf, -(RESTING_HR_DAYS - 1)), end: asOf });
  return mean(present(days.map(restingHr)));
}

async function heartRateReference(data: GarminData, asOf: string): Promise<HeartRateReference | null> {
  const [zones, restingHr] = await Promise.all([data.heartRateZones(), restingHrAverage(data, asOf)]);
  const maxHr = (zones.find((zone) => zone.sport === "RUNNING") ?? zones.find((zone) => zone.sport === "DEFAULT"))
    ?.maxHeartRateUsed;
  return maxHr && restingHr !== null ? { maxHr, restingHr } : null;
}

export async function runningReport(data: GarminData, goals: GoalStore, asOf: string) {
  const [activities, heartRate] = await Promise.all([
    data.activities({ start: addDays(asOf, -(RUNNING_WINDOW_DAYS - 1)), end: asOf }),
    heartRateReference(data, asOf),
  ]);
  const { analyses, notes } = await runAnalyses(data, activities.filter(isAnalysableRun));
  const report = runningPerformance({ asOf, activities, goals: goals.all(), analyses, heartRate });
  return { ...report, notes: [...report.notes, ...notes] };
}

const SUMMARY_TREND_RUNS = 5;

export function runningSummary(report: Awaited<ReturnType<typeof runningReport>>) {
  const { method, ...summary } = report;
  return {
    ...summary,
    efficiency_trend: summary.efficiency_trend.slice(-SUMMARY_TREND_RUNS),
    efficiency_trend_runs: summary.efficiency_trend.length,
  };
}
