import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { madridMidnight } from "../src/dates.js";
import { openDatabase } from "../src/db.js";
import type { ActivityDetail, SummarizedActivity } from "../src/garmin/schemas.js";
import { Store } from "../src/store.js";

const range = { start: "2026-12-01", end: "2026-12-05" };

function storeWith(fetched: Record<string, number>): Store {
  const store = new Store(openDatabase(":memory:"));
  for (const [date, fetchedAt] of Object.entries(fetched)) store.markFetched("sleep", { start: date, end: date }, fetchedAt);
  return store;
}

describe("Store.staleRanges", () => {
  it("treats a never-fetched range as one stale range", () => {
    expect(storeWith({}).staleRanges("sleep", range)).toEqual([range]);
  });

  it("serves days fetched at least a week after they ended in Madrid from the cache", () => {
    const afterEnd = madridMidnight("2026-12-13") + 1;
    const store = storeWith({ "2026-12-01": afterEnd, "2026-12-02": afterEnd, "2026-12-03": afterEnd });
    expect(store.staleRanges("sleep", range)).toEqual([{ start: "2026-12-04", end: "2026-12-05" }]);
  });

  it("refetches a day fetched while late uploads could still arrive", () => {
    const afterEnd = madridMidnight("2026-12-13") + 1;
    const store = storeWith({
      "2026-12-01": afterEnd,
      "2026-12-02": madridMidnight("2026-12-08"),
      "2026-12-03": afterEnd,
      "2026-12-04": afterEnd,
      "2026-12-05": afterEnd,
    });
    expect(store.staleRanges("sleep", range)).toEqual([{ start: "2026-12-02", end: "2026-12-02" }]);
  });

  it("keeps fetch bookkeeping separate per data kind", () => {
    const store = storeWith({ "2026-12-01": madridMidnight("2026-12-06") });
    expect(store.staleRanges("hrv", { start: "2026-12-01", end: "2026-12-01" })).toHaveLength(1);
  });
});

describe("Store.replaceActivities", () => {
  const run = (activityId: number, startTimeGMT: string): SummarizedActivity => ({
    activityId,
    startTimeGMT,
    activityType: { typeKey: "running" },
  });

  it("drops cached activities in the range that Garmin no longer returns", () => {
    const store = new Store(openDatabase(":memory:"));
    store.replaceActivities(range, [run(1, "2026-12-01 07:00:00"), run(2, "2026-12-02 07:00:00")]);
    store.replaceActivities(range, [run(2, "2026-12-02 07:00:00")]);
    expect(store.activitiesBetween(range).map((activity) => activity.activityId)).toEqual([2]);
  });

  it("keeps activities outside the refreshed range", () => {
    const store = new Store(openDatabase(":memory:"));
    store.replaceActivities({ start: "2026-11-01", end: "2026-12-31" }, [run(1, "2026-11-15 07:00:00")]);
    store.replaceActivities(range, []);
    expect(store.activity(1)).toBeDefined();
  });

  it("files an activity under its Madrid date even when Garmin's local date differs", () => {
    const store = new Store(openDatabase(":memory:"));
    store.replaceActivities(range, [run(3, "2026-12-02 23:30:00")]);
    expect(store.activitiesBetween({ start: "2026-12-03", end: "2026-12-03" })).toHaveLength(1);
  });
});

describe("Store.finalDetail", () => {
  const detail = (rpe: number): ActivityDetail => ({
    activityId: 7,
    activityTypeDTO: { typeKey: "running" },
    summaryDTO: { startTimeGMT: "2026-12-01T07:00:00.0", directWorkoutRpe: rpe },
  });

  function storeWithActivity(): Store {
    const store = new Store(openDatabase(":memory:"));
    store.replaceActivities(range, [
      { activityId: 7, startTimeGMT: "2026-12-01 07:00:00", activityType: { typeKey: "running" } },
    ]);
    return store;
  }

  it("does not serve details fetched while the activity could still be edited", () => {
    const store = storeWithActivity();
    store.setActivityDetail(7, detail(50), madridMidnight("2026-12-02"));
    expect(store.finalDetail(7)).toBeUndefined();
  });

  it("serves details fetched at least a week after the activity day", () => {
    const store = storeWithActivity();
    store.setActivityDetail(7, detail(60), madridMidnight("2026-12-09"));
    expect(store.finalDetail(7)?.summaryDTO["directWorkoutRpe"]).toBe(60);
  });
});

describe("database migrations", () => {
  it("clears laps parsed before pace was limited to foot sports so they are parsed again", () => {
    const path = join(mkdtempSync(join(tmpdir(), "garmin-mcp-")), "garmin.db");
    const before = openDatabase(path);
    const padel = { activityId: 1, startTimeGMT: "2026-12-05 17:40:41", activityType: { typeKey: "paddelball" } };
    before
      .prepare("INSERT INTO activities (id, start_date, summary, laps) VALUES (1, '2026-12-05', ?, '[]')")
      .run(JSON.stringify(padel));
    before.pragma("user_version = 4");
    before.close();
    const store = new Store(openDatabase(path));
    expect(store.activityIdsWithoutLaps({ start: "2026-12-05", end: "2026-12-05" })).toEqual([1]);
  });
});
