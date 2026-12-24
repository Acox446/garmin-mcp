import { addDays, eachDate, localMinutesOfDay } from "../dates.js";
import type { DailySleep, DailySummary, HrvSummary } from "../garmin/schemas.js";
import { mapPresent, round } from "../units.js";
import { mean, populationSd, present, sampleSd } from "./stats.js";

const RECENT_DAYS = 7;
const BASELINE_DAYS = 60;
export const READINESS_WINDOW_DAYS = RECENT_DAYS + BASELINE_DAYS;
const MIN_BASELINE_DAYS = 14;
const MIN_RECENT_DAYS = 3;
const BAND_SD = 0.5;
const FLAG_SD = 1;
const SLEEP_DEBT_FLAG_MIN = 180;
const DEEP_FATIGUE_TSB = -30;
const FORM_MIN_HISTORY_DAYS = 42;
const ILLNESS_DAYS = 2;
const ILLNESS_RHR_SD = 2;
const ILLNESS_HRV_SD = 1;
const ILLNESS_BREATHING_SD = 2;
const RED_FLAG_COUNT = 3;
const REGULARITY_NIGHTS = 14;
const MIN_REGULARITY_NIGHTS = 5;

const METHOD =
  "Each baseline uses the 60 days before the last 7 (at least 14 days with data); status compares the 7-day mean (at least 3 days) with a normal band of the baseline mean ± 0.5 SD, the smallest worthwhile change; a flag needs the 7-day mean beyond ± 1 SD. HRV is compared on the log scale and reported in ms. The SD has a floor per metric (HRV 0.05 log units, resting HR 1 bpm, sleep 0.25 h, breathing 0.5 /min, stress 2) so a very steady baseline does not make the band vanish. Sleep debt adds up Garmin's sleep need minus sleep for each night. verdict: red if the illness watch triggers or 3+ flags, amber for 1-2 flags, green for none, insufficient_data when neither HRV nor resting HR can be compared with a baseline and nothing is flagged.";

export type ReadinessInputs = {
  asOf: string;
  historyStart: string;
  hrv: HrvSummary[];
  sleep: DailySleep[];
  days: DailySummary[];
  load: { history_days: number; form_tsb: number; load_spike: boolean | null; acute_chronic_ratio: number | null };
};

type Flag = { name: string; rule: string; value: number | null };
type Series = Map<string, number>;

function series<T>(records: T[], dateOf: (record: T) => string, valueOf: (record: T) => number | null | undefined): Series {
  const values = new Map<string, number>();
  for (const record of records) {
    const value = valueOf(record);
    if (typeof value === "number" && Number.isFinite(value)) values.set(dateOf(record), value);
  }
  return values;
}

function datesBetween(start: string, end: string, historyStart: string): string[] {
  const from = start < historyStart ? historyStart : start;
  return from > end ? [] : eachDate({ start: from, end });
}

function meanOfRecent(values: number[]): number | null {
  return values.length >= MIN_RECENT_DAYS ? mean(values) : null;
}

export function hrvMean7d(nights: number[]): number | null {
  return mapPresent(meanOfRecent(nights.map(Math.log)), (logMean) => round(Math.exp(logMean), MEASURES.hrv.decimals));
}

type Comparison = ReturnType<typeof compare>;

type Measure = { log: boolean; decimals: number; minSd: number };

const MEASURES = {
  hrv: { log: true, decimals: 1, minSd: 0.05 },
  resting_hr: { log: false, decimals: 1, minSd: 1 },
  sleep_hours: { log: false, decimals: 2, minSd: 0.25 },
  breathing: { log: false, decimals: 1, minSd: 0.5 },
  stress: { log: false, decimals: 1, minSd: 2 },
} satisfies Record<string, Measure>;

function compare(values: Series, asOf: string, historyStart: string, { log, decimals, minSd }: Measure) {
  const scale = (value: number): number => (log ? Math.log(value) : value);
  const unscale = (value: number) => round(log ? Math.exp(value) : value, decimals);
  const pick = (dates: string[]) => present(dates.map((date) => values.get(date))).map(scale);
  const recent = pick(datesBetween(addDays(asOf, -(RECENT_DAYS - 1)), asOf, historyStart));
  const past = pick(datesBetween(addDays(asOf, -(RECENT_DAYS + BASELINE_DAYS - 1)), addDays(asOf, -RECENT_DAYS), historyStart));
  const recentMean = meanOfRecent(recent);
  const pastMean = past.length >= MIN_BASELINE_DAYS ? mean(past) : null;
  const band = pastMean === null ? null : { mean: pastMean, sd: Math.max(sampleSd(past) ?? 0, minSd) };
  const low = band === null ? null : band.mean - BAND_SD * band.sd;
  const high = band === null ? null : band.mean + BAND_SD * band.sd;
  const status =
    recentMean === null || low === null || high === null
      ? "insufficient_data"
      : recentMean < low
        ? "below"
        : recentMean > high
          ? "above"
          : "within";
  const flag =
    recentMean === null || band === null
      ? null
      : recentMean < band.mean - FLAG_SD * band.sd
        ? "low"
        : recentMean > band.mean + FLAG_SD * band.sd
          ? "high"
          : null;
  return {
    view: {
      latest: mapPresent(values.get(asOf), (value) => round(value, decimals)),
      mean_7d: mapPresent(recentMean, unscale),
      baseline:
        band === null || low === null || high === null
          ? null
          : { mean: unscale(band.mean), band_low: unscale(low), band_high: unscale(high), n: past.length },
      status,
    },
    band,
    flag,
  };
}

type DailyInputs = Pick<ReadinessInputs, "hrv" | "sleep" | "days">;

function dailySeries({ hrv, sleep, days }: DailyInputs): Record<keyof typeof MEASURES, Series> {
  return {
    hrv: series(hrv, (night) => night.calendarDate, (night) => night.lastNightAvg),
    resting_hr: series(days, (day) => day.calendarDate, (day) => day.heartRate?.restingValue),
    sleep_hours: series(sleep, (night) => night.calendarDate, (night) => mapPresent(night.sleepTimeSeconds, (s) => s / 3600)),
    breathing: series(sleep, (night) => night.calendarDate, (night) => night.averageRespirationValue),
    stress: series(days, (day) => day.calendarDate, (day) => day.stress?.avgLevel),
  };
}

export const TREND_LEAD_IN_DAYS = RECENT_DAYS - 1;

function trendOf(values: Series, dates: string[], { log, decimals }: Measure) {
  return dates.map((date) => {
    const week = present(eachDate({ start: addDays(date, -TREND_LEAD_IN_DAYS), end: date }).map((day) => values.get(day)));
    const weekMean = meanOfRecent(log ? week.map(Math.log) : week);
    return {
      date,
      value: mapPresent(values.get(date), (value) => round(value, decimals)),
      mean_7d: mapPresent(weekMean, (average) => round(log ? Math.exp(average) : average, decimals)),
    };
  });
}

export function readinessTrends(inputs: DailyInputs, dates: string[]) {
  const values = dailySeries(inputs);
  return {
    hrv: trendOf(values.hrv, dates, MEASURES.hrv),
    resting_hr: trendOf(values.resting_hr, dates, MEASURES.resting_hr),
    sleep_hours: trendOf(values.sleep_hours, dates, MEASURES.sleep_hours),
    breathing: trendOf(values.breathing, dates, MEASURES.breathing),
    stress: trendOf(values.stress, dates, MEASURES.stress),
  };
}

function sleepDebt(sleep: DailySleep[], dates: string[]) {
  const nights = sleep.filter((night) => dates.includes(night.calendarDate));
  const debts = nights.flatMap((night) => {
    const need = night.sleepNeed?.actual;
    const slept = night.sleepTimeSeconds;
    return typeof need === "number" && typeof slept === "number" ? [Math.max(0, need - slept / 60)] : [];
  });
  return { minutes: round(debts.reduce((sum, debt) => sum + debt, 0)), nights: debts.length };
}

function clockSd(minutes: number[]): number | null {
  return minutes.length >= MIN_REGULARITY_NIGHTS ? mapPresent(populationSd(minutes), (sd) => round(sd)) : null;
}

function sleepSummary(sleep: DailySleep[], asOf: string, historyStart: string) {
  const week = datesBetween(addDays(asOf, -(RECENT_DAYS - 1)), asOf, historyStart);
  const fortnight = datesBetween(addDays(asOf, -(REGULARITY_NIGHTS - 1)), asOf, historyStart);
  const recentNights = sleep.filter((night) => fortnight.includes(night.calendarDate));
  const lastNight = sleep.find((night) => night.calendarDate === asOf);
  const week7 = sleepDebt(sleep, week);
  const days14 = sleepDebt(sleep, fortnight);
  return {
    last_night_hours: mapPresent(lastNight?.sleepTimeSeconds, (seconds) => round(seconds / 3600, 2)),
    last_night_need_hours: mapPresent(lastNight?.sleepNeed?.actual, (minutes) => round(minutes / 60, 2)),
    debt_7d_min: week7.nights === 0 ? null : week7.minutes,
    debt_14d_min: days14.nights === 0 ? null : days14.minutes,
    nights_with_need_14d: days14.nights,
    bedtime_sd_min: clockSd(
      present(recentNights.map((night) => night.sleepStartTimestampGMT)).map(
        (start) => (localMinutesOfDay(start) + 720) % 1440,
      ),
    ),
    wake_time_sd_min: clockSd(present(recentNights.map((night) => night.sleepEndTimestampGMT)).map(localMinutesOfDay)),
  };
}

type Comparisons = Record<"hrv" | "resting_hr" | "breathing", Comparison>;
type Answer = boolean | null;

function allTrue(answers: Answer[]): Answer {
  if (answers.includes(false)) return false;
  return answers.includes(null) ? null : true;
}

function anyTrue(answers: Answer[]): Answer {
  if (answers.includes(true)) return true;
  return answers.includes(null) ? null : false;
}

function illnessWatch(asOf: string, rhr: Series, hrv: Series, breathing: Series, comparisons: Comparisons) {
  const rhrBand = comparisons.resting_hr.band;
  const hrvBand = comparisons.hrv.band;
  const breathingBand = comparisons.breathing.band;
  if (rhrBand === null) return { triggered: null, evidence: ["Resting HR baseline not ready"] };
  const rhrLimit = rhrBand.mean + ILLNESS_RHR_SD * rhrBand.sd;
  const lastDays = Array.from({ length: ILLNESS_DAYS }, (_, back) => addDays(asOf, -back));
  const rhrElevated = allTrue(lastDays.map((date) => mapPresent(rhr.get(date), (value) => value >= rhrLimit)));
  const lastHrv = hrv.get(asOf);
  const hrvLow =
    lastHrv === undefined || hrvBand === null ? null : Math.log(lastHrv) <= hrvBand.mean - ILLNESS_HRV_SD * hrvBand.sd;
  const lastBreathing = breathing.get(asOf);
  const breathingHigh =
    lastBreathing === undefined || breathingBand === null
      ? null
      : lastBreathing >= breathingBand.mean + ILLNESS_BREATHING_SD * breathingBand.sd;
  const answer = (value: Answer) => (value === null ? "not available" : value ? "yes" : "no");
  const evidence = [
    `Resting HR at or above ${String(round(rhrLimit, 1))} bpm (baseline + 2 SD) on each of the last ${String(ILLNESS_DAYS)} days: ${answer(rhrElevated)}`,
    `Last night's HRV at or below baseline - 1 SD: ${answer(hrvLow)}`,
    `Last night's breathing rate at or above baseline + 2 SD: ${answer(breathingHigh)}`,
  ];
  return { triggered: allTrue([rhrElevated, anyTrue([hrvLow, breathingHigh])]), evidence };
}

export function readiness({ asOf, historyStart, hrv, sleep, days, load }: ReadinessInputs) {
  const values = dailySeries({ hrv, sleep, days });
  const comparisons = {
    hrv: compare(values.hrv, asOf, historyStart, MEASURES.hrv),
    resting_hr: compare(values.resting_hr, asOf, historyStart, MEASURES.resting_hr),
    sleep_hours: compare(values.sleep_hours, asOf, historyStart, MEASURES.sleep_hours),
    breathing: compare(values.breathing, asOf, historyStart, MEASURES.breathing),
    stress: compare(values.stress, asOf, historyStart, MEASURES.stress),
  };
  const sleepView = sleepSummary(sleep, asOf, historyStart);
  const illness = illnessWatch(asOf, values.resting_hr, values.hrv, values.breathing, comparisons);

  const flags: Flag[] = [];
  if (comparisons.hrv.flag === "low") {
    flags.push({ name: "hrv_below_normal", rule: "HRV 7-day mean below baseline - 1 SD (log scale)", value: comparisons.hrv.view.mean_7d });
  }
  if (comparisons.resting_hr.flag === "high") {
    flags.push({ name: "resting_hr_above_normal", rule: "Resting HR 7-day mean above baseline + 1 SD", value: comparisons.resting_hr.view.mean_7d });
  }
  if (comparisons.breathing.flag === "high") {
    flags.push({ name: "breathing_above_normal", rule: "Overnight breathing 7-day mean above baseline + 1 SD", value: comparisons.breathing.view.mean_7d });
  }
  if ((sleepView.debt_7d_min ?? 0) > SLEEP_DEBT_FLAG_MIN) {
    flags.push({ name: "sleep_debt", rule: "More than 180 min below Garmin's sleep need over the last 7 nights", value: sleepView.debt_7d_min });
  }
  if (load.load_spike === true) {
    flags.push({ name: "load_spike", rule: "Acute:chronic load ratio above 1.5", value: load.acute_chronic_ratio });
  }
  if (load.history_days >= FORM_MIN_HISTORY_DAYS && load.form_tsb < DEEP_FATIGUE_TSB) {
    flags.push({ name: "deep_fatigue", rule: "Form (TSB) below -30", value: load.form_tsb });
  }

  const coreReady =
    comparisons.hrv.view.status !== "insufficient_data" || comparisons.resting_hr.view.status !== "insufficient_data";
  const verdict =
    illness.triggered === true || flags.length >= RED_FLAG_COUNT
      ? "red"
      : flags.length > 0
        ? "amber"
        : coreReady
          ? "green"
          : "insufficient_data";

  const baselineDays = datesBetween(addDays(asOf, -(RECENT_DAYS + BASELINE_DAYS - 1)), addDays(asOf, -RECENT_DAYS), historyStart).length;
  const notes =
    baselineDays < MIN_BASELINE_DAYS
      ? [
          `Personal baselines need at least ${String(MIN_BASELINE_DAYS)} days of data before the last 7; there are ${String(baselineDays)}, so comparisons and most flags are not available yet.`,
        ]
      : [];

  return {
    as_of: asOf,
    verdict,
    flags,
    illness_watch: illness,
    baselines: Object.fromEntries(Object.entries(comparisons).map(([name, comparison]) => [name, comparison.view])) as Record<
      keyof typeof comparisons,
      Comparison["view"]
    >,
    sleep: sleepView,
    load: { form_tsb: load.form_tsb, acute_chronic_ratio: load.acute_chronic_ratio, load_spike: load.load_spike },
    notes,
    method: METHOD,
  };
}
