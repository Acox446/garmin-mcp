import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { GarminClient } from "../src/garmin/client.js";
import { nightlySync } from "../src/nightly-sync.js";
import { Store } from "../src/store.js";
import { activity, stubGarmin } from "./support.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function at(date: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${date}T03:30:00Z`));
}

type Account = {
  activities: ReturnType<typeof activity>[];
  hrvNights?: string[];
  broken?: string[];
  brokenStatus?: number;
  recoversAfter?: number;
};

let downloads = 0;
let sleepRequests: string[] = [];
let waits: number[] = [];

function stubAccount({ activities, hrvNights = [], broken = [], brokenStatus = 503, recoversAfter = Infinity }: Account): void {
  let refusals = 0;
  stubGarmin((url) => {
    if (url.pathname.startsWith("/sleep-service")) sleepRequests.push(url.searchParams.get("startDate") ?? "");
    if (broken.some((path) => url.pathname.startsWith(path)) && refusals++ < recoversAfter) {
      return new Response("down", { status: brokenStatus });
    }
    if (url.pathname.startsWith("/download-service")) {
      downloads++;
      return new Response("not an archive");
    }
    if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
    if (url.pathname.startsWith("/hrv-service")) {
      const [start = "", end = ""] = url.pathname.split("/").slice(-2);
      const nights = hrvNights.filter((night) => night >= start && night <= end);
      return Response.json({ hrvSummaries: nights.map((calendarDate) => ({ calendarDate, lastNightAvg: 50 })) });
    }
    if (!url.pathname.startsWith("/activitylist-service")) return Response.json([]);
    const start = url.searchParams.get("startDate");
    const end = url.searchParams.get("endDate");
    if (start === null || end === null) return Response.json(activities.slice(0, 1));
    return Response.json(activities.filter(({ startTimeGMT }) => startTimeGMT >= start && startTimeGMT.slice(0, 10) <= end));
  });
}

function sync(store: Store): Promise<string[]> {
  waits = [];
  return nightlySync(
    store,
    new GarminClient(() => Promise.resolve("key")),
    () => undefined,
    (milliseconds) => {
      waits.push(milliseconds);
      return Promise.resolve();
    },
  );
}

const firstRun = activity(1, "2026-12-01", "running", { manualActivity: true });

describe("nightlySync", () => {
  it("covers every day since the last sync that read everything, including the days of one Garmin interrupted", async () => {
    const store = new Store(openDatabase(":memory:"));
    const account = { activities: [firstRun] };
    stubAccount(account);
    at("2026-12-02");
    await sync(store);

    stubAccount({ ...account, broken: ["/sleep-service"] });
    at("2026-12-04");
    expect(await sync(store)).toEqual([expect.stringMatching(/^sleep: .*HTTP 503/)]);

    stubAccount(account);
    sleepRequests = [];
    at("2026-12-08");
    expect(await sync(store)).toEqual([]);
    expect(sleepRequests).toEqual(["2026-12-02"]);
  });

  it("still reads the other data types on a night Garmin fails for one of them", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [firstRun], hrvNights: ["2026-12-02"], broken: ["/sleep-service"] });
    at("2026-12-02");
    expect(await sync(store)).toEqual([expect.stringMatching(/^sleep: /)]);
    expect(store.dailyBetween("hrv", { start: "2026-12-01", end: "2026-12-02" })).toMatchObject([{ calendarDate: "2026-12-02" }]);
  });

  it("asks Garmin again after a temporary failure and finishes without one", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [firstRun], broken: ["/sleep-service"], recoversAfter: 2 });
    at("2026-12-02");
    expect(await sync(store)).toEqual([]);
    expect(waits).toEqual([30_000, 120_000]);
  });

  it("waits through one full set of retries a night, then asks for each remaining thing once", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [firstRun], broken: ["/sleep-service", "/hrv-service"] });
    at("2026-12-02");
    expect(await sync(store)).toEqual([expect.stringMatching(/^sleep: /), expect.stringMatching(/^hrv: /)]);
    expect(waits).toEqual([30_000, 120_000, 600_000]);
  });

  it("does not ask again after an answer that retrying cannot change", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [firstRun], broken: ["/sleep-service"], brokenStatus: 400 });
    at("2026-12-02");
    expect(await sync(store)).toEqual([expect.stringMatching(/^sleep: .*HTTP 400/)]);
    expect(waits).toEqual([]);
  });

  it("stops at once, with Garmin's reason, when the API key is rejected", async () => {
    const store = new Store(openDatabase(":memory:"));
    let requests = 0;
    vi.stubGlobal("fetch", () => {
      requests++;
      return Promise.resolve(new Response("no", { status: 401 }));
    });
    at("2026-12-02");
    await expect(sync(store)).rejects.toThrow(/rejected the personal API key/);
    expect(requests).toBe(1);
  });

  it("asks again when Garmin fails temporarily while signing in", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [firstRun] });
    const garmin = globalThis.fetch;
    let refused = false;
    vi.stubGlobal("fetch", (url: URL) => {
      if (refused || !url.pathname.startsWith("/personalapitoken-service")) return garmin(url);
      refused = true;
      return Promise.resolve(new Response("down", { status: 503 }));
    });
    at("2026-12-02");
    expect(await sync(store)).toEqual([]);
    expect(waits).toEqual([30_000]);
  });

  it("reports an activity file it cannot read once, and does not download it again the next night", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [activity(3, "2026-12-01", "running")] });
    downloads = 0;
    at("2026-12-02");
    expect(await sync(store)).toEqual([expect.stringMatching(/^activity file 3: .*cannot be read/)]);
    at("2026-12-03");
    expect(await sync(store)).toEqual([]);
    expect(downloads).toBe(1);
  });

  it("tries an activity file again the next night when Garmin failed to send it", async () => {
    const store = new Store(openDatabase(":memory:"));
    const account = { activities: [activity(3, "2026-12-01", "running")] };
    stubAccount({ ...account, broken: ["/download-service"] });
    at("2026-12-02");
    expect(await sync(store)).toEqual([expect.stringMatching(/^activity file 3: .*HTTP 503/)]);
    stubAccount(account);
    downloads = 0;
    at("2026-12-03");
    await sync(store);
    expect(downloads).toBe(1);
  });
});
