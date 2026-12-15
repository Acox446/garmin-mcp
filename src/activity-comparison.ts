import type { GarminData } from "./data.js";
import { addDays, localToday, type DateRange } from "./dates.js";
import type { RunAnalysis } from "./fit.js";
import type { SummarizedActivity } from "./garmin/schemas.js";
import { round } from "./units.js";
import { readableAnalysis, UNREADABLE } from "./insights.js";
import { activityListItem, activityPaceSeconds, isFootActivity } from "./views.js";

type AnalysisFields = Pick<RunAnalysis, "efficiency_factor" | "decoupling_pct" | "hr_drift_bpm" | "pace_variability_pct" | "note">;
type Compared = { summary: SummarizedActivity; analysis: AnalysisFields | null };

const UNREADABLE_FILE: AnalysisFields = {
  efficiency_factor: null,
  decoupling_pct: null,
  hr_drift_bpm: null,
  pace_variability_pct: null,
  note: "The activity file could not be read, so there is no run analysis.",
};

async function summaries(data: GarminData, ids: number[]): Promise<SummarizedActivity[]> {
  const found: SummarizedActivity[] = [];
  for (const id of ids) found.push(await data.activitySummary(id));
  return found;
}

async function analysisOf(data: GarminData, summary: SummarizedActivity): Promise<AnalysisFields | null> {
  if (summary.manualActivity === true || !isFootActivity(summary)) return null;
  const analysis = await readableAnalysis(data, summary.activityId);
  if (analysis === UNREADABLE) return UNREADABLE_FILE;
  if (analysis === null) return null;
  const { efficiency_factor, decoupling_pct, hr_drift_bpm, pace_variability_pct, note } = analysis;
  return { efficiency_factor, decoupling_pct, hr_drift_bpm, pace_variability_pct, note };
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
    activities: compared.map(({ summary, analysis }) => ({ ...activityListItem(summary), ...analysis })),
    differences_from_first: differencesFromFirst(compared),
  };
}

const SIMILAR_TOLERANCE = 0.2;
const MIN_SIMILAR_DISTANCE_M = 500;
const MAX_MATCHES = 20;

type Bounds = { min: number; max: number };

function toleranceAround(value: number): Bounds {
  return { min: value * (1 - SIMILAR_TOLERANCE), max: value * (1 + SIMILAR_TOLERANCE) };
}

function inBounds(value: number | null | undefined, { min, max }: Bounds): boolean {
  return typeof value === "number" && value >= min && value <= max;
}

function similarityRule(reference: SummarizedActivity) {
  const distance = reference.distance ?? 0;
  if (distance >= MIN_SIMILAR_DISTANCE_M) {
    const bounds = toleranceAround(distance);
    return {
      bounds: { distance_km: { min: round(bounds.min / 1000, 2), max: round(bounds.max / 1000, 2) } },
      isSimilar: (activity: SummarizedActivity) => inBounds(activity.distance, bounds),
    };
  }
  const bounds = toleranceAround(reference.duration ?? 0);
  return {
    bounds: { duration_s: { min: round(bounds.min), max: round(bounds.max) } },
    isSimilar: (activity: SummarizedActivity) => inBounds(activity.duration, bounds),
  };
}

function paceRank(reference: SummarizedActivity, matches: SummarizedActivity[]) {
  const pace = activityPaceSeconds(reference);
  if (pace === null) return {};
  const otherPaces = matches.map(activityPaceSeconds).filter((other) => other !== null);
  return { pace_rank: { rank: 1 + otherPaces.filter((other) => other < pace).length, of: 1 + otherPaces.length } };
}

function newestFirst(a: SummarizedActivity, b: SummarizedActivity): number {
  return b.startTimeGMT.localeCompare(a.startTimeGMT);
}

function matchView(data: GarminData, activity: SummarizedActivity) {
  const { id, date, duration, distance_km, avg_pace, avg_hr, training_load } = activityListItem(activity);
  const analysis = data.cachedActivityFile(activity.activityId)?.analysis;
  return {
    id,
    date,
    duration,
    distance_km,
    avg_pace,
    avg_hr,
    training_load,
    ...(analysis ? { efficiency_factor: analysis.efficiency_factor } : {}),
  };
}

function searchWindow(days: number): DateRange {
  const today = localToday();
  return { start: addDays(today, -(days - 1)), end: today };
}

export async function similarActivities(data: GarminData, id: number, days: number) {
  const window = searchWindow(days);
  const activities = await data.activities(window);
  const reference = activities.find((activity) => activity.activityId === id) ?? (await data.activitySummary(id));
  const type = reference.activityType.typeKey;
  const { bounds, isSimilar } = similarityRule(reference);
  const matches = activities
    .filter((activity) => activity.activityId !== id && activity.activityType.typeKey === type && isSimilar(activity))
    .sort(newestFirst);
  return {
    reference: activityListItem(reference),
    criteria: { type, ...bounds, window },
    matches_total: matches.length,
    matches: matches.slice(0, MAX_MATCHES).map((activity) => matchView(data, activity)),
    ...paceRank(reference, matches),
  };
}
