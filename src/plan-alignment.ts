import type { Lap } from "./fit.js";
import { sumOfLaps, type ComparedStep, type Effort, type StepLength } from "./workout.js";

export type PlanBlock = { repeat: number; steps: Omit<ComparedStep, "reps">[] };

const INTERVAL_TOLERANCE = 0.1;
const OTHER_TOLERANCE = 0.5;
const MIN_INTERVALS_FOUND = 0.5;

type Slot = { step: number; isInterval: boolean; length: StepLength; canBeSkipped: boolean };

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
        canBeSkipped: repeat > 1 && rep === repeat - 1 && index === steps.length - 1 && isRest(type),
      })),
    ).flat();
  });
}

function fit(slot: Slot, laps: Lap[]): "short" | "fits" | "long" {
  if (slot.length.unit === "other") return "fits";
  const share = sumOfLaps(laps, slot.length.unit === "s" ? "duration_s" : "distance_m") / slot.length.value;
  const tolerance = slot.isInterval ? INTERVAL_TOLERANCE : OTHER_TOLERANCE;
  if (share < 1 - tolerance) return "short";
  return share > 1 + tolerance ? "long" : "fits";
}

function lapsCovered(efforts: Effort[]): number {
  return efforts.reduce((count, effort) => count + effort.laps.length, 0);
}

function better(a: Effort[], b: Effort[] | null): Effort[] {
  if (b === null) return a;
  if (a.length !== b.length) return a.length > b.length ? a : b;
  return lapsCovered(a) >= lapsCovered(b) ? a : b;
}

function bestAlignment(slots: Slot[], laps: Lap[]): Effort[] | null {
  const known = new Map<string, Effort[] | null>();
  const from = (slotIndex: number, lapIndex: number): Effort[] | null => {
    const slot = slots[slotIndex];
    if (slot === undefined || lapIndex === laps.length) return [];
    const key = `${String(slotIndex)}:${String(lapIndex)}`;
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    let best = slot.canBeSkipped ? from(slotIndex + 1, lapIndex) : null;
    for (let end = lapIndex + 1; end <= laps.length; end++) {
      const candidate = laps.slice(lapIndex, end);
      const match = fit(slot, candidate);
      if (match === "long") break;
      const stoppedHere = match === "short" && end === laps.length;
      const rest = match === "fits" ? from(slotIndex + 1, end) : stoppedHere ? [] : null;
      if (rest !== null) best = better([{ step: slot.step, laps: candidate }, ...rest], best);
    }
    known.set(key, best);
    return best;
  };
  return from(0, 0);
}

export function alignToPlan(blocks: PlanBlock[], laps: Lap[]): Effort[] | null {
  const slots = slotsOf(blocks);
  if (laps.length === 0) return null;
  if (slots.length === 1) return [{ step: 1, laps }];
  const efforts = bestAlignment(slots, laps);
  if (efforts === null) return null;
  const intervals = new Set(slots.filter((slot) => slot.isInterval).map((slot) => slot.step));
  const planned = slots.filter((slot) => slot.isInterval).length;
  const found = efforts.filter((effort) => intervals.has(effort.step)).length;
  return found < planned * MIN_INTERVALS_FOUND ? null : efforts;
}
