import { RUNNING_WINDOW_DAYS } from "./analytics/running.js";
import { GarminData } from "./data.js";
import { addDays, localDateOfGarminGmt, localToday, type DateRange } from "./dates.js";
import { GarminTemporarilyUnavailable, type GarminClient } from "./garmin/client.js";
import { DAILY_SCHEMAS, type DailyKind, type Store } from "./store.js";

const RECENT_DAYS = 3;
const SYNCED_THROUGH = "synced_through";
const RETRY_WAITS_SECONDS = [30, 120, 600];

type Log = (message: string) => void;
type Sleep = (milliseconds: number) => Promise<unknown>;
type Retry = <T>(ask: () => Promise<T>) => Promise<T>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function garminRetry(sleep: Sleep, log: Log): Retry {
  let gaveUp = false;
  return async (ask) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await ask();
      } catch (error) {
        if (gaveUp || !(error instanceof GarminTemporarilyUnavailable)) throw error;
        const seconds = RETRY_WAITS_SECONDS[attempt];
        if (seconds === undefined) {
          gaveUp = true;
          throw error;
        }
        log(`  ${error.message} Asking again in ${String(seconds)} seconds.`);
        await sleep(seconds * 1000);
      }
    }
  };
}

async function syncRange(data: GarminData, range: DateRange, retry: Retry, log: Log): Promise<string[]> {
  log(`Syncing ${range.start}..${range.end}`);
  const kinds = Object.keys(DAILY_SCHEMAS) as DailyKind[];
  const steps: [string, () => Promise<unknown[]>][] = [
    ["activities", () => data.activities(range)],
    ...kinds.map((kind): [string, () => Promise<unknown[]>] => [kind, () => data.daily(kind, range)]),
  ];
  const failures: string[] = [];
  for (const [name, read] of steps) {
    try {
      log(`  ${name}: ${String((await retry(read)).length)}`);
    } catch (error) {
      failures.push(`${name}: ${messageOf(error)}`);
    }
  }
  return failures;
}

async function parseActivityFiles(data: GarminData, range: DateRange, retry: Retry, log: Log): Promise<string[]> {
  const failures: string[] = [];
  const unparsed = data.activityIdsToParse(range);
  for (const id of unparsed) {
    try {
      await retry(() => data.activityFile(id));
    } catch (error) {
      failures.push(`activity file ${String(id)}: ${messageOf(error)}`);
    }
  }
  log(`Activity files parsed for ${range.start}..${range.end}: ${String(unparsed.length - failures.length)} of ${String(unparsed.length)}`);
  return failures;
}

export async function nightlySync(store: Store, client: GarminClient, log: Log, sleep: Sleep): Promise<string[]> {
  const data = new GarminData(store, client);
  const retry = garminRetry(sleep, log);
  await retry(() => client.signIn());
  const today = localToday();
  const recentStart = addDays(today, -(RECENT_DAYS - 1));
  const syncedThrough = store.state(SYNCED_THROUGH);

  let start: string;
  if (syncedThrough === undefined) {
    const first = await retry(() => client.firstActivity());
    start = first === undefined ? recentStart : localDateOfGarminGmt(first.startTimeGMT);
    log(`First run: backfilling from ${start}`);
  } else {
    start = syncedThrough < recentStart ? syncedThrough : recentStart;
  }
  const range = { start, end: today };
  const failures = await syncRange(data, range, retry, log);
  if (failures.length === 0) store.setState(SYNCED_THROUGH, today);

  const runningWindow = { start: addDays(today, -(RUNNING_WINDOW_DAYS - 1)), end: today };
  return [...failures, ...(await parseActivityFiles(data, start < runningWindow.start ? range : runningWindow, retry, log))];
}
