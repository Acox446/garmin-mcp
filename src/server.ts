import { createApp } from "./app.js";
import { databasePath, serverConfig } from "./config.js";
import { GarminData } from "./data.js";
import { openDatabase } from "./db.js";
import { GarminClient } from "./garmin/client.js";
import { readKeychainSecret } from "./keychain.js";
import { Store } from "./store.js";

const config = serverConfig();
const store = new Store(openDatabase(databasePath()));
const data = new GarminData(store, new GarminClient(() => readKeychainSecret("garmin-api-key")));

createApp(config, data).listen(config.port, "127.0.0.1", () => {
  console.log(`${new Date().toISOString()} Garmin MCP listening on http://127.0.0.1:${String(config.port)}`);
});
