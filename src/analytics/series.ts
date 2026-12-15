import { dayCount } from "../dates.js";
import { mean, sum } from "./stats.js";

export type DatedValue = { date: string; value: number };

export const MIN_SLOPE_POINTS = 5;

export function slopePerWeek(points: readonly DatedValue[]): number | null {
  const [first] = points;
  if (first === undefined || points.length < MIN_SLOPE_POINTS) return null;
  const xy = points.map(({ date, value }) => ({ x: dayCount({ start: first.date, end: date }) - 1, y: value }));
  const xMean = sum(xy.map(({ x }) => x)) / xy.length;
  const yMean = sum(xy.map(({ y }) => y)) / xy.length;
  const covariance = sum(xy.map(({ x, y }) => (x - xMean) * (y - yMean)));
  const variance = sum(xy.map(({ x }) => (x - xMean) ** 2));
  return (covariance / variance) * 7;
}

function extreme(points: readonly DatedValue[], beats: (value: number, best: number) => boolean): DatedValue | null {
  return points.reduce<DatedValue | null>((best, point) => (best === null || beats(point.value, best.value) ? point : best), null);
}

export function seriesSummary(points: readonly DatedValue[]) {
  return {
    days_with_data: points.length,
    mean: mean(points.map(({ value }) => value)),
    min: extreme(points, (value, best) => value < best),
    max: extreme(points, (value, best) => value > best),
    latest: points.at(-1) ?? null,
    slope_per_week: slopePerWeek(points),
  };
}
