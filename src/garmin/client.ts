import { z } from "zod";
import { splitDateRange, type DateRange } from "../dates.js";
import {
  activityDetailSchema,
  dailySummariesSchema,
  fitnessAgeSchema,
  heartRateZonesSchema,
  hrvDailySummarySchema,
  maxMetSchema,
  sleepResponseSchema,
  summarizedActivitySchema,
  type ActivityDetail,
  type DailySleep,
  type DailySummary,
  type FitnessAge,
  type HeartRateZones,
  type HrvSummary,
  type MaxMet,
  type SummarizedActivity,
} from "./schemas.js";

const BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const TOKEN_REFRESH_WINDOW_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const ACTIVITY_PAGE_SIZE = 99;
const ZIP_ACCEPT = "application/zip, application/x-zip-compressed, application/octet-stream";

const RATE_LIMITED_STATUS = 429;
const SERVER_ERROR_STATUS = 500;

export class GarminTemporarilyUnavailable extends Error {}

export class MissingActivity extends Error {}

class GarminApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function apiError(status: number, method: string, path: string, body: string): Error {
  if (status === RATE_LIMITED_STATUS) {
    return new GarminTemporarilyUnavailable(
      "Garmin is limiting how often this server may ask for data (HTTP 429). Wait a few minutes before asking for Garmin data again.",
    );
  }
  if (status >= SERVER_ERROR_STATUS) {
    return new GarminTemporarilyUnavailable(
      `Garmin had a problem answering ${path} (HTTP ${String(status)}); the fault is on Garmin's side, not this server. Try again in a few minutes.`,
    );
  }
  return new GarminApiError(status, `Garmin ${method} ${path} failed with HTTP ${String(status)}: ${body.slice(0, 300)}`);
}

function fetchFailure(error: unknown): unknown {
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return new GarminTemporarilyUnavailable(
      `Garmin did not answer within ${String(REQUEST_TIMEOUT_MS / 1000)} seconds. This is usually temporary; try again in a minute.`,
      { cause: error },
    );
  }
  if (error instanceof TypeError) {
    return new GarminTemporarilyUnavailable(
      "Garmin could not be reached (network error). This is usually temporary; try again in a minute.",
      { cause: error },
    );
  }
  return error;
}

async function callGarmin<T>(url: URL, init: RequestInit, read: (response: Response) => Promise<T>): Promise<T> {
  try {
    return await read(await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
  } catch (error) {
    throw fetchFailure(error);
  }
}

function unreadable(path: string, cause: unknown): Error {
  return new Error(
    `Garmin answered ${path} with data this server cannot read; Garmin may have changed its API. Retrying will not help; tell the user the server needs an update.`,
    { cause },
  );
}

const REJECTED_KEY_STATUSES = new Set([401, 403]);
const MISSING_ACTIVITY_STATUSES = new Set([403, 404]);

type BearerToken = { value: string; expiresAt: number };

const jwtPayloadSchema = z.object({ exp: z.number() });

function tokenExpiry(jwt: string): number {
  const [, payload = ""] = jwt.split(".");
  try {
    return jwtPayloadSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).exp * 1000;
  } catch (error) {
    throw unreadable(TOKEN_PATH, error);
  }
}

export class GarminClient {
  #token: Promise<BearerToken> | undefined;

  constructor(private readonly readApiKey: () => Promise<string>) {}

  async signIn(): Promise<void> {
    await this.#bearerToken();
  }

  async searchActivities(range: DateRange): Promise<SummarizedActivity[]> {
    const activities: SummarizedActivity[] = [];
    for (const chunk of splitDateRange(range)) {
      for (let start = 0; ; start += ACTIVITY_PAGE_SIZE) {
        const page = await this.#getJson(
          "/activitylist-service/activities/search/activities",
          z.array(summarizedActivitySchema),
          {
            start: String(start),
            limit: String(ACTIVITY_PAGE_SIZE),
            startDate: chunk.start,
            endDate: chunk.end,
            sortOrder: "asc",
          },
        );
        activities.push(...page);
        if (page.length < ACTIVITY_PAGE_SIZE) break;
      }
    }
    return activities;
  }

  async firstActivity(): Promise<SummarizedActivity | undefined> {
    const [first] = await this.#getJson(
      "/activitylist-service/activities/search/activities",
      z.array(summarizedActivitySchema),
      { start: "0", limit: "1", sortOrder: "asc" },
    );
    return first;
  }

  async activity(activityId: number): Promise<ActivityDetail> {
    try {
      return await this.#getJson(`/activity-service/activity/${String(activityId)}`, activityDetailSchema);
    } catch (error) {
      if (error instanceof GarminApiError && MISSING_ACTIVITY_STATUSES.has(error.status)) {
        throw new MissingActivity(`Garmin has no activity ${String(activityId)} in this account. Use list_activities to find activity IDs.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  async activityFile(activityId: number): Promise<Uint8Array> {
    return this.#request(
      `/download-service/files/activity/${String(activityId)}`,
      {},
      ZIP_ACCEPT,
      async (response) => new Uint8Array(await response.arrayBuffer()),
    );
  }

  async sleep(range: DateRange): Promise<DailySleep[]> {
    return this.#perChunk(range, async (chunk) => {
      const nights = await this.#getJson(
        "/sleep-service/sleep/dailySleepSummariesByDate",
        z.array(sleepResponseSchema),
        { startDate: chunk.start, endDate: chunk.end },
      );
      return nights.filter((night): night is DailySleep => night.calendarDate !== null);
    });
  }

  async hrv(range: DateRange): Promise<HrvSummary[]> {
    return this.#perChunk(range, async (chunk) => {
      const body = await this.#getJson(`/hrv-service/hrv/daily/${chunk.start}/${chunk.end}`, hrvDailySummarySchema);
      return body?.hrvSummaries ?? [];
    });
  }

  async dailySummaries(range: DateRange): Promise<DailySummary[]> {
    return this.#perChunk(range, async (chunk) => {
      const body = await this.#getJson("/usersummary-service/v2/dailysummaries", dailySummariesSchema, {
        startDate: chunk.start,
        endDate: chunk.end,
      });
      return body.data;
    });
  }

  async vo2max(range: DateRange): Promise<MaxMet[]> {
    return this.#perChunk(range, (chunk) =>
      this.#getJson(`/metrics-service/metrics/maxmet/daily/${chunk.start}/${chunk.end}`, z.array(maxMetSchema)),
    );
  }

  async heartRateZones(): Promise<HeartRateZones[]> {
    return this.#getJson("/biometric-service/heartRateZones/v2", z.array(heartRateZonesSchema));
  }

  async fitnessAge(date: string): Promise<FitnessAge> {
    return this.#getJson(`/fitnessage-service/fitnessage/v2/${date}`, fitnessAgeSchema);
  }

  async #perChunk<T>(range: DateRange, fetchChunk: (chunk: DateRange) => Promise<T[]>): Promise<T[]> {
    const results: T[] = [];
    for (const chunk of splitDateRange(range)) results.push(...(await fetchChunk(chunk)));
    return results;
  }

  async #getJson<T>(path: string, schema: z.ZodType<T>, params: Record<string, string> = {}): Promise<T> {
    const text = await this.#request(path, params, "application/json", (response) => response.text());
    let body: unknown;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch (error) {
      throw unreadable(path, error);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw unreadable(path, parsed.error);
    return parsed.data;
  }

  async #request<T>(
    path: string,
    params: Record<string, string>,
    accept: string,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const url = new URL(path, BASE_URL);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const headers = { Accept: accept, Authorization: `Bearer ${await this.#bearerToken()}` };
    return callGarmin(url, { headers }, async (response) => {
      if (!response.ok) throw apiError(response.status, "GET", path, await response.text());
      return read(response);
    });
  }

  async #bearerToken(): Promise<string> {
    const cached = this.#token === undefined ? undefined : await this.#token;
    if (cached && cached.expiresAt - Date.now() > TOKEN_REFRESH_WINDOW_MS) return cached.value;
    const refresh = this.#exchangeApiKey();
    this.#token = refresh;
    refresh.catch(() => {
      if (this.#token === refresh) this.#token = undefined;
    });
    return (await refresh).value;
  }

  async #exchangeApiKey(): Promise<BearerToken> {
    const headers = { Accept: "*/*", Authorization: `ApiKey ${await this.readApiKey()}` };
    const text = await callGarmin(new URL(TOKEN_PATH, BASE_URL), { method: "POST", headers }, async (response) => {
      if (REJECTED_KEY_STATUSES.has(response.status)) {
        throw new Error(
          `Garmin rejected the personal API key (HTTP ${String(response.status)}); it has probably expired or been revoked. Create a new key and store it with scripts/set-garmin-key.sh on the Mac mini.`,
        );
      }
      if (!response.ok) throw apiError(response.status, "POST", TOKEN_PATH, await response.text());
      return response.text();
    });
    const value = text.trim();
    return { value, expiresAt: tokenExpiry(value) };
  }
}
