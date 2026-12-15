import { z } from "zod";
import { comparison } from "./analytics/change.js";
import { MIN_SLOPE_POINTS, seriesSummary, type DatedValue } from "./analytics/series.js";
import { sum } from "./analytics/stats.js";
import type { GarminData } from "./data.js";
import { eachDate, localDateOfGarminGmt, localToday, type DateRange } from "./dates.js";
import type { SummarizedActivity } from "./garmin/schemas.js";
import { averageStress, bodyBatteryMax, hrvMs, restingHr, sleepHours, sleepScore, steps } from "./metrics.js";
import { periodBefore } from "./periods.js";
import { isRun } from "./reports.js";
import type { detailLevel } from "./tools.js";
import { mapPresent, round } from "./units.js";
import { vo2maxView } from "./views.js";

export const trendMetric = z.enum([
  "resting_hr",
  "hrv",
  "sleep_hours",
  "sleep_score",
  "stress",
  "steps",
  "body_battery_max",
  "vo2max",
  "training_load",
  "running_km",
]);
type TrendMetricName = z.infer<typeof trendMetric>;

type UnfinishedToday = "complete" | "excluded" | "partial";

type TrendMetric = {
  unit: string;
  decimals: number;
  dailyTotal: boolean;
  unfinishedToday: UnfinishedToday;
  read: (data: GarminData, range: DateRange) => Promise<DatedValue[]>;
};

function datedValues<T>(
  records: T[],
  date: (record: T) => string | null,
  value: (record: T) => number | null | undefined,
): DatedValue[] {
  return records.flatMap((record) => {
    const day = date(record);
    const amount = value(record);
    return day === null || typeof amount !== "number" ? [] : [{ date: day, value: amount }];
  });
}

function byCalendarDate(record: { calendarDate: string }): string {
  return record.calendarDate;
}

function dailyTotals(activities: SummarizedActivity[], range: DateRange, amount: (activity: SummarizedActivity) => number) {
  const today = localToday();
  return eachDate(range)
    .filter((date) => date <= today)
    .map((date) => ({
      date,
      value: sum(activities.filter((activity) => localDateOfGarminGmt(activity.startTimeGMT) === date).map(amount)),
    }));
}

const TREND_METRICS: Record<TrendMetricName, TrendMetric> = {
  resting_hr: {
    unit: "bpm",
    decimals: 1,
    dailyTotal: false,
    unfinishedToday: "complete",
    read: async (data, range) => datedValues(await data.daily("daily_summary", range), byCalendarDate, restingHr),
  },
  hrv: {
    unit: "ms",
    decimals: 1,
    dailyTotal: false,
    unfinishedToday: "complete",
    read: async (data, range) => datedValues(await data.daily("hrv", range), byCalendarDate, hrvMs),
  },
  sleep_hours: {
    unit: "h",
    decimals: 2,
    dailyTotal: false,
    unfinishedToday: "complete",
    read: async (data, range) => datedValues(await data.daily("sleep", range), byCalendarDate, sleepHours),
  },
  sleep_score: {
    unit: "0-100",
    decimals: 1,
    dailyTotal: false,
    unfinishedToday: "complete",
    read: async (data, range) => datedValues(await data.daily("sleep", range), byCalendarDate, sleepScore),
  },
  stress: {
    unit: "0-100",
    decimals: 1,
    dailyTotal: false,
    unfinishedToday: "excluded",
    read: async (data, range) => datedValues(await data.daily("daily_summary", range), byCalendarDate, averageStress),
  },
  steps: {
    unit: "steps",
    decimals: 0,
    dailyTotal: false,
    unfinishedToday: "excluded",
    read: async (data, range) => datedValues(await data.daily("daily_summary", range), byCalendarDate, steps),
  },
  body_battery_max: {
    unit: "0-100",
    decimals: 1,
    dailyTotal: false,
    unfinishedToday: "excluded",
    read: async (data, range) => datedValues(await data.daily("daily_summary", range), byCalendarDate, bodyBatteryMax),
  },
  vo2max: {
    unit: "ml/kg/min",
    decimals: 1,
    dailyTotal: false,
    unfinishedToday: "complete",
    read: async (data, range) =>
      datedValues(
        (await data.daily("vo2max", range)).map(vo2maxView),
        (view) => view.date,
        (view) => view.running_or_generic,
      ),
  },
  training_load: {
    unit: "Garmin training load",
    decimals: 1,
    dailyTotal: true,
    unfinishedToday: "partial",
    read: async (data, range) =>
      dailyTotals(await data.activities(range), range, (activity) => activity.activityTrainingLoad ?? 0),
  },
  running_km: {
    unit: "km",
    decimals: 2,
    dailyTotal: true,
    unfinishedToday: "partial",
    read: async (data, range) =>
      dailyTotals((await data.activities(range)).filter(isRun), range, (run) => (run.distance ?? 0) / 1000),
  },
};

function within({ start, end }: DateRange): (point: DatedValue) => boolean {
  return ({ date }) => date >= start && date <= end;
}

function unfinishedTodayNote(metric: TrendMetricName, range: DateRange, points: DatedValue[]): string[] {
  const today = localToday();
  switch (TREND_METRICS[metric].unfinishedToday) {
    case "complete":
      return [];
    case "excluded":
      return range.start <= today && today <= range.end ? [`Today is not over, so today's ${metric} value is left out.`] : [];
    case "partial":
      return points.some(({ date }) => date === today) ? [`Today is not over, so today's ${metric} is partial.`] : [];
  }
}

function trendNotes(metric: TrendMetricName, range: DateRange, points: DatedValue[]): string[] {
  const notes = unfinishedTodayNote(metric, range, points);
  if (points.length === 0) notes.push(`Garmin has no ${metric} values from ${range.start} to ${range.end}.`);
  else if (points.length < MIN_SLOPE_POINTS) {
    notes.push(
      `slope_per_week needs at least ${String(MIN_SLOPE_POINTS)} days with a value; there are ${String(points.length)}.`,
    );
  }
  return notes;
}

export async function trend(
  data: GarminData,
  metric: TrendMetricName,
  range: DateRange,
  detail: z.infer<typeof detailLevel>,
) {
  const { unit, decimals, dailyTotal, unfinishedToday, read } = TREND_METRICS[metric];
  const previous = periodBefore(range);
  const today = localToday();
  const points = (await read(data, { start: previous.start, end: range.end })).filter(
    ({ date }) => unfinishedToday !== "excluded" || date !== today,
  );
  const current = points.filter(within(range));
  const now = seriesSummary(current);
  const before = seriesSummary(points.filter(within(previous)));
  const rounded = (value: number) => round(value, decimals);
  const datedView = (point: DatedValue | null) => mapPresent(point, ({ date, value }) => ({ value: rounded(value), date }));
  const { change, change_pct } = comparison(now.mean, before.mean, decimals);
  return {
    metric,
    unit,
    range,
    days_with_data: now.days_with_data,
    mean: mapPresent(now.mean, rounded),
    ...(dailyTotal ? { total: rounded(sum(current.map(({ value }) => value))) } : {}),
    min: datedView(now.min),
    max: datedView(now.max),
    latest: datedView(now.latest),
    slope_per_week: mapPresent(now.slope_per_week, (slope) => round(slope, decimals + 1)),
    previous: { range: previous, days_with_data: before.days_with_data, mean: mapPresent(before.mean, rounded) },
    change,
    change_pct,
    notes: trendNotes(metric, range, current),
    ...(detail === "full" ? { values: current.map(({ date, value }) => ({ date, value: rounded(value) })) } : {}),
  };
}
