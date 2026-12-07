import { databasePath } from "./config.js";
import { GarminData } from "./data.js";
import { addDays, madridDateOfGarminGmt, todayInMadrid, type DateRange } from "./dates.js";
import { openDatabase } from "./db.js";
import { GarminClient } from "./garmin/client.js";
import { readKeychainSecret } from "./keychain.js";
import { DAILY_SCHEMAS, Store, type DailyKind } from "./store.js";

const RECENT_DAYS = 3;
const BACKFILL_DONE = "backfill_completed_through";

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

async function syncRange(data: GarminData, range: DateRange, force: boolean): Promise<string[]> {
  log(`Syncing ${range.start}..${range.end}`);
  const activities = await data.activities(range, force);
  log(`  activities: ${String(activities.length)}`);
  for (const kind of Object.keys(DAILY_SCHEMAS) as DailyKind[]) {
    log(`  ${kind}: ${String((await data.daily(kind, range, force)).length)}`);
  }

  const failures: string[] = [];
  const missingLaps = data.activityIdsWithoutLaps(range);
  for (const id of missingLaps) {
    try {
      await data.laps(id);
    } catch (error) {
      failures.push(`laps for activity ${String(id)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  log(`  laps parsed: ${String(missingLaps.length - failures.length)} of ${String(missingLaps.length)}`);
  return failures;
}

async function main(): Promise<void> {
  const store = new Store(openDatabase(databasePath()));
  const client = new GarminClient(() => readKeychainSecret("garmin-api-key"));
  const data = new GarminData(store, client);
  const today = todayInMadrid();

  const failures: string[] = [];
  if (store.state(BACKFILL_DONE) === undefined) {
    const first = await client.firstActivity();
    const start = first === undefined ? addDays(today, -(RECENT_DAYS - 1)) : madridDateOfGarminGmt(first.startTimeGMT);
    log(`First run: backfilling from ${start}`);
    failures.push(...(await syncRange(data, { start, end: today }, false)));
    store.setState(BACKFILL_DONE, today);
  } else {
    failures.push(...(await syncRange(data, { start: addDays(today, -(RECENT_DAYS - 1)), end: today }, true)));
  }

  if (failures.length > 0) {
    for (const failure of failures) log(`FAILED ${failure}`);
    process.exitCode = 1;
  }
  log("Sync finished");
}

await main();
