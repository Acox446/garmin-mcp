# garmin-mcp

[![CI](https://github.com/Acox446/garmin-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Acox446/garmin-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted, remote [MCP](https://modelcontextprotocol.io) server that lets Claude read your Garmin training and recovery data and analyse it.

It uses only Garmin's official **Personal API**, runs on a Mac at home, and reaches claude.ai (web, desktop and mobile) through a Cloudflare Tunnel with an OAuth 2.1 sign-in that only your GitHub account can pass. Nothing is ever written to Garmin. GPS coordinates, names and photos never leave the server.

Ask Claude things like:

- *"How am I today, and should I train hard?"*
- *"How did I sleep this week compared with last month?"*
- *"Was this week's training better than last week's?"*
- *"Is my resting heart rate trending down?"*
- *"What 10k time am I in shape for, and how far am I from my spring half-marathon goal?"*
- *"Show me the laps of yesterday's intervals and whether my heart rate drifted."*
- *"Plan 6×800 m at 3:45/km for Thursday."* And afterwards: *"Did I hit it?"*
- *"Chart my HRV and training load for the last two months."*
- *"Why is last night's sleep missing?"*

## Features

**Your data, cleaned up for an LLM.** Activities with HR zones, training effect, RPE, running dynamics and power; per-lap splits decoded from the original FIT files; workouts followed on the watch, with every rep against its target; sleep stages and scores; nightly HRV with Garmin's baseline; resting HR, stress, Body Battery and steps; VO2 max; HR zones; a weekly report.

**Analysis computed on the server.** Every result states its method and says when there is not enough history yet, instead of guessing.

- **Training load:** fitness (CTL), fatigue (ATL) and form (TSB) from Garmin's per-activity training load, plus ramp rate, acute:chronic ratio with a load-spike flag, Foster monotony and strain, and an easy/moderate/hard intensity split.
- **Readiness:** a green, amber or red verdict that compares the last 7 days with *your own* previous 60 days for HRV (on a log scale), resting HR, sleep, breathing rate and stress. It also tracks sleep debt against Garmin's sleep need, bedtime regularity, and an illness watch (resting HR up and HRV or breathing off for 2 days).
- **Running performance:**
  - **Best efforts** found in the FIT files: the fastest stretch for each distance with no rest inside it, so interval recoveries never count.
  - **A VDOT (Daniels-Gilbert)** from a run marked as a race, or else the higher of a heart-rate estimate from steady runs and your best continuous effort of 5 km or more.
  - **Race predictions** with Riegel alongside, **Daniels-style training paces**, and an **efficiency and aerobic-decoupling trend**.
- **Race goals:** save a race's date, distance and target time; running performance then reports the predicted time, the gap to the target and the VDOT the target needs.
- **Planned workouts:** save what you mean to do on a day, with its steps if it has them. Once done, each step is compared with the laps you ran, and the weekly report counts what was done, moved to another day of that week or skipped. An activity counts for a plan by its sport and day alone, so an extra run can stand in for a skipped one. Plans never reach the watch or Garmin Connect. In a workout the watch did not guide, the reps are the laps at least 10% faster than the rest (on a ride, with 10% more power) whose lengths fit the plan. This needs the lap button pressed at the ends of steps that auto-lap does not end. When the laps are not clear enough, as in a progression run, it says so instead of comparing.

**One call for the usual questions.** `get_today` answers "how am I today?" with last night's sleep and HRV, the readiness verdict, training load, recent activities and the workout planned for today. `get_athlete_context` gives Claude your zones, fitness, paces and race goals at the start of a training conversation. Answers carry the main numbers by default and every field on request.

**Comparisons and trends.** Compare a stretch of days with the one before, tell whether one metric is rising or falling, put activities side by side, or find the runs most like one, with the arithmetic done on the server.

**Says what is wrong.** `server_status` checks Garmin live and reports the newest cached data, the last nightly sync and the Garmin key's expiry date, with what to do about each. `get_today` warns from 30 days before the key expires, and tool errors say what to try next.

**Charts in the conversation.** HRV trend, training load (fitness, fatigue and form) and weekly time in heart-rate zones render as interactive [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) inside Claude, with hover details, a data table, and light and dark themes.

**Built to be left running.** A local SQLite cache answers most calls without touching Garmin. A nightly sync keeps it current. When Garmin fails temporarily it asks again after 30 seconds, 2 minutes and 10 minutes; once one request has used all three waits, the rest of that night's run asks for each remaining thing once. A data type that still fails does not stop the others. After a night it missed or could not finish, it covers every day since the last one that read every data type; recent days stay live until Garmin stops changing them.

## How it works

```
claude.ai ──HTTPS──▶ Cloudflare edge ──tunnel──▶ cloudflared (launchd)
                                                     │
                                                     ▼  http://127.0.0.1:8787
                              ┌──────────────── Node server (launchd, KeepAlive) ────────────────┐
                              │ OAuth 2.1 authorization server                                    │
                              │   discovery, client metadata and registration, consent page,      │
                              │   GitHub sign-in (one allowed user ID), PKCE, rotating tokens     │
                              │ /mcp: streamable HTTP, stateless, bearer auth                     │
                              │   30 tools ─▶ cache-first data layer + analytics                  │
                              └────────────────────────────┬──────────────────────────────────────┘
                                                           │
                         SQLite data/garmin.db ◀───────────┼──────────▶ Garmin Connect Personal API
                         (activities, laps, daily data,    │            (key in the macOS Keychain,
                          OAuth state, goals and plans)    │             short-lived token in memory)
                                                           │
                                       nightly sync (launchd, 04:30)
```

**Caching.** Tools read SQLite first and fall back to the API. A day counts as final only once it was fetched at least 7 days after it ended, so late watch uploads, edits and deleted activities from the last week are picked up, and recent days are fetched again when read. A final day is not asked for again; `refresh_data` reads it again after a later edit or upload. A day fetched less than a minute ago is reused, and a call that needs a kind of data already being fetched waits for that fetch and reuses it, so tools called together or within a minute ask Garmin once per kind of data for the days they share. Heart-rate zones are reused for a minute as well; `server_status` always asks Garmin live. Data tools whose range ends yesterday or later include `watch_data_through`: how far the watch has uploaded today's data.

**Privacy.**
- **Stripped:** coordinates, names, photos, URLs and owner fields are removed before any response.
- **Kept:** the name of a workout followed on the watch, as you or its author titled it.
- **Read-only to Garmin:** the server only writes to its own database, for OAuth state, race goals and planned workouts.
- **Not exposed:** the server listens on `127.0.0.1` only, and the tunnel is the single way in.
- **Sign-in:** tokens and client secrets are stored only as hashes. A refresh token presented a second time ends that whole sign-in, so Claude has to be connected again. Clients that never completed a sign-in are deleted a day after they last asked for consent.

## Tools

Tools return JSON. Dates are `YYYY-MM-DD` in the configured time zone, and timestamps carry their UTC offset. The server also sends Claude short instructions on which tool to start with and when to prefer the comparison tools.

Date ranges are optional. With no dates a tool covers the last 7 days ending today, `start_date` alone runs through today, and `end_date` alone covers the 7 days ending then; `get_trend` defaults to 28 days. `list_planned_workouts` looks ahead instead: today and the next 6 days, or the 7 days from `start_date`. A range spans at most 92 days, and `compare_periods` and `get_trend` refuse an `end_date` after today. The data tools start their answer with the `range` they used, and `get_sleep`, `get_hrv` and `get_daily_summary` also list `missing_dates` (requested days with no record).

`get_sleep`, `get_daily_summary`, `get_training_load`, `get_readiness`, `get_patterns` and `get_running_performance` answer with the main numbers unless called with `detail: "full"`, which adds the remaining fields and, for the four analysis tools, a `method` text that states every formula.

### Start here

| Tool | Returns |
| --- | --- |
| `get_today()` | Last night's sleep and HRV, today's daily summary, the readiness verdict with its flags and sleep debt, training load, yesterday's and today's activities, `planned_today` (the workouts planned for today and whether they are done), the next race goal, and a warning from 30 days before the Garmin key expires |
| `get_athlete_context()` | HR zones with the measured 30-day resting HR, latest running and cycling VO2 max with their dates, Garmin's fitness age and what it is based on, fitness, fatigue and form, VDOT with race predictions, training paces and best efforts, the last 28 days per sport, upcoming race goals |

### Data

| Tool | Returns |
| --- | --- |
| `list_activities(start_date?, end_date?)` | id, local date/time, type, duration, distance, average pace (running, walking, hiking), average/max HR, calories, training load, aerobic/anaerobic training effect |
| `get_activity(id)` | Time per HR zone, strength sets/reps/weights, training load/effect, RPE and feel, running dynamics and power, grade-adjusted pace, Garmin's fastest 1k–marathon within the activity, race/PR flags, elevation, Body Battery change, sweat loss, Garmin split summaries. For a structured workout followed on the watch also `followed_workout`: its name, Garmin's compliance score, and per step the planned length, target and reps against what each rep was (`on_target`, `faster`, `slower`, `above`, `below`). For an activity that fulfils a planned workout also `plan`, in the same form |
| `get_activity_laps(id)` | Per lap from the FIT file: trigger, duration, distance, pace, avg/max HR, cadence, power and the step of the followed workout. Also a run analysis: efficiency, aerobic decoupling, HR drift, pace variability, rest-free best efforts. |
| `get_sleep(start_date?, end_date?, detail?)` | Per night: total, deep, light, REM, awake, score, start/end, Garmin's sleep need; in full also the score factors, breathing rate, sleep stress, average HR, awakenings and naps |
| `get_hrv(start_date?, end_date?)` | Nightly average HRV, Garmin status, feedback and baseline band, and a 7-night mean (log scale, at least 3 nights, computed like the one `get_readiness` compares with the baseline) |
| `get_daily_summary(start_date?, end_date?, detail?)` | Resting HR, stress, Body Battery, steps, intensity minutes, calories; in full also minutes per stress band, Body Battery charge/drain events and breathing rate |
| `get_vo2max(start_date?, end_date?)` | Daily VO2 max (running/generic, cycling) |
| `get_hr_zones()` | Configured HR zones per sport |
| `get_weekly_report(week_start?)` | Running km, run count, longest run, time per HR zone, avg sleep, avg resting HR, HRV vs the previous 4 weeks, planned workouts done, moved, skipped and still to do; defaults to the current week |

### Analysis

| Tool | Returns |
| --- | --- |
| `get_training_load(date?, detail?)` | Fitness (CTL), fatigue (ATL), form (TSB), ramp, acute:chronic ratio and load-spike flag, monotony/strain, intensity split; in full also the last 14 days of load. Today is counted once it has an activity with training load; until then the figures run through yesterday, so a morning answer does not treat today as a rest day |
| `get_readiness(date?, detail?)` | Green/amber/red verdict with each flag's rule, personal baselines, sleep debt and regularity, illness watch |
| `get_patterns(date?, detail?)` | From up to 90 days: usual sleep times and tonight's bedtime, usual training load, Body Battery cost per sport, hard-day spacing, running intensity mix, unusual days, and how nights after hard days or late finishes and days after short nights differ, with a likely range once there are 8 days on each side |
| `get_running_performance(date?, detail?)` | Best efforts, VDOT and where it came from, race predictions, training paces, efficiency/decoupling of the latest runs (every run in full), gap to each upcoming race goal |

### Comparisons

| Tool | Returns |
| --- | --- |
| `compare_periods(start_date?, end_date?, previous_start_date?)` | Training totals, daily averages and per-sport totals of a period and of the one before it (or one starting on `previous_start_date`), with the change |
| `get_trend(metric, start_date?, end_date?, detail?)` | Mean, min, max, latest value, slope per week and change against the period before for one metric: resting HR, HRV, sleep hours or score, stress, steps, Body Battery max, VO2 max, training load or running km; in full also every daily value |
| `compare_activities(ids)` | 2 to 5 activities side by side with their run analysis, and each one's difference from the first |
| `find_similar_activities(id, days?)` | Activities of the same type within 20% of its distance (or duration, under 500 m) in the last `days` (180 by default), newest first, with its pace rank among them |

### Goals and plans

| Tool | Returns |
| --- | --- |
| `set_race_goal`, `list_race_goals`, `delete_race_goal` | Race goals (date, distance, optional target time and name), stored on this server |
| `set_planned_workout` | Adds or changes a planned workout (date, sport, title, optional note, optional steps with a duration or distance and a pace, heart-rate, power or speed range), stored on this server |
| `list_planned_workouts(start_date?, end_date?)` | Planned workouts with their steps, whether each is `planned`, `done`, `moved` or `skipped`, and the activity that fulfilled it; defaults to today and the next 6 days |
| `delete_planned_workout(id)` | Deletes a planned workout |

### Charts

These tools take a range of up to 92 days ending no later than today, by default the last 7 days like the other range tools, return the plotted numbers as JSON, and also render an interactive chart in Claude clients that support [MCP Apps](https://github.com/modelcontextprotocol/ext-apps); other clients get the numbers only. They share one view, `ui://garmin/charts.html`, a single self-contained HTML file built from `ui/`. It loads nothing from the network and takes its background, text colours and fonts from the host theme.

| Tool | Chart |
| --- | --- |
| `show_hrv_chart(start_date?, end_date?)` | Nightly HRV dots, the 7-night mean, and Garmin's balanced range |
| `show_training_load_chart(start_date?, end_date?)` | Daily load with fitness (CTL) and fatigue (ATL) lines, and form (TSB) below |
| `show_hr_zones_chart(start_date?, end_date?)` | Minutes in each HR zone per Monday-to-Sunday week, across all activities |

### Status

| Tool | Returns |
| --- | --- |
| `server_status()` | Whether Garmin answers right now, how far today's watch upload reaches, the newest cached date per data type, the last nightly sync, the Garmin key's recorded expiry date and days left, and notes on what to do |
| `refresh_data(start_date, end_date)` | Reads the given days again from Garmin and replaces what the cache holds for them, for days more than a week old that changed in Garmin Connect afterwards; returns the records read per data type |

### Private API

With `PRIVATE_API_PORT` set, the server also answers plain JSON on a second port, for a dashboard running on the same Mac. It has no sign-in: it listens on `127.0.0.1` only, refuses requests addressed to any other host name, and the tunnel does not publish it. Any program on the Mac can read it, so a front end that shares it further must check who is asking. Its numbers come from the same code as the tools.

| Request | Returns |
| --- | --- |
| `GET /today` | `get_today`, with `planned` instead of `planned_today`: the workouts from this Monday to 13 days ahead and what became of each; with the last 7 days' activities, the full `get_readiness` and `get_training_load` summaries and `previous_weeks_load`: the load of each complete 7-day block before the current one, newest first, up to 4 |
| `GET /history?days=N` | The last N days (7 to 92): each day's HRV, resting HR, sleep, breathing and stress with the 7-day mean `get_readiness` uses, the lowest and highest Body Battery with what was charged and drained, plus the nights and the sessions |
| `GET /patterns` | `get_patterns` and `get_running_performance` for today, and in `fitness` the VO2 max and fitness age of `get_athlete_context` |
| `GET /activities/:id` | `get_activity`; 404 when Garmin does not have it |
| `POST /refresh` | Reads yesterday and today again from Garmin, also when they were read less than a minute ago, and returns the records read per data type |

Here "today" lasts until you have slept: after midnight these requests stay on the day before until that night's sleep arrives or half of your usual night has passed (midnight, with fewer than 7 nights known). `day_ends_at` in `/today` says when that is. `watch_data_through` and the Body Battery values also include what the watch has recorded since midnight.

When Garmin fails temporarily it answers 503 with the reason in `error`.

### Garmin endpoints used

All `GET`, on `https://personal.connectapi.garmin.com`, taken from Garmin's Personal API specification (available from Garmin Connect, not redistributed here):

| Endpoint | Used for |
| --- | --- |
| `/activitylist-service/activities/search/activities` | Activity lists |
| `/activity-service/activity/{id}` | Activity detail |
| `/download-service/files/activity/{id}` | Original FIT file (laps, run analysis, the followed workout) |
| `/sleep-service/sleep/dailySleepSummariesByDate` | Sleep |
| `/hrv-service/hrv/daily/{start}/{end}` | HRV |
| `/usersummary-service/v2/dailysummaries` | Daily summaries |
| `/metrics-service/metrics/maxmet/daily/{start}/{end}` | VO2 max |
| `/biometric-service/heartRateZones/v2` | HR zones |
| `/fitnessage-service/fitnessage/v2/{date}` | Fitness age, only when `get_athlete_context` or the private API's `/patterns` is called: one answer is kept for the day, until the server restarts |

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
2. **Fill in `scripts/deploy.env`.** It is not tracked by git and holds no credentials; `SYNC_MONITOR_URL` is the one value to keep to yourself.

   | Setting | Meaning |
   | --- | --- |
   | `PUBLIC_HOSTNAME` | The hostname claude.ai will use, e.g. `garmin.example.com` |
   | `GITHUB_USER_ID` | The numeric ID of the only GitHub account allowed to sign in: `gh api user -q .id`, or `https://api.github.com/users/<login>` |
   | `TIME_ZONE` | IANA time zone that defines your days, e.g. `Europe/Madrid` |
   | `LABEL_PREFIX` | Prefix for the launchd labels, e.g. `com.yourname.garmin-mcp` |
   | `PORT`, `TUNNEL_NAME` | Local port and Cloudflare tunnel name |
   | `PRIVATE_API_PORT` | Optional. Port for the [private API](#private-api), different from `PORT`. Leave empty to keep it off |
   | `SYNC_MONITOR_URL` | Optional. Ping address of a [healthchecks.io](https://healthchecks.io) check that emails you when the nightly sync fails or does not run; see [Operating](#operating). Leave empty for no alerts |

3. **Garmin key.** Create a key at <https://connect.garmin.com/app/settings/personalApiToken> (it is shown only once and expires after at most a year), then run `scripts/set-garmin-key.sh`. The script checks the key against Garmin before storing it in the Keychain, then asks for the expiry date shown on Garmin's key page.
4. **GitHub OAuth App.** At <https://github.com/settings/developers> → OAuth Apps → New OAuth App, set the homepage to `https://<PUBLIC_HOSTNAME>` and the callback to `https://<PUBLIC_HOSTNAME>/oauth/github/callback`. Generate a client secret, then run `scripts/set-github-oauth.sh`.
5. **Tunnel.** Run `cloudflared tunnel login` and pick your zone, then `scripts/setup-tunnel.sh`. It creates the tunnel, adds the DNS route and writes `~/.cloudflared/<TUNNEL_NAME>.yml`.
6. **Services.** Run `scripts/install-services.sh`. It builds the project, renders the three LaunchAgents into `~/Library/LaunchAgents/` with this Mac's paths and settings, and loads them.
7. **First sync.** `launchctl kickstart gui/$(id -u)/<LABEL_PREFIX>.sync` backfills from your earliest activity.
8. **Connect Claude.** In claude.ai: Settings → Connectors → Add custom connector → `https://<PUBLIC_HOSTNAME>/mcp`. Approve the consent page, then sign in with GitHub.

Re-run `scripts/install-services.sh` whenever you change `deploy.env` or upgrade Node.

## Secrets

No credential is stored in the repository, in environment files or in the launchd plists. The sync monitor's ping address, if you set one, is in `deploy.env` and the sync's plist: whoever has it can only send pings to your check. The credentials live in the login Keychain under the service `garmin-mcp`:

| Account | Set with |
| --- | --- |
| `garmin-api-key` | `scripts/set-garmin-key.sh` |
| `github-client-id`, `github-client-secret` | `scripts/set-github-oauth.sh` |

The Cloudflare tunnel credentials stay in `~/.cloudflared/`.

Garmin does not tell the server when its key expires, so `scripts/set-garmin-key.sh` asks for the expiry date after storing the key; pressing Enter skips the question and clears any date recorded before. `scripts/set-garmin-key-expiry.sh YYYY-MM-DD` records or corrects the date later. It is kept in `data/garmin-key-expiry`, which is not a secret. From 30 days before that date, `server_status` and `get_today` warn that the key needs rotating.

The LaunchAgents run in the logged-in GUI session, where the login keychain is unlocked. Over SSH the keychain is locked, so the scripts ask for your macOS login password; running them in Terminal on the Mac itself (or through Screen Sharing) avoids that.

### Rotating keys

Garmin Personal API keys expire after at most a year. When a key expires, tools answer `Garmin rejected the personal API key …` and the sync logs the same message.

1. Create a new key on the Garmin page above and run `scripts/set-garmin-key.sh`. The script replaces the Keychain item only if Garmin accepts the new key, then records the new key's expiry date.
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

- **When something looks wrong,** ask Claude to call `server_status`. It asks Garmin once, live, and reports whether Garmin answered, how far today's watch upload reaches, the newest cached date per data type and the last nightly sync. Its notes say what to do when the last sync stopped with an error, has not finished, could not read some data types or activity files, or finished more than 36 hours ago, when no sync has been recorded yet, when the watch has not uploaded anything today, and when the Garmin key's expiry date is near, past, not recorded or in a file the server cannot read. The sync records its latest run (start, finish, number of failures, error) in the database.
- **To hear about a failing sync,** create a check at healthchecks.io with a period of 1 day and a grace time of a few hours, put its ping address in `SYNC_MONITOR_URL`, re-run `scripts/install-services.sh` and run the sync once: a check that has never been pinged does not alert. The sync pings the address after a run with no failures and pings its `/fail` address after a run that stopped or could not read a data type or an activity file. The check emails you when a run fails and also when no ping arrives, which is how you learn that the Mac is off or waiting for a login. The pings carry no Garmin data. A ping that does not get through is logged and changes nothing else.
- **To deploy a change:** check out `main`, run `npm ci && npm run build`, and restart the server. The services run the build in this working copy (`dist/`).
- **After a reboot:** LaunchAgents start only when you log in, so the server, the tunnel and the sync stay down until you do. Enable automatic login if you can; with FileVault on, macOS does not allow it, and you have to log in at the Mac after every restart.
- **Re-reading activity files:** when an analysis changes, a database migration clears the stored analyses and the sync re-downloads and re-parses the files. A file that is not a readable FIT recording is stored with the reason and not downloaded again until `refresh_data` is run for its day; a migration that should retry such files has to clear `file_error` as well.

## Development

```sh
npm test            # Vitest
npm run typecheck
npm run lint
npm run build       # server to dist/, chart view to dist/ui/charts.html
```

To run the server or sync outside launchd, set:
- `GARMIN_MCP_DATA_DIR` and `GARMIN_MCP_TIME_ZONE` (both commands);
- optionally `GARMIN_MCP_SYNC_MONITOR_URL` (the sync);
- optionally `GARMIN_MCP_PRIVATE_API_PORT` (the server);
- `GARMIN_MCP_PORT`, `GARMIN_MCP_PUBLIC_URL` and `GARMIN_MCP_ALLOWED_GITHUB_USER_ID` (the server).

The tests set the time zone to `Europe/Madrid` and stub every network call.

`test/fixtures/run-14-laps.fit` was made from a real run by [`scripts/make-lap-fixture.ts`](scripts/make-lap-fixture.ts). The script keeps only the file ID, lap and session messages, and drops every position and serial-number field.

| Path | Role |
| --- | --- |
| `src/server.ts`, `src/app.ts` | Entry point and Express app: OAuth routes, `/mcp`, Origin checks |
| `src/auth/` | OAuth 2.1 authorization server: its endpoints and rate limits, client identification by Claude's Client ID Metadata Documents or dynamic registration (Claude and loopback redirect URIs only), consent page bound to the browser, PKCE, rotating refresh tokens, GitHub sign-in restricted to one user ID |
| `src/garmin/` | Personal API client and response schemas (zod); ranges are split into 28-day chunks |
| `src/store.ts`, `src/data.ts`, `src/db.ts` | SQLite cache, freshness rules and migrations |
| `src/fit.ts`, `src/fit-workout.ts` | FIT decoding: laps, run analysis, rest-free best efforts, the followed workout's steps with targets in bpm, watts and pace |
| `src/workout.ts` | Planned steps against the laps run |
| `src/register.ts` | The list of tools and the instructions sent to Claude |
| `src/tools.ts`, `src/views.ts`, `src/reports.ts` | Data, analysis and goal tools and the JSON they return |
| `src/overview.ts` | `get_today` and `get_athlete_context` |
| `src/activity-report.ts` | One activity with the workout followed or planned, for `get_activity` and the private API |
| `src/private-api.ts` | The optional JSON API for a local dashboard |
| `src/compare.ts`, `src/periods.ts`, `src/trend.ts`, `src/activity-comparison.ts`, `src/metrics.ts` | Comparison and trend tools |
| `src/status.ts` | `server_status` and the Garmin key expiry warnings |
| `src/charts.ts`, `src/chart-types.ts`, `ui/` | Chart tools, the data they plot, and the MCP App view (TypeScript and SVG, bundled into one HTML file by Vite) |
| `src/analytics/`, `src/insights.ts` | Training load, readiness, running performance, trend statistics (pure functions) |
| `src/goals.ts` | Race goals |
| `src/plans.ts`, `src/plan-tools.ts` | Planned workouts, the activity that fulfils each, and their tools |
| `src/plan-alignment.ts` | Which laps belong to which planned step when the workout was not followed on the watch |
| `src/sync.ts`, `src/nightly-sync.ts`, `src/monitor.ts` | Nightly sync and backfill: the launchd entry point, the steps it runs and the ping that reports each run |
| `launchd/`, `scripts/` | LaunchAgent and tunnel templates; setup and secret scripts |

## Limitations

- **macOS only** as written: it relies on the Keychain and launchd. The code itself is plain Node, so a Linux port mostly means swapping the secret store and the service manager.
- **One user:** one Garmin account and one allowed GitHub account per deployment.
- **Garmin's own race predictor, training readiness and training status** are not in the Personal API, so the server computes its own estimates. They will not match the watch exactly.
- **New accounts need history.** Readiness needs about 3 weeks of data, the load-spike flag 28 days, and fitness (CTL) about 6 weeks to settle. Comparisons and trends give a change only when both periods have data, and a trend's slope needs at least 5 days with a value. They leave out the days before the first day with any data, a day of watch data or an activity, whichever comes first, and say so in a note.
- **Today is not over.** Comparisons and trends count today's training as partial and leave today out of step, stress and Body Battery averages. Training load leaves today out until it has an activity with training load, so on a rest day the figures only move once the day is over.
- **The key's expiry date is typed in by hand.** Garmin does not report it, so the warnings are only as good as the date recorded.
- **Only Claude's own Client ID Metadata Documents are accepted**, those on `claude.ai`. Other tools, and Claude connections made before this was supported, register through Dynamic Client Registration, which the MCP specification deprecated on 2026-07-28.

## Disclaimer

This is an independent personal project, not affiliated with or endorsed by Garmin. Garmin and Garmin Connect are trademarks of Garmin Ltd. or its subsidiaries. The analysis is for training insight only and is not medical advice.

## License

[MIT](LICENSE)
