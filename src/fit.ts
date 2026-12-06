import { Decoder, Stream, type LapMesg } from "@garmin/fitsdk";
import { unzipSync } from "fflate";
import { formatPace, paceSecondsPerKm, round } from "./units.js";

const STEP_SPORTS = new Set(["running", "walking", "hiking"]);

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

export function parseLaps(fit: Uint8Array): Lap[] {
  const decoder = new Decoder(Stream.fromByteArray(fit));
  if (!decoder.checkIntegrity()) throw new Error("FIT file failed its integrity check");
  const { messages, errors } = decoder.read();
  if (errors.length > 0) throw new Error(`FIT decoding failed: ${errors.map(String).join("; ")}`);

  return (messages.lapMesgs ?? []).map((lap, position) => {
    const stepSport = STEP_SPORTS.has(String(lap.sport ?? messages.sessionMesgs?.[0]?.sport));
    const speed = lap.enhancedAvgSpeed ?? lap.avgSpeed;
    const pace = paceSecondsPerKm(speed);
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
