import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.js";
import { Store } from "../src/store.js";

describe("Store sync run bookkeeping", () => {
  it("has no sync run before a sync records one", () => {
    expect(new Store(openDatabase(":memory:")).lastSyncRun()).toBeUndefined();
  });

  it("keeps only the latest record of the latest run", () => {
    const store = new Store(openDatabase(":memory:"));
    const started = { startedAt: 1_000, finishedAt: null, failures: 0, error: null };
    store.recordSyncRun(started);
    expect(store.lastSyncRun()).toEqual(started);
    store.recordSyncRun({ ...started, error: "Garmin could not be reached (network error)." });
    store.recordSyncRun({ ...started, startedAt: 2_000 });
    expect(store.lastSyncRun()).toEqual({ ...started, startedAt: 2_000 });
  });
});
