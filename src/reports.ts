import { addDays, within, type DateRange } from "./dates.js";
import type { DailySleep, DailySummary, HrvSummary, SummarizedActivity } from "./garmin/schemas.js";
import { weekPlanReport, type PlanOutcome } from "./plans.js";
import { mapPresent, round } from "./units.js";
import { activityListItem, formatDuration, totalZoneSeconds } from "./views.js";

const RUN_TYPE = /run/;

export function isRun(activity: SummarizedActivity): boolean {
  return RUN_TYPE.test(activity.activityType.typeKey);
}

type WeeklyInputs = {
  weekStart: string;
  activities: SummarizedActivity[];
  sleep: DailySleep[];
  dailySummaries: DailySummary[];
  hrv: HrvSummary[];
  planOutcomes: PlanOutcome[];
};

export function weekRange(weekStart: string): DateRange {
  return { start: weekStart, end: addDays(weekStart, 6) };
}

export function hrvBaselineRange(weekStart: string): DateRange {
  return { start: addDays(weekStart, -28), end: addDays(weekStart, -1) };
}

function mean(values: (number | null | undefined)[]): number | null {
  const present = values.filter((value): value is number => typeof value === "number");
  return present.length === 0 ? null : present.reduce((sum, value) => sum + value, 0) / present.length;
}

function hrvTrend(weekStart: string, hrv: HrvSummary[]) {
  const thisWeek = weekRange(weekStart);
  const baseline = hrvBaselineRange(weekStart);
  const nightsIn = (range: DateRange) =>
    hrv.filter((night) => within(range, night.calendarDate)).map((night) => night.lastNightAvg);
  const current = mean(nightsIn(thisWeek));
  const previous = mean(nightsIn(baseline));
  return {
    this_week_avg_ms: mapPresent(current, (value) => round(value, 1)),
    previous_4_weeks_avg_ms: mapPresent(previous, (value) => round(value, 1)),
    change_ms: current === null || previous === null ? null : round(current - previous, 1),
    change_pct: current === null || previous === null ? null : round(((current - previous) / previous) * 100, 1),
    nights_this_week: nightsIn(thisWeek).filter((value) => typeof value === "number").length,
    nights_previous_4_weeks: nightsIn(baseline).filter((value) => typeof value === "number").length,
  };
}

function longestRunView(run: SummarizedActivity) {
  const { id, date, duration, distance_km, avg_pace, avg_hr } = activityListItem(run);
  return { id, date, duration, distance_km, avg_pace, avg_hr };
}

export function weeklyReport({ weekStart, activities, sleep, dailySummaries, hrv, planOutcomes }: WeeklyInputs) {
  const runs = activities.filter(isRun);
  const longestRun = runs.reduce<SummarizedActivity | null>(
    (longest, run) => ((run.duration ?? 0) > (longest?.duration ?? 0) ? run : longest),
    null,
  );
  const zoneTotals = totalZoneSeconds(activities);
  const avgSleepSeconds = mean(sleep.map((night) => night.sleepTimeSeconds));
  const avgSleepScore = mean(sleep.map((night) => night.sleepScores?.["overall"]?.value));
  const avgRestingHr = mean(dailySummaries.map((day) => day.heartRate?.restingValue));

  return {
    week: weekRange(weekStart),
    running: {
      distance_km: round(runs.reduce((sum, run) => sum + (run.distance ?? 0), 0) / 1000, 2),
      run_count: runs.length,
      longest_run: mapPresent(longestRun, longestRunView),
    },
    activity_count: activities.length,
    hr_zones: zoneTotals.map((seconds, index) => ({
      zone: index + 1,
      seconds: round(seconds),
      duration: formatDuration(seconds),
    })),
    sleep: {
      nights: sleep.length,
      avg_duration_s: mapPresent(avgSleepSeconds, (value) => round(value)),
      avg_duration: formatDuration(avgSleepSeconds),
      avg_score: mapPresent(avgSleepScore, (value) => round(value, 1)),
    },
    avg_resting_hr: mapPresent(avgRestingHr, (value) => round(value, 1)),
    hrv: hrvTrend(weekStart, hrv),
    planned_workouts: weekPlanReport(planOutcomes),
  };
}
