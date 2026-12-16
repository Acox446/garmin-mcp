import { RUNNING_WINDOW_DAYS } from "./analytics/running.js";
import { GarminData } from "./data.js";
import { addDays, localDateOfGarminGmt, localToday, type DateRange } from "./dates.js";
import type { GarminClient } from "./garmin/client.js";
import { DAILY_SCHEMAS, type DailyKind, type Store } from "./store.js";

const RECENT_DAYS = 3;
const SYNCED_THROUGH = "synced_through";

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
  const recentStart = addDays(today, -(RECENT_DAYS - 1));
  const syncedThrough = store.state(SYNCED_THROUGH);

  let start: string;
  if (syncedThrough === undefined) {
    const first = await client.firstActivity();
    start = first === undefined ? recentStart : localDateOfGarminGmt(first.startTimeGMT);
    log(`First run: backfilling from ${start}`);
  } else {
    start = syncedThrough < recentStart ? syncedThrough : recentStart;
  }
  const range = { start, end: today };
  await syncRange(data, range, syncedThrough !== undefined, log);
  store.setState(SYNCED_THROUGH, today);

  const runningWindow = { start: addDays(today, -(RUNNING_WINDOW_DAYS - 1)), end: today };
  return parseActivityFiles(data, start < runningWindow.start ? range : runningWindow, log);
}
