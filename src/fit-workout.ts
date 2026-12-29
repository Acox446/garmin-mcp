import type { FitMessages, WorkoutStepMesg } from "@garmin/fitsdk";
import { round } from "./units.js";
import type { StepLength, StepTarget, Workout } from "./workout.js";

const REPEAT_PREFIX = "repeatUntil";

type Reference = { max: number | undefined; zoneTops: (number | null)[]; percentLimit: number };
type References = { paced: boolean; bpm: Reference; w: Reference };

export type FollowedWorkout = { workout: Workout; stepNumbers: Map<unknown, number> };

function references(messages: FitMessages, paced: boolean): References {
  const targets = messages.zonesTargetMesgs?.[0];
  const zones = messages.timeInZoneMesgs?.find((mesg) => mesg.referenceMesg === "session");
  return {
    paced,
    bpm: { max: targets?.maxHeartRate, zoneTops: zones?.hrZoneHighBoundary ?? [], percentLimit: 100 },
    w: { max: targets?.functionalThresholdPower, zoneTops: zones?.powerZoneHighBoundary ?? [], percentLimit: 1000 },
  };
}

function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function stepLength(step: WorkoutStepMesg): StepLength {
  if (step.durationType === "time" && step.durationTime !== undefined) return { unit: "s", value: step.durationTime };
  if (step.durationType === "distance" && step.durationDistance !== undefined) return { unit: "m", value: step.durationDistance };
  return { unit: "other", name: step.durationType === "open" ? "until lap button" : snakeCase(String(step.durationType)) };
}

function speedTarget({ customTargetSpeedLow: slow, customTargetSpeedHigh: fast }: WorkoutStepMesg, paced: boolean): StepTarget {
  if (!slow || !fast) return { unit: "other", name: "speed_zone" };
  if (paced) return { unit: "s_per_km", low: round(1000 / fast), high: round(1000 / slow) };
  return { unit: "km_h", low: round(slow * 3.6, 1), high: round(fast * 3.6, 1) };
}

function absolute(value: unknown, { max, percentLimit }: Reference): number | null {
  if (typeof value !== "number" || value === 0) return null;
  if (value > percentLimit) return value - percentLimit;
  return max === undefined ? null : round((value / 100) * max);
}

function rangeTarget(unit: "bpm" | "w", zone: number | undefined, custom: [unknown, unknown], reference: Reference): StepTarget {
  const [low, high] = zone
    ? [reference.zoneTops[zone - 1] ?? null, reference.zoneTops[zone] ?? reference.max ?? null]
    : [absolute(custom[0], reference), absolute(custom[1], reference)];
  if (low === null || high === null) return { unit: "other", name: unit === "bpm" ? "heart_rate" : "power" };
  return { unit, low, high };
}

function stepTarget(step: WorkoutStepMesg, { paced, bpm, w }: References): StepTarget | null {
  switch (step.targetType) {
    case undefined:
    case "open":
      return null;
    case "speed":
      return speedTarget(step, paced);
    case "heartRate":
      return rangeTarget("bpm", step.targetHrZone, [step.customTargetHeartRateLow, step.customTargetHeartRateHigh], bpm);
    case "power":
      return rangeTarget("w", step.targetPowerZone, [step.customTargetPowerLow, step.customTargetPowerHigh], w);
    default:
      return { unit: "other", name: snakeCase(String(step.targetType)) };
  }
}

function isRepeat(step: WorkoutStepMesg): boolean {
  return String(step.durationType).startsWith(REPEAT_PREFIX);
}

function plannedReps(step: WorkoutStepMesg, repeats: WorkoutStepMesg[]): number | null {
  const index = Number(step.messageIndex);
  return repeats
    .filter((repeat) => Number(repeat.durationStep) <= index && index < Number(repeat.messageIndex))
    .reduce<number | null>(
      (reps, { durationType, repeatSteps }) =>
        reps === null || durationType !== "repeatUntilStepsCmplt" || repeatSteps === undefined ? null : reps * repeatSteps,
      1,
    );
}

export function followedWorkout(messages: FitMessages, paced: boolean): FollowedWorkout | null {
  const [workout, ...others] = messages.workoutMesgs ?? [];
  if (workout === undefined || others.length > 0) return null;
  const messagesByKind = Object.groupBy(messages.workoutStepMesgs ?? [], (step) => (isRepeat(step) ? "repeats" : "steps"));
  const { steps = [], repeats = [] } = messagesByKind;
  const reference = references(messages, paced);
  return {
    workout: {
      name: workout.wktName ?? null,
      steps: steps.map((step) => ({
        type: step.intensity === "active" || step.intensity === undefined ? "interval" : String(step.intensity),
        length: stepLength(step),
        target: stepTarget(step, reference),
        reps: plannedReps(step, repeats),
      })),
    },
    stepNumbers: new Map(steps.map((step, position) => [step.messageIndex, position + 1])),
  };
}
