import { dayCount } from "./dates.js";
import type { Db } from "./db.js";
import { formatPace, mapPresent, round } from "./units.js";
import { formatDuration } from "./views.js";

export type RaceGoal = { id: number; name: string | null; date: string; distanceM: number; targetS: number | null };
type GoalRow = { id: number; name: string | null; date: string; distance_m: number; target_s: number | null };

const DURATION = /^(?:(\d+):)?([0-5]?\d):([0-5]\d)$/;

export function parseDuration(value: string): number | null {
  const match = DURATION.exec(value.trim());
  if (match === null) return null;
  const [, hours = "0", minutes = "0", seconds = "0"] = match;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function toGoal(row: GoalRow): RaceGoal {
  return { id: row.id, name: row.name, date: row.date, distanceM: row.distance_m, targetS: row.target_s };
}

export class GoalStore {
  constructor(private readonly db: Db) {}

  add(goal: Omit<RaceGoal, "id">): RaceGoal {
    const row = this.db
      .prepare<[string | null, string, number, number | null, number], GoalRow>(
        "INSERT INTO race_goals (name, date, distance_m, target_s, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id, name, date, distance_m, target_s",
      )
      .get(goal.name, goal.date, goal.distanceM, goal.targetS, Date.now());
    if (row === undefined) throw new Error("Saving the race goal failed");
    return toGoal(row);
  }

  all(): RaceGoal[] {
    return this.db
      .prepare<[], GoalRow>("SELECT id, name, date, distance_m, target_s FROM race_goals ORDER BY date, id")
      .all()
      .map(toGoal);
  }

  remove(id: number): boolean {
    return this.db.prepare("DELETE FROM race_goals WHERE id = ?").run(id).changes > 0;
  }
}

export function raceGoalView(goal: RaceGoal, today: string) {
  return {
    id: goal.id,
    name: goal.name,
    date: goal.date,
    distance_km: round(goal.distanceM / 1000, 3),
    target_time: formatDuration(goal.targetS),
    target_pace: mapPresent(goal.targetS, (seconds) => formatPace(round(seconds / (goal.distanceM / 1000)))),
    days_to_go: dayCount({ start: today, end: goal.date }) - 1,
  };
}
