import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/server";
import { garminKeyExpiryPath } from "./config.js";
import type { GarminData } from "./data.js";
import { dayCount, isIsoDate, localDateTime, localToday, TIME_ZONE } from "./dates.js";
import type { NewestDates, SyncRun } from "./store.js";
import { json, READ_ONLY } from "./tools.js";

const KEY_WARNING_DAYS = 30;
const SYNC_OVERDUE_HOURS = 36;
const SYNC_LOGS = "logs/sync.log and logs/sync.err.log on the Mac mini";
const RECORD_EXPIRY = "On the Mac mini, run scripts/set-garmin-key-expiry.sh YYYY-MM-DD with the date shown on Garmin's key page.";

export type KeyExpiry =
  | { state: "recorded"; date: string }
  | { state: "missing" }
  | { state: "invalid" }
  | { state: "unreadable" };

type GarminCheck = { reachable: true } | { reachable: false; error: string };

export type StatusFacts = {
  now: number;
  garmin: GarminCheck;
  watchDataThrough: string | null;
  newestData: NewestDates;
  dataSince: string | null;
  lastSync: SyncRun | undefined;
  keyExpiry: KeyExpiry;
};

function recordedExpiry(text: string): KeyExpiry {
  const date = text.trim();
  return isIsoDate(date) ? { state: "recorded", date } : { state: "invalid" };
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function readKeyExpiry(): KeyExpiry {
  const path = garminKeyExpiryPath();
  try {
    return recordedExpiry(readFileSync(path, "utf8"));
  } catch (error) {
    return isMissingFile(error) ? { state: "missing" } : { state: "unreadable" };
  }
}

async function checkGarmin(data: GarminData): Promise<Pick<StatusFacts, "garmin" | "watchDataThrough">> {
  try {
    return { garmin: { reachable: true }, watchDataThrough: await data.watchDataThrough(true) };
  } catch (error) {
    return {
      garmin: { reachable: false, error: error instanceof Error ? error.message : String(error) },
      watchDataThrough: null,
    };
  }
}

async function statusFacts(data: GarminData): Promise<StatusFacts> {
  const garmin = await checkGarmin(data);
  return {
    now: Date.now(),
    ...garmin,
    newestData: data.newestDates(),
    dataSince: data.earliestWatchDate(),
    lastSync: data.lastSyncRun(),
    keyExpiry: readKeyExpiry(),
  };
}

function daysLeft(today: string, expiresOn: string): number {
  return dayCount({ start: today, end: expiresOn }) - 1;
}

export function keyExpiryWarnings(expiresOn: string, today: string): string[] {
  const days = daysLeft(today, expiresOn);
  const rotate = "Create a new key on Garmin's key page and store it with scripts/set-garmin-key.sh on the Mac mini";
  if (days < 0) return [`The Garmin API key passed its recorded expiry date, ${expiresOn}. ${rotate}.`];
  if (days === 0) return [`The Garmin API key expires today, ${expiresOn}. ${rotate} now.`];
  if (days <= KEY_WARNING_DAYS) {
    return [`The Garmin API key expires on ${expiresOn} (days left: ${String(days)}). ${rotate} before then.`];
  }
  return [];
}

function keyNotes(expiry: KeyExpiry, today: string): string[] {
  switch (expiry.state) {
    case "missing":
      return [`No Garmin API key expiry date is recorded, so this server cannot warn before the key expires. ${RECORD_EXPIRY}`];
    case "invalid":
      return [`data/garmin-key-expiry does not hold a YYYY-MM-DD date, so the key's expiry is unknown. ${RECORD_EXPIRY}`];
    case "unreadable":
      return [`data/garmin-key-expiry exists but this server cannot read it (no read permission, or it is a folder), so the key's expiry is unknown. Delete it first. ${RECORD_EXPIRY}`];
    case "recorded":
      return keyExpiryWarnings(expiry.date, today);
  }
}

function syncNotes(run: SyncRun | undefined, now: number): string[] {
  if (run === undefined) {
    return [`No nightly sync has been recorded yet. It runs at 04:30; if it should have run by now, check ${SYNC_LOGS}.`];
  }
  const started = localDateTime(run.startedAt);
  if (run.error !== null) {
    return [`The last nightly sync, started ${started}, stopped with the error in last_sync.error. Fix its cause and run the sync again; details are in ${SYNC_LOGS}.`];
  }
  if (run.finishedAt === null) {
    return [`The last nightly sync, started ${started}, has not finished: it is still running or was stopped. If it is not running, check ${SYNC_LOGS}.`];
  }
  const notes: string[] = [];
  if (run.failures > 0) {
    notes.push(`The last nightly sync could not read ${String(run.failures)} data types or activity files; the lines starting FAILED in logs/sync.log on the Mac mini say which and why.`);
  }
  if (now - run.finishedAt > SYNC_OVERDUE_HOURS * 3_600_000) {
    notes.push(`The last nightly sync finished ${localDateTime(run.finishedAt)}, more than ${String(SYNC_OVERDUE_HOURS)} hours ago. Check that the sync LaunchAgent is loaded and read ${SYNC_LOGS}.`);
  }
  return notes;
}

function watchNotes(garmin: GarminCheck, watchDataThrough: string | null): string[] {
  if (!garmin.reachable || watchDataThrough !== null) return [];
  return ["The watch has not uploaded anything to Garmin today, so today's data is missing. Open Garmin Connect on the phone to sync the watch."];
}

function syncView(run: SyncRun) {
  return {
    started_at: localDateTime(run.startedAt),
    finished_at: run.finishedAt === null ? null : localDateTime(run.finishedAt),
    ok: run.finishedAt !== null && run.failures === 0,
    failures: run.failures,
    error: run.error,
  };
}

export function statusReport(facts: StatusFacts) {
  const today = localToday(facts.now);
  const { keyExpiry } = facts;
  return {
    server_time: localDateTime(facts.now),
    time_zone: TIME_ZONE,
    garmin: facts.garmin,
    watch_data_through: facts.watchDataThrough,
    newest_data: facts.newestData,
    data_since: facts.dataSince,
    last_sync: facts.lastSync === undefined ? null : syncView(facts.lastSync),
    garmin_key:
      keyExpiry.state === "recorded"
        ? { expires_on: keyExpiry.date, days_left: daysLeft(today, keyExpiry.date) }
        : { expires_on: null, days_left: null },
    notes: [
      ...keyNotes(keyExpiry, today),
      ...syncNotes(facts.lastSync, facts.now),
      ...watchNotes(facts.garmin, facts.watchDataThrough),
    ],
  };
}

export function registerStatusTools(server: McpServer, data: GarminData): void {
  server.registerTool(
    "server_status",
    {
      title: "Server status",
      description:
        "Call when data looks missing or stale, when another tool fails, or when the user asks whether the server works. Asks Garmin once, live, and returns whether Garmin answered (or its error), watch_data_through, the newest cached date per data type and the earliest, the last nightly sync run, the Garmin key's recorded expiry date and days left, and notes saying what is wrong and what to do.",
      annotations: READ_ONLY,
    },
    async () => json(statusReport(await statusFacts(data))),
  );
}
