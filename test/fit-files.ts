import { Encoder, Profile, type FileIdMesg, type LapMesg, type RecordMesg, type SessionMesg } from "@garmin/fitsdk";

export type RecordSpec = { seconds: number; heartRate?: number; speed: number };

export function runFile(records: RecordSpec[], sport: NonNullable<LapMesg["sport"]> = "running"): Uint8Array {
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

export function steadyRun(minutes: number, firstHalfHr: number, secondHalfHr: number, everySeconds = 1): RecordSpec[] {
  const total = minutes * 60;
  return Array.from({ length: Math.floor(total / everySeconds) + 1 }, (_, index) => {
    const seconds = index * everySeconds;
    return { seconds, heartRate: seconds < total / 2 ? firstHalfHr : secondHalfHr, speed: 3 };
  });
}
