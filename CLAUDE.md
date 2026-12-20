# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Running the App

```bash
pip install -r requirements.txt
python3 app.py          # http://localhost:8050
```

Render's start command (set in the Render dashboard, matching the Procfile): `gunicorn app:server --worker-class gthread --workers 1 --threads 8 --timeout 120`.
Keep **one worker**: data lives in that process's memory. Use threads, not gevent (see Gotchas).

### Environment variables

| Name | Without it |
|---|---|
| `MAPBOX_TOKEN` | No map and no search. Public by design; restrict it by URL at Mapbox. |
| `FIRMS_KEY` | No satellite heat spots |
| `AIRNOW_KEY` | No air quality layer |
| `GROQ_API_KEY` | No AI summary button |
| `GROQ_MODEL` | Optional. Tried before the built-in models |
| `SENDGRID_API_KEY`, `ALERT_EMAIL` | No warning emails to the owner |
| `NO_BACKGROUND=1` | Tests only: never start the refresh loop |

---

## Architecture

| File | What it is |
|---|---|
| `app.py` | Flask server: one `fetch_*` per source, background refresh, place lookup, routes |
| `templates/` | `base.html`, `index.html` (map and place pages), `el-nino.html`, `404.html` |
| `static/common.js` | `el()` DOM helper, `getFeed()`, dates, search box |
| `static/map.js` | Map page. `GROUPS` defines every layer; `syncMap()` applies the current choices |
| `static/el-nino.js` | El Niño chart and county history map |
| `static/counties.geojson` | County shapes, population and past El Niño winters. Built by `scripts/build_county_data.py` |
| `static/nri_counties.json` | FEMA National Risk Index by county |

### The one rule

**Never let "we couldn't check" look like "nothing is happening".**
- `fetch_*` functions **raise** on failure. `refresh()` keeps the last good data and marks the feed old.
- A feed that has not loaded yet answers 503, one that failed answers 502, never an empty list.
- In `/api/place`, `alerts: null` means unknown and `alerts: []` means none. The page says so in words.
- Show official NWS levels only. Do not invent scores.

### Data flow

1. `background_loop` starts on the first request (`start_background`) and refreshes each entry in `FEEDS` on its own schedule (3 minutes to 12 hours).
2. `put()` stores data plus its serialized JSON in `store`. `/api/feed/<name>` serves those bytes with an ETag.
3. `/api/place` asks weather.gov live for the exact point, or uses the alert list by county code for whole counties.

### Routes

`/`, `/<town-or-county>-<state>` (such as `/spokane-wa`, `/king-county-wa`), `/el-nino`, `/healthz`,
`/api/feed/<name>`, `/api/place?lat=&lng=` or `?county=<slug>`, `/api/summary`, `/api/status`.
`/mapbox` and `/analytics/` redirect.

### Adding a data source

1. Write `fetch_x()` returning GeoJSON. Let it raise.
2. Add it to `FEEDS` with its refresh time and label.
3. Add a group to `GROUPS` in `map.js` and its layer ids to `order` in `startMap()`.
4. If it needs a new outside host in the browser, add that host to the Content-Security-Policy in `security_headers`.

### Gotchas

- **NWS alert shapes:** use `watch_warn_adv/MapServer/1`. Layer 0 is only storm-based polygons and is often empty. The service also returns nothing for a minute while it reloads, so shapes are cached and county outlines fill gaps.
- **weather.gov and other APIs** need a User-Agent. Keep it generic, with no personal details.
- **Keep the maps on `projection: 'mercator'`.** On Mapbox's default globe, `queryRenderedFeatures` found no alert areas when zoomed out, and taps rely on it.
- **FIRMS heat spots are not fires.** Low-confidence and under 5 MW ones are dropped.
- **Wildfires:** the `_Current` services work; `_YTD` is gone. Unsized incidents are dispatch calls.
- **Hurricanes:** NHC no longer sends `wallet`. Layers are found by `binNumber` ("AT1 Forecast Cone").
- **Keys in URLs:** FIRMS and AirNow put keys in the URL. Pass errors through `redact()` before printing.
- **Groq retires models.** If summaries stop, check the model names first.
- **Outside text** goes in with `el()` (textContent), never `innerHTML`.
- **Addresses and "where I am"** must not go in the page URL.
- **No gevent.** It froze the whole server once (Dec 2026): code waited on a lock gevent couldn't switch away from, so every request hung. Plain threads only block the one request.
- **Don't start threads at import.** On Render, gunicorn preloaded the app in its parent process, so the refresh thread stayed there and the worker answered 503 forever (Dec 2026). `start_background` starts the loop in whichever process serves the request, checked by pid.
- **Wildfires** are kept only if found or reported on (ICS-209) in the last 14 days. Old small fires stay "open" in WFIGS for months.
- **Alert `ends` vs `expires`:** `expires` is when the notice lapses, not when the hazard ends. Never show it as an end time.
- County codes: shapes use pre-2022 codes. `FIPS_ALIAS` maps the newer ones.

---

## Development Strategy

Follow this strategy for every change to `app.py` or any other project file.

### 1. Plan Mode Default

Before writing any code, enter Plan Mode to think through the full approach:
- Identify every file and code section that will be affected
- Anticipate side effects and edge cases (a source being down, stale data, small screens)
- Confirm the plan looks right before writing a single line

### 2. Subagent Strategy

Use subagents for research and exploration tasks to protect the main context window:
- Spawn an Explore subagent to read and understand large files before editing
- Use subagents in parallel when multiple independent investigations are needed
- Never duplicate work a subagent is already doing

### 3. Self-Improvement Loop

After completing a task, review the result critically:
- Re-read every changed file section to catch regressions, typos, or missed edge cases
- If something looks off, fix it immediately rather than leaving it for the user to find
- Ask: "Is this the simplest correct solution, or did I over-engineer it?"

### 4. Verification Before Done

Before declaring a task complete:
- Mentally trace the execution path end-to-end (data fetch → state → API → JS → UI)
- Run `node --check` on each changed file in `static/`, then load the page in a browser
- Confirm all new env vars are documented in this file and `.env.example`
- Run `python3 -c "import ast; ast.parse(open('app.py').read()); print('OK')"` to catch syntax errors before committing

### 5. Adding a New Data Source

See "Adding a data source" above.

### 6. Demand Elegance

Prefer the smallest change that achieves the goal:
- CSS-only solutions over Python layout changes when possible
- No new files, abstractions, or helpers unless clearly necessary
- No backwards-compatibility shims — just change the code

### 7. Autonomous Bug Fixing

When a deploy or runtime error occurs:
- Read the full error message and traceback before touching any code
- Identify the root cause (don't guess — find the exact line)
- Fix only what is broken; don't refactor surrounding code
- Commit the fix with a clear message describing the cause

### Task Management

For every non-trivial change, follow this workflow:

1. **Plan First** — use Plan Mode to map out affected files and steps
2. **Verify Plan** — confirm approach handles edge cases before coding
3. **Track Progress** — use TaskCreate to break work into discrete steps; mark each done immediately
4. **Explain Changes** — write commit messages that explain *why*, not just *what*
5. **Document Results** — update CLAUDE.md if new patterns or gotchas are discovered
6. **Capture Lessons** — save non-obvious insights to memory so future sessions benefit

### Core Principles

- **Simplicity First** — the right solution is the smallest one that works correctly
- **No Laziness** — read the code before touching it; never guess at structure
- **Minimal Impact** — change only what the task requires; leave everything else untouched
