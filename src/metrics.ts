import type { DailySleep, DailySummary, HrvSummary } from "./garmin/schemas.js";
import { mapPresent } from "./units.js";

export function sleepHours(night: DailySleep): number | null {
  return mapPresent(night.sleepTimeSeconds, (seconds) => seconds / 3600);
}

export function sleepScore(night: DailySleep): number | null | undefined {
  return night.sleepScores?.["overall"]?.value;
}

export function hrvMs(night: HrvSummary): number | null | undefined {
  return night.lastNightAvg;
}

export function restingHr(day: DailySummary): number | null | undefined {
  return day.heartRate?.restingValue;
}

export function averageStress(day: DailySummary): number | null | undefined {
  return day.stress?.avgLevel;
}

export function steps(day: DailySummary): number | null | undefined {
  return day.movement?.steps?.value;
}

export function bodyBatteryMax(day: DailySummary): number | null | undefined {
  return day.bodyBattery?.maxValue;
}
