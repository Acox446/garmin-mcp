import { comparison } from "./analytics/change.js";
import { mean, present, sum } from "./analytics/stats.js";
import type { GarminData } from "./data.js";
import { addDays, dayCount, localDateOfGarminGmt, localToday, within, type DateRange } from "./dates.js";
import type { DailySleep, DailySummary, HrvSummary, SummarizedActivity } from "./garmin/schemas.js";
import { lookback } from "./insights.js";
import { averageStress, bodyBatteryMax, hrvMs, restingHr, sleepHours, sleepScore, steps } from "./metrics.js";
import { isRun } from "./reports.js";
import { round } from "./units.js";
import { totalZoneSeconds } from "./views.js";

type PeriodReadings = {
  activities: SummarizedActivity[];
  sleep: DailySleep[];
  days: DailySummary[];
  hrv: HrvSummary[];
};

export function dataStart(data: GarminData, wellnessStart: string, asOf: string): string | null {
  const cached = data.earliestWatchDate();
  const start = cached !== null && cached < wellnessStart ? cached : wellnessStart;
  return start <= lookback(asOf).start ? null : start;
}

export function periodBefore({ start, end }: DateRange): DateRange {
  return { start: addDays(start, -dayCount({ start, end })), end: addDays(start, -1) };
}

export function previousPeriod(current: DateRange, previousStart: string | undefined): DateRange {
  const before = periodBefore(current);
  if (previousStart === undefined) return before;
  const previous = { start: previousStart, end: addDays(previousStart, dayCount(current) - 1) };
  if (previous.start <= current.end && previous.end >= current.start) {
    const overlapStart = previous.start > current.start ? previous.start : current.start;
    const overlapEnd = previous.end < current.end ? previous.end : current.end;
    throw new Error(
      `previous_start_date ${previousStart} gives a previous period of ${previous.start} to ${previous.end}, which overlaps the current period ${current.start} to ${current.end} on ${overlapStart} to ${overlapEnd}. Pass a previous_start_date on or before ${before.start}, or leave it out to compare with ${before.start} to ${before.end}.`,
    );
  }
  return previous;
}

async function readRange(data: GarminData, range: DateRange): Promise<PeriodReadings> {
  const [activities, sleep, days, hrv] = await Promise.all([
    data.activities(range),
    data.daily("sleep", range),
    data.daily("daily_summary", range),
    data.daily("hrv", range),
  ]);
  return { activities, sleep, days, hrv };
}

function readingsWithin({ activities, sleep, days, hrv }: PeriodReadings, range: DateRange): PeriodReadings {
  return {
    activities: activities.filter((activity) => within(range, localDateOfGarminGmt(activity.startTimeGMT))),
    sleep: sleep.filter((night) => within(range, night.calendarDate)),
    days: days.filter((day) => within(range, day.calendarDate)),
    hrv: hrv.filter((night) => within(range, night.calendarDate)),
  };
}

export async function readPeriods(data: GarminData, current: DateRange, previous: DateRange): Promise<[PeriodReadings, PeriodReadings]> {
  if (addDays(previous.end, 1) !== current.start) return Promise.all([readRange(data, current), readRange(data, previous)]);
  const both = await readRange(data, { start: previous.start, end: current.end });
  return [readingsWithin(both, current), readingsWithin(both, previous)];
}

function trainingTotals(activities: SummarizedActivity[]) {
  const runs = activities.filter(isRun);
  const [z1 = 0, z2 = 0, z3 = 0, z4 = 0, z5 = 0] = totalZoneSeconds(activities);
  return {
    sessions: activities.length,
    hours: sum(activities.map((activity) => activity.duration ?? 0)) / 3600,
    load: sum(activities.map((activity) => activity.activityTrainingLoad ?? 0)),
    runs: runs.length,
    running_km: sum(runs.map((run) => run.distance ?? 0)) / 1000,
    low_intensity_min: (z1 + z2) / 60,
    moderate_intensity_min: z3 / 60,
    high_intensity_min: (z4 + z5) / 60,
  };
}

function trainingComparison(current: SummarizedActivity[], previous: SummarizedActivity[]) {
  const now = trainingTotals(current);
  const before = trainingTotals(previous);
  return {
    sessions: comparison(now.sessions, before.sessions, 0),
    hours: comparison(now.hours, before.hours, 1),
    load: comparison(now.load, before.load, 1),
    runs: comparison(now.runs, before.runs, 0),
    running_km: comparison(now.running_km, before.running_km, 2),
    low_intensity_min: comparison(now.low_intensity_min, before.low_intensity_min, 0),
    moderate_intensity_min: comparison(now.moderate_intensity_min, before.moderate_intensity_min, 0),
    high_intensity_min: comparison(now.high_intensity_min, before.high_intensity_min, 0),
  };
}

function dailyAveragesComparison(current: PeriodReadings, previous: PeriodReadings) {
  const average = (values: (readings: PeriodReadings) => (number | null | undefined)[], decimals = 1) => {
    const now = present(values(current));
    const before = present(values(previous));
    return { ...comparison(mean(now), mean(before), decimals), days_current: now.length, days_previous: before.length };
  };
  const today = localToday();
  const finishedDays = (readings: PeriodReadings) => readings.days.filter((day) => day.calendarDate !== today);
  return {
    sleep_hours: average((readings) => readings.sleep.map(sleepHours), 2),
    sleep_score: average((readings) => readings.sleep.map(sleepScore)),
    resting_hr: average((readings) => readings.days.map(restingHr)),
    hrv_ms: average((readings) => readings.hrv.map(hrvMs)),
    stress: average((readings) => finishedDays(readings).map(averageStress)),
    steps: average((readings) => finishedDays(readings).map(steps), 0),
    body_battery_max: average((readings) => finishedDays(readings).map(bodyBatteryMax)),
  };
}

function sportComparison(current: SummarizedActivity[], previous: SummarizedActivity[]) {
  const types = [...new Set([...current, ...previous].map((activity) => activity.activityType.typeKey))];
  const ofType = (activities: SummarizedActivity[], type: string) =>
    trainingTotals(activities.filter((activity) => activity.activityType.typeKey === type));
  return types
    .map((type) => {
      const now = ofType(current, type);
      const before = ofType(previous, type);
      return {
        type,
        sessions: { current: now.sessions, previous: before.sessions },
        hours: { current: round(now.hours, 1), previous: round(before.hours, 1) },
        load: { current: round(now.load, 1), previous: round(before.load, 1) },
      };
    })
    .sort((a, b) => b.load.current - a.load.current);
}

function hasNoData({ activities, sleep, days, hrv }: PeriodReadings): boolean {
  return activities.length + sleep.length + days.length + hrv.length === 0;
}

function noDataNote(name: string, { start, end }: DateRange): string {
  return `Garmin has no data at all for the ${name} period (${start} to ${end}).`;
}

const UNFINISHED_TODAY_NOTE =
  "Today is not over: today's training totals are partial, and the steps, stress and Body Battery averages leave today out.";

function historyNote(name: string, period: DateRange, start: string | null): string[] {
  if (start === null || start <= period.start) return [];
  const today = localToday();
  const lastDay = period.end < today ? period.end : today;
  const covered = start > lastDay ? 0 : dayCount({ start, end: lastDay });
  return [
    `Garmin data starts on ${start}, so it covers ${String(covered)} of the ${name} period's ${String(dayCount(period))} days; its totals are not like-for-like.`,
  ];
}

type Periods = { current: DateRange; previous: DateRange; historyStart: string | null };

function periodNotes({ current, previous, historyStart }: Periods, now: PeriodReadings, before: PeriodReadings): string[] {
  const today = localToday();
  return [
    ...(current.start <= today && today <= current.end ? [UNFINISHED_TODAY_NOTE] : []),
    ...historyNote("current", current, historyStart),
    ...historyNote("previous", previous, historyStart),
    ...(hasNoData(now) ? [noDataNote("current", current)] : []),
    ...(hasNoData(before) ? [noDataNote("previous", previous)] : []),
  ];
}

export function periodComparison(periods: Periods, now: PeriodReadings, before: PeriodReadings) {
  const { current, previous } = periods;
  return {
    period: { ...current, days: dayCount(current) },
    previous: { ...previous, days: dayCount(previous) },
    training: trainingComparison(now.activities, before.activities),
    daily_averages: dailyAveragesComparison(now, before),
    by_sport: sportComparison(now.activities, before.activities),
    notes: periodNotes(periods, now, before),
  };
}
