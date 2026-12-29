import type { Lap } from "./fit.js";
import { sumOfLaps, type ComparedStep, type Effort, type StepLength } from "./workout.js";

export type PlanBlock = { repeat: number; steps: Omit<ComparedStep, "reps">[] };

const INTERVAL_TOLERANCE = 0.1;
const OTHER_TOLERANCE = 0.5;
const MIN_INTERVALS_FOUND = 0.6;
const MIN_SHARE_OF_CUT_REP = 0.5;
const STEP_NOT_DONE_COST = 1;
const REP_CUT_SHORT_COST = 1;
const LAP_LEFT_OVER_COST = 0.1;
const CLEARLY_CHEAPER = 0.1;
const AUTO_LAP = "distance";

type Slot = { step: number; isInterval: boolean; length: StepLength; canBeSkipped: boolean; canBeCutShort: boolean };
type Alignment = { cost: number; efforts: Effort[]; intervals: string };

export function planSteps(blocks: PlanBlock[]): ComparedStep[] {
  return blocks.flatMap(({ repeat, steps }) => steps.map((step) => ({ ...step, reps: repeat })));
}

function isRest(type: string): boolean {
  return type === "recovery" || type === "rest";
}

function slotsOf(blocks: PlanBlock[]): Slot[] {
  let stepsBefore = 0;
  return blocks.flatMap(({ repeat, steps }) => {
    const firstStep = stepsBefore + 1;
    stepsBefore += steps.length;
    return Array.from({ length: repeat }, (_, rep) =>
      steps.map(({ type, length }, index) => ({
        step: firstStep + index,
        isInterval: type === "interval",
        length,
        canBeCutShort: repeat > 1 && rep === repeat - 1 && type === "interval",
        canBeSkipped: repeat > 1 && rep === repeat - 1 && index === steps.length - 1 && isRest(type),
      })),
    ).flat();
  });
}

function shareOf(length: StepLength, laps: Lap[]): number {
  if (length.unit === "other") return 1;
  return sumOfLaps(laps, length.unit === "s" ? "duration_s" : "distance_m") / length.value;
}

function mainLaps(laps: Lap[]): number[] {
  const longest = Math.max(...laps.map((lap) => lap.duration_s ?? 0));
  return laps.filter((lap) => (lap.duration_s ?? 0) >= longest / 2).map((lap) => lap.index);
}

function withEffort(slot: Slot, laps: Lap[], cost: number, rest: Alignment): Alignment {
  return {
    cost: cost + rest.cost,
    efforts: [{ step: slot.step, laps }, ...rest.efforts],
    intervals: slot.isInterval ? `${mainLaps(laps).join(",")};${rest.intervals}` : rest.intervals,
  };
}

function twoCheapest(alignments: Alignment[]): Alignment[] {
  const cheapest = new Map<string, Alignment>();
  for (const alignment of alignments.toSorted((a, b) => a.cost - b.cost)) {
    if (!cheapest.has(alignment.intervals)) cheapest.set(alignment.intervals, alignment);
  }
  return [...cheapest.values()].slice(0, 2);
}

function alignmentsStartingWith(slot: Slot, laps: Lap[], restFrom: (lapCount: number) => Alignment[]): Alignment[] {
  const tolerance = slot.isInterval ? INTERVAL_TOLERANCE : OTHER_TOLERANCE;
  const minShare = slot.canBeCutShort ? MIN_SHARE_OF_CUT_REP : 1 - tolerance;
  const alignments: Alignment[] = [];
  for (let count = 1; count <= laps.length; count++) {
    const covered = laps.slice(0, count);
    const share = shareOf(slot.length, covered);
    if (share > 1 + tolerance) break;
    const isLast = count === laps.length;
    if (share >= minShare) {
      const endsUnpressed = slot.length.unit === "other" && !isLast && covered.at(-1)?.trigger === AUTO_LAP;
      const cost = Math.abs(share - 1) + (share < 1 - tolerance ? REP_CUT_SHORT_COST : 0);
      if (!endsUnpressed) alignments.push(...restFrom(count).map((rest) => withEffort(slot, covered, cost, rest)));
    } else if (isLast && (!slot.isInterval || share >= MIN_SHARE_OF_CUT_REP)) {
      alignments.push(...restFrom(count).map((rest) => withEffort(slot, covered, 1 - share, rest)));
    } else if (isLast) {
      alignments.push(...restFrom(count).map((rest) => ({ ...rest, cost: rest.cost + STEP_NOT_DONE_COST })));
    }
  }
  return alignments;
}

function cheapestAlignments(slots: Slot[], laps: Lap[]): Alignment[] {
  const known = new Map<string, Alignment[]>();
  const from = (slotIndex: number, lapIndex: number): Alignment[] => {
    const slot = slots[slotIndex];
    if (slot === undefined) return [{ cost: (laps.length - lapIndex) * LAP_LEFT_OVER_COST, efforts: [], intervals: "" }];
    if (lapIndex === laps.length) return [{ cost: (slots.length - slotIndex) * STEP_NOT_DONE_COST, efforts: [], intervals: "" }];
    const key = `${String(slotIndex)}:${String(lapIndex)}`;
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    const skipped = slot.canBeSkipped ? from(slotIndex + 1, lapIndex) : [];
    const cheapest = twoCheapest([
      ...skipped.map((rest) => ({ ...rest, cost: rest.cost + STEP_NOT_DONE_COST })),
      ...alignmentsStartingWith(slot, laps.slice(lapIndex), (lapCount) => from(slotIndex + 1, lapIndex + lapCount)),
    ]);
    known.set(key, cheapest);
    return cheapest;
  };
  return from(0, 0);
}

function alignSingleStep({ step, length }: Slot, laps: Lap[]): Effort[] | null {
  return shareOf(length, laps) > 1 + OTHER_TOLERANCE ? null : [{ step, laps }];
}

export function alignToPlan(blocks: PlanBlock[], laps: Lap[]): Effort[] | null {
  const slots = slotsOf(blocks);
  const [first, ...others] = slots;
  if (first === undefined || laps.length === 0) return null;
  if (others.length === 0) return alignSingleStep(first, laps);
  const [best, runnerUp] = cheapestAlignments(slots, laps);
  if (best === undefined || (runnerUp !== undefined && runnerUp.cost - best.cost < CLEARLY_CHEAPER)) return null;
  const intervals = new Set(slots.filter((slot) => slot.isInterval).map((slot) => slot.step));
  const planned = slots.filter((slot) => slot.isInterval).length;
  const found = best.efforts.filter((effort) => intervals.has(effort.step)).length;
  return found < planned * MIN_INTERVALS_FOUND ? null : best.efforts;
}
