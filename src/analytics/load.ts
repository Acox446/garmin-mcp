import { addDays, eachDate, localDateOfGarminGmt, TIME_ZONE } from "../dates.js";
import type { SummarizedActivity } from "../garmin/schemas.js";
import { round } from "../units.js";
import { totalZoneSeconds } from "../views.js";
import { mean, populationSd } from "./stats.js";

const CTL_DAYS = 42;
const ATL_DAYS = 7;
const TREND_MIN_HISTORY_DAYS = 28;
const LOAD_SPIKE_RATIO = 1.5;
const RECENT_DAYS = 14;

const METHOD =
  `Daily load is the sum of Garmin training load per ${TIME_ZONE} day, rest days 0. Today is counted once it has an activity with training load; until then every figure runs through yesterday. Fitness (CTL) and fatigue (ATL) are exponentially weighted averages with 42- and 7-day time constants from the first day of history, bias-corrected so that short history gives an average of the days available rather than a value pulled towards 0. Form (TSB) is CTL minus ATL at the end of the day before. ramp_7d is the CTL change over 7 days. The acute:chronic ratio is ATL/CTL; load_spike when above 1.5. Monotony is the 7-day mean load divided by its standard deviation (Foster); strain is the 7-day load times monotony. Intensity splits heart-rate time into low (zones 1-2), moderate (zone 3) and high (zones 4-5); Garmin's zones are a percentage of max HR, so zone 3 is only a rough proxy for moderate intensity.`;

type LoadInputs = { asOf: string; loadThrough: string; historyStart: string; activities: SummarizedActivity[] };

function exponentialAverage(loads: number[], days: number): number[] {
  const step = 1 - Math.exp(-1 / days);
  let average = 0;
  return loads.map((load, index) => {
    average += (load - average) * step;
    return average / (1 - (1 - step) ** (index + 1));
  });
}

function intensity(activities: SummarizedActivity[]) {
  const [z1 = 0, z2 = 0, z3 = 0, z4 = 0, z5 = 0] = totalZoneSeconds(activities);
  const total = z1 + z2 + z3 + z4 + z5;
  const percent = (seconds: number) => (total === 0 ? null : round((seconds / total) * 100));
  return {
    minutes: round(total / 60),
    low_pct: percent(z1 + z2),
    moderate_pct: percent(z3),
    high_pct: percent(z4 + z5),
  };
}

function loadHistory({ asOf, loadThrough, historyStart, activities }: LoadInputs) {
  const dates = historyStart > loadThrough ? [] : eachDate({ start: historyStart, end: loadThrough });
  const byDate = new Map<string, SummarizedActivity[]>();
  for (const activity of activities) {
    const date = localDateOfGarminGmt(activity.startTimeGMT);
    byDate.set(date, [...(byDate.get(date) ?? []), activity]);
  }
  const loads = dates.map((date) =>
    (byDate.get(date) ?? []).reduce((sum, activity) => sum + (activity.activityTrainingLoad ?? 0), 0),
  );
  const ctl = exponentialAverage(loads, CTL_DAYS);
  const atl = exponentialAverage(loads, ATL_DAYS);
  const last = dates.length - 1;
  const dayBefore = loadThrough === asOf ? last - 1 : last;
  return {
    dates,
    byDate,
    loads,
    ctl,
    fitness: ctl[last] ?? 0,
    fatigue: atl[last] ?? 0,
    form: (ctl[dayBefore] ?? 0) - (atl[dayBefore] ?? 0),
  };
}

export function loadOnDay(inputs: LoadInputs) {
  const { loads, fitness, fatigue, form } = loadHistory(inputs);
  return {
    date: inputs.asOf,
    load: round(inputs.loadThrough === inputs.asOf ? (loads.at(-1) ?? 0) : 0, 1),
    fitness_ctl: round(fitness, 1),
    fatigue_atl: round(fatigue, 1),
    form_tsb: round(form, 1),
  };
}

export function trainingLoad(inputs: LoadInputs) {
  const { asOf, loadThrough, historyStart } = inputs;
  const { dates, byDate, loads, ctl, fitness, fatigue, form } = loadHistory(inputs);
  const last = dates.length - 1;
  const historyDays = dates.length;
  const trendReady = historyDays >= TREND_MIN_HISTORY_DAYS;
  const ratio = trendReady && fitness > 0 ? fatigue / fitness : null;

  const week = loads.slice(-7);
  const weekMean = week.length === 7 ? mean(week) : null;
  const weekSd = week.length === 7 ? populationSd(week) : null;
  const monotony = weekMean !== null && weekSd ? weekMean / weekSd : null;
  const load7d = week.reduce((sum, load) => sum + load, 0);
  const activitiesSince = (start: string) =>
    dates.filter((date) => date >= start).flatMap((date) => byDate.get(date) ?? []);

  const notes: string[] = [];
  if (loadThrough !== asOf && historyDays > 0) {
    notes.push(`${asOf} has no training load yet, so every figure runs through ${loadThrough}; ${asOf} is counted once it has an activity with training load or is over.`);
  }
  if (historyDays < CTL_DAYS) {
    notes.push(`Fitness (CTL) and form (TSB) need about ${String(CTL_DAYS)} days of history to be stable; there are ${String(historyDays)}.`);
  }
  if (!trendReady) {
    notes.push(
      `The 7-day ramp, acute:chronic ratio and load-spike flag need ${String(TREND_MIN_HISTORY_DAYS)} days of history; there are ${String(historyDays)}.`,
    );
  }

  return {
    as_of: asOf,
    history_start: historyStart,
    history_days: historyDays,
    fitness_ctl: round(fitness, 1),
    fatigue_atl: round(fatigue, 1),
    form_tsb: round(form, 1),
    ramp_7d: trendReady ? round(fitness - (ctl[last - 7] ?? 0), 1) : null,
    acute_chronic_ratio: ratio === null ? null : round(ratio, 2),
    load_spike: ratio === null ? null : ratio > LOAD_SPIKE_RATIO,
    load_7d: round(load7d, 1),
    load_28d: round(loads.slice(-28).reduce((sum, load) => sum + load, 0), 1),
    monotony_7d: monotony === null ? null : round(monotony, 2),
    strain_7d: monotony === null ? null : round(load7d * monotony),
    intensity_7d: intensity(activitiesSince(addDays(loadThrough, -6))),
    intensity_28d: intensity(activitiesSince(addDays(loadThrough, -27))),
    last_14_days: dates.slice(-RECENT_DAYS).map((date, index) => ({
      date,
      load: round(loads[loads.length - Math.min(RECENT_DAYS, loads.length) + index] ?? 0, 1),
    })),
    notes,
    method: METHOD,
  };
}
