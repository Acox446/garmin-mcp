import { sum } from "./analytics/stats.js";
import type { Lap } from "./fit.js";
import type { ComparedStep, Effort, StepLength } from "./workout.js";

export type PlanBlock = { repeat: number; steps: Omit<ComparedStep, "reps">[] };

const LONGEST_REP_SHARE = 1.15;
const SHORTEST_REP_SHARE = 0.5;
const MIN_REPS_DONE_SHARE = 0.6;
const MIN_SPEED_CONTRAST = 1.1;
const FAST_FROM_SHARE_OF_CONTRAST = 0.6;
const MAX_MISPLACED_SHARE = 0.15;
const CLEARLY_CHEAPER_S = 20;
const STEP_SKIPPED_COST_S = 10;
const LAP_LEFT_OVER_COST_S = 5;
const REP_MISFIT_WEIGHT = 0.5;
const OTHER_MISFIT_WEIGHT = 0.1;
const LONGEST_RUN_SHARE = 1.5;
const LONGEST_OTHER_SHARE = 4;
const SPEED_LIMITS_TRIED = 6;
const AUTO_LAP = "distance";

type Slot = { step: number; isInterval: boolean; length: StepLength; slotAfterBlock: number; isFirstRep: boolean };
type TimedLap = { lap: Lap; seconds: number; meters: number; speed: number };
type Alignment = { cost: number; misfit: number; efforts: Effort[]; reps: string };
type Reading = { cost: number; efforts: Effort[]; reps: string };

export function planSteps(blocks: PlanBlock[]): ComparedStep[] {
  return blocks.flatMap(({ repeat, steps }) => steps.map((step) => ({ ...step, reps: repeat })));
}

function slotsOf(blocks: PlanBlock[]): Slot[] {
  const slots: Slot[] = [];
  let stepsBefore = 0;
  for (const { repeat, steps } of blocks) {
    const slotAfterBlock = slots.length + repeat * steps.length;
    for (let rep = 0; rep < repeat; rep++) {
      steps.forEach(({ type, length }, index) => {
        slots.push({ step: stepsBefore + index + 1, isInterval: type === "interval", length, slotAfterBlock, isFirstRep: rep === 0 });
      });
    }
    stepsBefore += steps.length;
  }
  return slots;
}

function timed(lap: Lap): TimedLap {
  const seconds = lap.duration_s ?? 0;
  const meters = lap.distance_m ?? 0;
  return { lap, seconds, meters, speed: seconds === 0 ? 0 : meters / seconds };
}

function shareOf({ length }: Slot, seconds: number, meters: number): number {
  if (length.unit === "other") return 1;
  return (length.unit === "s" ? seconds : meters) / length.value;
}

function mainLaps(laps: TimedLap[]): string {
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

function alignmentsAt(slots: Slot[], laps: TimedLap[], fastFrom: number): Alignment[] {
  const known = new Map<number, Alignment[]>();

  function secondsMisplaced(isInterval: boolean, { speed, seconds }: TimedLap): number {
    return speed >= fastFrom === isInterval ? 0 : seconds;
  }

  function startingWith(slot: Slot, slotIndex: number, lapIndex: number): Alignment[] {
    const alignments: Alignment[] = [];
    let [seconds, meters, misplaced] = [0, 0, 0];
    for (const [offset, lap] of laps.slice(lapIndex).entries()) {
      seconds += lap.seconds;
      meters += lap.meters;
      misplaced += secondsMisplaced(slot.isInterval, lap);
      const share = shareOf(slot, seconds, meters);
      if (share > (slot.isInterval ? LONGEST_REP_SHARE : LONGEST_OTHER_SHARE)) break;
      if (slot.isInterval && share < SHORTEST_REP_SHARE) continue;
      const next = lapIndex + offset + 1;
      if (slot.length.unit === "other" && next < laps.length && lap.lap.trigger === AUTO_LAP) continue;
      const secondsOff = share === 0 ? 0 : (Math.abs(share - 1) * seconds) / share;
      const misfit = secondsOff * (slot.isInterval ? REP_MISFIT_WEIGHT : OTHER_MISFIT_WEIGHT);
      const covered = laps.slice(lapIndex, next);
      const effort = { step: slot.step, laps: covered.map((each) => each.lap) };
      for (const rest of from(slotIndex + 1, next)) {
        alignments.push({
          cost: misplaced + misfit + rest.cost,
          misfit: misfit + rest.misfit,
          efforts: [effort, ...rest.efforts],
          reps: slot.isInterval ? `${mainLaps(covered)};${rest.reps}` : rest.reps,
        });
      }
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

function totalSeconds(laps: TimedLap[]): number {
  return sum(laps.map(({ seconds }) => seconds));
}

function totalMeters(laps: TimedLap[]): number {
  return sum(laps.map(({ meters }) => meters));
}

function speedPerMeterCovered(laps: TimedLap[]): number {
  return sum(laps.map(({ meters, speed }) => meters * speed)) / totalMeters(laps);
}

function widestSpeedGaps(laps: TimedLap[]): number[] {
  const speeds = laps.map(({ speed }) => speed).sort((a, b) => a - b);
  const gaps = speeds.slice(1).map((speed, index) => ({ speed, width: speed - (speeds[index] ?? 0) }));
  return gaps
    .sort((a, b) => b.width - a.width)
    .slice(0, SPEED_LIMITS_TRIED)
    .map(({ speed }) => speed);
}

function readingOf({ misfit, efforts, reps }: Alignment, slots: Slot[], laps: TimedLap[]): Reading[] {
  const intervalSteps = new Set(slots.filter((slot) => slot.isInterval).map((slot) => slot.step));
  const repsDone = efforts.filter((effort) => intervalSteps.has(effort.step));
  if (repsDone.length < slots.filter((slot) => slot.isInterval).length * MIN_REPS_DONE_SHARE) return [];
  const inReps = new Set(repsDone.flatMap((rep) => rep.laps));
  const { fast = [], easy = [] } = Object.groupBy(laps, ({ lap }) => (inReps.has(lap) ? "fast" : "easy"));
  const allSame = slots.every((slot) => slot.isInterval === slots[0]?.isInterval);
  if (allSame && (fast.length === 0 || easy.length === 0)) return [{ cost: misfit, efforts, reps }];
  if (fast.length === 0 || easy.length === 0) return [];
  const [fastSpeed, easySpeed] = [speedPerMeterCovered(fast), speedPerMeterCovered(easy)];
  if (fastSpeed < easySpeed * MIN_SPEED_CONTRAST) return [];
  const fastFrom = easySpeed + (fastSpeed - easySpeed) * FAST_FROM_SHARE_OF_CONTRAST;
  const misplaced = totalSeconds([...fast.filter(({ speed }) => speed < fastFrom), ...easy.filter(({ speed }) => speed >= fastFrom)]);
  return misplaced > totalSeconds(fast) * MAX_MISPLACED_SHARE ? [] : [{ cost: misplaced + misfit, efforts, reps }];
}

export function alignToPlan(blocks: PlanBlock[], laps: Lap[]): Effort[] | null {
  const slots = slotsOf(blocks);
  const [first, ...others] = slots;
  if (first === undefined || laps.length === 0) return null;
  const timedLaps = laps.map(timed);
  if (others.length === 0) return alignSingleStep(first, timedLaps);
  const alignments = [0, ...widestSpeedGaps(timedLaps)].flatMap((fastFrom) => alignmentsAt(slots, timedLaps, fastFrom));
  const [best, runnerUp] = twoCheapest(alignments.flatMap((alignment) => readingOf(alignment, slots, timedLaps)));
  if (best === undefined || (runnerUp !== undefined && runnerUp.cost - best.cost < CLEARLY_CHEAPER_S)) return null;
  return best.efforts;
}

function alignSingleStep(slot: Slot, laps: TimedLap[]): Effort[] | null {
  const share = shareOf(slot, totalSeconds(laps), totalMeters(laps));
  return share > LONGEST_RUN_SHARE ? null : [{ step: slot.step, laps: laps.map(({ lap }) => lap) }];
}
