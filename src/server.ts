import { readFileSync } from "node:fs";
import { createApp, GITHUB_CALLBACK_PATH, MCP_PATH } from "./app.js";
import { GithubOAuth } from "./auth/github.js";
import { GithubOAuthProvider } from "./auth/github-provider.js";
import { OAuthStore } from "./auth/oauth-store.js";
import { databasePath, privateApiPort, serverConfig } from "./config.js";
import { GarminData } from "./data.js";
import { openDatabase } from "./db.js";
import { GarminClient } from "./garmin/client.js";
import { GoalStore } from "./goals.js";
import { readKeychainSecret } from "./keychain.js";
import { PlanStore } from "./plans.js";
import { createPrivateApi } from "./private-api.js";
import { Store } from "./store.js";

const config = serverConfig();
const db = openDatabase(databasePath());
const data = new GarminData(new Store(db), new GarminClient(() => readKeychainSecret("garmin-api-key")));
const goals = new GoalStore(db);
const plans = new PlanStore(db);
const github = new GithubOAuth(
  await readKeychainSecret("github-client-id"),
  await readKeychainSecret("github-client-secret"),
  new URL(GITHUB_CALLBACK_PATH, config.publicUrl),
);
const provider = new GithubOAuthProvider({
  issuerUrl: new URL(config.publicUrl.origin),
  store: new OAuthStore(db),
  github,
  fetchDocument: fetch,
  allowedGithubUserId: config.allowedGithubUserId,
  resourceUrl: new URL(MCP_PATH, config.publicUrl),
});

const chartsHtml = readFileSync(new URL("./ui/charts.html", import.meta.url), "utf8");

createApp(config, data, goals, plans, provider, chartsHtml).listen(config.port, "127.0.0.1", () => {
  console.log(`${new Date().toISOString()} Garmin MCP listening on http://127.0.0.1:${String(config.port)}`);
});

const apiPort = privateApiPort();
if (apiPort !== undefined) {
  createPrivateApi(data, goals, plans).listen(apiPort, "127.0.0.1", (error) => {
    if (error !== undefined) {
      console.error(`${new Date().toISOString()} Private API could not start:`, error);
      return;
    }
    console.log(`${new Date().toISOString()} Private API listening on http://127.0.0.1:${String(apiPort)}`);
  });
}
