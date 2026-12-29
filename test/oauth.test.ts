import { createServer, type RequestListener, type Server } from "node:http";
import { Client, StreamableHTTPClientTransport, type VersionNegotiationOptions } from "@modelcontextprotocol/client";
import pkceChallenge from "pkce-challenge";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { GithubOAuthProvider, type UpstreamIdentity } from "../src/auth/github-provider.js";
import { OAuthStore } from "../src/auth/oauth-store.js";
import { GarminData } from "../src/data.js";
import { openDatabase, type Db } from "../src/db.js";
import { GarminClient } from "../src/garmin/client.js";
import { GoalStore } from "../src/goals.js";
import { PlanStore } from "../src/plans.js";
import { SERVER_INSTRUCTIONS } from "../src/register.js";
import { Store } from "../src/store.js";

const PUBLIC_URL = new URL("https://garmin.example.test");
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const RESOURCE = "https://garmin.example.test/mcp";
const DAY_MS = 86_400_000;

const upstream = {
  nextUser: { id: 12345678, login: "octocat" },
  authorizeUrl: (state: string) => new URL(`https://github.example.test/authorize?state=${state}`),
  identify(): Promise<{ id: number; login: string }> {
    return Promise.resolve(this.nextUser);
  },
} satisfies UpstreamIdentity & { nextUser: { id: number; login: string } };

const OWNER = { id: 12345678, login: "octocat" };

const documents = {
  requests: [] as string[],
  answer: ((_req, res) => res.writeHead(404).end()) as RequestListener,
};
const documentHost = createServer((req, res) => {
  documents.requests.push(req.url ?? "");
  documents.answer(req, res);
});

async function listen(target: Server): Promise<string> {
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const address = target.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  return `http://127.0.0.1:${String(address.port)}`;
}

let server: Server;
let base: string;
let db: Db;

beforeAll(async () => {
  const documentBase = await listen(documentHost);
  db = openDatabase(":memory:");
  const provider = new GithubOAuthProvider({
    issuerUrl: new URL(new URL(PUBLIC_URL).origin),
    store: new OAuthStore(db),
    github: upstream,
    fetchDocument: (url, init) => fetch(new URL(new URL(url).pathname, documentBase), init),
    allowedGithubUserId: OWNER.id,
    resourceUrl: new URL(RESOURCE),
  });
  const data = new GarminData(new Store(db), new GarminClient(() => Promise.reject(new Error("Garmin is not used here"))));
  const app = createApp({ port: 0, publicUrl: PUBLIC_URL, allowedGithubUserId: OWNER.id }, data, new GoalStore(db), new PlanStore(db), provider, "<!doctype html>");
  server = createServer(app);
  base = await listen(server);
});

afterAll(() => {
  server.close();
  documentHost.close();
});

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

let registrations = 0;

function registrationHeaders(): Record<string, string> {
  registrations += 1;
  return { "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${String(registrations)}` };
}

async function register(redirectUri = CLAUDE_CALLBACK): Promise<Response> {
  return fetch(`${base}/register`, {
    method: "POST",
    headers: registrationHeaders(),
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      client_name: "Claude",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
}

type ConsentScreen = { cookie: string; consentId: string; html: string; headers: Headers };

async function openConsent(clientId: string, codeChallenge: string): Promise<ConsentScreen> {
  const authorize = new URL(`${base}/authorize`);
  for (const [key, value] of Object.entries({
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    response_type: "code",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state: "client-state",
    resource: RESOURCE,
  })) {
    authorize.searchParams.set(key, value);
  }
  const response = await fetch(authorize, { redirect: "manual" });
  expect(response.status).toBe(200);
  const html = await response.text();
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const consentId = /name="consent_id" value="([^"]+)"/.exec(html)?.[1] ?? "";
  return { cookie, consentId, html, headers: response.headers };
}

function decide(
  screen: ConsentScreen,
  decision: "allow" | "deny",
  cookie = screen.cookie,
  origin = new URL(PUBLIC_URL).origin,
): Promise<Response> {
  return fetch(`${base}/oauth/consent`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: origin },
    body: new URLSearchParams({ consent_id: screen.consentId, decision }),
  });
}

function githubCallback(upstreamState: string, cookie: string): Promise<Response> {
  return fetch(`${base}/oauth/github/callback?state=${upstreamState}&code=github-code`, {
    redirect: "manual",
    headers: { Cookie: cookie },
  });
}

async function authorizeAs(user: { id: number; login: string }, clientId: string, codeChallenge: string): Promise<URL> {
  upstream.nextUser = user;
  const screen = await openConsent(clientId, codeChallenge);
  const toGithub = await decide(screen, "allow");
  expect(toGithub.status).toBe(302);
  const upstreamState = new URL(toGithub.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const callback = await githubCallback(upstreamState, screen.cookie);
  expect(callback.status).toBe(302);
  return new URL(callback.headers.get("location") ?? "");
}

type Credentials = { client_id: string; client_secret: string };

async function registeredWithSecret(): Promise<Credentials> {
  const registration = await json(
    await fetch(`${base}/register`, {
      method: "POST",
      headers: registrationHeaders(),
      body: JSON.stringify({
        redirect_uris: [CLAUDE_CALLBACK],
        client_name: "Claude",
        token_endpoint_auth_method: "client_secret_post",
      }),
    }),
  );
  return { client_id: String(registration["client_id"]), client_secret: String(registration["client_secret"]) };
}

type Tokens = { access_token: string; refresh_token: string };

async function tokens(response: Response): Promise<Tokens> {
  expect(response.status).toBe(200);
  const body = await json(response);
  return { access_token: String(body["access_token"]), refresh_token: String(body["refresh_token"]) };
}

async function signIn(client: { client_id: string; client_secret?: string }): Promise<Tokens> {
  const { code_verifier, code_challenge } = await pkceChallenge();
  const redirect = await authorizeAs(OWNER, client.client_id, code_challenge);
  return tokens(
    await token({
      grant_type: "authorization_code",
      ...client,
      code: redirect.searchParams.get("code") ?? "",
      code_verifier,
      redirect_uri: CLAUDE_CALLBACK,
      resource: RESOURCE,
    }),
  );
}

function refresh(client: { client_id: string; client_secret?: string }, refreshToken: string): Promise<Response> {
  return token({ grant_type: "refresh_token", ...client, refresh_token: refreshToken });
}

async function registeredClientId(name = "Claude"): Promise<string> {
  const response = await fetch(`${base}/register`, {
    method: "POST",
    headers: registrationHeaders(),
    body: JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK], client_name: name, token_endpoint_auth_method: "none" }),
  });
  return String((await json(response))["client_id"]);
}

function token(params: Record<string, string>): Promise<Response> {
  return fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
}

function initialize(accessToken?: string): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(accessToken === undefined ? {} : { Authorization: `Bearer ${accessToken}` }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }),
  });
}

describe("discovery", () => {
  it("publishes protected resource metadata pointing at this authorization server", async () => {
    const metadata = await json(await fetch(`${base}/.well-known/oauth-protected-resource/mcp`));
    expect(metadata["resource"]).toBe(RESOURCE);
    expect(metadata["authorization_servers"]).toEqual(["https://garmin.example.test/"]);
  });

  it("publishes authorization server metadata with PKCE and dynamic registration", async () => {
    const metadata = await json(await fetch(`${base}/.well-known/oauth-authorization-server`));
    expect(metadata).toMatchObject({
      issuer: "https://garmin.example.test/",
      authorization_endpoint: "https://garmin.example.test/authorize",
      token_endpoint: "https://garmin.example.test/token",
      registration_endpoint: "https://garmin.example.test/register",
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("answers an unauthenticated MCP request with 401 and the resource metadata URL", async () => {
    const response = await initialize();
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://garmin.example.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("rejects an invalid bearer token", async () => {
    expect((await initialize("not-a-token")).status).toBe(401);
  });
});

describe("error responses", () => {
  it("answers malformed JSON with a generic 400 and no stack trace", async () => {
    const response = await fetch(`${base}/anything`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body).toBe(JSON.stringify({ error: "bad_request" }));
  });
});

describe("request log", () => {
  async function loggedLine(url: string): Promise<string> {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await (await fetch(url)).text();
      await vi.waitFor(() => {
        expect(log).toHaveBeenCalled();
      });
      return String(log.mock.calls[0]?.[0]);
    } finally {
      log.mockRestore();
    }
  }

  it("logs the requested path without its query string", async () => {
    expect(await loggedLine(`${base}/nope?code=secret`)).toMatch(/ GET \/nope 404 \d+ms$/);
  });

  it("logs the MCP method and the tool or resource it targets, never the arguments", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const client = await connectMcp("legacy");
      await client.readResource({ uri: "ui://garmin/charts.html" });
      await client.callTool({ name: "show_hrv_chart", arguments: { start_date: "2030-01-01", end_date: "2030-01-02" } });
      await client.close();
      const lines = log.mock.calls.map(([line]) => String(line));
      expect(lines.some((line) => / POST \/mcp resources\/read ui:\/\/garmin\/charts\.html 200 \d+ms$/.test(line))).toBe(true);
      expect(lines.some((line) => / POST \/mcp tools\/call show_hrv_chart 200 \d+ms$/.test(line))).toBe(true);
      expect(lines.join("\n")).not.toContain("2030-01-01");
    } finally {
      log.mockRestore();
    }
  });

  it("cuts a long path short", async () => {
    expect((await loggedLine(`${base}/${"a".repeat(5000)}`)).length).toBeLessThan(200);
  });

  it("keeps a request's method and target on one log line of bounded length", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const forged = "tools/call 200 1ms\n2026-01-01T00:00:00.000Z GET /mcp 200 1ms";
      await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: forged, params: { name: "x".repeat(5000) } }),
      });
      await vi.waitFor(() => {
        expect(log).toHaveBeenCalled();
      });
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toMatch(/^\S+ POST \/mcp \S+ \S+ 401 \d+ms$/);
      expect(line.length).toBeLessThan(400);
    } finally {
      log.mockRestore();
    }
  });

  it("logs paths served by a mounted router as requested", async () => {
    expect(await loggedLine(`${base}/.well-known/oauth-authorization-server`)).toMatch(
      / GET \/\.well-known\/oauth-authorization-server 200 \d+ms$/,
    );
  });
});

describe("dynamic client registration", () => {
  it("refuses redirect URIs other than Claude's callback or loopback", async () => {
    const response = await register("https://attacker.example/callback");
    expect(response.status).toBe(400);
    expect((await json(response))["error"]).toBe("invalid_client_metadata");
  });

  it("accepts a loopback redirect for local tools such as the MCP Inspector", async () => {
    expect((await register("http://localhost:6274/oauth/callback")).status).toBe(201);
  });
});

async function publishedIssuer(): Promise<string> {
  return String((await json(await fetch(`${base}/.well-known/oauth-authorization-server`)))["issuer"]);
}

describe("client ID metadata documents", () => {
  const CLAUDE = {
    client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    client_name: "Claude",
    redirect_uris: [CLAUDE_CALLBACK],
    token_endpoint_auth_method: "none",
  };
  const CLAUDE_CODE = {
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  };
  const CLIENT = { client_id: CLAUDE.client_id };

  beforeEach(() => {
    documents.requests = [];
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function serve(body: string, headers: Record<string, string> = { "Content-Type": "application/json" }): void {
    documents.answer = (_req, res) => res.writeHead(200, headers).end(body);
  }

  async function authorize(clientId: string, redirectUri = CLAUDE_CALLBACK): Promise<Response> {
    const url = new URL(`${base}/authorize`);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: (await pkceChallenge()).code_challenge,
      code_challenge_method: "S256",
    }).toString();
    return fetch(url, { redirect: "manual", headers: { "X-Forwarded-For": "203.0.113.50" } });
  }

  async function expectRefused(response: Response, error: string): Promise<void> {
    expect(response.status).toBe(400);
    expect((await json(response))["error"]).toBe(error);
  }

  it("are advertised next to public clients and dynamic registration, as Claude requires before using them", async () => {
    const metadata = await json(await fetch(`${base}/.well-known/oauth-authorization-server`));
    expect(metadata["client_id_metadata_document_supported"]).toBe(true);
    expect(metadata["token_endpoint_auth_methods_supported"]).toContain("none");
    expect(metadata["registration_endpoint"]).toBe("https://garmin.example.test/register");
  });

  it("let Claude sign in, use /mcp and refresh without registering", async () => {
    serve(JSON.stringify(CLAUDE));
    const issued = await signIn(CLIENT);
    expect((await initialize(issued.access_token)).status).toBe(200);
    const renewed = await tokens(await refresh(CLIENT, issued.refresh_token));
    expect((await initialize(renewed.access_token)).status).toBe(200);
  });

  it("show on the consent page who is asking and where the details come from", async () => {
    serve(JSON.stringify(CLAUDE));
    const { html } = await openConsent(CLAUDE.client_id, (await pkceChallenge()).code_challenge);
    expect(html).toContain("<strong>Claude</strong>");
    expect(html).toContain(`<code>${CLAUDE.client_id}</code>`);
    expect(html).not.toContain("on your own computer");
  });

  it("let Claude Code use its loopback redirect on any port, with a warning", async () => {
    serve(JSON.stringify(CLAUDE_CODE));
    const response = await authorize(CLAUDE_CODE.client_id, "http://localhost:3118/callback");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("on your own computer");
  });

  it("limit a client to the redirect URIs in its own document", async () => {
    serve(JSON.stringify(CLAUDE_CODE));
    await expectRefused(await authorize(CLAUDE_CODE.client_id, CLAUDE_CALLBACK), "invalid_request");
  });

  it("still work when they list a redirect URI this server does not allow, which stays refused", async () => {
    const unknown = "https://attacker.example/callback";
    serve(JSON.stringify({ ...CLAUDE, redirect_uris: [CLAUDE_CALLBACK, unknown] }));
    expect((await authorize(CLAUDE.client_id)).status).toBe(200);
    await expectRefused(await authorize(CLAUDE.client_id, unknown), "invalid_request");
  });

  it("are read again at each sign-in, so a change at Claude applies at once", async () => {
    serve(JSON.stringify(CLAUDE));
    expect((await authorize(CLAUDE.client_id)).status).toBe(200);
    serve(JSON.stringify({ ...CLAUDE, redirect_uris: ["https://claude.com/api/mcp/auth_callback"] }));
    await expectRefused(await authorize(CLAUDE.client_id), "invalid_request");
  });

  it("are not needed to finish a sign-in or refresh while their host is down", async () => {
    serve(JSON.stringify(CLAUDE));
    const { code_verifier, code_challenge } = await pkceChallenge();
    const redirect = await authorizeAs(OWNER, CLAUDE.client_id, code_challenge);
    documents.answer = (req) => req.socket.destroy();
    documents.requests = [];

    const issued = await tokens(
      await token({ grant_type: "authorization_code", ...CLIENT, code: redirect.searchParams.get("code") ?? "", code_verifier }),
    );
    expect((await refresh(CLIENT, issued.refresh_token)).status).toBe(200);
    expect(documents.requests).toEqual([]);

    await expectRefused(await authorize(CLAUDE.client_id), "temporarily_unavailable");
  });

  it("do not let one client refresh another's tokens", async () => {
    serve(JSON.stringify(CLAUDE));
    const issued = await signIn(CLIENT);
    await expectRefused(await refresh({ client_id: CLAUDE_CODE.client_id }, issued.refresh_token), "invalid_grant");
    await expectRefused(await refresh({ client_id: await registeredClientId() }, issued.refresh_token), "invalid_grant");
  });

  it.each([
    "https://attacker.example/client.json",
    "https://claude.ai.attacker.example/client.json",
    "https://attacker.example/https://claude.ai/client.json",
    "http://claude.ai/client.json",
    "https://claude.ai:8443/client.json",
    "https://user:password@claude.ai/client.json",
    "https://claude.ai@127.0.0.1/client.json",
    "https://127.0.0.1/client.json",
    "https://claude.ai/oauth/../client.json",
    "https://claude.ai/oauth/%2e%2e/client.json",
    "https://claude.ai/client.json?a=b",
    "https://claude.ai/client.json#a",
    "https://claude.ai/",
  ])("are never requested from %s", async (clientId) => {
    serve(JSON.stringify({ ...CLAUDE, client_id: clientId }));
    await expectRefused(await authorize(clientId), "invalid_client");
    await expectRefused(await refresh({ client_id: clientId }, "any"), "invalid_client");
    expect(documents.requests).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["names another client_id", { client_id: CLAUDE_CODE.client_id }],
    ["has no client_name", { client_name: undefined }],
    ["has no redirect_uris", { redirect_uris: undefined }],
    ["has an empty list of redirect_uris", { redirect_uris: [] }],
    ["lists a redirect URI that is not a URL", { redirect_uris: [CLAUDE_CALLBACK, "callback"] }],
    ["asks for client authentication", { token_endpoint_auth_method: "private_key_jwt" }],
  ])("are refused when the document %s", async (_, change) => {
    serve(JSON.stringify({ ...CLAUDE, ...change }));
    await expectRefused(await authorize(CLAUDE.client_id), "invalid_client");
  });

  it.each<[string, RequestListener]>([
    ["redirects elsewhere", (req, res) => {
      if (req.url === "/moved") res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(CLAUDE));
      else res.writeHead(302, { Location: "/moved" }).end();
    }],
    ["answers with an error status", (_req, res) => res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify(CLAUDE))],
    ["does not say it is JSON", (_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(JSON.stringify(CLAUDE))],
    ["is not valid JSON", (_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end("{")],
    ["is larger than 5 KB", (_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...CLAUDE, padding: "x".repeat(5 * 1024) }))],
  ])("are not used when the response %s", async (_, answer) => {
    documents.answer = answer;
    await expectRefused(await authorize(CLAUDE.client_id), "temporarily_unavailable");
    expect(documents.requests).toEqual(["/oauth/mcp-oauth-client-metadata"]);
  });

  it("do not keep a sign-in waiting when the response stalls halfway", async () => {
    documents.answer = (_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).write("{");
    await expectRefused(await authorize(CLAUDE.client_id), "temporarily_unavailable");
  });
});

describe("client secrets", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets a client with a secret keep refreshing more than 30 days after it registered", async () => {
    const client = await registeredWithSecret();
    const issued = await signIn(client);

    const registeredAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(registeredAt + 20 * DAY_MS);
    const afterTwentyDays = await tokens(await refresh(client, issued.refresh_token));

    vi.setSystemTime(registeredAt + 40 * DAY_MS);
    expect((await refresh(client, afterTwentyDays.refresh_token)).status).toBe(200);
  });

  it("keeps no copy of a client secret that could be read back", async () => {
    const client = await registeredWithSecret();
    const stored = db
      .prepare<[string], Record<string, unknown>>("SELECT * FROM oauth_clients WHERE client_id = ?")
      .get(client.client_id);
    expect(JSON.stringify(stored)).not.toContain(client.client_secret);
  });

  it("refuses a token request with a wrong or missing client secret", async () => {
    const client = await registeredWithSecret();
    const issued = await signIn(client);

    const wrong = await refresh({ ...client, client_secret: "not-the-secret" }, issued.refresh_token);
    expect(wrong.status).toBe(400);
    expect((await json(wrong))["error"]).toBe("invalid_client");
    const missing = await refresh({ client_id: client.client_id }, issued.refresh_token);
    expect(missing.status).toBe(400);
    expect((await json(missing))["error"]).toBe("invalid_client");

    expect((await refresh(client, issued.refresh_token)).status).toBe(200);
  });

  it("refuses to revoke a token for a client that presents a wrong secret", async () => {
    const client = await registeredWithSecret();
    const issued = await signIn(client);
    const revoke = await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...client, client_secret: "not-the-secret", token: issued.access_token }),
    });
    expect(revoke.status).toBe(400);
    expect((await initialize(issued.access_token)).status).toBe(200);
  });
});

describe("revocation", () => {
  function revoke(clientId: string, accessToken: string): Promise<Response> {
    return fetch(`${base}/revoke`, { method: "POST", body: new URLSearchParams({ client_id: clientId, token: accessToken }) });
  }

  it("ends an access token for the client it was issued to, and for no other client", async () => {
    const clientId = await registeredClientId();
    const issued = await signIn({ client_id: clientId });

    expect((await revoke(await registeredClientId(), issued.access_token)).status).toBe(200);
    expect((await initialize(issued.access_token)).status).toBe(200);

    expect((await revoke(clientId, issued.access_token)).status).toBe(200);
    expect((await initialize(issued.access_token)).status).toBe(401);
  });
});

describe("requests from a loopback client such as Claude Code", () => {
  async function authorizeStatus(redirectUri: string): Promise<number> {
    const registration = await register("http://localhost/callback");
    expect(registration.status).toBe(201);
    const { client_id } = await json(registration);
    const authorize = new URL(`${base}/authorize`);
    authorize.search = new URLSearchParams({
      client_id: String(client_id),
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: (await pkceChallenge()).code_challenge,
      code_challenge_method: "S256",
    }).toString();
    return (await fetch(authorize, { redirect: "manual" })).status;
  }

  it("accepts the registered redirect URI on any port", async () => {
    expect(await authorizeStatus("http://localhost:3118/callback")).toBe(200);
  });

  it.each(["http://localhost:3118/other", "http://localhost.attacker.example/callback", "https://attacker.example/callback"])(
    "refuses %s, which differs in more than the port",
    async (redirectUri) => {
      expect(await authorizeStatus(redirectUri)).toBe(400);
    },
  );

  it("lets a page on another local port register and ask for tokens", async () => {
    for (const path of ["/register", "/token"]) {
      const preflight = await fetch(`${base}${path}`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:6274",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type",
        },
      });
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-headers")).toBe("content-type");
    }
  });
});

describe("rate limits", () => {
  it("stops a caller that keeps guessing a client secret, without affecting others", async () => {
    const client = await registeredWithSecret();
    const guess = (from: string) =>
      fetch(`${base}/token`, {
        method: "POST",
        headers: { "X-Forwarded-For": from },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: client.client_id, client_secret: "guess", refresh_token: "x" }),
      });
    for (let attempt = 0; attempt < 50; attempt++) expect((await guess("203.0.113.1")).status).toBe(400);
    expect((await guess("203.0.113.1")).status).toBe(429);
    expect((await guess("203.0.113.2")).status).toBe(400);
  });
});

describe("refresh token reuse", () => {
  it("ends the whole sign-in when a refresh token is presented a second time", async () => {
    const client = { client_id: await registeredClientId() };
    const first = await signIn(client);
    const second = await tokens(await refresh(client, first.refresh_token));
    expect((await initialize(second.access_token)).status).toBe(200);

    const reuse = await refresh(client, first.refresh_token);
    expect(reuse.status).toBe(400);
    expect((await json(reuse))["error"]).toBe("invalid_grant");

    expect((await initialize(first.access_token)).status).toBe(401);
    expect((await initialize(second.access_token)).status).toBe(401);
    expect((await refresh(client, second.refresh_token)).status).toBe(400);
  });

  it("leaves another sign-in of the same client working", async () => {
    const client = { client_id: await registeredClientId() };
    const stolen = await signIn(client);
    const other = await signIn(client);
    await refresh(client, stolen.refresh_token);
    await refresh(client, stolen.refresh_token);

    expect((await initialize(other.access_token)).status).toBe(200);
    expect((await refresh(client, other.refresh_token)).status).toBe(200);
  });
});

describe("abandoned registrations", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function consentStatus(clientId: string): Promise<number> {
    const authorize = new URL(`${base}/authorize`);
    for (const [key, value] of Object.entries({
      client_id: clientId,
      redirect_uri: CLAUDE_CALLBACK,
      response_type: "code",
      code_challenge: (await pkceChallenge()).code_challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    })) {
      authorize.searchParams.set(key, value);
    }
    return (await fetch(authorize, { redirect: "manual" })).status;
  }

  it("forgets a client that never signed in a day after it last asked for consent, at the next registration", async () => {
    const abandoned = await registeredClientId();
    const signedIn = { client_id: await registeredClientId() };
    const issued = await signIn(signedIn);
    const registeredAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });

    vi.setSystemTime(registeredAt + DAY_MS - 3_600_000);
    await registeredClientId();
    expect(await consentStatus(abandoned)).toBe(200);

    vi.setSystemTime(registeredAt + 2 * DAY_MS - 3_600_000 - 60_000);
    await registeredClientId();
    expect(await consentStatus(abandoned)).toBe(200);

    vi.setSystemTime(registeredAt + 3 * DAY_MS);
    const fresh = await registeredClientId();
    expect(await consentStatus(abandoned)).toBe(400);
    expect(await consentStatus(fresh)).toBe(200);
    expect((await refresh(signedIn, issued.refresh_token)).status).toBe(200);
  });

  it("keeps a day-old client whose sign-in is under way", async () => {
    const clientId = await registeredClientId();
    const registeredAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(registeredAt + DAY_MS + 60_000);
    const { code_verifier, code_challenge } = await pkceChallenge();
    const screen = await openConsent(clientId, code_challenge);
    await registeredClientId();

    const toGithub = await decide(screen, "allow");
    const upstreamState = new URL(toGithub.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const callback = await githubCallback(upstreamState, screen.cookie);
    await registeredClientId();
    const issued = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code: new URL(callback.headers.get("location") ?? "").searchParams.get("code") ?? "",
      code_verifier,
      redirect_uri: CLAUDE_CALLBACK,
      resource: RESOURCE,
    });
    expect(issued.status).toBe(200);
  });
});

describe("authorization code flow", () => {
  it("names this server as issuer in the redirect, as its metadata promises (RFC 9207)", async () => {
    const metadata = await json(await fetch(`${base}/.well-known/oauth-authorization-server`));
    expect(metadata["authorization_response_iss_parameter_supported"]).toBe(true);
    const redirect = await authorizeAs(OWNER, await registeredClientId(), (await pkceChallenge()).code_challenge);
    expect(redirect.searchParams.get("iss")).toBe(metadata["issuer"]);
  });

  it("signs in the allowed GitHub user, issues tokens and serves /mcp", async () => {
    const clientId = String((await json(await register()))["client_id"]);
    const { code_verifier, code_challenge } = await pkceChallenge();
    const redirect = await authorizeAs(OWNER, clientId, code_challenge);
    expect(redirect.origin + redirect.pathname).toBe(CLAUDE_CALLBACK);
    expect(redirect.searchParams.get("state")).toBe("client-state");
    const code = redirect.searchParams.get("code") ?? "";

    const wrongVerifier = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: (await pkceChallenge()).code_verifier,
      redirect_uri: CLAUDE_CALLBACK,
    });
    expect(wrongVerifier.status).toBe(400);

    const issued = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier,
      redirect_uri: CLAUDE_CALLBACK,
      resource: RESOURCE,
    });
    expect(issued.status).toBe(200);
    const tokens = await json(issued);
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });

    expect((await initialize(String(tokens["access_token"]))).status).toBe(200);

    const replay = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier,
      redirect_uri: CLAUDE_CALLBACK,
    });
    expect(replay.status).toBe(400);

    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: String(tokens["refresh_token"]),
    });
    expect(refreshed.status).toBe(200);
    expect((await initialize(String((await json(refreshed))["access_token"]))).status).toBe(200);

    const reusedRefresh = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: String(tokens["refresh_token"]),
    });
    expect(reusedRefresh.status).toBe(400);
  });

  it.each<[string, Record<string, string>]>([
    ["without PKCE", {}],
    ["with a plain PKCE challenge", { code_challenge: "challenge", code_challenge_method: "plain" }],
  ])("sends a request %s back to the client with its state, and shows no consent page", async (_, pkce) => {
    const authorize = new URL(`${base}/authorize`);
    authorize.search = new URLSearchParams({
      client_id: await registeredClientId(),
      redirect_uri: CLAUDE_CALLBACK,
      response_type: "code",
      state: "client-state",
      ...pkce,
    }).toString();
    const response = await fetch(authorize, { redirect: "manual" });
    expect(response.status).toBe(302);
    const redirect = new URL(response.headers.get("location") ?? "");
    expect(redirect.origin + redirect.pathname).toBe(CLAUDE_CALLBACK);
    expect(redirect.searchParams.get("error")).toBe("invalid_request");
    expect(redirect.searchParams.get("state")).toBe("client-state");
  });

  it("exchanges a code only for the client and redirect URI it was issued to", async () => {
    const clientId = await registeredClientId();
    const { code_verifier, code_challenge } = await pkceChallenge();
    const code = (await authorizeAs(OWNER, clientId, code_challenge)).searchParams.get("code") ?? "";
    const request = { grant_type: "authorization_code", client_id: clientId, code, code_verifier, redirect_uri: CLAUDE_CALLBACK };

    const otherClient = await token({ ...request, client_id: await registeredClientId() });
    expect(otherClient.status).toBe(400);
    expect((await json(otherClient))["error"]).toBe("invalid_grant");

    const otherRedirect = await token({ ...request, redirect_uri: "https://claude.com/api/mcp/auth_callback" });
    expect(otherRedirect.status).toBe(400);
    expect((await json(otherRedirect))["error"]).toBe("invalid_grant");
  });

  it("refreshes tokens only for the client they were issued to", async () => {
    const client = { client_id: await registeredClientId() };
    const issued = await signIn(client);
    const other = await refresh({ client_id: await registeredClientId() }, issued.refresh_token);
    expect(other.status).toBe(400);
    expect((await json(other))["error"]).toBe("invalid_grant");
    expect((await refresh(client, issued.refresh_token)).status).toBe(200);
  });

  it("denies another GitHub account even if it took over the allowed login name", async () => {
    const clientId = String((await json(await register()))["client_id"]);
    const { code_challenge } = await pkceChallenge();
    const redirect = await authorizeAs({ id: 999, login: "octocat" }, clientId, code_challenge);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
    expect(redirect.searchParams.get("state")).toBe("client-state");
  });

  it("refuses a token request for a different resource", async () => {
    const clientId = String((await json(await register()))["client_id"]);
    const { code_verifier, code_challenge } = await pkceChallenge();
    const code = (await authorizeAs(OWNER, clientId, code_challenge)).searchParams.get("code") ?? "";
    const response = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier,
      redirect_uri: CLAUDE_CALLBACK,
      resource: "https://other.example.test/mcp",
    });
    expect(response.status).toBe(400);
  });

  it("rejects a GitHub callback with an unknown state", async () => {
    const response = await fetch(`${base}/oauth/github/callback?state=forged&code=x`, { redirect: "manual" });
    expect(response.status).toBe(400);
  });
});

async function signedInAccessToken(): Promise<string> {
  const clientId = await registeredClientId();
  const { code_verifier, code_challenge } = await pkceChallenge();
  const code = (await authorizeAs(OWNER, clientId, code_challenge)).searchParams.get("code") ?? "";
  const issued = await token({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier,
    redirect_uri: CLAUDE_CALLBACK,
  });
  return String((await json(issued))["access_token"]);
}

async function connectMcp(mode: NonNullable<VersionNegotiationOptions["mode"]>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${await signedInAccessToken()}` } },
  });
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  await client.connect(transport);
  return client;
}

describe("MCP protocol versions", () => {
  it("serves clients on the 2026-07-28 protocol, as claude.ai now connects", async () => {
    const client = await connectMcp({ pin: "2026-07-28" });
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("list_activities");
    await client.close();
  });

  it("still serves clients that start with initialize", async () => {
    const client = await connectMcp("legacy");
    expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("list_activities");
    await client.close();
  });
});

describe("consent", () => {
  it("shows the client name escaped and cannot be framed", async () => {
    const clientId = await registeredClientId("<script>alert(1)</script>");
    const screen = await openConsent(clientId, (await pkceChallenge()).code_challenge);
    expect(screen.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(screen.html).not.toContain("<script>");
    expect(screen.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(screen.cookie).toMatch(/^garmin_mcp_auth=/);
  });

  it("returns access_denied to the client when the user denies", async () => {
    const screen = await openConsent(await registeredClientId(), (await pkceChallenge()).code_challenge);
    const response = await decide(screen, "deny");
    const redirect = new URL(response.headers.get("location") ?? "");
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe("client-state");
    expect(redirect.searchParams.get("iss")).toBe(await publishedIssuer());
  });

  it("lets the browser follow the form's redirects to GitHub and back to the client, and nowhere else", async () => {
    const screen = await openConsent(await registeredClientId(), (await pkceChallenge()).code_challenge);
    const policy = screen.headers.get("content-security-policy") ?? "";
    expect(/form-action ([^;]+)/.exec(policy)?.[1]).toBe("'self' https://github.com https://claude.ai");
  });

  it("refuses a consent decision posted from another site", async () => {
    const screen = await openConsent(await registeredClientId(), (await pkceChallenge()).code_challenge);
    expect((await decide(screen, "allow", screen.cookie, "https://attacker.example")).status).toBe(403);
  });

  it("rejects a consent decision from a browser that did not open the consent page", async () => {
    const screen = await openConsent(await registeredClientId(), (await pkceChallenge()).code_challenge);
    expect((await decide(screen, "allow", "garmin_mcp_auth=someone-else")).status).toBe(400);
  });

  it("rejects a GitHub callback arriving in a different browser than the one that consented", async () => {
    upstream.nextUser = OWNER;
    const screen = await openConsent(await registeredClientId(), (await pkceChallenge()).code_challenge);
    const toGithub = await decide(screen, "allow");
    const upstreamState = new URL(toGithub.headers.get("location") ?? "").searchParams.get("state") ?? "";
    expect((await githubCallback(upstreamState, "garmin_mcp_auth=victim-browser")).status).toBe(400);
  });

  it("skips GitHub entirely until consent is given", async () => {
    const screen = await openConsent(await registeredClientId(), (await pkceChallenge()).code_challenge);
    expect((await githubCallback(screen.consentId, screen.cookie)).status).toBe(400);
  });
});
