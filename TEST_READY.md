# E2E Test Suite Ready (`hike-planner`)

## How to Run

```bash
# Syntax check
python3 -m py_compile tests/e2e/cdp_helper.py tests/e2e/run_e2e.py

# Run full 5-tier E2E suite (68 tests)
python3 tests/e2e/run_e2e.py --tier all
# or via npm script:
npm run test:e2e

# Run individual tiers sequentially (Tiers 1 -> 2 -> 3 -> 4 -> 5)
python3 tests/e2e/run_e2e.py --tier 1
python3 tests/e2e/run_e2e.py --tier 2
python3 tests/e2e/run_e2e.py --tier 3
python3 tests/e2e/run_e2e.py --tier 4
python3 tests/e2e/run_e2e.py --tier 5

# Optional targeted filter
python3 tests/e2e/run_e2e.py --filter T1-1E-05
```

> **Note:** `T1-1E-05` and `T4-01` perform genuine unmocked live requests to `https://api.open-meteo.com/v1/forecast`, and all browser tests load Tailwind/Leaflet/Google Fonts CDNs.

---

## Coverage Summary

| Tier | Description | Tests |
|------|-------------|-------|
| **Tier 1** | Feature Coverage (Areas `1A`–`1E`, including live Open-Meteo smoke check `T1-1E-05`) | 26 |
| **Tier 2** | Boundary, Error & Corner Cases (Areas `2A`–`2E`: subpath `301`/`404`/traversal, async race guards, routing/tile fallbacks, GPX XML escaping, hover clamping, touch, collapse/resize, `today-1`/`today`/`today+13`/`today+14`/`today+16`/`+30`, leap/year rollover, HTTP 500/offline, request-count caching) | 26 |
| **Tier 3** | Cross-Feature Pairwise Interactions (`T3-01`–`T3-06`) | 6 |
| **Tier 4** | Real-World Headless Chromium User Scenarios (`T4-01`–`T4-05`, desktop `1440x900` + mobile `390x844` touch) | 5 |
| **Tier 5** | Adversarial Hardening (`T5-01`–`T5-05`: retry recovery on 500 & 200 `{error:true}`, cleared date input + hover + switch, corrupted `sessionStorage` recovery, collapsed asymmetric loop `--weather-cols` guard, `weatherInFlight` dedup + `#mobile-date-btn` + `#ign-modal-close-x` + `Plan IGN v2`/`IGN Satellite` + global popup CTA) | 5 |
| **Total** | **Opaque-box E2E tests** | **68** |

---

## Feature Checklist

- [x] **F1 & Subpath (`/hike-planner/`)**: `DualMountStaticServer` serves `dist/` at `/` and `/hike-planner/` (`301` on `/hike-planner`), verifies relative `./` asset resolution with zero `/js/...` root-relative requests, `404` & traversal guards (`T1-1A-01..05`, `T2-2A-01..05`, `T3-01`, `T4-01`).
- [x] **F2 Base Loops & View Switching**: Startup `lure`, global view (`6` loop cards + Pertuis marker + popup CTA), switching across all 6 configured loops, stage zoom, `Recentrer`, and mobile drawer (`T1-1B-01..05`, `T5-05`).
- [x] **F3 Real-Trail Routing & Caching**: Lure static Géoportail track, BRouter primary, IGN BD TOPO + RGE Alti fallback, `700 m` offline fallback, `500 m` alti fallback, `sessionStorage` cache & corrupted cache recovery, and stale async race guard (`T1-1C-01..04`, `T2-2B-01..03`, `T3-05`, `T4-04`, `T5-03`).
- [x] **F4 Map Layers & IGN Key Modal**: Layer switcher (`SCAN 25`, `Plan IGN v2`, `IGN Satellite`, `OpenTopoMap`), custom IGN key application, SCAN 25 `>=3`-error auto-fallback (`Plan IGN v2 (secours auto)`), empty/cancel/`#ign-modal-close-x` modal guards (`T1-1C-05`, `T2-2B-04..05`, `T3-06`, `T5-05`).
- [x] **F5 Markers, Popups, GPS Copy & GPX 1.1**: Bivouac focus popup + 380 m dashed circles, GPS copy toast, GPX 1.1 XML download & schema verification via `Browser.setDownloadBehavior` (`T1-1D-01..03`, `T2-2C-01`, `T3-03`).
- [x] **F6 Interactive SVG Altimetric Profile**: 3-stage SVG paths/markers, mouse & touch hover/leave/empty-touches, edge clamping, collapse/expand, and proportional resize (`T1-1D-04..05`, `T2-2C-02..05`, `T3-04`, `T5-04`).
- [x] **F7 Starting Date Selector (`J1/J2/J3`)**: Persistent `#start-date-input` outside `#sidebar-content`, default `Europe/Paris` today/tomorrow, view-switch persistence, `#mobile-date-btn` drawer focus, cleared/invalid date recovery, stage/weather date updates, month/year/leap-year arithmetic (`T1-1E-01`, `T1-1E-06`, `T2-2D-06`, `T3-01`, `T4-02`, `T5-02`, `T5-05`).
- [x] **F8 Open-Meteo Client & Caching**: `/v1/forecast` query params (`forecast_days=16`, `elevation`, `timezone=auto`, `daily`, `hourly`), `rain_sum + showers_sum`, HTTP 500 / `{error:true}` / offline error notices + `[data-action="retry-weather"]` recovery, request-count caching (`== 1` across 4 date shifts), `weatherInFlight` dedup, corrupted `sessionStorage` recovery, stale Open-Meteo race guard, live Open-Meteo check (`T1-1E-02`, `T1-1E-05`, `T2-2E-01..04`, `T3-05`, `T4-01`, `T4-04`, `T5-01`, `T5-03`, `T5-05`).
- [x] **F9 Weather Band & Hover Sync**: `#weather-band` inside `#elevation-body` below `#elevation-container`, `data-weather-loading` readiness flag, proportional pixel alignment with SVG stage paths (including collapsed asymmetric loop switches), `°C`/`%`/`mm`/`cm` display, synchronized hover/touch weather readout + active day highlight, horizon boundaries (`today-1`, `today`, `today+13`, `today+14` partial, `today+16`/`+30`, cleared invalid date), global view clear (`T1-1E-03..04`, `T2-2D-01..05`, `T2-2E-05`, `T3-02`, `T4-03`, `T4-05`, `T5-02`, `T5-04`).
