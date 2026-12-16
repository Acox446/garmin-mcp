import { setTimeout as sleep } from "node:timers/promises";
import { databasePath } from "./config.js";
import { openDatabase } from "./db.js";
import { GarminClient } from "./garmin/client.js";
import { readKeychainSecret } from "./keychain.js";
import { nightlySync } from "./nightly-sync.js";
import { Store, type SyncRun } from "./store.js";

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

async function main(): Promise<void> {
  const store = new Store(openDatabase(databasePath()));
  const client = new GarminClient(() => readKeychainSecret("garmin-api-key"));
  const run: SyncRun = { startedAt: Date.now(), finishedAt: null, failures: 0, error: null };
  store.recordSyncRun(run);
  let failures: string[];
  try {
    failures = await nightlySync(store, client, log, sleep);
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
