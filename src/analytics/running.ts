import { addDays, madridDateOfGarminGmt } from "../dates.js";
import { EFFORT_DISTANCES, type RunAnalysis } from "../fit.js";
import type { SummarizedActivity } from "../garmin/schemas.js";
import { raceGoalView, type RaceGoal } from "../goals.js";
import { formatPace, mapPresent, round } from "../units.js";
import { formatDuration } from "../views.js";

export const RUNNING_WINDOW_DAYS = 90;
const RUN_TYPE = /run/;
const RIEGEL_EXPONENT = 1.06;
const MIN_SOURCE_METERS = 5000;
const MIN_TREND_MINUTES = 20;
const MAX_STEADY_PACE_VARIABILITY_PCT = 15;
const MIN_RESERVE_FRACTION = 0.5;
const MAX_RESERVE_FRACTION = 0.95;
const RESTING_OXYGEN_COST = 3.5;

const TRAINING_INTENSITY = { easySlow: 0.59, easyFast: 0.74, threshold: 0.88, interval: 0.975, repetition: 1.05 };

const METHOD =
  "Fitness is a VDOT (Daniels-Gilbert). If a run in the last 90 days is marked as a race in Garmin, the fastest one is used. Otherwise predictions use the higher of two estimates: heart_rate (median over steady runs of 20+ moving minutes with pace variability up to 15% and 50-95% of heart-rate reserve: oxygen cost of the average pace divided by the heart-rate-reserve fraction, which approximates the VO2-reserve fraction, with resting VO2 3.5 ml/kg/min; it depends on max_hr_used and resting_hr_used) and best_effort (the best-effort window of 5 km or more with the highest VDOT). Best efforts are found in each activity file: the fastest window covering the distance that contains no rest, a rest being 30 seconds or more in a row covering distance slower than 9:00/km, which includes standing still and pauses. Interval sessions therefore count only for stretches run without a break. Predictions are the VDOT-equivalent race times; Riegel (T2 = T1 × (D2/D1)^1.06) is added when the source is a race; from_heart_rate and from_best_effort show what each estimate alone predicts. Training paces are Daniels-style approximations: easy 59-74%, threshold 88%, interval 97.5% and repetition 105% of VDOT, marathon from the predicted marathon time. efficiency_trend lists runs with 20+ moving minutes: efficiency factor is speed in m/min per heartbeat, decoupling compares the two halves (see get_activity_laps).";

type Effort = { label: string; meters: number; seconds: number; date: string; activityId: number; fromRace: boolean; vdot: number };

function oxygenCost(metersPerMinute: number): number {
  return -4.6 + 0.182258 * metersPerMinute + 0.000104 * metersPerMinute ** 2;
}

export function vdot(meters: number, seconds: number): number {
  const minutes = seconds / 60;
  const cost = oxygenCost(meters / minutes);
  const sustainableFraction =
    0.8 + 0.1894393 * Math.exp(-0.012778 * minutes) + 0.2989558 * Math.exp(-0.1932605 * minutes);
  return cost / sustainableFraction;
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

function speedForOxygenCost(cost: number): number {
  return (-0.182258 + Math.sqrt(0.182258 ** 2 + 4 * 0.000104 * (4.6 + cost))) / (2 * 0.000104);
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

function isRace(activity: SummarizedActivity): boolean {
  return activity.eventType?.typeKey === "race";
}

function isSteady(analysis: RunAnalysis | null | undefined): analysis is RunAnalysis {
  const variability = analysis?.pace_variability_pct;
  return variability !== null && variability !== undefined && variability <= MAX_STEADY_PACE_VARIABILITY_PCT;
}

function bestEfforts(runs: SummarizedActivity[], analyses: Map<number, RunAnalysis | null>): Effort[] {
  return EFFORT_DISTANCES.flatMap(({ label, meters }) => {
    const candidates = runs.flatMap((run) => {
      const effort = analyses.get(run.activityId)?.best_efforts.find((candidate) => candidate.meters === meters);
      return effort === undefined ? [] : [{ run, seconds: effort.seconds }];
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
        fromRace: isRace(best.run),
        vdot: vdot(meters, best.seconds),
      },
    ];
  });
}

function highestVdot(efforts: Effort[]): Effort | null {
  return efforts.reduce<Effort | null>((best, effort) => (best === null || effort.vdot > best.vdot ? effort : best), null);
}

function fastestRace(runs: SummarizedActivity[]) {
  const races = runs.flatMap((run) =>
    isRace(run) && run.distance && run.duration
      ? [{ run, distance: run.distance, seconds: run.duration, vdot: vdot(run.distance, run.duration) }]
      : [],
  );
  return races.reduce<(typeof races)[number] | null>((best, race) => (best === null || race.vdot > best.vdot ? race : best), null);
}

function median(values: number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return null;
  return sorted.length % 2 === 1 ? (sorted[middle] ?? null) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export type HeartRateReference = { maxHr: number; restingHr: number };

function heartRateEstimate(
  runs: SummarizedActivity[],
  analyses: Map<number, RunAnalysis | null>,
  heartRate: HeartRateReference | null,
) {
  if (heartRate === null) return null;
  const estimates = runs.flatMap((run) => {
    const analysis = analyses.get(run.activityId);
    const steady = isSteady(analysis) && analysis.moving_minutes >= MIN_TREND_MINUTES;
    if (!steady || !run.averageSpeed || !run.averageHR) return [];
    const reserve = (run.averageHR - heartRate.restingHr) / (heartRate.maxHr - heartRate.restingHr);
    if (reserve < MIN_RESERVE_FRACTION || reserve > MAX_RESERVE_FRACTION) return [];
    return [(oxygenCost(run.averageSpeed * 60) - RESTING_OXYGEN_COST) / reserve + RESTING_OXYGEN_COST];
  });
  const estimate = median(estimates);
  return estimate === null ? null : { vdot: estimate, runs: estimates.length, ...heartRate };
}

type PredictionSource = { used: "race" | "best_effort" | "heart_rate"; vdot: number };

function predictionSource(
  raceVdot: number | undefined,
  bestEffortVdot: number | undefined,
  heartRateVdot: number | undefined,
): PredictionSource | null {
  if (raceVdot !== undefined) return { used: "race", vdot: raceVdot };
  if (bestEffortVdot !== undefined && (heartRateVdot === undefined || bestEffortVdot > heartRateVdot)) {
    return { used: "best_effort", vdot: bestEffortVdot };
  }
  if (heartRateVdot !== undefined) return { used: "heart_rate", vdot: heartRateVdot };
  return null;
}

type PerformanceInputs = {
  asOf: string;
  activities: SummarizedActivity[];
  goals: RaceGoal[];
  analyses: Map<number, RunAnalysis | null>;
  heartRate: HeartRateReference | null;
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

export function runningPerformance({ asOf, activities, goals, analyses, heartRate }: PerformanceInputs) {
  const start = addDays(asOf, -(RUNNING_WINDOW_DAYS - 1));
  const runs = activities.filter((activity) => {
    const date = madridDateOfGarminGmt(activity.startTimeGMT);
    return RUN_TYPE.test(activity.activityType.typeKey) && date >= start && date <= asOf;
  });
  const efforts = bestEfforts(runs, analyses);
  const bestEffort = highestVdot(efforts.filter((effort) => effort.meters >= MIN_SOURCE_METERS));
  const race = fastestRace(runs);
  const fromHeartRate = heartRateEstimate(runs, analyses, heartRate);
  const source = predictionSource(race?.vdot, bestEffort?.vdot, fromHeartRate?.vdot);
  const used = source?.used ?? null;
  const chosenVdot = source?.vdot ?? null;
  const predictedTime = (vdotValue: number | undefined, meters: number) =>
    vdotValue === undefined ? null : formatDuration(raceTimeForVdot(vdotValue, meters));

  const notes: string[] = [];
  if (runs.length === 0) notes.push("No runs in the last 90 days.");
  if (used === "heart_rate") {
    notes.push(
      `Predictions come from heart rate on steady runs and assume max HR ${String(heartRate?.maxHr)} and resting HR ${String(mapPresent(heartRate?.restingHr, (value) => round(value, 1)))}; if max HR is off, so are they. A race or an all-out time trial marked as a race in Garmin would be more reliable.`,
    );
  }
  if (bestEffort !== null && used === "best_effort") {
    const comparison = fromHeartRate === null ? "" : ", which beats the heart-rate estimate";
    notes.push(
      `Predictions come from your fastest continuous ${bestEffort.label} (${String(formatDuration(bestEffort.seconds))} on ${bestEffort.date})${comparison}. A training effort is rarely all-out, so you can likely race a little faster.`,
    );
  }

  return {
    as_of: asOf,
    window: { start, end: asOf },
    runs_considered: runs.length,
    fitness: {
      used_for_predictions: used,
      race:
        race === null
          ? null
          : {
              vdot: round(race.vdot, 1),
              activity_id: race.run.activityId,
              date: madridDateOfGarminGmt(race.run.startTimeGMT),
              distance_km: round(race.distance / 1000, 2),
              time: formatDuration(race.seconds),
            },
      heart_rate:
        fromHeartRate === null
          ? null
          : {
              vdot: round(fromHeartRate.vdot, 1),
              runs: fromHeartRate.runs,
              max_hr_used: fromHeartRate.maxHr,
              resting_hr_used: round(fromHeartRate.restingHr, 1),
            },
      best_effort:
        bestEffort === null
          ? null
          : {
              vdot: round(bestEffort.vdot, 1),
              distance: bestEffort.label,
              time: formatDuration(bestEffort.seconds),
              date: bestEffort.date,
              activity_id: bestEffort.activityId,
            },
    },
    vdot: chosenVdot === null ? null : round(chosenVdot, 1),
    predictions:
      chosenVdot === null
        ? []
        : EFFORT_DISTANCES.filter(({ meters }) => meters >= MIN_SOURCE_METERS).map(({ label, meters }) => {
            const seconds = raceTimeForVdot(chosenVdot, meters);
            return {
              distance: label,
              time: formatDuration(seconds),
              pace: paceOf(seconds, meters),
              riegel: race === null ? null : formatDuration(riegel(race.seconds, race.distance, meters)),
              from_heart_rate: predictedTime(fromHeartRate?.vdot, meters),
              from_best_effort: predictedTime(bestEffort?.vdot, meters),
            };
          }),
    training_paces: chosenVdot === null ? null : trainingPaces(chosenVdot),
    best_efforts: efforts.map((effort) => ({
      distance: effort.label,
      time: formatDuration(effort.seconds),
      pace: paceOf(effort.seconds, effort.meters),
      date: effort.date,
      activity_id: effort.activityId,
      from_race: effort.fromRace,
    })),
    efficiency_trend: efficiencyTrend(runs, analyses),
    goals: goals
      .map((goal) => ({ goal, view: raceGoalView(goal, asOf) }))
      .filter(({ view }) => view.days_to_go >= 0)
      .map(({ goal, view }) => {
        const predicted = chosenVdot === null ? null : raceTimeForVdot(chosenVdot, goal.distanceM);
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
