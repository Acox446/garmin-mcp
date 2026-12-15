import type { GarminData } from "./data.js";
import type { RunAnalysis } from "./fit.js";
import type { SummarizedActivity } from "./garmin/schemas.js";
import { round } from "./units.js";
import { activityListItem, activityPaceSeconds } from "./views.js";

type Compared = { summary: SummarizedActivity; analysis: RunAnalysis | null };

async function summaries(data: GarminData, ids: number[]): Promise<SummarizedActivity[]> {
  const found: SummarizedActivity[] = [];
  for (const id of ids) found.push((await data.activity(id)).summary);
  return found;
}

async function analysisOf(data: GarminData, summary: SummarizedActivity): Promise<RunAnalysis | null> {
  if (summary.manualActivity === true) return null;
  return (await data.activityFile(summary.activityId)).analysis;
}

function analysisFields(analysis: RunAnalysis | null) {
  if (analysis === null) return {};
  const { efficiency_factor, decoupling_pct, hr_drift_bpm, pace_variability_pct } = analysis;
  return { efficiency_factor, decoupling_pct, hr_drift_bpm, pace_variability_pct };
}

const DIFFERENCE_DECIMALS = [
  ["duration_s", 0],
  ["distance_km", 2],
  ["avg_pace_slower_s_per_km", 0],
  ["avg_hr", 0],
  ["max_hr", 0],
  ["training_load", 1],
  ["efficiency_factor", 2],
] as const;

type DifferenceField = (typeof DIFFERENCE_DECIMALS)[number][0];

function comparedValues({ summary, analysis }: Compared): Record<DifferenceField, number | null | undefined> {
  const item = activityListItem(summary);
  return {
    duration_s: item.duration_s,
    distance_km: item.distance_km,
    avg_pace_slower_s_per_km: activityPaceSeconds(summary),
    avg_hr: item.avg_hr,
    max_hr: item.max_hr,
    training_load: item.training_load,
    efficiency_factor: analysis?.efficiency_factor,
  };
}

function differenceFrom(first: Compared, activity: Compared) {
  const base = comparedValues(first);
  const values = comparedValues(activity);
  const differences = DIFFERENCE_DECIMALS.flatMap(([field, decimals]): [DifferenceField, number][] => {
    const value = values[field];
    const baseValue = base[field];
    return typeof value === "number" && typeof baseValue === "number" ? [[field, round(value - baseValue, decimals)]] : [];
  });
  return { id: activity.summary.activityId, ...Object.fromEntries(differences) };
}

function differencesFromFirst([first, ...rest]: Compared[]) {
  return first === undefined ? [] : rest.map((activity) => differenceFrom(first, activity));
}

export async function compareActivities(data: GarminData, ids: number[]) {
  const compared = await Promise.all(
    (await summaries(data, ids)).map(async (summary) => ({ summary, analysis: await analysisOf(data, summary) })),
  );
  return {
    activities: compared.map(({ summary, analysis }) => ({ ...activityListItem(summary), ...analysisFields(analysis) })),
    differences_from_first: differencesFromFirst(compared),
  };
}
