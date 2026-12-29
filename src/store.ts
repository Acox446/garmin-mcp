import { z } from "zod";
import { addDays, eachDate, localDateOfGarminGmt, localMidnight, type DateRange } from "./dates.js";
import type { Db } from "./db.js";
import type { Lap, ParsedActivityFile, RunAnalysis } from "./fit.js";
import {
  activityDetailSchema,
  dailySleepSchema,
  dailySummarySchema,
  hrvSummarySchema,
  maxMetSchema,
  summarizedActivitySchema,
  type ActivityDetail,
  type SummarizedActivity,
} from "./garmin/schemas.js";
import type { Workout } from "./workout.js";

export const DAILY_SCHEMAS = {
  sleep: dailySleepSchema,
  hrv: hrvSummarySchema,
  daily_summary: dailySummarySchema,
  vo2max: maxMetSchema,
};
export type DailyKind = keyof typeof DAILY_SCHEMAS;
export type DailyRecord<K extends DailyKind> = z.infer<(typeof DAILY_SCHEMAS)[K]>;
export type FetchKind = DailyKind | "activities";

export type StoredActivity = {
  summary: SummarizedActivity;
  file: ParsedActivityFile | null;
  fileError: string | null;
};

const FINALITY_LAG_DAYS = 7;

function isFinal(date: string, fetchedAt: number | null | undefined): boolean {
  return (fetchedAt ?? 0) >= localMidnight(addDays(date, 1 + FINALITY_LAG_DAYS));
}

export const REUSE_FETCH_MS = 60_000;

function isFreshFetch(fetchedAt: number | undefined, now: number): boolean {
  return fetchedAt !== undefined && fetchedAt <= now && now - fetchedAt < REUSE_FETCH_MS;
}

const LAST_SYNC_RUN = "last_sync_run";

const syncRunSchema = z.object({
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  failures: z.number(),
  error: z.string().nullable(),
});
export type SyncRun = z.infer<typeof syncRunSchema>;

export type NewestDates = Record<"activity" | DailyKind, string | null>;

const HAS_WATCH_DATA = "json_extract(data, '$.includesWellnessData') = 1";

type ActivityRow = {
  summary: string;
  laps: string | null;
  analysis: string | null;
  workout: string | null;
  file_parsed_at: number | null;
  file_error: string | null;
};

export class Store {
  constructor(private readonly db: Db) {}

  replaceActivities({ start, end }: DateRange, activities: SummarizedActivity[]): void {
    const upsert = this.db.prepare(`
      INSERT INTO activities (id, start_date, summary) VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET start_date = excluded.start_date, summary = excluded.summary
    `);
    const existing = this.db.prepare<[string, string], { id: number }>(
      "SELECT id FROM activities WHERE start_date BETWEEN ? AND ?",
    );
    const remove = this.db.prepare("DELETE FROM activities WHERE id = ?");
    this.db.transaction(() => {
      const returned = new Set(activities.map((activity) => activity.activityId));
      for (const { id } of existing.all(start, end)) if (!returned.has(id)) remove.run(id);
      for (const activity of activities) {
        upsert.run(activity.activityId, localDateOfGarminGmt(activity.startTimeGMT), JSON.stringify(activity));
      }
    })();
  }

  activitiesBetween({ start, end }: DateRange): SummarizedActivity[] {
    const rows = this.db
      .prepare<[string, string], { summary: string }>(
        "SELECT summary FROM activities WHERE start_date BETWEEN ? AND ? ORDER BY start_date, id",
      )
      .all(start, end);
    return rows.map((row) => summarizedActivitySchema.parse(JSON.parse(row.summary)));
  }

  activity(id: number): StoredActivity | undefined {
    const row = this.db
      .prepare<[number], ActivityRow>(
        "SELECT summary, laps, analysis, workout, file_parsed_at, file_error FROM activities WHERE id = ?",
      )
      .get(id);
    if (row === undefined) return undefined;
    return {
      summary: summarizedActivitySchema.parse(JSON.parse(row.summary)),
      file:
        row.file_parsed_at === null || row.laps === null || row.analysis === null || row.workout === null
          ? null
          : {
              laps: JSON.parse(row.laps) as Lap[],
              analysis: JSON.parse(row.analysis) as RunAnalysis | null,
              workout: JSON.parse(row.workout) as Workout | null,
            },
      fileError: row.file_error,
    };
  }

  finalDetail(id: number): ActivityDetail | undefined {
    const row = this.db
      .prepare<[number], { start_date: string; detail: string | null; detail_fetched_at: number | null }>(
        "SELECT start_date, detail, detail_fetched_at FROM activities WHERE id = ?",
      )
      .get(id);
    if (row === undefined || row.detail === null || !isFinal(row.start_date, row.detail_fetched_at)) return undefined;
    return activityDetailSchema.parse(JSON.parse(row.detail));
  }

  activityIdsToParse({ start, end }: DateRange): number[] {
    const rows = this.db
      .prepare<[string, string], { id: number; summary: string }>(
        "SELECT id, summary FROM activities WHERE file_parsed_at IS NULL AND file_error IS NULL AND start_date BETWEEN ? AND ? ORDER BY start_date, id",
      )
      .all(start, end);
    return rows
      .filter((row) => summarizedActivitySchema.parse(JSON.parse(row.summary)).manualActivity !== true)
      .map((row) => row.id);
  }

  setActivityDetail(id: number, detail: ActivityDetail, fetchedAt: number): void {
    this.db
      .prepare("UPDATE activities SET detail = ?, detail_fetched_at = ? WHERE id = ?")
      .run(JSON.stringify(detail), fetchedAt, id);
  }

  setActivityFile(id: number, file: ParsedActivityFile, parsedAt: number): void {
    this.db
      .prepare("UPDATE activities SET laps = ?, analysis = ?, workout = ?, file_parsed_at = ?, file_error = NULL WHERE id = ?")
      .run(JSON.stringify(file.laps), JSON.stringify(file.analysis), JSON.stringify(file.workout), parsedAt, id);
  }

  setActivityFileError(id: number, error: string): void {
    this.db.prepare("UPDATE activities SET file_error = ? WHERE id = ?").run(error, id);
  }

  forgetDetailsAndFileErrors({ start, end }: DateRange): void {
    this.db
      .prepare("UPDATE activities SET detail = NULL, detail_fetched_at = NULL, file_error = NULL WHERE start_date BETWEEN ? AND ?")
      .run(start, end);
  }

  replaceDaily<K extends DailyKind>(kind: K, { start, end }: DateRange, records: { date: string; data: DailyRecord<K> }[]): void {
    const remove = this.db.prepare("DELETE FROM daily_records WHERE kind = ? AND date BETWEEN ? AND ?");
    const upsert = this.db.prepare(`
      INSERT INTO daily_records (kind, date, data) VALUES (?, ?, ?)
      ON CONFLICT (kind, date) DO UPDATE SET data = excluded.data
    `);
    this.db.transaction(() => {
      remove.run(kind, start, end);
      for (const { date, data } of records) upsert.run(kind, date, JSON.stringify(data));
    })();
  }

  dailyBetween<K extends DailyKind>(kind: K, { start, end }: DateRange): DailyRecord<K>[] {
    const rows = this.db
      .prepare<[string, string, string], { data: string }>(
        "SELECT data FROM daily_records WHERE kind = ? AND date BETWEEN ? AND ? ORDER BY date",
      )
      .all(kind, start, end);
    return rows.map((row) => DAILY_SCHEMAS[kind].parse(JSON.parse(row.data)) as DailyRecord<K>);
  }

  markFetched(kind: FetchKind, range: DateRange, fetchedAt: number): void {
    const upsert = this.db.prepare(`
      INSERT INTO fetched_days (kind, date, fetched_at) VALUES (?, ?, ?)
      ON CONFLICT (kind, date) DO UPDATE SET fetched_at = excluded.fetched_at
    `);
    this.db.transaction(() => {
      for (const date of eachDate(range)) upsert.run(kind, date, fetchedAt);
    })();
  }

  staleRanges(kind: FetchKind, range: DateRange): DateRange[] {
    const fetchedAt = new Map(
      this.db
        .prepare<[string, string, string], { date: string; fetched_at: number }>(
          "SELECT date, fetched_at FROM fetched_days WHERE kind = ? AND date BETWEEN ? AND ?",
        )
        .all(kind, range.start, range.end)
        .map((row) => [row.date, row.fetched_at]),
    );
    const now = Date.now();
    const stale: DateRange[] = [];
    for (const date of eachDate(range)) {
      if (isFinal(date, fetchedAt.get(date)) || isFreshFetch(fetchedAt.get(date), now)) continue;
      const last = stale.at(-1);
      if (last !== undefined && addDays(last.end, 1) === date) last.end = date;
      else stale.push({ start: date, end: date });
    }
    return stale;
  }

  newestDates(): NewestDates {
    const activity = this.db
      .prepare<[], { date: string }>("SELECT start_date AS date FROM activities ORDER BY start_date DESC LIMIT 1")
      .get();
    const newestDaily = this.db.prepare<[DailyKind], { date: string }>(`
      SELECT date FROM daily_records
      WHERE kind = ? AND (kind <> 'daily_summary' OR ${HAS_WATCH_DATA})
      ORDER BY date DESC LIMIT 1
    `);
    const daily = (kind: DailyKind): string | null => newestDaily.get(kind)?.date ?? null;
    return {
      activity: activity?.date ?? null,
      sleep: daily("sleep"),
      hrv: daily("hrv"),
      daily_summary: daily("daily_summary"),
      vo2max: daily("vo2max"),
    };
  }

  earliestWatchDate(): string | null {
    const row = this.db
      .prepare<[], { date: string }>(`
        SELECT start_date AS date FROM activities
        UNION ALL
        SELECT date FROM daily_records WHERE kind = 'daily_summary' AND ${HAS_WATCH_DATA}
        ORDER BY date LIMIT 1
      `)
      .get();
    return row?.date ?? null;
  }

  state(key: string): string | undefined {
    return this.db
      .prepare<[string], { value: string }>("SELECT value FROM sync_state WHERE key = ?")
      .get(key)?.value;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  lastSyncRun(): SyncRun | undefined {
    const value = this.state(LAST_SYNC_RUN);
    return value === undefined ? undefined : syncRunSchema.parse(JSON.parse(value));
  }

  recordSyncRun(run: SyncRun): void {
    this.setState(LAST_SYNC_RUN, JSON.stringify(run));
  }
}
