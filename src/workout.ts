import { sum } from "./analytics/stats.js";
import type { Lap } from "./fit.js";
import { formatPace, mapPresent, paceSecondsPerKm, round } from "./units.js";
import { formatDuration } from "./views.js";

type TargetUnit = "s_per_km" | "km_h" | "bpm" | "w";
type TargetRange = { unit: TargetUnit; low: number; high: number };
export type StepTarget = TargetRange | { unit: "other"; name: string };
export type StepLength = { unit: "s" | "m"; value: number } | { unit: "other"; name: string };
export type WorkoutStep = { type: string; length: StepLength; target: StepTarget | null; reps: number | null; repeatedAlone: boolean };
export type ComparedStep = Omit<WorkoutStep, "repeatedAlone">;
export type Workout = { name: string | null; steps: WorkoutStep[] };

export type Effort = { step: number; laps: Lap[] };

const LONGEST_REP_SHARE = 1.01;

export function sumOfLaps(laps: Lap[], field: "duration_s" | "distance_m"): number {
  return sum(laps.map((lap) => lap[field] ?? 0));
}

function isLongerThanOneRep(laps: Lap[], length: StepLength): boolean {
  if (length.unit === "other") return false;
  return sumOfLaps(laps, length.unit === "s" ? "duration_s" : "distance_m") > length.value * LONGEST_REP_SHARE;
}

export function effortsByStep(laps: Lap[], steps: WorkoutStep[]): Effort[] {
  const efforts: Effort[] = [];
  let current: Effort | undefined;
  for (const lap of laps) {
    const number = lap.workout_step;
    const step = number === null ? undefined : steps[number - 1];
    if (number === null || step === undefined) {
      current = undefined;
      continue;
    }
    const startsNextRep = current !== undefined && step.repeatedAlone && isLongerThanOneRep([...current.laps, lap], step.length);
    if (current?.step === number && !startsNextRep) {
      current.laps.push(lap);
    } else {
      current = { step: number, laps: [lap] };
      efforts.push(current);
    }
  }
  return efforts;
}

function timeWeightedAverage(laps: Lap[], field: "avg_hr" | "avg_power_w"): number | null {
  const measured = laps.flatMap((lap) => {
    const value = lap[field];
    return value === null ? [] : [{ value, seconds: lap.duration_s ?? 0 }];
  });
  const seconds = sum(measured.map((lap) => lap.seconds));
  return seconds === 0 ? null : round(sum(measured.map((lap) => lap.value * lap.seconds)) / seconds);
}

function averagePace(laps: Lap[], speed: number | null): number | null {
  const [only, ...others] = laps;
  return only !== undefined && others.length === 0 && only.avg_pace_s_per_km !== null ? only.avg_pace_s_per_km : paceSecondsPerKm(speed);
}

function measure(laps: Lap[]) {
  const seconds = sumOfLaps(laps, "duration_s");
  const meters = sumOfLaps(laps, "distance_m");
  const speed = seconds === 0 ? null : meters / seconds;
  const onFoot = laps.some((lap) => lap.avg_pace_s_per_km !== null);
  return {
    seconds,
    meters,
    onFoot,
    s_per_km: averagePace(laps, speed),
    km_h: speed ? round(speed * 3.6, 1) : null,
    bpm: timeWeightedAverage(laps, "avg_hr"),
    w: timeWeightedAverage(laps, "avg_power_w"),
  };
}

function resultAgainst(target: StepTarget | null, measured: ReturnType<typeof measure>): string | null {
  if (target === null || target.unit === "other") return null;
  const value = measured[target.unit];
  if (value === null) return null;
  const isPace = target.unit === "s_per_km";
  if (value < target.low) return isPace ? "faster" : "below";
  if (value > target.high) return isPace ? "slower" : "above";
  return "on_target";
}

function effortView({ laps }: Effort, target: StepTarget | null) {
  const measured = measure(laps);
  return {
    laps: laps.map((lap) => lap.index),
    duration: formatDuration(measured.seconds),
    distance_m: round(measured.meters),
    avg_pace: measured.onFoot || target?.unit === "s_per_km" ? formatPace(measured.s_per_km) : null,
    avg_speed_kmh: measured.onFoot && target?.unit !== "km_h" ? null : measured.km_h,
    avg_hr: measured.bpm,
    avg_power_w: measured.w,
    result: resultAgainst(target, measured),
  };
}

export function lengthText(length: StepLength): string | null {
  if (length.unit === "other") return length.name;
  if (length.unit === "s") return formatDuration(length.value);
  return length.value < 1000 ? `${String(length.value)} m` : `${String(round(length.value / 1000, 3))} km`;
}

const UNIT_LABELS = { km_h: "km/h", bpm: "bpm", w: "W" };

export function targetText(target: StepTarget): string {
  if (target.unit === "other") return target.name;
  if (target.unit === "s_per_km") return `${String(formatPace(target.low))} to ${String(formatPace(target.high))}`;
  return `${String(target.low)} to ${String(target.high)} ${UNIT_LABELS[target.unit]}`;
}

export function workoutComparison(steps: ComparedStep[], laps: Lap[], efforts: Effort[]) {
  const lapsInSteps = new Set(efforts.flatMap((effort) => effort.laps));
  return {
    steps: steps.map((step, index) => {
      const done = efforts.filter((effort) => effort.step === index + 1).map((effort) => effortView(effort, step.target));
      const judged = done.filter((effort) => effort.result !== null);
      return {
        step: index + 1,
        type: step.type,
        length: lengthText(step.length),
        target: mapPresent(step.target, targetText),
        reps_planned: step.reps,
        reps_done: done.length,
        reps_on_target: judged.length === 0 ? null : judged.filter((effort) => effort.result === "on_target").length,
        done,
      };
    }),
    laps_outside_steps: laps.filter((lap) => !lapsInSteps.has(lap)).map((lap) => lap.index),
  };
}
