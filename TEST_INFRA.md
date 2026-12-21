# E2E Test Infrastructure (`hike-planner`)

## 1. Overview & Architecture

The `hike-planner` E2E suite is a **zero-install, opaque-box, 5-Tier browser verification harness** running against the static build artifact in `dist/`. It requires only native host binaries already installed on the machine:
- **Python `3.11.2`** (`http.server`, `json`, `urllib`, `xml.etree.ElementTree`, `zoneinfo`) + system `python3-websocket` (`websocket-client 1.2.3`)
- **Headless Chromium** (`/usr/bin/chromium`, tested on `156.0.8078.149`) driven directly over Chrome DevTools Protocol (CDP) WebSocket

No npm packages, Playwright, or Puppeteer binaries are installed or required. All tests run strictly from outside `src/` and assert observable HTTP, DOM, SVG geometry, network interception, downloaded GPX XML, and console/exception behavior.

---

## 2. Feature Inventory Covered (F1–F9 + `/hike-planner/` Subpath)

| ID | Feature Area | Scope Covered by E2E Suite |
|----|--------------|----------------------------|
| F1 | Scaffolding & Subpath | Deterministic `dist/` build, strict relative `./` asset URLs, `/` and `/hike-planner/` dual-mount parity, `301` redirect on `/hike-planner`, zero root-relative `/js/...` requests |
| F2 | Base Loops & View Switching | Default `lure` boot, global view (`selectView('all')`) with 6 loop cards + Pertuis marker, switching across all 6 configured loops (`lure`, `mourre_negre`, `digne`, `baronnies`, `maures`, `nesque`), stage zoom, `Recentrer`, mobile drawer (`390x844`) |
| F3 | Real-Trail Routing & Caching | Static Géoportail track for `lure` (0 BRouter/IGN calls), BRouter primary routing, IGN BD TOPO + RGE Alti fallback, straight-line `700 m` offline fallback, `500 m` alti failure fallback, `sessionStorage` + memory caching, stale async race guard |
| F4 | Map Layers & IGN Key Modal | 4 layers (`SCAN 25`, `Plan IGN v2`, `IGN Satellite`, `OpenTopoMap`), `#active-layer-badge`, SCAN 25 `>=3` `tileerror` auto-fallback (`bg-amber-500`), `#ign-key-modal` apply/empty/cancel guards |
| F5 | Markers, Popups, GPS Copy & GPX 1.1 | Start/Summit/2 Bivouac markers + 380 m dashed circles, popup opening, GPS copy + `#toast`, `Browser.setDownloadBehavior` GPX 1.1 XML download (`<wpt>` + 3 `<trkseg>` + `<ele>` + XML escaping) |
| F6 | Interactive SVG Altimetric Profile | `#elevation-panel` collapse/expand + icon rotation, 3-stage SVG paths/areas, key markers (`Biv. 1`, `Biv. 2`, summit), mouse/touch hover clamping + `mouseleave`/`touchend` reset + resize rescale |
| F7 | Starting Date Selector (`J1/J2/J3`) | Persistent `<input type="date" id="start-date-input">` outside `#sidebar-content` (defaults to `Europe/Paris` today or tomorrow), preserved across `selectView()`, consecutive `J1/J2/J3` calendar mapping including month/year/leap-year boundaries |
| F8 | Open-Meteo Client & Caching | `/v1/forecast` query contract (`forecast_days=16`, `elevation`, `timezone=auto`, `daily`, `hourly`), `rain_sum + showers_sum` aggregation, rounded `(lat, lon, elev)` session caching (request-count assertions), stale response race guard, HTTP 500 & offline error handling |
| F9 | Weather Band & Hover Sync | `#weather-band` inside `#elevation-body` directly below `#elevation-container`, 3 `.weather-day-card[data-day="1|2|3"]` columns aligned (`padLeft=42`, `padRight=14`) proportionally to `[km1, km2-km1, maxKm-km2]`, `#weather-status` French notices (past, partial `today+14`, `>16d`, API error, global view), synchronized hover/touch weather readout + active day highlight |

| F10 | Accounts & Per-User Persistence (Tier 6) | Login modal / inline form, wrong-password error, register, logout, save a catalogue loop, server-side persistence across browser profiles, isolation between users |
| F11 | Hike Search & N-Day Hikes (Tier 6) | Search form (place, drive time, days, km/day, D+/day, description), async job progress, isochrone + result tracks on the map, 2-day result (2 stages, 1 bivouac, 2 weather cards, 2-day date preview), save result, results kept across tabs |
| F12 | Trip Meteogram (Tier 6; daily cards removed, Tiers 1-5 assert the meteogram: `.mg-temp/.mg-rain/.mg-snow[data-abs]/.mg-barb/.mg-walk[data-day]/.mg-note/.mg-bivouac`, per-day `data-weather-days`; BRouter mock echoes the requested waypoints so each loop keeps its own track) | Single combined Open-Meteo call (reference + ≤ 16 track samples, `elevation` per position), rain/snow bars, temperature curve, wind arrows, bivouac nights, DIN 33466 stage durations, exact point weather on hover, start hour / pace settings persisted |
| F14 | Mobile Layout (T6-05) | App height = visible height (`--app-h` from `visualViewport`), hourly chart fully visible on a 390x664 phone, « Agrandir » doubles the chart, 375x560 touch scrolling (panel + drawer down to GPX), landscape 844x390 keeps the map |
| F15 | Meteogram v2 (T6-06) | Separate cloud-section request (14 pressure levels, trip dates only, key positions), cloud image painted low / clear high, iso 0 °C, terrain, feels-like, WMO-code icons, ✱ marks, day names, legend; track-call counters ignore the cloud request |
| F17 | AI-Assisted Search (T6-07; the embedded API simulates Gemini, no network) | AI option disabled with a login link when anonymous, checked by default once logged in, « Compris / Conseil » box, 🤖 score + verdict on the result card, « Avis de l'IA » (score, pros, cons) in the detail view, unchecked option → plain search and the choice is remembered |
| F18 | Selectable Search Criteria (T6-08, 390x844) | 13 criteria chips (tap toggles, highlighted when checked), tolerance select, flexible days, optional D+ (input disabled), exact JSON sent to `POST /api/search` (`wanted`, `tolerance`, `flexDays`, `limitDPlus`), no horizontal overflow, choices remembered after reload |
| F16 | Touch Track Editing (Tier 7, 390x844 touch via `Input.dispatchTouchEvent`) | T7-01: enter edit (drawer closed, toolbar), drag an isolated via point → 2 BRouter calls with the new position, live stats, undo/redo, tap on the track → +1 point (no routing), point menu « Bivouac ici » → 4 days, Terminer → 4 stages / 4 weather days / exactly 1 track-weather call, GPX with 4 `<trkseg>`, leave-without-saving confirm (refuse keeps, accept restores), abandon restores. T7-02: edited catalogue loop → new profile hike « (modifiée) » and catalogue restored, edited profile hike → update in place (still 1 hike), « Enregistrer une copie » → 2 hikes, reload in a new browser → edited distance + same control points |
| F13 | Weather Map Layers (Tier 6: live radar frame + animation button, precipitation forecast image at the chosen hour, ◀ ▶ stepping) | Overlays in the layer control, timeline click → Open-Meteo forecast grid (35 cells) at that hour/date, RainViewer radar tiles |

---

## 3. Dual-Mount Local HTTP Test Server (`DualMountStaticServer`)

Implemented in `tests/e2e/cdp_helper.py` using `http.server.ThreadingHTTPServer` bound to `("127.0.0.1", 0)` in a daemon thread, serving `dist/`:

- **Mount 1 (Standalone root):** `http://127.0.0.1:<port>/` -> `dist/index.html`, `./js/*.js` -> `dist/js/*.js`
- **Mount 2 (Nginx subpath simulation):**
  - `GET|HEAD /hike-planner` -> `301` with `Location: /hike-planner/` (mirrors `location = /hike-planner` in `arnaud.joubel.ovh.conf`)
  - `GET|HEAD /hike-planner/` -> `200` serving `dist/index.html`
  - `GET|HEAD /hike-planner/<relpath>` -> `200` serving `dist/<relpath>`
- **Security & MIME Guarantees:**
  - Rejects `..` path traversal segments and resolved targets outside `dist/` with `403`.
  - Forces `application/javascript; charset=utf-8` on `.js`/`.mjs` (required by Chromium `<script type="module">`), `text/html; charset=utf-8` on `.html`, and explicit types for `.css`, `.json`, `.svg`, `.gpx`.
  - Records every `(method, path, status)` request in a thread-safe log so tests verify zero root-relative `/js/...` requests when loaded at `/hike-planner/`.

---

## 4. Chromium CDP Harness (`tests/e2e/cdp_helper.py`)

- **Launch Flags:**
  `/usr/bin/chromium --headless --no-sandbox --disable-gpu --enable-unsafe-swiftshader --no-first-run --no-default-browser-check --disable-background-networking --remote-debugging-port=0 --user-data-dir=<tmpdir> about:blank`
- **CDP Domains & Downloads:** Enables `Page`, `Runtime`, `Network`, `Log`, and `Browser.setDownloadBehavior` (`behavior: "allow"`, per-session temporary `download_dir`).
- **Telemetry Recorded:**
  - `console_errors` (`Runtime.consoleAPICalled` where `type == "error"`)
  - `exceptions` (`Runtime.exceptionThrown`)
  - `log_errors` (`Log.entryAdded` where `level == "error"`)
  - `requests` (`Network.requestWillBeSent`), `responses` (`Network.responseReceived`), `failed_requests` (`Network.loadingFailed`)
- **Non-Blocking `Fetch.enable` Interception:**
  - Scoped to specific external API patterns per test (e.g., `*api.open-meteo.com*`, `*brouter.de*`, `*data.geopf.fr*`) so static local files, Leaflet/Tailwind CDNs, and live checks are never blocked unnecessarily.
  - `Fetch.requestPaused` events are handled inside the CDP read loop via thread-safe `_send_async()` (`_ignored_ack_ids`), supporting both immediate fulfillment/failure and timer-scheduled delayed responses (`fulfill_json_delayed`) for async race-guard tests (`T2-2B-01`, `T2-2E-04`).
- **Input & Payload Helpers:**
  - `build_open_meteo_payload(today_iso, days_override=None, elevation=1200.0)` (16 daily + 384 hourly slots matching Open-Meteo `/v1/forecast` schema)
  - `set_date_input(cdp, selector, iso_date)` (native `HTMLInputElement.prototype.value` setter + `input` & `change` events)
  - `hover_elevation_fraction(cdp, frac)` / `leave_elevation(cdp)` / `touch_elevation_fraction(cdp, frac)` (`Input.dispatchMouseEvent` / `Input.dispatchTouchEvent` mapped over `padLeft=42, padRight=14`)
  - `wait_for_js(cdp, expr, timeout=10.0)` (event-pumping wait loop)

---

## 5. Tier 1–5 Architecture & Pass Thresholds

`tests/e2e/run_e2e.py` organizes **68 opaque-box E2E tests** across 5 Tiers (executable individually via `--tier 1|2|3|4|5` or end-to-end via `--tier all`):

| Tier | Scope | Count | Pass Threshold |
|------|-------|-------|----------------|
| **Tier 1** | Feature Coverage across Areas 1A–1E (including `T1-1E-05` live Open-Meteo smoke check) | 26 | 100% pass (`26/26`), 0 uncaught JS errors |
| **Tier 2** | Boundary, Error & Corner Cases across Areas 2A–2E (subpath security, race guards, routing/tile fallbacks, GPX XML escaping, hover clamping, touch, collapse/resize, `today-1`/`today`/`today+13`/`today+14`/`today+16`/`+30`, leap/year rollover, HTTP 500/offline, request-count caching) | 26 | 100% pass (`26/26`), 0 uncaught JS errors |
| **Tier 3** | Cross-Feature Pairwise Interactions (`T3-01` – `T3-06`) | 6 | 100% pass (`6/6`) |
| **Tier 4** | Real-World Headless Chromium User Scenarios (`T4-01` – `T4-05`, desktop `1440x900` + mobile `390x844` touch, live Open-Meteo + degraded network + horizon boundaries) | 5 | 100% pass (`5/5`) |
| **Tier 5** | Adversarial Hardening (`T5-01` – `T5-05`: retry recovery, cleared date input, corrupted `sessionStorage`, collapsed asymmetric `--weather-cols`, `weatherInFlight` dedup + `#mobile-date-btn` + `#ign-modal-close-x` + `Plan IGN v2`/`IGN Satellite` + global popup CTA) | 5 | 100% pass (`5/5`), 0 uncaught JS errors |
| **Tier 6** | Accounts, search, meteogram, weather layers, mobile layout (`T6-01` – `T6-08`, embedded API backend) | 8 | 100% pass |
| **Tier 7** | Touch track editing on a phone (`T7-01` – `T7-02`) | 2 | 100% pass, 0 uncaught JS errors |

---

## 6. Tier 4 End-to-End Scenarios

1. **`T4-01` (Desktop `1440x900` @ `/hike-planner/` — Live Open-Meteo):** Fresh load under `/hike-planner/`, real Open-Meteo `200`, `data-weather-loading="false"` readiness, aligned `#weather-band`, J1/J2/J3 hover scrub + map marker sync, Bivouac 1 popup, valid GPX XML download on disk, zero console/404 errors.
2. **`T4-02` (Desktop `1440x900` @ `/` — Multi-Loop + Date Shift + Cache):** Global view -> `mourre_negre` -> shift `#start-date-input` to `today+3` -> verify weather update -> switch to `digne` -> verify date persists and Open-Meteo request count is `<= 1` per loop across date changes.
3. **`T4-03` (Desktop `1440x900` @ `/` — Horizon Planning Boundaries):** Inspect `today+14` (partial), `today+20` (>16d), `today-2` (past), then return to `today+1` and verify full J1/J2/J3 weather recovery with zero uncaught errors and working hover/GPX.
4. **`T4-04` (Desktop `1440x900` @ `/` — Degraded Network Resilience):** Mock Open-Meteo `500` + BRouter/IGN offline on `baronnies` -> verifies `'Hors-ligne (Waypoints)'`, French weather notice, GPS copy toast, bivouac popup, SVG hover (`km`/`alt`/`slope`), and valid GPX export.
5. **`T4-05` (Mobile `390x844`, `mobile=True` @ `/hike-planner/` — Field Hiker Touch):** Open `#mobile-menu-btn`, select `maures`, update `#start-date-input`, verify drawer close & `scrollWidth <= innerWidth`, touch-scrub `#elevation-container`, collapse/expand `#elevation-panel`, verify `#weather-band` cards readable without clipping.

---

## 7. Tier 5 Adversarial Hardening Scenarios

1. **`T5-01` (Retry Recovery on HTTP 500 & HTTP 200 `{error:true}`):** Verifies `[data-action="retry-weather"]` appears on both HTTP 500 and HTTP 200 JSON error payloads (without leaking `payload.reason` to DOM), and clicking `Réessayer` recovers full J1–J3 weather.
2. **`T5-02` (Cleared `#start-date-input` + Hover + Loop Switch + Recovery):** Clearing `#start-date-input` to `""` displays `'Date invalide'` cleanly in `#date-range-preview`, `#weather-status`, `.weather-day-card` (no duplicate `J1` or `'Hors fenêtre'`), and `#weather-readout` on hover, persists across loop switches, and recovers when a valid date is restored.
3. **`T5-03` (Corrupted `sessionStorage` Cache Recovery):** Injects malformed JSON and schema-invalid payloads into `meteo_om_v1_*` and `rando_ign_v3_*`, reloads/switches loops, and verifies clean cache purge, refetch, and zero uncaught JS errors.
4. **`T5-04` (Collapsed Panel Asymmetric Loop `--weather-cols` Guard):** Collapses `#elevation-panel` on `lure`, switches to `digne` with asymmetric mocked `~1/20/1 km` stages, verifies `--weather-cols` updates immediately while collapsed and aligns with SVG strokes after expand.
5. **`T5-05` (`weatherInFlight` Dedup + `#mobile-date-btn` + `#ign-modal-close-x` + Layers + Global Popup CTA):** Verifies slow Open-Meteo request deduplicates across rapid date shifts (`om_calls === 1`), `#ign-modal-close-x` closes modal, `Plan IGN v2` / `IGN Satellite` layer switching updates `#layer-name-text`, global map marker popup `"Tracer sur sentiers réels →"` loads loop, and `#mobile-date-btn` opens drawer and focuses `#start-date-input` at `390x844`.



---

## Embedded API backend (Tier 6)

`DualMountStaticServer` now starts the real `server/hike_server` app on a free port with a temporary
SQLite database, a seeded user (`E2E_USER` / `E2E_PASSWORD`) and a deterministic fake search runner
(`_fake_search_result`: a 2-day loop near the chosen place). Requests to `/api/*` and
`/hike-planner/api/*` are proxied same-origin (cookies, `X-Requested-With`, status codes and
`Set-Cookie` are forwarded), so the frontend talks to the backend exactly as behind nginx.
