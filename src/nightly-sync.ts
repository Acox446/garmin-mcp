import { RUNNING_WINDOW_DAYS } from "./analytics/running.js";
import { GarminData } from "./data.js";
import { addDays, localDateOfGarminGmt, localToday, type DateRange } from "./dates.js";
import type { GarminClient } from "./garmin/client.js";
import { DAILY_SCHEMAS, type DailyKind, type Store } from "./store.js";

const RECENT_DAYS = 3;
const BACKFILL_DONE = "backfill_completed_through";

type Log = (message: string) => void;

async function syncRange(data: GarminData, range: DateRange, force: boolean, log: Log): Promise<void> {
  log(`Syncing ${range.start}..${range.end}`);
  const activities = await data.activities(range, force);
  log(`  activities: ${String(activities.length)}`);
  for (const kind of Object.keys(DAILY_SCHEMAS) as DailyKind[]) {
    log(`  ${kind}: ${String((await data.daily(kind, range, force)).length)}`);
  }
}

async function parseActivityFiles(data: GarminData, range: DateRange, log: Log): Promise<string[]> {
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

export async function nightlySync(store: Store, client: GarminClient, log: Log): Promise<string[]> {
  const data = new GarminData(store, client);
  const today = localToday();

  const runningWindow = { start: addDays(today, -(RUNNING_WINDOW_DAYS - 1)), end: today };
  let parseRange = runningWindow;
  if (store.state(BACKFILL_DONE) === undefined) {
    const first = await client.firstActivity();
    const start = first === undefined ? addDays(today, -(RECENT_DAYS - 1)) : localDateOfGarminGmt(first.startTimeGMT);
    log(`First run: backfilling from ${start}`);
    await syncRange(data, { start, end: today }, false, log);
    store.setState(BACKFILL_DONE, today);
    if (start < runningWindow.start) parseRange = { start, end: today };
  } else {
    await syncRange(data, { start: addDays(today, -(RECENT_DAYS - 1)), end: today }, true, log);
  }

  return parseActivityFiles(data, parseRange, log);
}
