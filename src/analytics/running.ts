import { addDays, madridDateOfGarminGmt } from "../dates.js";
import type { RunAnalysis } from "../fit.js";
import type { SummarizedActivity } from "../garmin/schemas.js";
import { raceGoalView, type RaceGoal } from "../goals.js";
import { formatPace, round } from "../units.js";
import { formatDuration } from "../views.js";

export const RUNNING_WINDOW_DAYS = 90;
const RUN_TYPE = /run/;
const RIEGEL_EXPONENT = 1.06;
const MIN_SOURCE_METERS = 5000;
const MIN_TREND_MINUTES = 20;

const EFFORTS = [
  { label: "1k", meters: 1000, field: "fastestSplit_1000" },
  { label: "1 mile", meters: 1609.344, field: "fastestSplit_1609" },
  { label: "5k", meters: 5000, field: "fastestSplit_5000" },
  { label: "10k", meters: 10000, field: "fastestSplit_10000" },
  { label: "half marathon", meters: 21097.5, field: "fastestSplit_21098" },
  { label: "marathon", meters: 42195, field: "fastestSplit_42195" },
] as const;

const TRAINING_INTENSITY = { easySlow: 0.59, easyFast: 0.74, threshold: 0.88, interval: 0.975, repetition: 1.05 };

const METHOD =
  "Best efforts are the fastest Garmin split per distance across runs in the last 90 days. VDOT uses the Daniels-Gilbert formulas. Predictions come from the effort of 5 km or more with the highest VDOT (or the best shorter one if none): Riegel T2 = T1 × (D2/D1)^1.06 and the VDOT-equivalent race time, given as a range. Training paces are Daniels-style approximations: easy 59-74%, threshold 88%, interval 97.5% and repetition 105% of VDOT, marathon from the predicted marathon time. efficiency_trend lists runs with 20+ moving minutes: efficiency factor is speed in m/min per heartbeat, decoupling compares the two halves (see get_activity_laps).";

type Effort = { label: string; meters: number; seconds: number; date: string; activityId: number; vdot: number };

export function vdot(meters: number, seconds: number): number {
  const minutes = seconds / 60;
  const speed = meters / minutes;
  const oxygenCost = -4.6 + 0.182258 * speed + 0.000104 * speed ** 2;
  const sustainableFraction =
    0.8 + 0.1894393 * Math.exp(-0.012778 * minutes) + 0.2989558 * Math.exp(-0.1932605 * minutes);
  return oxygenCost / sustainableFraction;
}

export function raceTimeForVdot(target: number, meters: number): number {
  let fast = 60;
  let slow = 24 * 3600;
  for (let step = 0; step < 100; step++) {
    const middle = (fast + slow) / 2;
    if (vdot(meters, middle) > target) fast = middle;
    else slow = middle;
  }
  return (fast + slow) / 2;
}

export function riegel(seconds: number, fromMeters: number, toMeters: number): number {
  return seconds * (toMeters / fromMeters) ** RIEGEL_EXPONENT;
}

function speedForOxygenCost(oxygenCost: number): number {
  return (-0.182258 + Math.sqrt(0.182258 ** 2 + 4 * 0.000104 * (4.6 + oxygenCost))) / (2 * 0.000104);
}

function paceAt(fraction: number, vdotValue: number): string | null {
  return formatPace(round((1000 / speedForOxygenCost(fraction * vdotValue)) * 60));
}

function paceOf(seconds: number, meters: number): string | null {
  return formatPace(round(seconds / (meters / 1000)));
}

export function trainingPaces(vdotValue: number) {
  return {
    easy: `${String(paceAt(TRAINING_INTENSITY.easySlow, vdotValue))}-${String(paceAt(TRAINING_INTENSITY.easyFast, vdotValue))}`,
    marathon: paceOf(raceTimeForVdot(vdotValue, 42195), 42195),
    threshold: paceAt(TRAINING_INTENSITY.threshold, vdotValue),
    interval: paceAt(TRAINING_INTENSITY.interval, vdotValue),
    repetition: paceAt(TRAINING_INTENSITY.repetition, vdotValue),
  };
}

function bestEfforts(runs: SummarizedActivity[]): Effort[] {
  return EFFORTS.flatMap(({ label, meters, field }) => {
    const candidates = runs.flatMap((run) => {
      const seconds = run[field];
      return seconds ? [{ run, seconds }] : [];
    });
    const best = candidates.reduce<(typeof candidates)[number] | null>(
      (fastest, candidate) => (fastest === null || candidate.seconds < fastest.seconds ? candidate : fastest),
      null,
    );
    if (best === null) return [];
    return [
      {
        label,
        meters,
        seconds: best.seconds,
        date: madridDateOfGarminGmt(best.run.startTimeGMT),
        activityId: best.run.activityId,
        vdot: vdot(meters, best.seconds),
      },
    ];
  });
}

function highestVdot(efforts: Effort[]): Effort | null {
  return efforts.reduce<Effort | null>((best, effort) => (best === null || effort.vdot > best.vdot ? effort : best), null);
}

function predictionFor(source: Effort, meters: number) {
  const byRiegel = riegel(source.seconds, source.meters, meters);
  const byVdot = raceTimeForVdot(source.vdot, meters);
  return { byRiegel, byVdot, middle: (byRiegel + byVdot) / 2, fast: Math.min(byRiegel, byVdot), slow: Math.max(byRiegel, byVdot) };
}

type PerformanceInputs = {
  asOf: string;
  activities: SummarizedActivity[];
  goals: RaceGoal[];
  analyses: Map<number, RunAnalysis | null>;
};

function efficiencyTrend(runs: SummarizedActivity[], analyses: Map<number, RunAnalysis | null>) {
  return runs
    .flatMap((run) => {
      const analysis = analyses.get(run.activityId);
      if (!analysis || analysis.moving_minutes < MIN_TREND_MINUTES) return [];
      return [
        {
          date: madridDateOfGarminGmt(run.startTimeGMT),
          activity_id: run.activityId,
          distance_km: run.distance ? round(run.distance / 1000, 2) : null,
          moving_minutes: analysis.moving_minutes,
          efficiency_factor: analysis.efficiency_factor,
          decoupling_pct: analysis.decoupling_pct,
          pace_variability_pct: analysis.pace_variability_pct,
        },
      ];
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.activity_id - b.activity_id);
}

export function isAnalysableRun(activity: SummarizedActivity): boolean {
  return RUN_TYPE.test(activity.activityType.typeKey) && activity.manualActivity !== true;
}

export function runningPerformance({ asOf, activities, goals, analyses }: PerformanceInputs) {
  const start = addDays(asOf, -(RUNNING_WINDOW_DAYS - 1));
  const runs = activities.filter((activity) => {
    const date = madridDateOfGarminGmt(activity.startTimeGMT);
    return RUN_TYPE.test(activity.activityType.typeKey) && date >= start && date <= asOf;
  });
  const efforts = bestEfforts(runs);
  const source = highestVdot(efforts.filter((effort) => effort.meters >= MIN_SOURCE_METERS)) ?? highestVdot(efforts);

  const notes: string[] = [];
  if (efforts.length === 0) notes.push("No runs with Garmin split times in the last 90 days.");
  else {
    notes.push("Best efforts are Garmin's fastest splits inside training runs, not races, so predictions are likely conservative.");
    if (source !== null && source.meters < MIN_SOURCE_METERS) {
      notes.push("No effort of 5 km or more yet; predictions come from a shorter effort and are less reliable.");
    }
  }

  return {
    as_of: asOf,
    window: { start, end: asOf },
    runs_considered: runs.filter((run) => EFFORTS.some(({ field }) => Boolean(run[field]))).length,
    best_efforts: efforts.map((effort) => ({
      distance: effort.label,
      time: formatDuration(effort.seconds),
      pace: paceOf(effort.seconds, effort.meters),
      date: effort.date,
      activity_id: effort.activityId,
      vdot: round(effort.vdot, 1),
    })),
    source: source === null ? null : { distance: source.label, time: formatDuration(source.seconds), date: source.date },
    vdot: source === null ? null : round(source.vdot, 1),
    predictions:
      source === null
        ? []
        : EFFORTS.filter(({ meters }) => meters >= MIN_SOURCE_METERS).map(({ label, meters }) => {
            const prediction = predictionFor(source, meters);
            return {
              distance: label,
              riegel: formatDuration(prediction.byRiegel),
              vdot: formatDuration(prediction.byVdot),
              pace_range: `${String(paceOf(prediction.slow, meters))}-${String(paceOf(prediction.fast, meters))}`,
            };
          }),
    training_paces: source === null ? null : trainingPaces(source.vdot),
    efficiency_trend: efficiencyTrend(runs, analyses),
    goals: goals
      .map((goal) => ({ goal, view: raceGoalView(goal, asOf) }))
      .filter(({ view }) => view.days_to_go >= 0)
      .map(({ goal, view }) => {
        const predicted = source === null ? null : predictionFor(source, goal.distanceM).middle;
        return {
          ...view,
          predicted_time: formatDuration(predicted),
          gap_s: predicted === null || goal.targetS === null ? null : round(predicted - goal.targetS),
          vdot_needed: goal.targetS === null ? null : round(vdot(goal.distanceM, goal.targetS), 1),
        };
      }),
    notes,
    method: METHOD,
  };
}
