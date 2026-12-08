import { Decoder, Stream, type LapMesg, type RecordMesg } from "@garmin/fitsdk";
import { unzipSync } from "fflate";
import { formatPace, paceSecondsPerKm, round } from "./units.js";

const STEP_SPORTS = new Set(["running", "walking", "hiking"]);
const MIN_MOVING_SPEED = 0.5;
const MAX_RECORD_GAP_S = 30;
const MIN_DECOUPLING_S = 20 * 60;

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
  return lapsFrom(decode(fit));
}

function lapsFrom(messages: FitMessages): Lap[] {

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
    };
  });
}

export type ParsedActivityFile = { laps: Lap[]; analysis: RunAnalysis | null };

export function parseActivityFile(zip: Uint8Array): ParsedActivityFile {
  const messages = decode(fitFromZip(zip));
  return { laps: lapsFrom(messages), analysis: analysisFrom(messages) };
}

export type RunAnalysis = {
  moving_minutes: number;
  efficiency_factor: number | null;
  ef_first_half: number | null;
  ef_second_half: number | null;
  decoupling_pct: number | null;
  hr_drift_bpm: number | null;
  pace_variability_pct: number | null;
  note: string | null;
};

type Segment = { seconds: number; heartRate: number; metersPerMinute: number };

function movingSegments(records: RecordMesg[]): Segment[] {
  const timed = records
    .filter((record): record is RecordMesg & { timestamp: Date } => record.timestamp instanceof Date)
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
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
  if (!STEP_SPORTS.has(String(messages.sessionMesgs?.[0]?.sport))) return null;
  const segments = movingSegments(messages.recordMesgs ?? []);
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
    note: longEnough ? null : "Decoupling needs at least 20 minutes of moving time.",
  };
}
