import type { FitMessages, WorkoutStepMesg } from "@garmin/fitsdk";
import { mapPresent, round } from "./units.js";
import type { StepLength, StepTarget, Workout } from "./workout.js";

const REPEAT_PREFIX = "repeatUntil";
const FIT_SPEED_SCALE = 1000;

type Reference = { full: number | undefined; highest: number | undefined; zoneTops: (number | null)[]; percentLimit: number };
type References = { paced: boolean; bpm: Reference; w: Reference };

export type FollowedWorkout = { workout: Workout; stepNumbers: Map<unknown, number> };

function references(messages: FitMessages, paced: boolean): References {
  const targets = messages.zonesTargetMesgs?.[0];
  const zones = messages.timeInZoneMesgs?.find((mesg) => mesg.referenceMesg === "session");
  return {
    paced,
    bpm: { full: targets?.maxHeartRate, highest: targets?.maxHeartRate, zoneTops: zones?.hrZoneHighBoundary ?? [], percentLimit: 100 },
    w: { full: targets?.functionalThresholdPower, highest: undefined, zoneTops: zones?.powerZoneHighBoundary ?? [], percentLimit: 1000 },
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

type CustomRange = { low: number; high: number };

function customRange({ customTargetValueLow: low = 0, customTargetValueHigh: high }: WorkoutStepMesg): CustomRange | null {
  return high ? { low, high } : null;
}

function speedRange({ low, high }: CustomRange, paced: boolean): StepTarget | null {
  if (low === 0) return null;
  const [slow, fast] = [low / FIT_SPEED_SCALE, high / FIT_SPEED_SCALE];
  if (paced) return { unit: "s_per_km", low: round(1000 / fast), high: round(1000 / slow) };
  return { unit: "km_h", low: round(slow * 3.6, 1), high: round(fast * 3.6, 1) };
}

function zoneRange(zone: number, { zoneTops, highest }: Reference): CustomRange | null {
  const low = zoneTops[zone - 1];
  const high = zoneTops[zone] ?? highest;
  return low == null || !high ? null : { low, high };
}

function absoluteRange({ low, high }: CustomRange, { full, percentLimit }: Reference): CustomRange | null {
  if (high > percentLimit) return { low: Math.max(low - percentLimit, 0), high: high - percentLimit };
  return full === undefined ? null : { low: round((low / 100) * full), high: round((high / 100) * full) };
}

function measuredTarget(unit: "bpm" | "w", step: WorkoutStepMesg, reference: Reference): StepTarget {
  const zone = step.targetValue;
  const range = zone ? zoneRange(zone, reference) : mapPresent(customRange(step), (percentOrOffset) => absoluteRange(percentOrOffset, reference));
  return range === null ? unknownTarget(step) : { unit, ...range };
}

function unknownTarget({ targetType, targetValue }: WorkoutStepMesg): StepTarget {
  const name = snakeCase(String(targetType));
  return { unit: "other", name: targetValue && targetType !== "swimStroke" ? `${name} zone ${String(targetValue)}` : name };
}

function stepTarget(step: WorkoutStepMesg, { paced, bpm, w }: References): StepTarget | null {
  switch (step.targetType) {
    case undefined:
    case "open":
      return null;
    case "speed":
    case "speedLap":
      return mapPresent(customRange(step), (range) => speedRange(range, paced)) ?? unknownTarget(step);
    case "heartRate":
    case "heartRateLap":
      return measuredTarget("bpm", step, bpm);
    case "power":
    case "power3s":
    case "power10s":
    case "power30s":
    case "powerLap":
      return measuredTarget("w", step, w);
    default:
      return unknownTarget(step);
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

function isRepeatedAlone(step: WorkoutStepMesg, repeats: WorkoutStepMesg[]): boolean {
  const index = Number(step.messageIndex);
  return repeats.some((repeat) => repeat.durationStep === index && repeat.messageIndex === index + 1);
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
        repeatedAlone: isRepeatedAlone(step, repeats),
      })),
    },
    stepNumbers: new Map(steps.map((step, position) => [step.messageIndex, position + 1])),
  };
}
