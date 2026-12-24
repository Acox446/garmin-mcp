import { median, quantile } from "./stats.js";

type MarkedValue = { marked: boolean; value: number };

const BLOCK_DAYS = 3;
const RESAMPLES = 2000;
const SEED = 20_261_224;
const TAIL = 0.05;

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function medianDifference(days: MarkedValue[]): number | null {
  const withEvent = median(days.filter((day) => day.marked).map((day) => day.value));
  const without = median(days.filter((day) => !day.marked).map((day) => day.value));
  return withEvent === null || without === null ? null : withEvent - without;
}

export function blockBootstrapInterval(days: MarkedValue[]): { low: number; high: number } {
  const random = seededRandom(SEED);
  const differences: number[] = [];
  while (differences.length < RESAMPLES) {
    const sample = Array.from({ length: Math.ceil(days.length / BLOCK_DAYS) }, () => {
      const start = Math.floor(random() * days.length);
      return Array.from({ length: BLOCK_DAYS }, (_, offset) => days[(start + offset) % days.length] as MarkedValue);
    })
      .flat()
      .slice(0, days.length);
    const difference = medianDifference(sample);
    if (difference !== null) differences.push(difference);
  }
  return { low: quantile(differences, TAIL) as number, high: quantile(differences, 1 - TAIL) as number };
}
