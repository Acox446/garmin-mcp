import { z } from "zod";

const num = z.number().nullish();

const exerciseSetSchema = z.looseObject({
  category: z.string().nullish(),
  subCategory: z.string().nullish(),
  reps: num,
  sets: num,
  volume: num,
  duration: num,
  maxWeight: num,
});

export const summarizedActivitySchema = z.looseObject({
  activityId: z.number(),
  startTimeGMT: z.string(),
  activityType: z.looseObject({ typeKey: z.string() }),
  duration: num,
  movingDuration: num,
  elapsedDuration: num,
  distance: num,
  averageSpeed: num,
  averageHR: num,
  maxHR: num,
  calories: num,
  hrTimeInZone_1: num,
  hrTimeInZone_2: num,
  hrTimeInZone_3: num,
  hrTimeInZone_4: num,
  hrTimeInZone_5: num,
  totalSets: num,
  activeSets: num,
  totalReps: num,
  summarizedExerciseSets: z.array(exerciseSetSchema).nullish(),
  manualActivity: z.boolean().nullish(),
});
export type SummarizedActivity = z.infer<typeof summarizedActivitySchema>;

export const activityDetailSchema = z.looseObject({
  activityId: z.number(),
  activityTypeDTO: z.looseObject({ typeKey: z.string() }),
  summaryDTO: z.looseObject({ startTimeGMT: z.string() }),
  splitSummaries: z.array(z.looseObject({})).nullish(),
});
export type ActivityDetail = z.infer<typeof activityDetailSchema>;

export const sleepResponseSchema = z.looseObject({
  calendarDate: z.string().nullable(),
  sleepTimeSeconds: num,
  deepSleepSeconds: num,
  lightSleepSeconds: num,
  remSleepSeconds: num,
  awakeSleepSeconds: num,
  sleepStartTimestampGMT: num,
  sleepEndTimestampGMT: num,
  sleepScores: z.record(z.string(), z.looseObject({ value: num, qualifierKey: z.string().nullish() })).nullish(),
});
export const dailySleepSchema = sleepResponseSchema.extend({ calendarDate: z.string() });
export type DailySleep = z.infer<typeof dailySleepSchema>;

export const hrvSummarySchema = z.looseObject({
  calendarDate: z.string(),
  lastNightAvg: num,
  weeklyAvg: num,
  lastNight5MinHigh: num,
  status: z.string().nullish(),
});
export type HrvSummary = z.infer<typeof hrvSummarySchema>;

export const hrvDailySummarySchema = z
  .looseObject({
    hrvSummaries: z.array(hrvSummarySchema),
  })
  .nullable();

const valueSchema = z.looseObject({ value: num, goal: num });

export const dailySummarySchema = z.looseObject({
  calendarDate: z.string(),
  heartRate: z.looseObject({ restingValue: num, minValue: num, maxValue: num }).nullish(),
  stress: z.looseObject({ avgLevel: num, maxLevel: num, qualifier: z.string().nullish() }).nullish(),
  bodyBattery: z
    .looseObject({ minValue: num, maxValue: num, chargedValue: num, drainedValue: num, endOfDayValue: num })
    .nullish(),
  movement: z.looseObject({ steps: valueSchema.nullish() }).nullish(),
  intensityMinutes: z.looseObject({ moderate: num, vigorous: num, goal: num }).nullish(),
  includesWellnessData: z.boolean().nullish(),
  wellnessChronology: z.looseObject({ endTimestampGmt: z.string().nullish() }).nullish(),
});
export type DailySummary = z.infer<typeof dailySummarySchema>;

export const dailySummariesSchema = z.looseObject({
  data: z.array(dailySummarySchema),
});

const vo2Schema = z.looseObject({ calendarDate: z.string(), vo2MaxPreciseValue: num, vo2MaxValue: num });

export const maxMetSchema = z.looseObject({
  generic: vo2Schema.nullish(),
  cycling: vo2Schema.nullish(),
});
export type MaxMet = z.infer<typeof maxMetSchema>;

export const heartRateZonesSchema = z.looseObject({
  sport: z.string().nullish(),
  trainingMethod: z.string().nullish(),
  zone1Floor: num,
  zone2Floor: num,
  zone3Floor: num,
  zone4Floor: num,
  zone5Floor: num,
  maxHeartRateUsed: num,
  restingHeartRateUsed: num,
  lactateThresholdHeartRateUsed: num,
});
export type HeartRateZones = z.infer<typeof heartRateZonesSchema>;
