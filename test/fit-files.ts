import {
  Encoder,
  Profile,
  type FileIdMesg,
  type LapMesg,
  type RecordMesg,
  type SessionMesg,
  type TimeInZoneMesg,
  type WorkoutMesg,
  type WorkoutStepMesg,
  type ZonesTargetMesg,
} from "@garmin/fitsdk";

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

export type LapSpec = { step?: number; seconds: number; meters: number; heartRate?: number; power?: number; trigger?: NonNullable<LapMesg["lapTrigger"]> };

export function workoutFile(steps: WorkoutStepMesg[], laps: LapSpec[], sport: NonNullable<LapMesg["sport"]> = "running"): Uint8Array {
  const timestamp = new Date("2026-12-06T11:33:10Z");
  const encoder = new Encoder();
  const fileId: FileIdMesg = { type: "activity", manufacturer: "garmin", timeCreated: timestamp };
  const workout: WorkoutMesg = { wktName: "Track night", sport, numValidSteps: steps.length };
  const zonesTarget: ZonesTargetMesg = { maxHeartRate: 200, functionalThresholdPower: 300 };
  const zones: TimeInZoneMesg = { referenceMesg: "session", referenceIndex: 0, hrZoneHighBoundary: [115, 142, 158, 168, 177], powerZoneHighBoundary: [0, 165, 225, 270, 315, 360] };
  const session: SessionMesg = { sport, timestamp };
  encoder.onMesg(Profile.MesgNum["FILE_ID"] ?? 0, fileId);
  encoder.onMesg(Profile.MesgNum["ZONES_TARGET"] ?? 0, zonesTarget);
  encoder.onMesg(Profile.MesgNum["TIME_IN_ZONE"] ?? 0, zones);
  encoder.onMesg(Profile.MesgNum["WORKOUT"] ?? 0, workout);
  steps.forEach((step, messageIndex) => {
    const indexedStep: WorkoutStepMesg = { ...step, messageIndex };
    encoder.onMesg(Profile.MesgNum["WORKOUT_STEP"] ?? 0, indexedStep);
  });
  for (const { step, seconds, meters, heartRate, power, trigger } of laps) {
    const lap: LapMesg = { sport, timestamp, totalTimerTime: seconds, totalDistance: meters, enhancedAvgSpeed: meters / seconds };
    if (trigger !== undefined) lap.lapTrigger = trigger;
    if (step !== undefined) lap.wktStepIndex = step;
    if (heartRate !== undefined) lap.avgHeartRate = heartRate;
    if (power !== undefined) lap.avgPower = power;
    encoder.onMesg(Profile.MesgNum["LAP"] ?? 0, lap);
  }
  encoder.onMesg(Profile.MesgNum["SESSION"] ?? 0, session);
  return encoder.close();
}
