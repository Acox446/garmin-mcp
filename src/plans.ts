import type { GarminData } from "./data.js";
import { addDays, dayCount, localDateOfGarminGmt, mondayOf, within, type DateRange } from "./dates.js";
import type { Db } from "./db.js";
import type { SummarizedActivity } from "./garmin/schemas.js";
import { readableFile, UNREADABLE } from "./insights.js";
import { alignToPlan, planSteps, type PlanBlock } from "./plan-alignment.js";
import { mapPresent } from "./units.js";
import { lengthText, targetText, workoutComparison } from "./workout.js";

export const PLAN_SPORTS = ["running", "cycling", "swimming", "walking", "hiking", "strength", "hiit", "racket", "other"] as const;
export type PlanSport = (typeof PLAN_SPORTS)[number];

const SPORT_TYPES: [PlanSport, RegExp][] = [
  ["running", /run/],
  ["cycling", /^(?!motor).*(cycl|bik|ride|bmx)/],
  ["swimming", /swim/],
  ["walking", /walk/],
  ["hiking", /hik/],
  ["strength", /strength/],
  ["hiit", /hiit/],
  ["racket", /paddel|padel|tennis|squash|badminton|pickleball|racket|racquet/],
];

export type PlannedWorkout = {
  id: number;
  date: string;
  sport: PlanSport;
  title: string;
  note: string | null;
  steps: PlanBlock[];
};
type PlanRow = Omit<PlannedWorkout, "steps"> & { steps: string };

const COLUMNS = "id, date, sport, title, note, steps";

function toPlan(row: PlanRow): PlannedWorkout {
  return { ...row, steps: JSON.parse(row.steps) as PlanBlock[] };
}

export class PlanStore {
  constructor(private readonly db: Db) {}

  add({ date, sport, title, note, steps }: Omit<PlannedWorkout, "id">): PlannedWorkout {
    const row = this.db
      .prepare<[string, string, string, string | null, string, number], PlanRow>(
        `INSERT INTO planned_workouts (date, sport, title, note, steps, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
      )
      .get(date, sport, title, note, JSON.stringify(steps), Date.now());
    if (row === undefined) throw new Error("Saving the planned workout failed");
    return toPlan(row);
  }

  update({ id, date, sport, title, note, steps }: PlannedWorkout): void {
    this.db
      .prepare("UPDATE planned_workouts SET date = ?, sport = ?, title = ?, note = ?, steps = ? WHERE id = ?")
      .run(date, sport, title, note, JSON.stringify(steps), id);
  }

  find(id: number): PlannedWorkout | undefined {
    const row = this.db.prepare<[number], PlanRow>(`SELECT ${COLUMNS} FROM planned_workouts WHERE id = ?`).get(id);
    return row === undefined ? undefined : toPlan(row);
  }

  between({ start, end }: DateRange): PlannedWorkout[] {
    return this.db
      .prepare<[string, string], PlanRow>(`SELECT ${COLUMNS} FROM planned_workouts WHERE date BETWEEN ? AND ? ORDER BY date, id`)
      .all(start, end)
      .map(toPlan);
  }

  remove(id: number): boolean {
    return this.db.prepare("DELETE FROM planned_workouts WHERE id = ?").run(id).changes > 0;
  }
}

type PlanStatus = "done" | "moved" | "skipped" | "planned";
export type PlanOutcome = { plan: PlannedWorkout; status: PlanStatus; activity: SummarizedActivity | null };

function sportOf(activity: SummarizedActivity): PlanSport {
  return SPORT_TYPES.find(([, types]) => types.test(activity.activityType.typeKey))?.[0] ?? "other";
}

function dateOf(activity: SummarizedActivity): string {
  return localDateOfGarminGmt(activity.startTimeGMT);
}

function longestFirst(a: SummarizedActivity, b: SummarizedActivity): number {
  return (b.duration ?? 0) - (a.duration ?? 0);
}

function startOrder(a: SummarizedActivity, b: SummarizedActivity): number {
  return a.startTimeGMT.localeCompare(b.startTimeGMT);
}

function daysApart(a: string, b: string): number {
  return Math.abs(dayCount({ start: a, end: b }) - 1);
}

function outcomesOfOneWeekAndSport(plans: PlannedWorkout[], activities: SummarizedActivity[], today: string): PlanOutcome[] {
  const matches = new Map<PlannedWorkout, SummarizedActivity>();
  for (const [date, plansOfDay] of Map.groupBy(plans, (plan) => plan.date)) {
    const sameDay = activities.filter((activity) => dateOf(activity) === date).sort(longestFirst);
    sameDay
      .slice(0, plansOfDay.length)
      .sort(startOrder)
      .forEach((activity, index) => matches.set(plansOfDay[index] as PlannedWorkout, activity));
  }
  const free = new Set(activities.filter((activity) => ![...matches.values()].includes(activity)));
  for (const plan of plans) {
    if (matches.has(plan) || plan.date >= today) continue;
    const distance = (activity: SummarizedActivity) => daysApart(plan.date, dateOf(activity));
    const [nearest] = [...free].sort((a, b) => distance(a) - distance(b) || longestFirst(a, b));
    if (nearest === undefined) continue;
    free.delete(nearest);
    matches.set(plan, nearest);
  }
  return plans.map((plan) => {
    const activity = matches.get(plan) ?? null;
    if (activity === null) return { plan, status: plan.date < today ? "skipped" : "planned", activity };
    return { plan, status: dateOf(activity) === plan.date ? "done" : "moved", activity };
  });
}

export function planOutcomes(plans: PlannedWorkout[], activities: SummarizedActivity[], today: string): PlanOutcome[] {
  const weekAndSport = (date: string, sport: PlanSport) => `${mondayOf(date)} ${sport}`;
  const activitiesByGroup = Map.groupBy(activities, (activity) => weekAndSport(dateOf(activity), sportOf(activity)));
  return [...Map.groupBy(plans, (plan) => weekAndSport(plan.date, plan.sport))]
    .flatMap(([group, plansOfGroup]) => outcomesOfOneWeekAndSport(plansOfGroup, activitiesByGroup.get(group) ?? [], today))
    .sort((a, b) => a.plan.date.localeCompare(b.plan.date) || a.plan.id - b.plan.id);
}

export async function outcomesBetween(data: GarminData, plans: PlanStore, range: DateRange, today: string): Promise<PlanOutcome[]> {
  if (plans.between(range).length === 0) return [];
  const weeks = { start: mondayOf(range.start), end: addDays(mondayOf(range.end), 6) };
  const activities = await data.activities(weeks);
  return planOutcomes(plans.between(weeks), activities, today).filter(({ plan }) => within(range, plan.date));
}

export function plannedWorkoutView({ steps, ...plan }: PlannedWorkout) {
  return {
    ...plan,
    steps: steps.map((block) => ({
      repeat: block.repeat,
      steps: block.steps.map(({ type, length, target }) => ({ type, length: lengthText(length), target: mapPresent(target, targetText) })),
    })),
  };
}

function matchView({ status, activity }: PlanOutcome) {
  return { status, activity_id: activity?.activityId ?? null, activity_date: mapPresent(activity, dateOf) };
}

export function planOutcomeView(outcome: PlanOutcome) {
  return { ...plannedWorkoutView(outcome.plan), ...matchView(outcome) };
}

export function weekPlanReport(outcomes: PlanOutcome[]) {
  if (outcomes.length === 0) return null;
  const count = (status: PlanStatus) => outcomes.filter((outcome) => outcome.status === status).length;
  return {
    total: outcomes.length,
    done: count("done"),
    moved: count("moved"),
    skipped: count("skipped"),
    still_to_do: count("planned"),
    workouts: outcomes.map((outcome) => {
      const { id, date, sport, title } = outcome.plan;
      return { id, date, sport, title, ...matchView(outcome) };
    }),
  };
}

async function comparisonWithPlan(data: GarminData, activityId: number, blocks: PlanBlock[]) {
  if (blocks.length === 0) return { steps: [] };
  const file = await readableFile(data, activityId);
  if (file === UNREADABLE) return { note: "The activity file could not be read, so the planned steps cannot be compared." };
  const efforts = alignToPlan(blocks, file.laps);
  if (efforts === null) return { note: "The laps of this activity do not line up with the planned steps, or do so in more than one way, so they cannot be compared." };
  return workoutComparison(planSteps(blocks), file.laps, efforts);
}

export async function planOfActivity(data: GarminData, plans: PlanStore, activity: SummarizedActivity, today: string) {
  const monday = mondayOf(dateOf(activity));
  const outcomes = await outcomesBetween(data, plans, { start: monday, end: addDays(monday, 6) }, today);
  const outcome = outcomes.find((candidate) => candidate.activity?.activityId === activity.activityId);
  if (outcome === undefined) return null;
  const { id, date, title, note } = outcome.plan;
  return { id, date, title, plan_note: note, status: outcome.status, ...(await comparisonWithPlan(data, activity.activityId, outcome.plan.steps)) };
}
