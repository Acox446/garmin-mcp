import { z } from "zod";
import { splitDateRange, type DateRange } from "../dates.js";
import {
  activityDetailSchema,
  dailySummariesSchema,
  heartRateZonesSchema,
  hrvDailySummarySchema,
  maxMetSchema,
  sleepResponseSchema,
  summarizedActivitySchema,
  type ActivityDetail,
  type DailySleep,
  type DailySummary,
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

class GarminApiError extends Error {
  constructor(
    readonly status: number,
    method: string,
    path: string,
    body: string,
  ) {
    super(`Garmin ${method} ${path} failed with HTTP ${String(status)}: ${body.slice(0, 300)}`);
  }
}

const REJECTED_KEY_STATUSES = new Set([401, 403]);
const MISSING_ACTIVITY_STATUSES = new Set([403, 404]);

type BearerToken = { value: string; expiresAt: number };

const jwtPayloadSchema = z.object({ exp: z.number() });

function tokenExpiry(jwt: string): number {
  const payload = jwt.split(".")[1];
  if (payload === undefined) throw new Error("Garmin token endpoint did not return a JWT");
  const { exp } = jwtPayloadSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  return exp * 1000;
}

export class GarminClient {
  #token: Promise<BearerToken> | undefined;

  constructor(private readonly readApiKey: () => Promise<string>) {}

  async searchActivities(range: DateRange): Promise<SummarizedActivity[]> {
    const activities: SummarizedActivity[] = [];
    for (const chunk of splitDateRange(range)) {
      for (let start = 0; ; start += ACTIVITY_PAGE_SIZE) {
        const page = z.array(summarizedActivitySchema).parse(
          await this.#getJson("/activitylist-service/activities/search/activities", {
            start: String(start),
            limit: String(ACTIVITY_PAGE_SIZE),
            startDate: chunk.start,
            endDate: chunk.end,
            sortOrder: "asc",
          }),
        );
        activities.push(...page);
        if (page.length < ACTIVITY_PAGE_SIZE) break;
      }
    }
    return activities;
  }

  async firstActivity(): Promise<SummarizedActivity | undefined> {
    const [first] = z.array(summarizedActivitySchema).parse(
      await this.#getJson("/activitylist-service/activities/search/activities", {
        start: "0",
        limit: "1",
        sortOrder: "asc",
      }),
    );
    return first;
  }

  async activity(activityId: number): Promise<ActivityDetail> {
    try {
      return activityDetailSchema.parse(await this.#getJson(`/activity-service/activity/${String(activityId)}`));
    } catch (error) {
      if (error instanceof GarminApiError && MISSING_ACTIVITY_STATUSES.has(error.status)) {
        throw new Error(`Garmin has no activity ${String(activityId)} in this account. Use list_activities to find activity IDs.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  async activityFile(activityId: number): Promise<Uint8Array> {
    const response = await this.#request(`/download-service/files/activity/${String(activityId)}`, {}, ZIP_ACCEPT);
    return new Uint8Array(await response.arrayBuffer());
  }

  async sleep(range: DateRange): Promise<DailySleep[]> {
    return this.#perChunk(range, async (chunk) => {
      const nights = z.array(sleepResponseSchema).parse(
        await this.#getJson("/sleep-service/sleep/dailySleepSummariesByDate", {
          startDate: chunk.start,
          endDate: chunk.end,
        }),
      );
      return nights.filter((night): night is DailySleep => night.calendarDate !== null);
    });
  }

  async hrv(range: DateRange): Promise<HrvSummary[]> {
    return this.#perChunk(range, async (chunk) => {
      const body = await this.#getJson(`/hrv-service/hrv/daily/${chunk.start}/${chunk.end}`);
      return hrvDailySummarySchema.parse(body)?.hrvSummaries ?? [];
    });
  }

  async dailySummaries(range: DateRange): Promise<DailySummary[]> {
    return this.#perChunk(range, async (chunk) => {
      const body = await this.#getJson("/usersummary-service/v2/dailysummaries", {
        startDate: chunk.start,
        endDate: chunk.end,
      });
      return dailySummariesSchema.parse(body).data;
    });
  }

  async vo2max(range: DateRange): Promise<MaxMet[]> {
    return this.#perChunk(range, async (chunk) =>
      z.array(maxMetSchema).parse(await this.#getJson(`/metrics-service/metrics/maxmet/daily/${chunk.start}/${chunk.end}`)),
    );
  }

  async heartRateZones(): Promise<HeartRateZones[]> {
    return z.array(heartRateZonesSchema).parse(await this.#getJson("/biometric-service/heartRateZones/v2"));
  }

  async #perChunk<T>(range: DateRange, fetchChunk: (chunk: DateRange) => Promise<T[]>): Promise<T[]> {
    const results: T[] = [];
    for (const chunk of splitDateRange(range)) results.push(...(await fetchChunk(chunk)));
    return results;
  }

  async #getJson(path: string, params: Record<string, string> = {}): Promise<unknown> {
    const response = await this.#request(path, params, "application/json");
    const text = await response.text();
    return text === "" ? null : (JSON.parse(text) as unknown);
  }

  async #request(path: string, params: Record<string, string>, accept: string): Promise<Response> {
    const url = new URL(path, BASE_URL);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetch(url, {
      headers: { Accept: accept, Authorization: `Bearer ${await this.#bearerToken()}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new GarminApiError(response.status, "GET", path, await response.text());
    return response;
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
    const response = await fetch(new URL(TOKEN_PATH, BASE_URL), {
      method: "POST",
      headers: { Accept: "*/*", Authorization: `ApiKey ${await this.readApiKey()}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (REJECTED_KEY_STATUSES.has(response.status)) {
      throw new Error(
        `Garmin rejected the personal API key (HTTP ${String(response.status)}); it has probably expired or been revoked. Create a new key and store it with scripts/set-garmin-key.sh on the Mac mini.`,
      );
    }
    if (!response.ok) throw new GarminApiError(response.status, "POST", TOKEN_PATH, await response.text());
    const value = (await response.text()).trim();
    return { value, expiresAt: tokenExpiry(value) };
  }
}
