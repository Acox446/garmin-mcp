# garmin-mcp

[![CI](https://github.com/Acox446/garmin-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Acox446/garmin-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted, remote [MCP](https://modelcontextprotocol.io) server that lets Claude read your Garmin training and recovery data and analyse it.

It uses only Garmin's official **Personal API**, runs on a Mac at home, and reaches claude.ai (web, desktop and mobile) through a Cloudflare Tunnel with an OAuth 2.1 sign-in that only your GitHub account can pass. Nothing is ever written to Garmin. GPS coordinates, names and photos never leave the server.

Ask Claude things like:

- *"How did I sleep this week compared with last month?"*
- *"Am I ready for a hard session today?"*
- *"What 10k time am I in shape for, and how far am I from my spring half-marathon goal?"*
- *"Show me the laps of yesterday's intervals and whether my heart rate drifted."*
- *"Chart my HRV and training load for the last two months."*

## Features

**Your data, cleaned up for an LLM.** Activities with HR zones, training effect, RPE, running dynamics and power; per-lap splits decoded from the original FIT files; sleep stages and scores; nightly HRV with Garmin's baseline; resting HR, stress, Body Battery and steps; VO2 max; HR zones; a weekly report.

**Analysis computed on the server.** Every result states its method and says when there is not enough history yet, instead of guessing.

- **Training load:** fitness (CTL), fatigue (ATL) and form (TSB) from Garmin's per-activity training load, plus ramp rate, acute:chronic ratio with a load-spike flag, Foster monotony and strain, and an easy/moderate/hard intensity split.
- **Readiness:** a green, amber or red verdict that compares the last 7 days with *your own* previous 60 days for HRV (on a log scale), resting HR, sleep, breathing rate and stress. It also tracks sleep debt against Garmin's sleep need, bedtime regularity, and an illness watch (resting HR up and HRV or breathing off for 2 days).
- **Running performance:**
  - **Best efforts** found in the FIT files: the fastest stretch for each distance with no rest inside it, so interval recoveries never count.
  - **A VDOT (Daniels-Gilbert)** from a run marked as a race, or else the higher of a heart-rate estimate from steady runs and your best continuous effort of 5 km or more.
  - **Race predictions** with Riegel alongside, **Daniels-style training paces**, and an **efficiency and aerobic-decoupling trend**.
- **Race goals:** save a race's date, distance and target time; running performance then reports the predicted time, the gap to the target and the VDOT the target needs.

**Charts in the conversation.** HRV trend, training load (fitness, fatigue and form) and weekly time in heart-rate zones render as interactive [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) inside Claude, with hover details, a data table, and light and dark themes.

**Built to be left running.** A local SQLite cache answers most calls without touching Garmin. A nightly sync keeps it current, and recent days stay live until Garmin stops changing them.

## How it works

```
claude.ai ──HTTPS──▶ Cloudflare edge ──tunnel──▶ cloudflared (launchd)
                                                     │
                                                     ▼  http://127.0.0.1:8787
                              ┌──────────────── Node server (launchd, KeepAlive) ────────────────┐
                              │ OAuth 2.1 authorization server                                    │
                              │   discovery, dynamic client registration, consent page,          │
                              │   GitHub sign-in (one allowed user ID), PKCE, rotating tokens     │
                              │ /mcp: streamable HTTP, stateless, bearer auth                     │
                              │   18 tools ─▶ cache-first data layer + analytics                  │
                              └────────────────────────────┬──────────────────────────────────────┘
                                                           │
                         SQLite data/garmin.db ◀───────────┼──────────▶ Garmin Connect Personal API
                         (activities, laps, daily data,    │            (key in the macOS Keychain,
                          OAuth state, race goals)         │             short-lived token in memory)
                                                           │
                                       nightly sync (launchd, 04:30)
```

**Caching.** Tools read SQLite first and fall back to the API. A day counts as final only once it was fetched at least 7 days after it ended, so late watch uploads, edits and deleted activities are picked up, and recent days are always live. Range tools whose range ends yesterday or later include `watch_data_through`: how far the watch has uploaded today's data.

**Privacy.**
- **Stripped:** coordinates, names, photos, URLs and owner fields are removed before any response.
- **Read-only to Garmin:** the server only writes to its own database, for OAuth state and race goals.
- **Not exposed:** the server listens on `127.0.0.1` only, and the tunnel is the single way in.

## Tools

Tools return JSON. Dates are `YYYY-MM-DD` in the configured time zone, and timestamps carry their UTC offset. Date-range tools accept at most 92 days per call. `get_sleep`, `get_hrv` and `get_daily_summary` also list `missing_dates` (requested days with no record).

| Tool | Returns |
| --- | --- |
| `list_activities(start_date, end_date)` | id, local date/time, type, duration, distance, average pace (running, walking, hiking), average/max HR, calories, training load, aerobic/anaerobic training effect |
| `get_activity(id)` | Time per HR zone, strength sets/reps/weights, training load/effect, RPE and feel, running dynamics and power, grade-adjusted pace, Garmin's fastest 1k–marathon within the activity, race/PR flags, elevation, Body Battery change, sweat loss, Garmin split summaries |
| `get_activity_laps(id)` | Per lap from the FIT file: trigger, duration, distance, pace, avg/max HR, cadence. Also a run analysis: efficiency, aerobic decoupling, HR drift, pace variability, rest-free best efforts. |
| `get_sleep(start_date, end_date)` | Per night: total, deep, light, REM, awake, score and its factors, start/end, breathing rate, sleep stress, average HR, awakenings, naps, Garmin's sleep need |
| `get_hrv(start_date, end_date)` | Nightly average HRV, Garmin status, feedback and baseline band, and a 7-night rolling mean |
| `get_daily_summary(start_date, end_date)` | Resting HR, stress and minutes per stress band, Body Battery and its charge/drain events, breathing rate, steps, intensity minutes, calories |
| `get_vo2max(start_date, end_date)` | Daily VO2 max (running/generic, cycling) |
| `get_hr_zones()` | Configured HR zones per sport |
| `get_weekly_report(week_start)` | Running km, run count, longest run, time per HR zone, avg sleep, avg resting HR, HRV vs the previous 4 weeks |
| `get_training_load(date?)` | Fitness (CTL), fatigue (ATL), form (TSB), ramp, acute:chronic ratio and load-spike flag, monotony/strain, intensity split, last 14 days of load |
| `get_readiness(date?)` | Green/amber/red verdict with each flag's rule, personal baselines, sleep debt and regularity, illness watch |
| `get_running_performance(date?)` | Best efforts, VDOT and where it came from, race predictions, training paces, efficiency/decoupling trend, gap to each upcoming race goal |
| `set_race_goal`, `list_race_goals`, `delete_race_goal` | Race goals (date, distance, optional target time and name), stored on this server |

### Charts

These tools take a range of up to 92 days ending no later than today, return the plotted numbers as JSON, and also render an interactive chart in Claude clients that support [MCP Apps](https://github.com/modelcontextprotocol/ext-apps); other clients get the numbers only. They share one view, `ui://garmin/charts.html`, a single self-contained HTML file built from `ui/`. It loads nothing from the network and takes its background, text colours and fonts from the host theme.

| Tool | Chart |
| --- | --- |
| `show_hrv_chart(start_date, end_date)` | Nightly HRV dots, the 7-night mean, and Garmin's balanced range |
| `show_training_load_chart(start_date, end_date)` | Daily load with fitness (CTL) and fatigue (ATL) lines, and form (TSB) below |
| `show_hr_zones_chart(start_date, end_date)` | Minutes in each HR zone per Monday-to-Sunday week, across all activities |

### Garmin endpoints used

All `GET`, on `https://personal.connectapi.garmin.com`, taken from Garmin's Personal API specification (available from Garmin Connect, not redistributed here):

| Endpoint | Used for |
| --- | --- |
| `/activitylist-service/activities/search/activities` | Activity lists |
| `/activity-service/activity/{id}` | Activity detail |
| `/download-service/files/activity/{id}` | Original FIT file (laps, run analysis) |
| `/sleep-service/sleep/dailySleepSummariesByDate` | Sleep |
| `/hrv-service/hrv/daily/{start}/{end}` | HRV |
| `/usersummary-service/v2/dailysummaries` | Daily summaries |
| `/metrics-service/metrics/maxmet/daily/{start}/{end}` | VO2 max |
| `/biometric-service/heartRateZones/v2` | HR zones |

The API key is exchanged for a short-lived bearer token at `/personalapitoken-service/personal-api/personal-api-key/token`.

## Requirements

- A Mac that stays on (the services are launchd agents; a Mac mini is ideal), with [Homebrew](https://brew.sh), Node 24 (see [`.nvmrc`](.nvmrc); [fnm](https://github.com/Schniz/fnm) works well) and `brew install cloudflared`.
- A Garmin Connect account with access to the [Personal API](https://connect.garmin.com/app/settings/personalApiToken).
- A domain on [Cloudflare](https://www.cloudflare.com) (free plan is enough) for the tunnel.
- A GitHub account, used only to sign in.
- A Claude plan that supports custom connectors.

## Setup

1. **Clone and install.**
   ```sh
   git clone https://github.com/Acox446/garmin-mcp.git ~/services/garmin-mcp
   cd ~/services/garmin-mcp && npm ci
   cp scripts/deploy.env.example scripts/deploy.env
   ```
2. **Fill in `scripts/deploy.env`.** It holds no secrets and is not tracked by git.

   | Setting | Meaning |
   | --- | --- |
   | `PUBLIC_HOSTNAME` | The hostname claude.ai will use, e.g. `garmin.example.com` |
   | `GITHUB_USER_ID` | The numeric ID of the only GitHub account allowed to sign in: `gh api user -q .id`, or `https://api.github.com/users/<login>` |
   | `TIME_ZONE` | IANA time zone that defines your days, e.g. `Europe/Madrid` |
   | `LABEL_PREFIX` | Prefix for the launchd labels, e.g. `com.yourname.garmin-mcp` |
   | `PORT`, `TUNNEL_NAME` | Local port and Cloudflare tunnel name |

3. **Garmin key.** Create a key at <https://connect.garmin.com/app/settings/personalApiToken> (it is shown only once and expires after at most a year), then run `scripts/set-garmin-key.sh`. The script checks the key against Garmin before storing it in the Keychain.
4. **GitHub OAuth App.** At <https://github.com/settings/developers> → OAuth Apps → New OAuth App, set the homepage to `https://<PUBLIC_HOSTNAME>` and the callback to `https://<PUBLIC_HOSTNAME>/oauth/github/callback`. Generate a client secret, then run `scripts/set-github-oauth.sh`.
5. **Tunnel.** Run `cloudflared tunnel login` and pick your zone, then `scripts/setup-tunnel.sh`. It creates the tunnel, adds the DNS route and writes `~/.cloudflared/<TUNNEL_NAME>.yml`.
6. **Services.** Run `scripts/install-services.sh`. It builds the project, renders the three LaunchAgents into `~/Library/LaunchAgents/` with this Mac's paths and settings, and loads them.
7. **First sync.** `launchctl kickstart gui/$(id -u)/<LABEL_PREFIX>.sync` backfills from your earliest activity.
8. **Connect Claude.** In claude.ai: Settings → Connectors → Add custom connector → `https://<PUBLIC_HOSTNAME>/mcp`. Approve the consent page, then sign in with GitHub.

Re-run `scripts/install-services.sh` whenever you change `deploy.env` or upgrade Node.

## Secrets

No secret is stored in the repository, in environment files or in the launchd plists. They live in the login Keychain under the service `garmin-mcp`:

| Account | Set with |
| --- | --- |
| `garmin-api-key` | `scripts/set-garmin-key.sh` |
| `github-client-id`, `github-client-secret` | `scripts/set-github-oauth.sh` |

The Cloudflare tunnel credentials stay in `~/.cloudflared/`.

The LaunchAgents run in the logged-in GUI session, where the login keychain is unlocked. Over SSH the keychain is locked, so the scripts ask for your macOS login password; running them in Terminal on the Mac itself (or through Screen Sharing) avoids that.

### Rotating keys

Garmin Personal API keys expire after at most a year. When a key expires, tools answer `Garmin rejected the personal API key …` and the sync logs the same message.

1. Create a new key on the Garmin page above and run `scripts/set-garmin-key.sh`. The script replaces the Keychain item only if Garmin accepts the new key.
2. Restart the server so it drops its cached token: `launchctl kickstart -k gui/$(id -u)/<LABEL_PREFIX>.server`.
3. Revoke the old key.

The GitHub client secret rotates the same way, with `scripts/set-github-oauth.sh`.

## Operating

| Service | Label | Logs |
| --- | --- | --- |
| MCP server | `<LABEL_PREFIX>.server` | `logs/server.log`, `logs/server.err.log` |
| Tunnel | `<LABEL_PREFIX>.cloudflared` | `logs/cloudflared.err.log` |
| Nightly sync (04:30) | `<LABEL_PREFIX>.sync` | `logs/sync.log`, `logs/sync.err.log` |

```sh
launchctl print gui/$(id -u)/<label> | grep -E 'state|pid|last exit'   # status
launchctl kickstart -k gui/$(id -u)/<label>                            # restart (or run the sync now)
curl http://127.0.0.1:<PORT>/healthz                                   # local health check
curl -i -X POST https://<PUBLIC_HOSTNAME>/mcp                          # expect 401 + WWW-Authenticate
```

- **To deploy a change:** check out `main`, run `npm ci && npm run build`, and restart the server. The services run the build in this working copy (`dist/`).
- **After a reboot:** LaunchAgents start only when you log in, so the server, the tunnel and the sync stay down until you do. Enable automatic login if you can; with FileVault on, macOS does not allow it, and you have to log in at the Mac after every restart.
- **Re-reading activity files:** when an analysis changes, a database migration clears the stored analyses and the sync re-downloads and re-parses the files.

## Development

```sh
npm test            # Vitest
npm run typecheck
npm run lint
npm run build       # server to dist/, chart view to dist/ui/charts.html
```

To run the server or sync outside launchd, set:
- `GARMIN_MCP_DATA_DIR` and `GARMIN_MCP_TIME_ZONE` (both commands);
- `GARMIN_MCP_PORT`, `GARMIN_MCP_PUBLIC_URL` and `GARMIN_MCP_ALLOWED_GITHUB_USER_ID` (the server).

The tests set the time zone to `Europe/Madrid` and stub every network call.

`test/fixtures/run-14-laps.fit` was made from a real run by [`scripts/make-lap-fixture.ts`](scripts/make-lap-fixture.ts). The script keeps only the file ID, lap and session messages, and drops every position and serial-number field.

| Path | Role |
| --- | --- |
| `src/server.ts`, `src/app.ts` | Entry point and Express app: OAuth routes, `/mcp`, Origin checks |
| `src/auth/` | OAuth 2.1 provider: dynamic client registration (Claude and loopback redirect URIs only), consent page bound to the browser, PKCE, rotating refresh tokens, GitHub sign-in restricted to one user ID |
| `src/garmin/` | Personal API client and response schemas (zod); ranges are split into 28-day chunks |
| `src/store.ts`, `src/data.ts`, `src/db.ts` | SQLite cache, freshness rules and migrations |
| `src/fit.ts` | FIT decoding: laps, run analysis, rest-free best efforts |
| `src/tools.ts`, `src/views.ts`, `src/reports.ts` | MCP tools and the JSON they return |
| `src/charts.ts`, `src/chart-types.ts`, `ui/` | Chart tools, the data they plot, and the MCP App view (TypeScript and SVG, bundled into one HTML file by Vite) |
| `src/analytics/`, `src/insights.ts` | Training load, readiness, running performance (pure functions) |
| `src/goals.ts` | Race goals |
| `src/sync.ts` | Nightly sync and backfill |
| `launchd/`, `scripts/` | LaunchAgent and tunnel templates; setup and secret scripts |

## Limitations

- **macOS only** as written: it relies on the Keychain and launchd. The code itself is plain Node, so a Linux port mostly means swapping the secret store and the service manager.
- **One user:** one Garmin account and one allowed GitHub account per deployment.
- **Garmin's own race predictor, training readiness and training status** are not in the Personal API, so the server computes its own estimates. They will not match the watch exactly.
- **New accounts need history.** Readiness needs about 3 weeks of data, the load-spike flag 28 days, and fitness (CTL) about 6 weeks to settle.
- **The OAuth server is deprecated upstream.** It is built on `@modelcontextprotocol/server-legacy`, which is frozen, and has to be replaced before MCP SDK v3.

## Disclaimer

This is an independent personal project, not affiliated with or endorsed by Garmin. Garmin and Garmin Connect are trademarks of Garmin Ltd. or its subsidiaries. The analysis is for training insight only and is not medical advice.

## License

[MIT](LICENSE)
