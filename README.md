# garmin-mcp

A personal remote MCP server that gives claude.ai (web and mobile) access to my Garmin training and recovery data, including per-lap splits parsed from the original FIT files.

It runs on a Mac mini, listens only on `127.0.0.1`, and is published through a Cloudflare named tunnel at `https://garmin.example.com/mcp`. claude.ai signs in with OAuth 2.1. Sign-in goes through GitHub, and only one GitHub account (`Acox446`, matched by its immutable user ID `12345678`) can get a token.

## Architecture

```
claude.ai ──HTTPS──▶ Cloudflare edge ──tunnel──▶ cloudflared (launchd)
                                                     │
                                                     ▼  http://127.0.0.1:8787
                              ┌──────────────── Node server (launchd, KeepAlive) ────────────────┐
                              │ OAuth 2.1 authorization server (mcpAuthRouter, server-legacy)     │
                              │   /.well-known/oauth-authorization-server, /register (DCR),       │
                              │   /authorize (consent page) ─▶ GitHub OAuth App ─▶ callback,      │
                              │   /token (PKCE S256), /revoke                                     │
                              │ /mcp: MCP 2026-07-28 + legacy clients, stateless, bearer auth     │
                              │   15 tools ─▶ cache-first data layer + analytics                  │
                              └────────────────────────────┬──────────────────────────────────────┘
                                                           │
                         SQLite data/garmin.db ◀───────────┼──────────▶ Garmin Connect Personal API
                         (activities, laps, daily data,    │            (key in macOS Keychain,
                          OAuth clients/codes/tokens)      │             24 h bearer JWT in memory)
                                                           │
                                       nightly sync (launchd, 04:30)
```

| Path | Role |
| --- | --- |
| `src/garmin/` | Garmin Personal API client. Only endpoints from Garmin's official Personal API spec are used; the spec is not redistributed here (see Garmin Connect → Settings → Personal API). Ranges are split into chunks of at most 28 days. |
| `src/store.ts`, `src/data.ts` | SQLite cache. Tools read SQLite first and fall back to the API. A day counts as cached only once it was fetched at least 7 days after it ended (Europe/Madrid), so late watch uploads and deleted activities are picked up and recent days are always live. Parsed laps are cached permanently. |
| `src/fit.ts` | Unzips Garmin's original activity file and decodes lap messages with `@garmin/fitsdk`. |
| `src/tools.ts`, `src/views.ts`, `src/reports.ts` | MCP tools and the JSON shapes they return. Coordinates, names, photos, URLs and owner fields are stripped. |
| `src/auth/` | OAuth provider, built on `mcpAuthRouter` from `@modelcontextprotocol/server-legacy` (SDK v2 moved the authorization-server helpers there; it is deprecated and frozen, so replace it with a dedicated OAuth server before SDK v3): DCR (only Claude and loopback redirect URIs), a consent page bound to the browser by a cookie, PKCE, rotating refresh tokens, and GitHub sign-in restricted to one user ID. |
| `src/analytics/`, `src/insights.ts` | Training load, readiness, running performance. Pure functions; every result states its method and says when history is too short. |
| `src/goals.ts` | Race goals stored in SQLite (the only data the server writes). |
| `src/sync.ts` | Nightly sync. The first run backfills from the account's earliest activity; each night it refetches the last 3 days and parses any activity file from the last 90 days not parsed yet. |
| `launchd/`, `scripts/` | LaunchAgent and tunnel templates, plus setup and secret scripts. |

## Tools

Every tool reads Garmin data only; nothing is ever written to Garmin. The three race-goal tools store goals in this server's own database. Tools return JSON. Dates are `YYYY-MM-DD` in Europe/Madrid, and timestamps carry their UTC offset. Date-range tools accept at most 92 days per call. Their results list `missing_dates` (requested days with no record), and when the range reaches yesterday or today they include `watch_data_through`: the time up to which the watch has uploaded today's data, or `null` if it has uploaded nothing today.

| Tool | Returns |
| --- | --- |
| `list_activities(start_date, end_date)` | id, local date/time, type, duration, distance, average pace (running, walking, hiking), average/max HR, calories, training load, aerobic/anaerobic training effect |
| `get_activity(id)` | Time per HR zone, strength sets/reps/weights, training load/effect, RPE and feel, running dynamics and power, grade-adjusted pace, Garmin's fastest 1k–marathon within the activity, race/PR flags, elevation, Body Battery change, sweat loss, Garmin split summaries |
| `get_activity_laps(id)` | Run analysis (efficiency, aerobic decoupling, HR drift, pace variability) and per lap from the FIT file: index, trigger (`manual`, `distance`, `time`, `sessionEnd`, …), duration, distance, pace, avg/max HR, cadence (spm for running) |
| `get_sleep(start_date, end_date)` | Per night: total, deep, light, REM, awake, score and its factors, start/end, breathing rate, sleep stress, average HR, awakenings, naps, Garmin's sleep need |
| `get_hrv(start_date, end_date)` | Nightly average HRV, Garmin status, feedback and baseline band, and a computed 7-night rolling mean |
| `get_daily_summary(start_date, end_date)` | Resting HR, stress and minutes per stress band, Body Battery and its charge/drain events, breathing rate, steps, intensity minutes, calories |
| `get_vo2max(start_date, end_date)` | Daily VO2 max (running/generic, cycling) |
| `get_hr_zones()` | Configured HR zones per sport |
| `get_weekly_report(week_start)` | Running km, run count, longest run, time per HR zone, avg sleep, avg resting HR, HRV vs the previous 4 weeks |
| `get_training_load(date?)` | Fitness (CTL), fatigue (ATL), form (TSB), ramp, acute:chronic ratio and load-spike flag, monotony/strain, intensity split, last 14 days of load |
| `get_readiness(date?)` | Green/amber/red verdict with each flag's rule, personal baselines (HRV, resting HR, sleep, breathing, stress), sleep debt and regularity, illness watch |
| `get_running_performance(date?)` | Rest-free best efforts from the activity files, VDOT, Riegel/VDOT race predictions (race, else the higher of heart rate and best effort), training paces, efficiency/decoupling trend, gap to each upcoming race goal |
| `set_race_goal`, `list_race_goals`, `delete_race_goal` | Race goals (date, distance, optional target time and name), stored on this server |

## Secrets

No secret is in the repo, in environment files or in launchd plists. They live in the login Keychain under service `garmin-mcp`:

| Account | Set with |
| --- | --- |
| `garmin-api-key` | `scripts/set-garmin-key.sh` (checks the key against Garmin before storing it) |
| `github-client-id`, `github-client-secret` | `scripts/set-github-oauth.sh` (checks them against GitHub before storing them) |

The Cloudflare tunnel credentials stay in `~/.cloudflared/` (outside the repo).

**Keychain and remote sessions:** the LaunchAgents run in the logged-in GUI session, where the login keychain is unlocked. An SSH session sees the same keychain as locked, so the scripts ask for your **macOS login password** to unlock it. To avoid that, run them in Terminal on the Mac mini's own desktop (for example through Screen Sharing).

## Setup from scratch

Prerequisites: Node 24 LTS (via fnm, see `.nvmrc`), Homebrew, `brew install cloudflared`, a Cloudflare account with the `example.com` zone active, and a GitHub account.

1. **Clone** into `~/services/garmin-mcp` and run `npm ci`.
2. **Garmin key.** Create one at <https://connect.garmin.com/app/settings/personalApiToken> (1-year expiry; it's shown only once), then run `scripts/set-garmin-key.sh`.
3. **GitHub OAuth App.** Create it at <https://github.com/settings/developers> → OAuth Apps → New OAuth App:
   - Homepage URL: `https://garmin.example.com`
   - Authorization callback URL: `https://garmin.example.com/oauth/github/callback`
   - Generate a client secret, then run `scripts/set-github-oauth.sh`.
4. **Tunnel.** Run `cloudflared tunnel login` (pick `example.com`), then `scripts/setup-tunnel.sh`. This creates the `garmin-mcp` tunnel, adds the DNS route and writes `~/.cloudflared/garmin-mcp.yml`.
5. **Services.** Run `scripts/install-services.sh`. It builds the project, renders the three plists into `~/Library/LaunchAgents/` with this Mac's paths, and loads them.
6. **First sync.** Run `launchctl kickstart gui/$(id -u)/com.example.garmin-mcp.sync`. The first run backfills.
7. **Connect claude.ai.** Settings → Connectors → Add custom connector → URL `https://garmin.example.com/mcp`. Approve the consent page, then sign in with GitHub.

Non-secret deployment settings (hostname, allowed GitHub user ID, port, tunnel name) are in [`scripts/deploy.env`](scripts/deploy.env). Re-run `install-services.sh` after changing them.

## Rotating the Garmin API key

Garmin Personal API keys expire (at most 1 year). Before expiry:

1. Create a new key at <https://connect.garmin.com/app/settings/personalApiToken>.
2. Run `scripts/set-garmin-key.sh` and paste it. The script exchanges the key for a token first, and replaces the Keychain item only if Garmin accepts it.
3. Restart the server so it drops its cached bearer token: `launchctl kickstart -k gui/$(id -u)/com.example.garmin-mcp.server`. The sync reads the key on every run.
4. Revoke the old key on the same Garmin page.

If the key expires, tools answer `Garmin rejected the personal API key …` (claude.ai shows this in the tool result) and the sync logs the same message in `logs/sync.log`.

Rotating the GitHub client secret works the same way: generate a new secret, run `scripts/set-github-oauth.sh`, restart the server, then delete the old secret on GitHub.

## Operating the services

```sh
uid=$(id -u)
```

| Service | Label | Status | Restart | Logs |
| --- | --- | --- | --- | --- |
| MCP server | `com.example.garmin-mcp.server` | `launchctl print gui/$uid/com.example.garmin-mcp.server \| grep -E 'state\|pid'` and `curl http://127.0.0.1:8787/healthz` | `launchctl kickstart -k gui/$uid/com.example.garmin-mcp.server` | `logs/server.log`, `logs/server.err.log` |
| Tunnel | `com.example.garmin-mcp.cloudflared` | `launchctl print gui/$uid/com.example.garmin-mcp.cloudflared \| grep -E 'state\|pid'` and `cloudflared tunnel info garmin-mcp` | `launchctl kickstart -k gui/$uid/com.example.garmin-mcp.cloudflared` | `logs/cloudflared.err.log` |
| Nightly sync (04:30) | `com.example.garmin-mcp.sync` | `launchctl print gui/$uid/com.example.garmin-mcp.sync \| grep 'last exit'` | Run now: `launchctl kickstart gui/$uid/com.example.garmin-mcp.sync` | `logs/sync.log`, `logs/sync.err.log` |

To stop a service until the next login, run `launchctl bootout gui/$uid/<label>`. To bring it back, run `launchctl bootstrap gui/$uid ~/Library/LaunchAgents/<label>.plist`.

External checks:

```sh
curl -i -X POST https://garmin.example.com/mcp                                     # 401 + WWW-Authenticate
curl https://garmin.example.com/.well-known/oauth-protected-resource/mcp
curl https://garmin.example.com/.well-known/oauth-authorization-server
```

Things to know:

- LaunchAgents start when the user logs in. After a reboot nothing runs until someone logs in to the Mac mini (automatic login is off). `pmset` has `autorestart 1` and system sleep disabled.
- The services run the build in this working copy (`dist/`). To deploy a change, check out `main`, then run `npm ci && npm run build` and restart the server.
- If Node is upgraded through fnm, re-run `scripts/install-services.sh`, because the plists point at the resolved Node binary.
- Logs are append-only and grow slowly. Truncate them with `: > logs/server.log` if needed.

## Development

```sh
npm test          # Vitest: date splitting, FIT laps, cache freshness, views, weekly report, OAuth flow
npm run typecheck
npm run lint
npm run build
```

`test/fixtures/run-14-laps.fit` is derived from a real 14-lap run by `scripts/make-lap-fixture.ts`. That script keeps only the file_id, lap and session messages and drops every position field, so no GPS data is committed.
