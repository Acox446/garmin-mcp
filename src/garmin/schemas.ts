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
  activityTrainingLoad: num,
  aerobicTrainingEffect: num,
  anaerobicTrainingEffect: num,
  trainingEffectLabel: z.string().nullish(),
  aerobicTrainingEffectMessage: z.string().nullish(),
  anaerobicTrainingEffectMessage: z.string().nullish(),
  eventType: z.looseObject({ typeKey: z.string().nullish() }).nullish(),
  pr: z.boolean().nullish(),
  elevationGain: num,
  elevationLoss: num,
  avgGradeAdjustedSpeed: num,
  averageRunningCadenceInStepsPerMinute: num,
  avgStrideLength: num,
  avgGroundContactTime: num,
  avgVerticalOscillation: num,
  avgVerticalRatio: num,
  avgPower: num,
  maxPower: num,
  normPower: num,
  differenceBodyBattery: num,
  waterEstimated: num,
  fastestSplit_1000: num,
  fastestSplit_1609: num,
  fastestSplit_5000: num,
  fastestSplit_10000: num,
  fastestSplit_21098: num,
  fastestSplit_42195: num,
});
export type SummarizedActivity = z.infer<typeof summarizedActivitySchema>;

export const activityDetailSchema = z.looseObject({
  activityId: z.number(),
  activityTypeDTO: z.looseObject({ typeKey: z.string() }),
  summaryDTO: z.looseObject({ startTimeGMT: z.string(), directWorkoutRpe: num, directWorkoutFeel: num, directWorkoutComplianceScore: num }),
  splitSummaries: z.array(z.looseObject({})).nullish(),
});
export type ActivityDetail = z.infer<typeof activityDetailSchema>;

const sleepNeedSchema = z.looseObject({ baseline: num, actual: num, feedback: z.string().nullish() });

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
  sleepScoreFeedback: z.string().nullish(),
  napTimeSeconds: num,
  averageRespirationValue: num,
  lowestRespirationValue: num,
  highestRespirationValue: num,
  awakeCount: num,
  avgSleepStress: num,
  avgHeartRate: num,
  sleepNeed: sleepNeedSchema.nullish(),
  nextSleepNeed: sleepNeedSchema.nullish(),
});
export const dailySleepSchema = sleepResponseSchema.extend({ calendarDate: z.string() });
export type DailySleep = z.infer<typeof dailySleepSchema>;

export const hrvSummarySchema = z.looseObject({
  calendarDate: z.string(),
  lastNightAvg: num,
  weeklyAvg: num,
  lastNight5MinHigh: num,
  status: z.string().nullish(),
  feedbackPhrase: z.string().nullish(),
  baseline: z.looseObject({ lowUpper: num, balancedLow: num, balancedUpper: num }).nullish(),
});
export type HrvSummary = z.infer<typeof hrvSummarySchema>;

export const hrvDailySummarySchema = z
  .looseObject({
    hrvSummaries: z.array(hrvSummarySchema),
  })
  .nullable();

const valueSchema = z.looseObject({ value: num, goal: num });

const bodyBatteryEventSchema = z.looseObject({
  eventType: z.string().nullish(),
  eventStartTimeGmt: z.string().nullish(),
  durationInMillis: num,
  bodyBatteryImpact: num,
  shortFeedback: z.string().nullish(),
});
export type BodyBatteryEvent = z.infer<typeof bodyBatteryEventSchema>;

export const dailySummarySchema = z.looseObject({
  calendarDate: z.string(),
  heartRate: z.looseObject({ restingValue: num, minValue: num, maxValue: num }).nullish(),
  stress: z
    .looseObject({
      avgLevel: num,
      maxLevel: num,
      qualifier: z.string().nullish(),
      restDurationInMillis: num,
      lowStressDurationInMillis: num,
      mediumStressDurationInMillis: num,
      highStressDurationInMillis: num,
      activityDurationInMillis: num,
      uncategorizedDurationInMillis: num,
    })
    .nullish(),
  bodyBattery: z
    .looseObject({
      minValue: num,
      maxValue: num,
      chargedValue: num,
      drainedValue: num,
      latestValue: num,
      activityEvents: z.array(bodyBatteryEventSchema).nullish(),
    })
    .nullish(),
  respiration: z.looseObject({ avgValue: num, minValue: num, maxValue: num }).nullish(),
  calories: z.looseObject({ burnedActive: num, burnedTotal: num }).nullish(),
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

export const fitnessAgeSchema = z.looseObject({
  chronologicalAge: num,
  fitnessAge: num,
  previousFitnessAge: num,
  achievableFitnessAge: num,
  components: z.record(z.string(), z.looseObject({ value: num, targetValue: num, potentialAge: num, stale: z.boolean().nullish() })).nullish(),
});
export type FitnessAge = z.infer<typeof fitnessAgeSchema>;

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
