import { addDays, dayCount, eachDate, localDateOfGarminGmt, localMinutesOfDay, parseGarminGmt, within } from "../dates.js";
import type { DailySleep, DailySummary, HrvSummary, SummarizedActivity } from "../garmin/schemas.js";
import { averageStress, hrvMs, restingHr, sleepHours } from "../metrics.js";
import { mapPresent, round } from "../units.js";
import { activityListItem, totalZoneSeconds } from "../views.js";
import { blockBootstrapInterval } from "./bootstrap.js";
import { median, present, quantile, sum } from "./stats.js";

export const PATTERN_WINDOW_DAYS = 90;
const DAY_MINUTES = 1440;
export const TIMING_NIGHTS = 14;
const MIN_TIMING_NIGHTS = 7;
const MIN_WEEKENDS = 3;
const HARD_ZONE_SECONDS = 600;
const HARD_LOAD_QUANTILE = 0.75;
const RUNNING_DAYS = 28;
const MIN_RUNS = 6;
const LONG_RUN_DAYS = 30;
const LONG_RUN_STEP = 1.1;
const WEEK_DAYS = 7;
const MIN_LOAD_HISTORY_DAYS = 21;
const LATE_FINISH_MINUTES = 240;
const MIN_LATE_SESSION_SECONDS = 1200;
const SHORT_NIGHT_HOURS = 7;
const MIN_GROUP_DAYS = 8;
const UNUSUAL_LOOKBACK_DAYS = 28;
const MIN_UNUSUAL_HISTORY = 14;
const UNUSUAL_RECENT_DAYS = 14;
const MAD_TO_SD = 1.4826;
const USUAL_LOW_QUANTILE = 0.1;
const USUAL_HIGH_QUANTILE = 0.9;
const RUN_TYPE = /run/;

const METHOD =
  `A hard day has 10 or more minutes in heart-rate zones 4-5, or a training load in the top quarter of all days. A late finish is a session of 20+ minutes that ended less than 4 hours before the usual time of falling asleep. A short night is under ${String(SHORT_NIGHT_HOURS)} hours. Each comparison takes the difference of medians between days with and without the event, with a 90% interval from a moving-block bootstrap (blocks of 3 days, because neighbouring days are alike), and needs ${String(MIN_GROUP_DAYS)} days on each side. clear means the interval leaves out 0. With several comparisons, about one in ten can look clear by chance, and none of them shows a cause. usual_day runs from the 10th to the 90th percentile of all days before today. usual_load is the middle half of all past 7-day totals. An unusual day is more than 3 robust standard deviations from the median of the 28 days before it, or more than 2 on two measures. Bedtime tonight is the usual wake-up time minus Garmin's sleep need and the usual time awake at night.`;

export type PatternInputs = {
  asOf: string;
  historyStart: string;
  days: DailySummary[];
  sleep: DailySleep[];
  hrv: HrvSummary[];
  activities: SummarizedActivity[];
};

type Values = Map<string, number>;

function valuesByDate<T extends { calendarDate: string }>(records: T[], read: (record: T) => number | null | undefined): Values {
  return new Map(records.flatMap((record) => mapPresent(read(record), (value) => [[record.calendarDate, value] as const]) ?? []));
}

function activitiesByDate(activities: SummarizedActivity[]): Map<string, SummarizedActivity[]> {
  return Map.groupBy(activities, (activity) => localDateOfGarminGmt(activity.startTimeGMT));
}

function loadOf(activities: SummarizedActivity[] | undefined): number {
  return sum((activities ?? []).map((activity) => activity.activityTrainingLoad ?? 0));
}

function clock(minutes: number): string {
  const total = ((Math.round(minutes) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

type TimedNight = { date: string; asleep: number; awake: number };

function timedNights(sleep: DailySleep[]): TimedNight[] {
  return sleep.flatMap(({ calendarDate, sleepStartTimestampGMT, sleepEndTimestampGMT }) => {
    if (typeof sleepStartTimestampGMT !== "number" || typeof sleepEndTimestampGMT !== "number") return [];
    const awake = localMinutesOfDay(sleepEndTimestampGMT);
    return [{ date: calendarDate, asleep: awake - (sleepEndTimestampGMT - sleepStartTimestampGMT) / 60_000, awake }];
  });
}

function isWeekend(date: string): boolean {
  return [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
}

function usualNight(nights: TimedNight[]): Omit<TimedNight, "date"> | null {
  const asleep = median(nights.map((night) => night.asleep));
  const awake = median(nights.map((night) => night.awake));
  return nights.length < MIN_TIMING_NIGHTS || asleep === null || awake === null ? null : { asleep, awake };
}

export function middleOfUsualNight(sleep: DailySleep[]): number | null {
  return mapPresent(usualNight(timedNights(sleep)), ({ asleep, awake }) => (asleep + awake) / 2);
}

function sleepTiming(sleep: DailySleep[], asOf: string) {
  const nights = timedNights(sleep);
  const fortnight = { start: addDays(asOf, 1 - TIMING_NIGHTS), end: asOf };
  const recent = nights.filter(({ date }) => within(fortnight, date));
  const usual = usualNight(recent);
  if (usual === null) {
    return { nights: recent.length, nights_needed: MIN_TIMING_NIGHTS, usual: null, tonight: null, weekend_shift: null };
  }
  const { asleep, awake } = usual;
  const lastNight = sleep.find((night) => night.calendarDate === asOf);
  const need = lastNight?.nextSleepNeed?.actual ?? null;
  const awakeAtNight = median(present(sleep.filter((night) => within(fortnight, night.calendarDate)).map((night) => night.awakeSleepSeconds))) ?? 0;
  const middle = (weekend: boolean) =>
    nights.filter(({ date }) => isWeekend(date) === weekend).map((night) => (night.asleep + night.awake) / 2);
  const weekendMiddle = median(middle(true));
  const weekdayMiddle = median(middle(false));
  const asleepBy = (minutes: number) => Math.round((awake - minutes - awakeAtNight / 60) / 5) * 5;
  const weekendNights = middle(true).length;
  return {
    nights: recent.length,
    nights_needed: MIN_TIMING_NIGHTS,
    usual: { asleep: clock(asleep), awake: clock(awake) },
    tonight: mapPresent(need, (minutes) => ({
      asleep_by: clock(asleepBy(minutes)),
      need_min: minutes,
      earlier_than_usual_min: round(asleep - asleepBy(minutes)),
    })),
    weekend_shift:
      weekendMiddle === null || weekdayMiddle === null || weekendNights < MIN_WEEKENDS * 2
        ? null
        : { later_min: round(weekendMiddle - weekdayMiddle), weekend_nights: weekendNights },
  };
}

function sessionCosts(activities: SummarizedActivity[]) {
  const measured = activities.flatMap((activity) =>
    activity.duration && typeof activity.differenceBodyBattery === "number"
      ? [{ type: activity.activityType.typeKey, hours: activity.duration / 3600, cost: -activity.differenceBodyBattery, load: activity.activityTrainingLoad ?? 0 }]
      : [],
  );
  return [...Map.groupBy(measured, ({ type }) => type)]
    .map(([type, sessions]) => {
      const costs = sessions.map(({ cost }) => cost);
      return {
        type,
        sessions: sessions.length,
        load: mapPresent(median(sessions.map(({ load }) => load)), round),
        body_battery: median(costs),
        body_battery_min: Math.min(...costs),
        body_battery_max: Math.max(...costs),
        body_battery_per_hour: mapPresent(median(sessions.map(({ cost, hours }) => cost / hours)), (value) => round(value, 1)),
      };
    })
    .sort((a, b) => b.sessions - a.sessions);
}

function hardDays(byDate: Map<string, SummarizedActivity[]>, dates: string[]): Set<string> {
  const topLoad = quantile(dates.map((date) => loadOf(byDate.get(date))), HARD_LOAD_QUANTILE) ?? 0;
  return new Set(
    dates.filter((date) => {
      const activities = byDate.get(date) ?? [];
      const [, , , zone4 = 0, zone5 = 0] = totalZoneSeconds(activities);
      const load = loadOf(activities);
      return zone4 + zone5 >= HARD_ZONE_SECONDS || (load > 0 && load >= topLoad);
    }),
  );
}

function hardDaySpacing(hard: Set<string>, dates: string[]) {
  const ordered = dates.filter((date) => hard.has(date));
  const gaps = ordered.slice(1).map((date, index) => dayCount({ start: ordered[index] ?? date, end: date }) - 1);
  return { dates: ordered, back_to_back: gaps.filter((gap) => gap === 1).length, median_gap_days: median(gaps) };
}

function usualLoad(byDate: Map<string, SummarizedActivity[]>, dates: string[], asOf: string) {
  if (dates.length < MIN_LOAD_HISTORY_DAYS) return { days: dates.length, days_needed: MIN_LOAD_HISTORY_DAYS, range: null };
  const loads = dates.map((date) => loadOf(byDate.get(date)));
  const pastWeeks = loads.slice(WEEK_DAYS).map((_, index) => sum(loads.slice(index, index + WEEK_DAYS)));
  const low = quantile(pastWeeks, 0.25) ?? 0;
  const high = quantile(pastWeeks, 0.75) ?? 0;
  const lastSixDays = sum(loads.slice(-WEEK_DAYS, -1));
  const today = loadOf(byDate.get(asOf));
  const room = (week: number) => round(Math.max(0, week - lastSixDays));
  const range = { low: room(low), high: room(high) };
  return {
    days: dates.length,
    days_needed: MIN_LOAD_HISTORY_DAYS,
    range: {
      ...range,
      today: round(today),
      week_low: round(low),
      week_high: round(high),
      last_6_days: round(lastSixDays),
    },
  };
}

export function effortMinutes(activities: SummarizedActivity[]) {
  const [z1 = 0, z2 = 0, z3 = 0, z4 = 0, z5 = 0] = totalZoneSeconds(activities);
  return { easy_min: round((z1 + z2) / 60), moderate_min: round(z3 / 60), hard_min: round((z4 + z5) / 60) };
}

function runningPatterns(activities: SummarizedActivity[], dates: string[], asOf: string) {
  const runs = activities.filter((activity) => RUN_TYPE.test(activity.activityType.typeKey));
  const since = (days: number) =>
    runs.filter((run) => within({ start: addDays(asOf, 1 - days), end: asOf }, localDateOfGarminGmt(run.startTimeGMT)));
  const recent = since(RUNNING_DAYS);
  const longest = since(LONG_RUN_DAYS).reduce<SummarizedActivity | null>(
    (best, run) => ((run.distance ?? 0) > (best?.distance ?? 0) ? run : best),
    null,
  );
  return {
    mix_28d: {
      runs_needed: MIN_RUNS,
      ...effortMinutes(recent),
      runs: recent.map((run) => ({ ...activityListItem(run), ...effortMinutes([run]) })),
    },
    long_run: mapPresent(longest, (run) => ({
      longest_km: round((run.distance ?? 0) / 1000, 1),
      date: localDateOfGarminGmt(run.startTimeGMT),
      next_up_to_km: round(((run.distance ?? 0) / 1000) * LONG_RUN_STEP, 1),
      provisional: dates.length < LONG_RUN_DAYS,
    })),
  };
}

type Measure = "hrv" | "resting_hr" | "sleep_hours" | "stress";
type Outcome = { measure: Measure; daysAfter: 0 | 1 };

const EVENTS: { event: "hard_day" | "late_finish" | "short_night"; outcomes: Outcome[] }[] = [
  {
    event: "hard_day",
    outcomes: [
      { measure: "hrv", daysAfter: 1 },
      { measure: "resting_hr", daysAfter: 1 },
      { measure: "sleep_hours", daysAfter: 1 },
    ],
  },
  {
    event: "late_finish",
    outcomes: [
      { measure: "sleep_hours", daysAfter: 1 },
      { measure: "hrv", daysAfter: 1 },
    ],
  },
  { event: "short_night", outcomes: [{ measure: "stress", daysAfter: 0 }] },
];

const DECIMALS: Record<Measure, number> = { hrv: 1, resting_hr: 1, sleep_hours: 2, stress: 1 };

function lateFinishes(activities: SummarizedActivity[], usualAsleep: number | null): Set<string> {
  if (usualAsleep === null) return new Set();
  return new Set(
    activities.flatMap((activity) => {
      const seconds = activity.duration ?? 0;
      if (seconds < MIN_LATE_SESSION_SECONDS) return [];
      const start = parseGarminGmt(activity.startTimeGMT);
      const end = localMinutesOfDay(start) + (activity.elapsedDuration ?? seconds) / 60;
      return end > usualAsleep + DAY_MINUTES - LATE_FINISH_MINUTES ? [localDateOfGarminGmt(activity.startTimeGMT)] : [];
    }),
  );
}

function compareDays(marked: Set<string>, candidates: string[], values: Values, { measure, daysAfter }: Outcome) {
  const pairs = candidates.flatMap((date) => {
    const value = values.get(addDays(date, daysAfter));
    return value === undefined ? [] : [{ marked: marked.has(date), value }];
  });
  const withEvent = pairs.filter((pair) => pair.marked).map((pair) => pair.value);
  const without = pairs.filter((pair) => !pair.marked).map((pair) => pair.value);
  const decimals = DECIMALS[measure];
  const rounded = (list: number[]) => list.map((value) => round(value, decimals));
  const base = { measure, with_event: rounded(withEvent), without_event: rounded(without), days_needed: MIN_GROUP_DAYS };
  const withMedian = median(withEvent);
  const withoutMedian = median(without);
  if (withMedian === null || withoutMedian === null || Math.min(withEvent.length, without.length) < MIN_GROUP_DAYS) {
    return { ...base, result: null };
  }
  const interval = blockBootstrapInterval(pairs);
  return {
    ...base,
    result: {
      median_with: round(withMedian, decimals),
      median_without: round(withoutMedian, decimals),
      difference: round(withMedian - withoutMedian, decimals),
      likely_low: round(interval.low, decimals),
      likely_high: round(interval.high, decimals),
      clear: interval.low > 0 || interval.high < 0,
    },
  };
}

const SPREAD_FLOOR: Record<Measure, number> = { hrv: 3, resting_hr: 1, sleep_hours: 0.25, stress: 2 };

function usualDay(values: Record<string, Values>, asOf: string) {
  return Object.fromEntries(
    Object.entries(values).map(([measure, byDate]) => {
      const past = [...byDate].filter(([date]) => date !== asOf).map(([, value]) => value);
      const at = (fraction: number) => mapPresent(quantile(past, fraction), (value) => round(value, 2));
      return [measure, { low: at(USUAL_LOW_QUANTILE), middle: at(0.5), high: at(USUAL_HIGH_QUANTILE), days: past.length }];
    }),
  );
}

function unusualDays(values: Record<Measure, Values>, dates: string[]) {
  return dates.slice(-UNUSUAL_RECENT_DAYS).flatMap((date) => {
    const measures = (Object.keys(SPREAD_FLOOR) as Measure[]).flatMap((measure) => {
      const value = values[measure].get(date);
      const before = present(
        eachDate({ start: addDays(date, -UNUSUAL_LOOKBACK_DAYS), end: addDays(date, -1) }).map((day) => values[measure].get(day)),
      );
      const usual = median(before);
      if (value === undefined || usual === null || before.length < MIN_UNUSUAL_HISTORY) return [];
      const deviation = median(before.map((past) => Math.abs(past - usual))) ?? 0;
      const z = (value - usual) / Math.max(deviation * MAD_TO_SD, SPREAD_FLOOR[measure]);
      const decimals = DECIMALS[measure];
      return Math.abs(z) > 2 ? [{ measure, value: round(value, decimals), usual: round(usual, decimals), z: round(z, 1) }] : [];
    });
    return measures.length >= 2 || measures.some(({ z }) => Math.abs(z) > 3) ? [{ date, measures }] : [];
  });
}

export function patterns({ asOf, historyStart, days, sleep, hrv, activities }: PatternInputs) {
  const dates = eachDate({ start: historyStart, end: asOf });
  const byDate = activitiesByDate(activities);
  const values: Record<Measure, Values> = {
    hrv: valuesByDate(hrv, hrvMs),
    resting_hr: valuesByDate(days, restingHr),
    sleep_hours: valuesByDate(sleep, sleepHours),
    stress: valuesByDate(days, averageStress),
  };
  const finishedStress = new Map([...values.stress].filter(([date]) => date !== asOf));
  const hard = hardDays(byDate, dates);
  const marked = {
    hard_day: hard,
    late_finish: lateFinishes(activities, median(timedNights(sleep).map((night) => night.asleep))),
    short_night: new Set([...values.sleep_hours].filter(([, hours]) => hours < SHORT_NIGHT_HOURS).map(([date]) => date)),
  };
  const nightsRecorded = dates.filter((date) => values.sleep_hours.has(date));
  return {
    as_of: asOf,
    history_start: historyStart,
    history_days: dates.length,
    usual_day: usualDay({ ...values, breathing: valuesByDate(sleep, (night) => night.averageRespirationValue) }, asOf),
    sleep_timing: sleepTiming(sleep, asOf),
    usual_load: usualLoad(byDate, dates, asOf),
    session_costs: sessionCosts(activities),
    hard_days: hardDaySpacing(hard, dates),
    running: runningPatterns(activities, dates, asOf),
    comparisons: EVENTS.map(({ event, outcomes }) => ({
      event,
      outcomes: outcomes.map((outcome) =>
        compareDays(
          marked[event],
          event === "short_night" ? nightsRecorded : dates,
          outcome.measure === "stress" ? finishedStress : values[outcome.measure],
          outcome,
        ),
      ),
    })),
    unusual_days: unusualDays({ ...values, stress: finishedStress }, dates),
    method: METHOD,
  };
}
