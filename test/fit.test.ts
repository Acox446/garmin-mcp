import { readFileSync } from "node:fs";
import { Decoder, Encoder, Profile, Stream, type FileIdMesg, type LapMesg, type RecordMesg, type SessionMesg } from "@garmin/fitsdk";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { analyseRun, fitFromZip, parseLaps } from "../src/fit.js";

const runFit = new Uint8Array(readFileSync(new URL("fixtures/run-14-laps.fit", import.meta.url)));

describe("parseLaps on a real 14-lap run", () => {
  const laps = parseLaps(runFit);

  it("returns every lap in order with 1-based indexes", () => {
    expect(laps.map((lap) => lap.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  });

  it("reports the auto-lap distance trigger and the closing session-end lap", () => {
    expect(laps.slice(0, 13).every((lap) => lap.trigger === "distance")).toBe(true);
    expect(laps[13]?.trigger).toBe("sessionEnd");
  });

  it("computes duration, distance, pace, heart rate and step cadence for the first lap", () => {
    expect(laps[0]).toEqual({
      index: 1,
      trigger: "distance",
      duration_s: 349.8,
      distance_m: 1000,
      avg_pace_s_per_km: 350,
      avg_pace: "5:50/km",
      avg_hr: 142,
      max_hr: 157,
      avg_cadence: 155,
      cadence_unit: "spm",
    });
  });

  it("handles the short final lap", () => {
    expect(laps[13]).toMatchObject({ distance_m: 85.7, duration_s: 26.1, avg_pace: "5:04/km", avg_hr: 169 });
  });

  it("sums lap distances to the run's total", () => {
    const total = laps.reduce((sum, lap) => sum + (lap.distance_m ?? 0), 0);
    expect(total).toBeCloseTo(13085.7, 0);
  });
});

function withSport(fit: Uint8Array, sport: NonNullable<LapMesg["sport"]>): Uint8Array {
  const { messages } = new Decoder(Stream.fromByteArray(fit)).read();
  const encoder = new Encoder();
  for (const fileId of messages.fileIdMesgs ?? []) encoder.onMesg(Profile.MesgNum["FILE_ID"] ?? 0, fileId);
  for (const lap of messages.lapMesgs ?? []) {
    const racketLap: LapMesg = { ...lap, sport };
    encoder.onMesg(Profile.MesgNum["LAP"] ?? 0, racketLap);
  }
  for (const session of messages.sessionMesgs ?? []) {
    const racketSession: SessionMesg = { ...session, sport };
    encoder.onMesg(Profile.MesgNum["SESSION"] ?? 0, racketSession);
  }
  return encoder.close();
}

describe("parseLaps for sports without pace", () => {
  it("leaves pace empty and reports cadence in rpm for a racket sport", () => {
    const [lap] = parseLaps(withSport(runFit, "racket"));
    expect(lap).toMatchObject({ avg_pace_s_per_km: null, avg_pace: null, cadence_unit: "rpm", avg_hr: 142 });
  });
});

describe("fitFromZip", () => {
  it("extracts the single .fit file from a Garmin original-file archive", () => {
    const zip = zipSync({ "25310231686_ACTIVITY.fit": runFit });
    expect(fitFromZip(zip)).toEqual(runFit);
  });

  it("rejects an archive without a .fit file", () => {
    const zip = zipSync({ "activity.gpx": new TextEncoder().encode("<gpx/>") });
    expect(() => fitFromZip(zip)).toThrow(/found 0/);
  });
});

it("rejects a corrupted FIT file", () => {
  const corrupted = runFit.slice();
  corrupted[200] = (corrupted[200] ?? 0) ^ 0xff;
  expect(() => parseLaps(corrupted)).toThrow(/integrity/);
});

type RecordSpec = { seconds: number; heartRate?: number; speed: number };

function runFile(records: RecordSpec[], sport: NonNullable<LapMesg["sport"]> = "running"): Uint8Array {
  const start = Date.parse("2026-12-06T11:33:10Z");
  const encoder = new Encoder();
  const fileId: FileIdMesg = { type: "activity", manufacturer: "garmin", timeCreated: new Date(start) };
  encoder.onMesg(Profile.MesgNum["FILE_ID"] ?? 0, fileId);
  let distance = 0;
  let previous: RecordSpec | undefined;
  for (const spec of records) {
    distance += previous === undefined ? 0 : previous.speed * (spec.seconds - previous.seconds);
    previous = spec;
    const record: RecordMesg = { timestamp: new Date(start + spec.seconds * 1000), enhancedSpeed: spec.speed, distance };
    if (spec.heartRate !== undefined) record.heartRate = spec.heartRate;
    encoder.onMesg(Profile.MesgNum["RECORD"] ?? 0, record);
  }
  const session: SessionMesg = { sport, timestamp: new Date(start) };
  encoder.onMesg(Profile.MesgNum["SESSION"] ?? 0, session);
  return encoder.close();
}

function steadyRun(minutes: number, firstHalfHr: number, secondHalfHr: number, everySeconds = 1): RecordSpec[] {
  const total = minutes * 60;
  return Array.from({ length: Math.floor(total / everySeconds) + 1 }, (_, index) => {
    const seconds = index * everySeconds;
    return { seconds, heartRate: seconds < total / 2 ? firstHalfHr : secondHalfHr, speed: 3 };
  });
}

describe("analyseRun", () => {
  it("computes efficiency, decoupling and heart-rate drift between the two halves of a steady run", () => {
    const analysis = analyseRun(runFile(steadyRun(30, 150, 165)));
    expect(analysis).toMatchObject({
      moving_minutes: 30,
      efficiency_factor: 1.14,
      ef_first_half: 1.2,
      ef_second_half: 1.09,
      decoupling_pct: 9.1,
      hr_drift_bpm: 15,
      pace_variability_pct: 0,
    });
  });

  it("weights by time, not by number of samples, as smart recording logs unevenly", () => {
    const sparseSecondHalf = steadyRun(30, 150, 165).filter((record) => record.seconds < 900 || record.seconds % 5 === 0);
    expect(analyseRun(runFile(sparseSecondHalf))).toMatchObject({ efficiency_factor: 1.14, decoupling_pct: 9.1, hr_drift_bpm: 15 });
  });

  it("leaves out pauses", () => {
    const records = steadyRun(30, 150, 150).map((record) =>
      record.seconds > 600 && record.seconds < 900 ? { ...record, speed: 0 } : record,
    );
    expect(analyseRun(runFile(records))?.moving_minutes).toBe(25);
  });

  it("needs 20 minutes of moving time for decoupling", () => {
    expect(analyseRun(runFile(steadyRun(15, 150, 160)))).toMatchObject({
      moving_minutes: 15,
      decoupling_pct: null,
      note: "Decoupling needs at least 20 minutes of moving time.",
    });
  });

  it("does not analyse sports other than running, walking and hiking", () => {
    expect(analyseRun(runFile(steadyRun(30, 150, 160), "racket"))).toBeNull();
  });
});

function stretches(...parts: [seconds: number, speed: number][]): RecordSpec[] {
  const records: RecordSpec[] = [];
  let clock = 0;
  for (const [seconds, speed] of parts) {
    for (let tick = 0; tick < seconds; tick++) records.push({ seconds: clock + tick, heartRate: 150, speed });
    clock += seconds;
  }
  records.push({ seconds: clock, heartRate: 150, speed: 0 });
  return records;
}

function effortsOf(records: RecordSpec[]): [number, number][] {
  return (analyseRun(runFile(records))?.best_efforts ?? []).map(({ meters, seconds }) => [meters, seconds]);
}

describe("best efforts", () => {
  it("finds the fastest window for each distance the run covers", () => {
    expect(effortsOf(stretches([600, 3], [600, 4], [600, 3]))).toEqual([
      [1000, 250],
      [1609.344, 402.3],
      [5000, 1466.7],
    ]);
  });

  it("does not let a window span a standing rest", () => {
    const reps = stretches([300, 4], [120, 0], [300, 4], [120, 0], [300, 4], [120, 0], [300, 4], [120, 0], [300, 4]);
    expect(effortsOf(reps)).toEqual([[1000, 250]]);
  });

  it("does not let a window span a walked recovery or an auto-pause gap", () => {
    const walked = stretches([1500, 4], [60, 1.5], [1500, 4]);
    expect(effortsOf(walked).find(([meters]) => meters === 10000)).toBeUndefined();
    const paused = stretches([1500, 4], [120, 0], [1500, 4]).filter((record) => record.seconds <= 1500 || record.seconds >= 1620);
    expect(effortsOf(paused).find(([meters]) => meters === 10000)).toBeUndefined();
  });

  it("ignores a rest at the very start of the run", () => {
    expect(effortsOf(stretches([120, 0], [600, 4]))).toEqual([
      [1000, 250],
      [1609.344, 402.3],
    ]);
  });

  it("keeps a stop of up to 29 seconds but not one of 30", () => {
    const tenK = (stop: number) => effortsOf(stretches([1500, 4], [stop, 0], [1500, 4])).find(([meters]) => meters === 10000);
    expect(tenK(29)).toEqual([10000, 2529]);
    expect(tenK(30)).toBeUndefined();
  });

  it("keeps a short stop, such as a traffic light, inside the window", () => {
    const efforts = effortsOf(stretches([1500, 4], [20, 0], [1500, 4]));
    expect(efforts.find(([meters]) => meters === 10000)).toEqual([10000, 2520]);
  });

  it("finds efforts in a run without heart rate", () => {
    const records = stretches([600, 4]).map(({ seconds, speed }) => ({ seconds, speed }));
    expect(analyseRun(runFile(records))).toMatchObject({
      efficiency_factor: null,
      best_efforts: [
        { meters: 1000, seconds: 250 },
        { meters: 1609.344, seconds: 402.3 },
      ],
    });
  });
});
