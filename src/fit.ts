import { Decoder, Stream, type LapMesg, type RecordMesg } from "@garmin/fitsdk";
import { unzipSync } from "fflate";
import { followedWorkout, type FollowedWorkout } from "./fit-workout.js";
import { formatPace, paceSecondsPerKm, round } from "./units.js";
import type { Workout } from "./workout.js";

const STEP_SPORTS = new Set(["running", "walking", "hiking"]);
const MIN_MOVING_SPEED = 0.5;
const MAX_RECORD_GAP_S = 30;
const MIN_DECOUPLING_S = 20 * 60;
const REST_SPEED = 1000 / 540;
const MIN_REST_S = 30;

export const EFFORT_DISTANCES = [
  { label: "1k", meters: 1000 },
  { label: "1 mile", meters: 1609.344 },
  { label: "5k", meters: 5000 },
  { label: "10k", meters: 10000 },
  { label: "half marathon", meters: 21097.5 },
  { label: "marathon", meters: 42195 },
] as const;

export type Lap = {
  index: number;
  trigger: string | null;
  duration_s: number | null;
  distance_m: number | null;
  avg_pace_s_per_km: number | null;
  avg_pace: string | null;
  avg_hr: number | null;
  max_hr: number | null;
  avg_cadence: number | null;
  cadence_unit: "spm" | "rpm";
  avg_power_w: number | null;
  workout_step: number | null;
};

export function fitFromZip(zip: Uint8Array): Uint8Array {
  const fitEntries = Object.entries(unzipSync(zip)).filter(([name]) => name.toLowerCase().endsWith(".fit"));
  const [entry] = fitEntries;
  if (entry === undefined || fitEntries.length !== 1) {
    throw new Error(`Expected exactly one .fit file in the activity archive, found ${String(fitEntries.length)}`);
  }
  return entry[1];
}

function lapCadence(lap: LapMesg, stepSport: boolean): number | null {
  const cadence = lap.avgRunningCadence ?? lap.avgCadence;
  if (cadence === undefined) return null;
  const precise = cadence + (lap.avgFractionalCadence ?? 0);
  return stepSport ? round(precise * 2) : round(precise);
}

function decode(fit: Uint8Array) {
  const decoder = new Decoder(Stream.fromByteArray(fit));
  if (!decoder.checkIntegrity()) throw new Error("FIT file failed its integrity check");
  const { messages, errors } = decoder.read();
  if (errors.length > 0) throw new Error(`FIT decoding failed: ${errors.map(String).join("; ")}`);
  return messages;
}

type FitMessages = ReturnType<typeof decode>;

export function parseLaps(fit: Uint8Array): Lap[] {
  return lapsFrom(decode(fit), null);
}

function isStepSport(messages: FitMessages): boolean {
  return STEP_SPORTS.has(String(messages.sessionMesgs?.[0]?.sport));
}

function lapsFrom(messages: FitMessages, followed: FollowedWorkout | null): Lap[] {
  return (messages.lapMesgs ?? []).map((lap, position) => {
    const stepSport = STEP_SPORTS.has(String(lap.sport ?? messages.sessionMesgs?.[0]?.sport));
    const pace = stepSport ? paceSecondsPerKm(lap.enhancedAvgSpeed ?? lap.avgSpeed) : null;
    return {
      index: position + 1,
      trigger: lap.lapTrigger === undefined ? null : String(lap.lapTrigger),
      duration_s: lap.totalTimerTime === undefined ? null : round(lap.totalTimerTime, 1),
      distance_m: lap.totalDistance === undefined ? null : round(lap.totalDistance, 1),
      avg_pace_s_per_km: pace,
      avg_pace: formatPace(pace),
      avg_hr: lap.avgHeartRate ?? null,
      max_hr: lap.maxHeartRate ?? null,
      avg_cadence: lapCadence(lap, stepSport),
      cadence_unit: stepSport ? "spm" : "rpm",
      avg_power_w: lap.avgPower ?? null,
      workout_step: followed?.stepNumbers.get(lap.wktStepIndex) ?? null,
    };
  });
}

export type ParsedActivityFile = { laps: Lap[]; analysis: RunAnalysis | null; workout: Workout | null };

export class UnreadableActivityFile extends Error {}

function messagesFromZip(zip: Uint8Array): FitMessages {
  try {
    return decode(fitFromZip(zip));
  } catch (error) {
    throw new UnreadableActivityFile(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export function parseActivityFile(zip: Uint8Array): ParsedActivityFile {
  const messages = messagesFromZip(zip);
  const followed = followedWorkout(messages, isStepSport(messages));
  return { laps: lapsFrom(messages, followed), analysis: analysisFrom(messages), workout: followed?.workout ?? null };
}

export type RunAnalysis = {
  moving_minutes: number;
  efficiency_factor: number | null;
  ef_first_half: number | null;
  ef_second_half: number | null;
  decoupling_pct: number | null;
  hr_drift_bpm: number | null;
  pace_variability_pct: number | null;
  best_efforts: BestEffort[];
  note: string | null;
};

export type BestEffort = { meters: number; seconds: number };

type TimedRecord = RecordMesg & { timestamp: Date };
type Segment = { seconds: number; heartRate: number; metersPerMinute: number };
type Point = { seconds: number; meters: number };

function timedRecords(records: RecordMesg[]): TimedRecord[] {
  return records
    .filter((record): record is TimedRecord => record.timestamp instanceof Date)
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
}

function distancePoints(records: TimedRecord[]): Point[] {
  const points: Point[] = [];
  for (const record of records) {
    const meters = record.distance;
    const seconds = record.timestamp.getTime() / 1000;
    const last = points.at(-1);
    if (meters === undefined || (last !== undefined && (seconds <= last.seconds || meters < last.meters))) continue;
    points.push({ seconds, meters });
  }
  return points;
}

function isSlow(from: Point, to: Point): boolean {
  return (to.meters - from.meters) / (to.seconds - from.seconds) < REST_SPEED;
}

function restFreeBlocks(points: Point[]): Point[][] {
  const blocks: Point[][] = [];
  let blockStart = 0;
  let index = 0;
  while (index < points.length - 1) {
    let end = index;
    while (end < points.length - 1 && isSlow(points[end] as Point, points[end + 1] as Point)) end++;
    if (end === index) {
      index++;
      continue;
    }
    if ((points[end] as Point).seconds - (points[index] as Point).seconds >= MIN_REST_S) {
      blocks.push(points.slice(blockStart, index + 1));
      blockStart = end;
    }
    index = end;
  }
  blocks.push(points.slice(blockStart));
  return blocks;
}

function fastestWindow(block: Point[], meters: number): number | null {
  let fastest: number | null = null;
  let end = 0;
  for (const start of block) {
    const target = start.meters + meters;
    while (end < block.length && (block[end] as Point).meters < target) end++;
    const after = block[end];
    const before = block[end - 1];
    if (after === undefined || before === undefined) break;
    const arrival = before.seconds + ((after.seconds - before.seconds) * (target - before.meters)) / (after.meters - before.meters);
    const seconds = arrival - start.seconds;
    if (fastest === null || seconds < fastest) fastest = seconds;
  }
  return fastest;
}

function bestEfforts(records: TimedRecord[]): BestEffort[] {
  const blocks = restFreeBlocks(distancePoints(records));
  return EFFORT_DISTANCES.flatMap(({ meters }) => {
    const times = blocks.flatMap((block) => fastestWindow(block, meters) ?? []);
    return times.length === 0 ? [] : [{ meters, seconds: round(Math.min(...times), 1) }];
  });
}

function movingSegments(timed: TimedRecord[]): Segment[] {
  return timed.slice(0, -1).flatMap((record, index) => {
    const next = timed[index + 1];
    const seconds = next === undefined ? 0 : (next.timestamp.getTime() - record.timestamp.getTime()) / 1000;
    const speed = record.enhancedSpeed ?? record.speed;
    const heartRate = record.heartRate;
    if (seconds <= 0 || seconds > MAX_RECORD_GAP_S || speed === undefined || speed < MIN_MOVING_SPEED) return [];
    if (heartRate === undefined) return [];
    return [{ seconds, heartRate, metersPerMinute: speed * 60 }];
  });
}

function splitAt(segments: Segment[], seconds: number): [Segment[], Segment[]] {
  const first: Segment[] = [];
  const second: Segment[] = [];
  let elapsed = 0;
  for (const segment of segments) {
    const before = Math.min(segment.seconds, Math.max(0, seconds - elapsed));
    if (before > 0) first.push({ ...segment, seconds: before });
    if (segment.seconds > before) second.push({ ...segment, seconds: segment.seconds - before });
    elapsed += segment.seconds;
  }
  return [first, second];
}

function timeWeighted(segments: Segment[]) {
  const seconds = segments.reduce((sum, segment) => sum + segment.seconds, 0);
  const average = (value: (segment: Segment) => number) =>
    segments.reduce((sum, segment) => sum + segment.seconds * value(segment), 0) / seconds;
  const speed = average((segment) => segment.metersPerMinute);
  const heartRate = average((segment) => segment.heartRate);
  const speedSd = Math.sqrt(average((segment) => (segment.metersPerMinute - speed) ** 2));
  return { seconds, speed, heartRate, efficiency: speed / heartRate, speedVariation: speedSd / speed };
}

export function analyseRun(fit: Uint8Array): RunAnalysis | null {
  return analysisFrom(decode(fit));
}

function analysisFrom(messages: FitMessages): RunAnalysis | null {
  if (!isStepSport(messages)) return null;
  const records = timedRecords(messages.recordMesgs ?? []);
  const segments = movingSegments(records);
  const efforts = bestEfforts(records);
  const whole = timeWeighted(segments);
  if (segments.length === 0) {
    return {
      moving_minutes: 0,
      efficiency_factor: null,
      ef_first_half: null,
      ef_second_half: null,
      decoupling_pct: null,
      hr_drift_bpm: null,
      pace_variability_pct: null,
      best_efforts: efforts,
      note: "No moving records with both speed and heart rate, for example a treadmill run without speed or a run without heart rate.",
    };
  }
  const longEnough = whole.seconds >= MIN_DECOUPLING_S;
  const [firstHalf, secondHalf] = splitAt(segments, whole.seconds / 2).map(timeWeighted) as [
    ReturnType<typeof timeWeighted>,
    ReturnType<typeof timeWeighted>,
  ];
  return {
    moving_minutes: round(whole.seconds / 60, 1),
    efficiency_factor: round(whole.efficiency, 2),
    ef_first_half: longEnough ? round(firstHalf.efficiency, 2) : null,
    ef_second_half: longEnough ? round(secondHalf.efficiency, 2) : null,
    decoupling_pct: longEnough
      ? round(((firstHalf.efficiency - secondHalf.efficiency) / firstHalf.efficiency) * 100, 1)
      : null,
    hr_drift_bpm: longEnough ? round(secondHalf.heartRate - firstHalf.heartRate, 1) : null,
    pace_variability_pct: round(whole.speedVariation * 100, 1),
    best_efforts: efforts,
    note: longEnough ? null : "Decoupling needs at least 20 minutes of moving time.",
  };
}
