import { z } from "zod";

const TIMEOUT_MS = 15_000;

const tokenResponseSchema = z.union([
  z.object({ access_token: z.string() }),
  z.object({ error: z.string(), error_description: z.string().optional() }),
]);
const userSchema = z.object({ id: z.number().int(), login: z.string() });
export type GithubUser = z.infer<typeof userSchema>;

export class GithubOAuth {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly callbackUrl: URL,
  ) {}

  authorizeUrl(state: string, codeChallenge: string): URL {
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", this.callbackUrl.href);
    url.searchParams.set("state", state);
    url.searchParams.set("allow_signup", "false");
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url;
  }

  async identify(code: string, codeVerifier: string): Promise<GithubUser> {
    const accessToken = await this.#exchangeCode(code, codeVerifier);
    try {
      const response = await fetch("https://api.github.com/user", {
        headers: this.#apiHeaders({ Authorization: `Bearer ${accessToken}` }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`GitHub /user failed with HTTP ${String(response.status)}`);
      return userSchema.parse(await response.json());
    } finally {
      await this.#revoke(accessToken);
    }
  }

  async #exchangeCode(code: string, codeVerifier: string): Promise<string> {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code,
        redirect_uri: this.callbackUrl.href,
        code_verifier: codeVerifier,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`GitHub token exchange failed with HTTP ${String(response.status)}`);
    const body = tokenResponseSchema.parse(await response.json());
    if ("error" in body) throw new Error(`GitHub token exchange failed: ${body.error_description ?? body.error}`);
    return body.access_token;
  }

  async #revoke(accessToken: string): Promise<void> {
    try {
      await this.#deleteToken(accessToken);
    } catch (error) {
      console.error(`${new Date().toISOString()} Revoking the GitHub token failed:`, error);
    }
  }

  async #deleteToken(accessToken: string): Promise<void> {
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");
    const response = await fetch(`https://api.github.com/applications/${this.clientId}/token`, {
      method: "DELETE",
      headers: this.#apiHeaders({ Authorization: `Basic ${basic}`, "Content-Type": "application/json" }),
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Revoking the GitHub token failed with HTTP ${String(response.status)}`);
  }

  #apiHeaders(extra: Record<string, string>): Record<string, string> {
    return { Accept: "application/vnd.github+json", "User-Agent": "garmin-mcp", "X-GitHub-Api-Version": "2022-11-28", ...extra };
  }
}
