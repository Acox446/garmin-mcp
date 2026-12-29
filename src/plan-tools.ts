import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GarminData } from "./data.js";
import { addDays, localToday, TIME_ZONE, type DateRange } from "./dates.js";
import { parseDuration } from "./goals.js";
import type { PlanBlock } from "./plan-alignment.js";
import { outcomesBetween, plannedWorkoutView, planOutcomeView, PLAN_SPORTS, type PlanStore } from "./plans.js";
import { isoDate, json, LOCAL_DELETE, LOCAL_WRITE, READ_ONLY, toRange } from "./tools.js";
import type { StepLength, StepTarget } from "./workout.js";

const TARGET_UNITS = { pace: "s_per_km", heart_rate: "bpm", power: "w", speed: "km_h" } as const;

const targetInput = z
  .object({
    metric: z.enum(["pace", "heart_rate", "power", "speed"]),
    from: z.string(),
    to: z.string(),
  })
  .transform(({ metric, from, to }, context): StepTarget => {
    const read = metric === "pace" ? parseDuration : Number;
    const [low = 0, high = 0] = [read(from) ?? 0, read(to) ?? 0].sort((a, b) => a - b);
    if (low > 0 && Number.isFinite(high)) return { unit: TARGET_UNITS[metric], low, high };
    context.addIssue({ code: "custom", message: 'from and to must be m:ss for pace, such as "3:40", and positive numbers otherwise' });
    return z.NEVER;
  });

const stepInput = z
  .object({
    type: z.enum(["warmup", "interval", "recovery", "rest", "cooldown"]),
    duration: z
      .string()
      .refine((value) => (parseDuration(value) ?? 0) > 0, "duration must look like mm:ss, or h:mm:ss from an hour up")
      .optional(),
    distance_m: z.number().positive().max(1_000_000).optional(),
    target: targetInput.optional(),
  })
  .refine((step) => step.duration === undefined || step.distance_m === undefined, "Give a step a duration or a distance_m, not both")
  .transform(({ type, duration, distance_m, target }) => ({ type, length: stepLength(duration, distance_m), target: target ?? null }));

function stepLength(duration: string | undefined, distanceM: number | undefined): StepLength {
  const seconds = duration === undefined ? null : parseDuration(duration);
  if (seconds !== null) return { unit: "s", value: seconds };
  return distanceM === undefined ? { unit: "other", name: "until lap button" } : { unit: "m", value: distanceM };
}

const stepsInput: z.ZodType<PlanBlock[]> = z
  .array(z.object({ repeat: z.number().int().min(1).max(50).default(1), steps: z.array(stepInput).min(1).max(10) }))
  .max(20);

const plannedWorkoutInput = z.object({
  id: z.number().int().positive().optional().describe("Id of the planned workout to change; leave out to add a new one"),
  date: isoDate.optional().describe(`Day it is planned for, YYYY-MM-DD in ${TIME_ZONE}`),
  sport: z.enum(PLAN_SPORTS).optional(),
  title: z.string().trim().min(1).max(120).optional().describe('Short title, e.g. "6×800 m at 3:45/km"'),
  note: z.string().trim().max(1000).optional().describe("Optional note; an empty one removes it"),
  steps: stepsInput
    .optional()
    .describe(
      'Optional steps in order, in blocks done `repeat` times. A step has a duration (mm:ss, or h:mm:ss from an hour up) or distance_m, or neither to run until the lap button. A target is a range: pace per km as {"metric":"pace","from":"3:40","to":"3:50"}, heart_rate in bpm, power in W, speed in km/h. An empty list removes the steps',
    ),
});

type PlannedWorkoutInput = z.infer<typeof plannedWorkoutInput>;

function savePlan(plans: PlanStore, { id, date, sport, title, note, steps }: PlannedWorkoutInput) {
  if (id === undefined) {
    if (date === undefined || sport === undefined || title === undefined) {
      throw new Error("A new planned workout needs a date, a sport and a title. To change an existing one, pass its id from list_planned_workouts.");
    }
    return plans.add({ date, sport, title, note: note || null, steps: steps ?? [] });
  }
  const saved = plans.find(id);
  if (saved === undefined) throw missingPlan(id);
  const changed = {
    id,
    date: date ?? saved.date,
    sport: sport ?? saved.sport,
    title: title ?? saved.title,
    note: note === undefined ? saved.note : note || null,
    steps: steps ?? saved.steps,
  };
  plans.update(changed);
  return changed;
}

function missingPlan(id: number): Error {
  return new Error(`There is no planned workout ${String(id)}. Use list_planned_workouts to see their ids.`);
}

const LISTED_DAYS = 7;

const listInput = z.object({
  start_date: isoDate.optional().describe(`First day, inclusive, YYYY-MM-DD in ${TIME_ZONE}; defaults to today, or to 6 days before an end_date that has passed`),
  end_date: isoDate.optional().describe("Last day, inclusive, YYYY-MM-DD; defaults to 6 days after start_date"),
});

function plannedRange({ start_date, end_date }: z.infer<typeof listInput>): DateRange {
  const today = localToday();
  const start = start_date ?? (end_date !== undefined && end_date < today ? addDays(end_date, 1 - LISTED_DAYS) : today);
  return toRange({ start_date: start, end_date: end_date ?? addDays(start, LISTED_DAYS - 1) });
}

export function registerPlanTools(server: McpServer, data: GarminData, plans: PlanStore): void {
  server.registerTool(
    "set_planned_workout",
    {
      title: "Set planned workout",
      description:
        "Call when the user plans a workout or agrees to one, or, with its id, to move or change it: fields left out stay as they are. Saved on this server only: it never appears on the watch or in Garmin Connect. Add steps when the session has them, so that get_activity can compare them with the laps afterwards. Returns the saved workout with its id.",
      inputSchema: plannedWorkoutInput,
      annotations: LOCAL_WRITE,
    },
    (input) => json(plannedWorkoutView(savePlan(plans, input))),
  );

  server.registerTool(
    "list_planned_workouts",
    {
      title: "List planned workouts",
      description:
        "Call when the user asks what is planned, or to find a planned workout's id. Returns per workout its date, sport, title, note, steps and status: planned, done (an activity of that sport on the day), moved (one with no plan of its own on another day of the same Monday-to-Sunday week) or skipped, with the activity's id and date. Defaults to today and the next 6 days; at most 92.",
      inputSchema: listInput,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = plannedRange(args);
      const outcomes = await outcomesBetween(data, plans, range, localToday());
      return json({ range, workouts: outcomes.map(planOutcomeView) });
    },
  );

  server.registerTool(
    "delete_planned_workout",
    {
      title: "Delete planned workout",
      description: "Call when the user drops a planned workout. Deletes it by its id from list_planned_workouts.",
      inputSchema: z.object({ id: z.number().int().positive().describe("Planned workout id from list_planned_workouts") }),
      annotations: LOCAL_DELETE,
    },
    ({ id }) => {
      if (!plans.remove(id)) throw missingPlan(id);
      return json({ deleted: id });
    },
  );
}
