import { hrvMean7d } from "./analytics/readiness.js";
import { addDays, eachDate, localDateOfGarminGmt, localDateTime, parseGarminGmt, type DateRange } from "./dates.js";
import type {
  ActivityDetail,
  BodyBatteryEvent,
  DailySleep,
  DailySummary,
  FitnessAge,
  HeartRateZones,
  HrvSummary,
  MaxMet,
  SummarizedActivity,
} from "./garmin/schemas.js";
import { formatPace, mapPresent, paceSecondsPerKm, round } from "./units.js";

const LOCATION_FIELD = /latitude|longitude|lat$|long$|lon$|position|location/i;
const SAFE_TEXT_FIELDS = new Set([
  "trainingEffectLabel",
  "aerobicTrainingEffectMessage",
  "anaerobicTrainingEffectMessage",
  "splitType",
]);

function isSafeMetric([key, value]: [string, unknown]): boolean {
  if (typeof value === "number" || typeof value === "boolean") return !LOCATION_FIELD.test(key);
  return typeof value === "string" && SAFE_TEXT_FIELDS.has(key);
}

export function metricFields(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(isSafeMetric));
}

export function formatDuration(seconds: number | null | undefined): string | null {
  return mapPresent(seconds, formatSeconds);
}

function formatSeconds(seconds: number): string {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `${String(hours)}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function km(meters: number | null | undefined): number | null {
  return meters ? round(meters / 1000, 2) : null;
}

const PACED_ACTIVITY = /run|walk|hik/;
const CYCLING_ACTIVITY = /cycl|bik|ride|bmx/;

export function isFootActivity(activity: SummarizedActivity): boolean {
  return PACED_ACTIVITY.test(activity.activityType.typeKey);
}

export function activityPaceSeconds(activity: SummarizedActivity): number | null {
  if (!activity.distance || !isFootActivity(activity)) return null;
  return paceSecondsPerKm(activity.averageSpeed);
}

function garminText(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === "NONE" ? null : value;
}

function rounded(value: number | null | undefined, decimals = 0): number | null {
  return mapPresent(value, (present) => round(present, decimals));
}

const FEEL_LABELS = new Map([
  [0, "very_weak"],
  [25, "weak"],
  [50, "normal"],
  [75, "strong"],
  [100, "very_strong"],
]);

const BEST_EFFORT_SPLITS = [
  ["1k", "fastestSplit_1000"],
  ["1 mile", "fastestSplit_1609"],
  ["5k", "fastestSplit_5000"],
  ["10k", "fastestSplit_10000"],
  ["half marathon", "fastestSplit_21098"],
  ["marathon", "fastestSplit_42195"],
] as const;

function bestEfforts(activity: SummarizedActivity): Record<string, string> | null {
  if (!isFootActivity(activity)) return null;
  const efforts = BEST_EFFORT_SPLITS.flatMap(([distance, field]) => {
    const seconds = activity[field];
    return seconds ? [[distance, formatSeconds(seconds)] as const] : [];
  });
  return efforts.length === 0 ? null : Object.fromEntries(efforts);
}

function runningMetrics(activity: SummarizedActivity) {
  if (!isFootActivity(activity)) return null;
  return {
    grade_adjusted_pace: formatPace(paceSecondsPerKm(activity.avgGradeAdjustedSpeed)),
    cadence_spm: rounded(activity.averageRunningCadenceInStepsPerMinute),
    stride_length_m: mapPresent(activity.avgStrideLength, (cm) => round(cm / 100, 2)),
    ground_contact_ms: rounded(activity.avgGroundContactTime),
    vertical_oscillation_cm: rounded(activity.avgVerticalOscillation, 1),
    vertical_ratio_pct: rounded(activity.avgVerticalRatio, 1),
  };
}

function powerMetrics(activity: SummarizedActivity) {
  return mapPresent(activity.avgPower, (avg) => ({
    avg_w: round(avg),
    max_w: rounded(activity.maxPower),
    normalized_w: rounded(activity.normPower),
  }));
}

function isCyclingActivity(activity: SummarizedActivity): boolean {
  return CYCLING_ACTIVITY.test(activity.activityType.typeKey);
}

function speedKmh(activity: SummarizedActivity): number | null {
  if (!activity.distance || !isCyclingActivity(activity)) return null;
  return rounded(mapPresent(activity.averageSpeed, (speed) => speed * 3.6), 1);
}

function hrZoneSeconds(activity: SummarizedActivity): number[] {
  return [
    activity.hrTimeInZone_1,
    activity.hrTimeInZone_2,
    activity.hrTimeInZone_3,
    activity.hrTimeInZone_4,
    activity.hrTimeInZone_5,
  ].map((seconds) => round(seconds ?? 0));
}

export function totalZoneSeconds(activities: SummarizedActivity[]): number[] {
  return activities
    .map(hrZoneSeconds)
    .reduce((totals, zones) => totals.map((total, index) => total + (zones[index] ?? 0)), [0, 0, 0, 0, 0]);
}

export function activityListItem(activity: SummarizedActivity) {
  return {
    id: activity.activityId,
    date: localDateOfGarminGmt(activity.startTimeGMT),
    start_time: localDateTime(parseGarminGmt(activity.startTimeGMT)),
    type: activity.activityType.typeKey,
    duration_s: mapPresent(activity.duration, (seconds) => round(seconds)),
    duration: formatDuration(activity.duration),
    distance_km: km(activity.distance),
    avg_pace: formatPace(activityPaceSeconds(activity)),
    avg_hr: activity.averageHR ?? null,
    max_hr: activity.maxHR ?? null,
    calories: activity.calories ?? null,
    training_load: rounded(activity.activityTrainingLoad, 1),
    aerobic_te: rounded(activity.aerobicTrainingEffect, 1),
    anaerobic_te: rounded(activity.anaerobicTrainingEffect, 1),
  };
}

export function activityView(summary: SummarizedActivity, detail: ActivityDetail) {
  const zones = hrZoneSeconds(summary);
  const exerciseSets = summary.summarizedExerciseSets ?? [];
  return {
    ...activityListItem(summary),
    hr_zones: zones.map((seconds, index) => ({ zone: index + 1, seconds, duration: formatDuration(seconds) })),
    strength:
      exerciseSets.length === 0
        ? null
        : {
            total_sets: summary.totalSets ?? null,
            active_sets: summary.activeSets ?? null,
            total_reps: summary.totalReps ?? null,
            exercises: exerciseSets.map((set) => ({
              category: set.category ?? null,
              sub_category: set.subCategory ?? null,
              sets: set.sets ?? null,
              reps: set.reps ?? null,
              volume_kg: mapPresent(set.volume, (grams) => round(grams / 1000, 1)),
              max_weight_kg: mapPresent(set.maxWeight, (grams) => round(grams / 1000, 1)),
              duration: formatDuration(mapPresent(set.duration, (ms) => ms / 1000)),
            })),
          },
    moving_duration:
      isFootActivity(summary) || isCyclingActivity(summary) ? formatDuration(summary.movingDuration) : null,
    elapsed_duration: formatDuration(summary.elapsedDuration),
    avg_speed_kmh: speedKmh(summary),
    event_type: summary.eventType?.typeKey ?? null,
    set_personal_record: summary.pr ?? null,
    training: {
      label: garminText(summary.trainingEffectLabel),
      aerobic_message: garminText(summary.aerobicTrainingEffectMessage),
      anaerobic_message: garminText(summary.anaerobicTrainingEffectMessage),
      rpe: mapPresent(detail.summaryDTO.directWorkoutRpe, (rpe) => round(rpe / 10, 1)),
      feel: mapPresent(detail.summaryDTO.directWorkoutFeel, (feel) => FEEL_LABELS.get(feel) ?? null),
    },
    running: runningMetrics(summary),
    power: powerMetrics(summary),
    best_efforts: bestEfforts(summary),
    elevation_gain_m: rounded(summary.elevationGain),
    elevation_loss_m: rounded(summary.elevationLoss),
    body_battery_change: summary.differenceBodyBattery ?? null,
    sweat_loss_ml: rounded(summary.waterEstimated),
    splits: (detail.splitSummaries ?? []).map(metricFields),
  };
}

export function sleepView(night: DailySleep) {
  return {
    date: night.calendarDate,
    total_s: night.sleepTimeSeconds ?? null,
    total: formatDuration(night.sleepTimeSeconds),
    deep_s: night.deepSleepSeconds ?? null,
    light_s: night.lightSleepSeconds ?? null,
    rem_s: night.remSleepSeconds ?? null,
    awake_s: night.awakeSleepSeconds ?? null,
    score: night.sleepScores?.["overall"]?.value ?? null,
    score_quality: night.sleepScores?.["overall"]?.qualifierKey ?? null,
    score_feedback: garminText(night.sleepScoreFeedback),
    score_factors: sleepScoreFactors(night),
    sleep_start: mapPresent(night.sleepStartTimestampGMT, localDateTime),
    sleep_end: mapPresent(night.sleepEndTimestampGMT, localDateTime),
    breathing_per_min: mapPresent(night.averageRespirationValue, (avg) => ({
      avg,
      min: night.lowestRespirationValue ?? null,
      max: night.highestRespirationValue ?? null,
    })),
    avg_sleep_stress: night.avgSleepStress ?? null,
    avg_hr: night.avgHeartRate ?? null,
    awake_count: night.awakeCount ?? null,
    nap_s: night.napTimeSeconds ?? null,
    sleep_need_min: night.sleepNeed?.actual ?? null,
    sleep_need_feedback: garminText(night.sleepNeed?.feedback),
    next_night_sleep_need_min: night.nextSleepNeed?.actual ?? null,
  };
}

export function sleepBriefView(night: DailySleep) {
  const { date, total_s, total, deep_s, light_s, rem_s, awake_s, score, score_quality, sleep_start, sleep_end, sleep_need_min } =
    sleepView(night);
  return { date, total_s, total, deep_s, light_s, rem_s, awake_s, score, score_quality, sleep_start, sleep_end, sleep_need_min };
}

function snakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function sleepScoreFactors(night: DailySleep): Record<string, string | null> | null {
  const factors = Object.entries(night.sleepScores ?? {})
    .filter(([factor]) => factor !== "overall")
    .map(([factor, score]) => [snakeCase(factor), garminText(score.qualifierKey)] as const);
  return factors.length === 0 ? null : Object.fromEntries(factors);
}

export function dailySummaryView(day: DailySummary) {
  return {
    date: day.calendarDate,
    resting_hr: day.heartRate?.restingValue ?? null,
    stress_avg: day.stress?.avgLevel ?? null,
    stress_max: day.stress?.maxLevel ?? null,
    stress_qualifier: day.stress?.qualifier ?? null,
    body_battery_min: day.bodyBattery?.minValue ?? null,
    body_battery_max: day.bodyBattery?.maxValue ?? null,
    body_battery_charged: day.bodyBattery?.chargedValue ?? null,
    body_battery_drained: day.bodyBattery?.drainedValue ?? null,
    steps: day.movement?.steps?.value ?? null,
    step_goal: day.movement?.steps?.goal ?? null,
    intensity_minutes_moderate: day.intensityMinutes?.moderate ?? null,
    intensity_minutes_vigorous: day.intensityMinutes?.vigorous ?? null,
    intensity_minutes_weekly_goal: day.intensityMinutes?.goal ?? null,
    breathing_per_min: mapPresent(day.respiration?.avgValue, (avg) => ({
      avg,
      min: day.respiration?.minValue ?? null,
      max: day.respiration?.maxValue ?? null,
    })),
    stress_minutes: mapPresent(day.stress, stressMinutes),
    body_battery_latest: day.bodyBattery?.latestValue ?? null,
    body_battery_events: (day.bodyBattery?.activityEvents ?? []).map(bodyBatteryEventView),
    calories_active: day.calories?.burnedActive ?? null,
    calories_total: day.calories?.burnedTotal ?? null,
  };
}

export function dailySummaryBriefView(day: DailySummary) {
  const {
    date,
    resting_hr,
    stress_avg,
    body_battery_min,
    body_battery_max,
    body_battery_latest,
    steps,
    intensity_minutes_moderate,
    intensity_minutes_vigorous,
    calories_active,
    calories_total,
  } = dailySummaryView(day);
  return {
    date,
    resting_hr,
    stress_avg,
    body_battery_min,
    body_battery_max,
    body_battery_latest,
    steps,
    intensity_minutes_moderate,
    intensity_minutes_vigorous,
    calories_active,
    calories_total,
  };
}

function minutes(milliseconds: number | null | undefined): number | null {
  return mapPresent(milliseconds, (ms) => round(ms / 60_000));
}

function stressMinutes(stress: NonNullable<DailySummary["stress"]>) {
  if (stress.restDurationInMillis === null || stress.restDurationInMillis === undefined) return null;
  return {
    rest: minutes(stress.restDurationInMillis),
    low: minutes(stress.lowStressDurationInMillis),
    medium: minutes(stress.mediumStressDurationInMillis),
    high: minutes(stress.highStressDurationInMillis),
    activity: minutes(stress.activityDurationInMillis),
    uncategorized: minutes(stress.uncategorizedDurationInMillis),
  };
}

function bodyBatteryEventView(event: BodyBatteryEvent) {
  return {
    type: event.eventType ?? null,
    start: mapPresent(event.eventStartTimeGmt, (gmt) => localDateTime(parseGarminGmt(gmt))),
    duration_min: minutes(event.durationInMillis),
    impact: event.bodyBatteryImpact ?? null,
    feedback: garminText(event.shortFeedback),
  };
}

const HRV_ROLLING_LEAD_IN_DAYS = 6;

export function hrvFetchRange(range: DateRange): DateRange {
  return { start: addDays(range.start, -HRV_ROLLING_LEAD_IN_DAYS), end: range.end };
}

export function hrvDays(nights: HrvSummary[], range: DateRange) {
  return hrvView(nights, eachDate(hrvFetchRange(range))).slice(HRV_ROLLING_LEAD_IN_DAYS);
}

export function hrvView(nights: HrvSummary[], dates: string[]) {
  const byDate = new Map(nights.map((night) => [night.calendarDate, night]));
  return dates.map((date, index) => {
    const night = byDate.get(date);
    const window = dates
      .slice(Math.max(0, index - 6), index + 1)
      .map((windowDate) => byDate.get(windowDate)?.lastNightAvg)
      .filter((value): value is number => typeof value === "number");
    return {
      date,
      last_night_avg_ms: night?.lastNightAvg ?? null,
      last_night_5min_high_ms: night?.lastNight5MinHigh ?? null,
      garmin_weekly_avg_ms: night?.weeklyAvg ?? null,
      status: garminText(night?.status),
      garmin_feedback: garminText(night?.feedbackPhrase),
      garmin_baseline: mapPresent(night?.baseline, (baseline) => ({
        low_below_ms: baseline.lowUpper ?? null,
        balanced_from_ms: baseline.balancedLow ?? null,
        balanced_to_ms: baseline.balancedUpper ?? null,
      })),
      rolling_7_night_mean_ms: hrvMean7d(window),
      rolling_7_night_count: window.length,
    };
  });
}

export function vo2maxView(record: MaxMet) {
  return {
    date: record.generic?.calendarDate ?? record.cycling?.calendarDate ?? null,
    running_or_generic: record.generic?.vo2MaxPreciseValue ?? record.generic?.vo2MaxValue ?? null,
    cycling: record.cycling?.vo2MaxPreciseValue ?? record.cycling?.vo2MaxValue ?? null,
  };
}

export function fitnessAgeView(answer: FitnessAge) {
  return mapPresent(answer.fitnessAge, (age) => ({
    fitness_age: round(age, 1),
    chronological_age: answer.chronologicalAge ?? null,
    previous: rounded(answer.previousFitnessAge, 1),
    achievable: rounded(answer.achievableFitnessAge, 1),
    based_on: Object.fromEntries(
      Object.entries(answer.components ?? {}).map(([name, { value, targetValue, potentialAge, stale }]) => [
        snakeCase(name),
        { value: value ?? null, target: targetValue ?? null, potential_age: rounded(potentialAge, 1), out_of_date: stale ?? null },
      ]),
    ),
  }));
}

export function hrZonesView(zones: HeartRateZones) {
  const floors = [zones.zone1Floor, zones.zone2Floor, zones.zone3Floor, zones.zone4Floor, zones.zone5Floor];
  return {
    sport: zones.sport ?? null,
    method: zones.trainingMethod ?? null,
    max_hr: zones.maxHeartRateUsed ?? null,
    resting_hr: zones.restingHeartRateUsed ?? null,
    lactate_threshold_hr: zones.lactateThresholdHeartRateUsed ?? null,
    zones: floors.map((floor, index) => {
      const nextFloor = floors[index + 1];
      return {
        zone: index + 1,
        min_bpm: floor ?? null,
        max_bpm: index === 4 ? (zones.maxHeartRateUsed ?? null) : nextFloor ? nextFloor - 1 : null,
      };
    }),
  };
}
