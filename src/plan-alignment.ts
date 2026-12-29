import { sum } from "./analytics/stats.js";
import type { Lap } from "./fit.js";
import type { ComparedStep, Effort, StepLength } from "./workout.js";

export type PlanBlock = { repeat: number; steps: Omit<ComparedStep, "reps">[] };

const LONGEST_REP_SHARE = 1.15;
const SHORTEST_REP_SHARE = 0.5;
const WHOLE_REP_SHARE = 0.85;
const MAX_REP_SPREAD = 1.2;
const MIN_REPS_DONE_SHARE = 0.6;
const MIN_CONTRAST = 1.1;
const FAST_FROM_SHARE_OF_CONTRAST = 0.6;
const MAX_MISPLACED_SHARE = 0.05;
const CLEARLY_CHEAPER_S = 20;
const STEP_SKIPPED_COST_S = 10;
const LAP_LEFT_OVER_COST_S = 5;
const REP_MISFIT_WEIGHT = 0.5;
const OTHER_MISFIT_WEIGHT = 0.1;
const LONGEST_RUN_SHARE = 1.5;
const LONGEST_REST_SHARE = 2;
const LONGEST_OTHER_SHARE = 4;
const EFFORT_LIMITS_TRIED = 6;
const AUTO_LAP = "distance";

type Slot = { step: number; isInterval: boolean; longestShare: number; length: StepLength; slotAfterBlock: number; isFirstRep: boolean };
type MeasuredLap = { lap: Lap; seconds: number; meters: number; intensity: number };
type Alignment = { cost: number; misfit: number; efforts: Effort[]; reps: string };
type Reading = { cost: number; efforts: Effort[]; reps: string };

export function planSteps(blocks: PlanBlock[]): ComparedStep[] {
  return blocks.flatMap(({ repeat, steps }) => steps.map((step) => ({ ...step, reps: repeat })));
}

function longestShare(type: string): number {
  if (type === "interval") return LONGEST_REP_SHARE;
  return type === "recovery" || type === "rest" ? LONGEST_REST_SHARE : LONGEST_OTHER_SHARE;
}

function slotsOf(blocks: PlanBlock[]): Slot[] {
  const slots: Slot[] = [];
  let stepsBefore = 0;
  for (const { repeat, steps } of blocks) {
    const slotAfterBlock = slots.length + repeat * steps.length;
    for (let rep = 0; rep < repeat; rep++) {
      steps.forEach(({ type, length }, index) => {
        slots.push({ step: stepsBefore + index + 1, isInterval: type === "interval", longestShare: longestShare(type), length, slotAfterBlock, isFirstRep: rep === 0 });
      });
    }
    stepsBefore += steps.length;
  }
  return slots;
}

function measuredLaps(laps: Lap[]): MeasuredLap[] {
  const onFoot = laps.some((lap) => lap.avg_pace_s_per_km !== null);
  return laps.map((lap) => {
    const seconds = lap.duration_s ?? 0;
    const meters = lap.distance_m ?? 0;
    const speed = seconds === 0 ? 0 : meters / seconds;
    return { lap, seconds, meters, intensity: onFoot ? speed : (lap.avg_power_w ?? 0) };
  });
}

function mayEndAt({ isInterval, length }: Slot, lap: MeasuredLap, share: number): boolean {
  if (lap.lap.trigger !== AUTO_LAP) return true;
  return length.unit === "m" && (!isInterval || share >= WHOLE_REP_SHARE);
}

function shareOf({ length }: Slot, seconds: number, meters: number): number {
  if (length.unit === "other") return 1;
  return (length.unit === "s" ? seconds : meters) / length.value;
}

function mainLaps(laps: MeasuredLap[]): string {
  const longest = Math.max(...laps.map(({ seconds }) => seconds));
  return laps
    .filter(({ seconds }) => seconds >= longest / 2)
    .map(({ lap }) => lap.index)
    .join(",");
}

function twoCheapest<T extends Reading>(alignments: T[]): T[] {
  const cheapest = new Map<string, T>();
  for (const alignment of alignments.toSorted((a, b) => a.cost - b.cost)) {
    if (!cheapest.has(alignment.reps)) cheapest.set(alignment.reps, alignment);
  }
  return [...cheapest.values()].slice(0, 2);
}

function alignmentsAt(slots: Slot[], laps: MeasuredLap[], fastFrom: number): Alignment[] {
  const known = new Map<number, Alignment[]>();

  function secondsMisplaced(isInterval: boolean, { intensity, seconds }: MeasuredLap): number {
    return intensity >= fastFrom === isInterval ? 0 : seconds;
  }

  function startingWith(slot: Slot, slotIndex: number, lapIndex: number): Alignment[] {
    const alignments: Alignment[] = [];
    let [seconds, meters, misplaced] = [0, 0, 0];
    for (const [offset, lap] of laps.slice(lapIndex).entries()) {
      seconds += lap.seconds;
      meters += lap.meters;
      misplaced += secondsMisplaced(slot.isInterval, lap);
      const share = shareOf(slot, seconds, meters);
      if (share > slot.longestShare) break;
      if (slot.isInterval && share < SHORTEST_REP_SHARE) continue;
      const next = lapIndex + offset + 1;
      if (next < laps.length && !mayEndAt(slot, lap, share)) continue;
      const secondsOff = share === 0 ? 0 : (Math.abs(share - 1) * seconds) / share;
      const misfit = secondsOff * (slot.isInterval ? REP_MISFIT_WEIGHT : OTHER_MISFIT_WEIGHT);
      const covered = laps.slice(lapIndex, next);
      const effort = { step: slot.step, laps: covered.map((each) => each.lap) };
      for (const rest of from(slotIndex + 1, next)) {
        alignments.push({
          cost: misplaced + misfit + rest.cost,
          misfit: misfit + rest.misfit,
          efforts: [effort, ...rest.efforts],
          reps: slot.isInterval ? `${String(slot.step)}:${mainLaps(covered)};${rest.reps}` : rest.reps,
        });
      }
      if (slot.length.unit === "other" && lap.lap.trigger !== AUTO_LAP) break;
    }
    return alignments;
  }

  function from(slotIndex: number, lapIndex: number): Alignment[] {
    const slot = slots[slotIndex];
    if (slot === undefined || lapIndex === laps.length) {
      const leftOver = laps.slice(lapIndex);
      const misfit = leftOver.length * LAP_LEFT_OVER_COST_S;
      return [{ cost: sum(leftOver.map((lap) => secondsMisplaced(false, lap))) + misfit, misfit, efforts: [], reps: "" }];
    }
    const key = slotIndex * (laps.length + 1) + lapIndex;
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    const skipped = slot.isInterval ? [] : from(slotIndex + 1, lapIndex);
    const cheapest = twoCheapest([
      ...startingWith(slot, slotIndex, lapIndex),
      ...skipped.map((rest) => ({ ...rest, cost: rest.cost + STEP_SKIPPED_COST_S, misfit: rest.misfit + STEP_SKIPPED_COST_S })),
      ...(slot.isFirstRep ? [] : from(slot.slotAfterBlock, lapIndex)),
    ]);
    known.set(key, cheapest);
    return cheapest;
  }

  return from(0, 0);
}

function totalSeconds(laps: MeasuredLap[]): number {
  return sum(laps.map(({ seconds }) => seconds));
}

function totalMeters(laps: MeasuredLap[]): number {
  return sum(laps.map(({ meters }) => meters));
}

function typicalIntensity(laps: MeasuredLap[]): number {
  const work = laps.map(({ seconds, intensity }) => seconds * intensity);
  return sum(laps.map(({ intensity }, index) => (work[index] ?? 0) * intensity)) / sum(work);
}

function repsAreAlike(reps: Effort[], laps: MeasuredLap[]): boolean {
  return [...Map.groupBy(reps, (rep) => rep.step).values()].every((repsOfStep) => {
    const intensities = repsOfStep.map((rep) => typicalIntensity(laps.filter(({ lap }) => rep.laps.includes(lap))));
    return Math.max(...intensities) <= Math.min(...intensities) * MAX_REP_SPREAD;
  });
}

function widestIntensityGaps(laps: MeasuredLap[]): number[] {
  const intensities = laps.map(({ intensity }) => intensity).sort((a, b) => a - b);
  const gaps = intensities.slice(1).map((intensity, index) => ({ intensity, width: intensity - (intensities[index] ?? 0) }));
  return gaps
    .sort((a, b) => b.width - a.width)
    .slice(0, EFFORT_LIMITS_TRIED)
    .map(({ intensity }) => intensity);
}

function readingOf({ misfit, efforts, reps }: Alignment, slots: Slot[], laps: MeasuredLap[]): Reading[] {
  const intervalSteps = new Set(slots.filter((slot) => slot.isInterval).map((slot) => slot.step));
  const repsDone = efforts.filter((effort) => intervalSteps.has(effort.step));
  if (repsDone.length < slots.filter((slot) => slot.isInterval).length * MIN_REPS_DONE_SHARE) return [];
  const inReps = new Set(repsDone.flatMap((rep) => rep.laps));
  const { fast = [], easy = [] } = Object.groupBy(laps, ({ lap }) => (inReps.has(lap) ? "fast" : "easy"));
  const allSame = slots.every((slot) => slot.isInterval === slots[0]?.isInterval);
  if (allSame && (fast.length === 0 || easy.length === 0)) return [{ cost: misfit, efforts, reps }];
  if (fast.length === 0 || easy.length === 0) return [];
  const [fastIntensity, easyIntensity] = [typicalIntensity(fast), typicalIntensity(easy)];
  const isClear = fastIntensity >= easyIntensity * MIN_CONTRAST && repsAreAlike(repsDone, laps);
  if (!isClear) return [];
  const fastFrom = easyIntensity + (fastIntensity - easyIntensity) * FAST_FROM_SHARE_OF_CONTRAST;
  const misplaced = totalSeconds([...fast.filter(({ intensity }) => intensity < fastFrom), ...easy.filter(({ intensity }) => intensity >= fastFrom)]);
  return misplaced > totalSeconds(fast) * MAX_MISPLACED_SHARE ? [] : [{ cost: misplaced + misfit, efforts, reps }];
}

export function alignToPlan(blocks: PlanBlock[], laps: Lap[]): Effort[] | null {
  const slots = slotsOf(blocks);
  const [first, ...others] = slots;
  if (first === undefined || laps.length === 0) return null;
  const measured = measuredLaps(laps);
  if (others.length === 0) return alignSingleStep(first, measured);
  const alignments = [0, ...widestIntensityGaps(measured)].flatMap((fastFrom) => alignmentsAt(slots, measured, fastFrom));
  const [best, runnerUp] = twoCheapest(alignments.flatMap((alignment) => readingOf(alignment, slots, measured)));
  if (best === undefined || (runnerUp !== undefined && runnerUp.cost - best.cost < CLEARLY_CHEAPER_S)) return null;
  return best.efforts;
}

function alignSingleStep(slot: Slot, laps: MeasuredLap[]): Effort[] | null {
  const share = shareOf(slot, totalSeconds(laps), totalMeters(laps));
  return share > LONGEST_RUN_SHARE ? null : [{ step: slot.step, laps: laps.map(({ lap }) => lap) }];
}
