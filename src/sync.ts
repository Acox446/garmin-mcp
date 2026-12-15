import { databasePath } from "./config.js";
import { RUNNING_WINDOW_DAYS } from "./analytics/running.js";
import { GarminData } from "./data.js";
import { addDays, localDateOfGarminGmt, localToday, type DateRange } from "./dates.js";
import { openDatabase } from "./db.js";
import { GarminClient } from "./garmin/client.js";
import { readKeychainSecret } from "./keychain.js";
import { DAILY_SCHEMAS, Store, type DailyKind, type SyncRun } from "./store.js";

const RECENT_DAYS = 3;
const BACKFILL_DONE = "backfill_completed_through";

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

async function syncRange(data: GarminData, range: DateRange, force: boolean): Promise<void> {
  log(`Syncing ${range.start}..${range.end}`);
  const activities = await data.activities(range, force);
  log(`  activities: ${String(activities.length)}`);
  for (const kind of Object.keys(DAILY_SCHEMAS) as DailyKind[]) {
    log(`  ${kind}: ${String((await data.daily(kind, range, force)).length)}`);
  }
}

async function parseActivityFiles(data: GarminData, range: DateRange): Promise<string[]> {
  const failures: string[] = [];
  const unparsed = data.activityIdsToParse(range);
  for (const id of unparsed) {
    try {
      await data.activityFile(id);
    } catch (error) {
      failures.push(`activity file ${String(id)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  log(`Activity files parsed for ${range.start}..${range.end}: ${String(unparsed.length - failures.length)} of ${String(unparsed.length)}`);
  return failures;
}

async function syncAll(store: Store): Promise<string[]> {
  const client = new GarminClient(() => readKeychainSecret("garmin-api-key"));
  const data = new GarminData(store, client);
  const today = localToday();

  const runningWindow = { start: addDays(today, -(RUNNING_WINDOW_DAYS - 1)), end: today };
  let parseRange = runningWindow;
  if (store.state(BACKFILL_DONE) === undefined) {
    const first = await client.firstActivity();
    const start = first === undefined ? addDays(today, -(RECENT_DAYS - 1)) : localDateOfGarminGmt(first.startTimeGMT);
    log(`First run: backfilling from ${start}`);
    await syncRange(data, { start, end: today }, false);
    store.setState(BACKFILL_DONE, today);
    if (start < runningWindow.start) parseRange = { start, end: today };
  } else {
    await syncRange(data, { start: addDays(today, -(RECENT_DAYS - 1)), end: today }, true);
  }

  return parseActivityFiles(data, parseRange);
}

async function main(): Promise<void> {
  const store = new Store(openDatabase(databasePath()));
  const run: SyncRun = { startedAt: Date.now(), finishedAt: null, failures: 0, error: null };
  store.recordSyncRun(run);
  let failures: string[];
  try {
    failures = await syncAll(store);
  } catch (error) {
    store.recordSyncRun({ ...run, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  store.recordSyncRun({ ...run, finishedAt: Date.now(), failures: failures.length });

  if (failures.length > 0) {
    for (const failure of failures) log(`FAILED ${failure}`);
    process.exitCode = 1;
  }
  log("Sync finished");
}

await main();
