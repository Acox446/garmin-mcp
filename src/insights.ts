import { trainingLoad } from "./analytics/load.js";
import type { GarminData } from "./data.js";
import { addDays, type DateRange } from "./dates.js";

const LOOKBACK_DAYS = 180;

function lookback(asOf: string): DateRange {
  return { start: addDays(asOf, -(LOOKBACK_DAYS - 1)), end: asOf };
}

async function historyStart(data: GarminData, asOf: string): Promise<string> {
  const days = await data.daily("daily_summary", lookback(asOf));
  return days.find((day) => day.includesWellnessData)?.calendarDate ?? asOf;
}

export async function trainingLoadReport(data: GarminData, asOf: string) {
  const [activities, start] = await Promise.all([data.activities(lookback(asOf)), historyStart(data, asOf)]);
  return trainingLoad({ asOf, historyStart: start, activities });
}
