import { setTimeout as sleep } from "node:timers/promises";
import { databasePath, syncMonitorUrl } from "./config.js";
import { openDatabase } from "./db.js";
import { GarminClient } from "./garmin/client.js";
import { readKeychainSecret } from "./keychain.js";
import { pingMonitor } from "./monitor.js";
import { nightlySync } from "./nightly-sync.js";
import { Store, type SyncRun } from "./store.js";

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

async function recordedSync(store: Store): Promise<string[]> {
  const client = new GarminClient(() => readKeychainSecret("garmin-api-key"));
  const run: SyncRun = { startedAt: Date.now(), finishedAt: null, failures: 0, error: null };
  store.recordSyncRun(run);
  try {
    const failures = await nightlySync(store, client, log, sleep);
    store.recordSyncRun({ ...run, finishedAt: Date.now(), failures: failures.length });
    return failures;
  } catch (error) {
    store.recordSyncRun({ ...run, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function main(): Promise<void> {
  const monitor = syncMonitorUrl();
  const store = new Store(openDatabase(databasePath()));
  let failures: string[];
  try {
    failures = await recordedSync(store);
  } catch (error) {
    if (monitor !== undefined) await pingMonitor(monitor, false, log);
    throw error;
  }
  for (const failure of failures) log(`FAILED ${failure}`);
  if (failures.length > 0) process.exitCode = 1;
  if (monitor !== undefined) await pingMonitor(monitor, failures.length === 0, log);
  log("Sync finished");
}

await main();
