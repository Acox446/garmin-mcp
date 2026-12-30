import {
  addDays,
  localDateOfGarminGmt,
  localDateTime,
  parseGarminGmt,
  splitDateRange,
  localToday,
  type DateRange,
} from "./dates.js";
import { parseActivityFile, UnreadableActivityFile, type ParsedActivityFile } from "./fit.js";
import { MissingActivity, type GarminClient } from "./garmin/client.js";
import type { ActivityDetail, DailySummary, FitnessAge, HeartRateZones, SummarizedActivity } from "./garmin/schemas.js";
import {
  REUSE_FETCH_MS,
  type DailyKind,
  type DailyRecord,
  type FetchKind,
  type NewestDates,
  type Store,
  type StoredActivity,
  type SyncRun,
} from "./store.js";

const FITNESS_AGE_REUSE_MS = 60 * 60 * 1000;

type ActivityWithDetail = StoredActivity & { detail: ActivityDetail };

function unreadableFile(id: number, reason: string): Error {
  return new Error(
    `Garmin's file for activity ${String(id)} cannot be read (${reason}), so its laps and run analysis are not available. This server will not download it again.`,
  );
}

export function uploadedThrough(summary: DailySummary | undefined): string | null {
  const end = summary?.includesWellnessData ? summary.wellnessChronology?.endTimestampGmt : undefined;
  return end ? localDateTime(parseGarminGmt(end)) : null;
}

function clampToToday(range: DateRange): DateRange | null {
  const today = localToday();
  if (range.start > today) return null;
  return { start: range.start, end: range.end < today ? range.end : today };
}

export class GarminData {
  #zones: { fetchedAt: number; zones: Promise<HeartRateZones[]> } | undefined;
  #fitnessAge: { date: string; fetchedAt: number; answer: Promise<FitnessAge> } | undefined;
  readonly #refreshes = new Map<FetchKind, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly client: GarminClient,
  ) {}

  async activities(range: DateRange, force = false): Promise<SummarizedActivity[]> {
    const clamped = clampToToday(range);
    if (clamped === null) return [];
    await this.#refresh("activities", clamped, force, async (chunk) => {
      const padded = { start: addDays(chunk.start, -1), end: addDays(chunk.end, 1) };
      this.store.replaceActivities(chunk, await this.client.searchActivities(padded));
    });
    return this.store.activitiesBetween(clamped);
  }

  async activity(id: number): Promise<ActivityWithDetail> {
    const stored = this.store.activity(id);
    if (stored === undefined) return this.#fetchActivitySummary(id);
    const cached = this.store.finalDetail(id);
    if (cached !== undefined) return { ...stored, detail: cached };
    const date = localDateOfGarminGmt(stored.summary.startTimeGMT);
    const fetchedAt = Date.now();
    const [detail] = await Promise.all([this.client.activity(id), this.activities({ start: date, end: date })]);
    this.store.setActivityDetail(id, detail, fetchedAt);
    return { ...this.#storedAgain(id), detail };
  }

  async activitySummary(id: number): Promise<SummarizedActivity> {
    const stored = this.store.activity(id);
    if (stored === undefined) return (await this.#fetchActivitySummary(id)).summary;
    const date = localDateOfGarminGmt(stored.summary.startTimeGMT);
    await this.activities({ start: date, end: date });
    return this.#storedAgain(id).summary;
  }

  #storedAgain(id: number): StoredActivity {
    const refreshed = this.store.activity(id);
    if (refreshed === undefined) {
      throw new MissingActivity(`Activity ${String(id)} is no longer in Garmin Connect. Use list_activities to find current activity IDs.`);
    }
    return refreshed;
  }

  cachedActivityFile(id: number): ParsedActivityFile | null {
    return this.store.activity(id)?.file ?? null;
  }

  cachedActivityFileState(id: number): Pick<StoredActivity, "file" | "fileError"> {
    return this.store.activity(id) ?? { file: null, fileError: null };
  }

  async activityFile(id: number): Promise<ParsedActivityFile> {
    const stored = this.store.activity(id) ?? (await this.#fetchActivitySummary(id));
    if (stored.file !== null) return stored.file;
    if (stored.fileError !== null) throw unreadableFile(id, stored.fileError);
    const file = this.#parseActivityFile(id, await this.client.activityFile(id));
    this.store.setActivityFile(id, file, Date.now());
    return file;
  }

  #parseActivityFile(id: number, zip: Uint8Array): ParsedActivityFile {
    try {
      return parseActivityFile(zip);
    } catch (error) {
      if (!(error instanceof UnreadableActivityFile)) throw error;
      this.store.setActivityFileError(id, error.message);
      throw unreadableFile(id, error.message);
    }
  }

  async daily<K extends DailyKind>(kind: K, range: DateRange, force = false): Promise<DailyRecord<K>[]> {
    const clamped = clampToToday(range);
    if (clamped === null) return [];
    await this.#refresh(kind, clamped, force, (chunk) => this.#fetchDaily(kind, chunk));
    return this.store.dailyBetween(kind, clamped);
  }

  async refresh(range: DateRange): Promise<Record<FetchKind, number>> {
    const activities = await this.activities(range, true);
    this.store.forgetDetailsAndFileErrors(range);
    return {
      activities: activities.length,
      sleep: (await this.daily("sleep", range, true)).length,
      hrv: (await this.daily("hrv", range, true)).length,
      daily_summary: (await this.daily("daily_summary", range, true)).length,
      vo2max: (await this.daily("vo2max", range, true)).length,
    };
  }

  async watchDataThrough(force = false): Promise<string | null> {
    const today = localToday();
    const [summary] = await this.daily("daily_summary", { start: today, end: today }, force);
    return uploadedThrough(summary);
  }

  heartRateZones(): Promise<HeartRateZones[]> {
    const fetchedAt = Date.now();
    if (this.#zones === undefined || fetchedAt - this.#zones.fetchedAt >= REUSE_FETCH_MS) {
      const zones = this.client.heartRateZones();
      this.#zones = { fetchedAt, zones };
      zones.catch(() => {
        if (this.#zones?.zones === zones) this.#zones = undefined;
      });
    }
    return this.#zones.zones;
  }

  fitnessAgeToday(): Promise<FitnessAge> {
    const date = localToday();
    const fetchedAt = Date.now();
    if (this.#fitnessAge?.date !== date || fetchedAt - this.#fitnessAge.fetchedAt >= FITNESS_AGE_REUSE_MS) {
      const answer = this.client.fitnessAge(date);
      this.#fitnessAge = { date, fetchedAt, answer };
      answer.catch(() => {
        if (this.#fitnessAge?.answer === answer) this.#fitnessAge = undefined;
      });
    }
    return this.#fitnessAge.answer;
  }

  activityIdsToParse(range: DateRange): number[] {
    return this.store.activityIdsToParse(range);
  }

  newestDates(): NewestDates {
    return this.store.newestDates();
  }

  earliestWatchDate(): string | null {
    return this.store.earliestWatchDate();
  }

  lastSyncRun(): SyncRun | undefined {
    return this.store.lastSyncRun();
  }

  async #fetchActivitySummary(id: number): Promise<ActivityWithDetail> {
    const fetchedAt = Date.now();
    const detail = await this.client.activity(id);
    const date = localDateOfGarminGmt(detail.summaryDTO.startTimeGMT);
    await this.activities({ start: date, end: date }, true);
    const stored = this.store.activity(id);
    if (stored === undefined) {
      throw new MissingActivity(
        `Garmin returned activity ${String(id)} but not in the activity list for its day, so it may have just been deleted. Use list_activities to find current activity IDs.`,
      );
    }
    this.store.setActivityDetail(id, detail, fetchedAt);
    return { ...stored, detail };
  }

  async #fetchDaily(kind: DailyKind, range: DateRange): Promise<void> {
    switch (kind) {
      case "sleep":
        this.store.replaceDaily(kind, range, (await this.client.sleep(range)).map((data) => ({ date: data.calendarDate, data })));
        return;
      case "hrv":
        this.store.replaceDaily(kind, range, (await this.client.hrv(range)).map((data) => ({ date: data.calendarDate, data })));
        return;
      case "daily_summary":
        this.store.replaceDaily(
          kind,
          range,
          (await this.client.dailySummaries(range)).map((data) => ({ date: data.calendarDate, data })),
        );
        return;
      case "vo2max":
        this.store.replaceDaily(
          kind,
          range,
          (await this.client.vo2max(range)).flatMap((data) => {
            const date = data.generic?.calendarDate ?? data.cycling?.calendarDate;
            return date === undefined ? [] : [{ date, data }];
          }),
        );
        return;
    }
  }

  #refresh(
    kind: FetchKind,
    range: DateRange,
    force: boolean,
    fetchRange: (range: DateRange) => Promise<void>,
  ): Promise<void> {
    const refresh = (this.#refreshes.get(kind) ?? Promise.resolve()).then(() =>
      this.#fetchStale(kind, range, force, fetchRange),
    );
    const settled = refresh.catch(() => undefined);
    this.#refreshes.set(kind, settled);
    void settled.then(() => {
      if (this.#refreshes.get(kind) === settled) this.#refreshes.delete(kind);
    });
    return refresh;
  }

  async #fetchStale(
    kind: FetchKind,
    range: DateRange,
    force: boolean,
    fetchRange: (range: DateRange) => Promise<void>,
  ): Promise<void> {
    const ranges = force ? [range] : this.store.staleRanges(kind, range);
    for (const chunk of ranges.flatMap((stale) => splitDateRange(stale))) {
      const fetchedAt = Date.now();
      await fetchRange(chunk);
      this.store.markFetched(kind, chunk, fetchedAt);
    }
  }
}
