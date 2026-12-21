#!/usr/bin/env python3
"""
Opaque-box 5-Tier E2E Test Suite for hike-planner (68 tests across Tiers 1-5).

Usage:
  python3 tests/e2e/run_e2e.py [--tier 1|2|3|4|5|6|7|all] [--filter SUBSTR]
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))

from cdp_helper import (
    DIST_DIR,
    E2E_PASSWORD,
    E2E_USER,
    ChromiumCDP,
    DualMountStaticServer,
    add_days_iso,
    build_brouter_geojson,
    build_ign_alti_json,
    build_ign_nav_json,
    build_open_meteo_payload,
    hover_elevation_client_x,
    hover_elevation_fraction,
    leave_elevation,
    set_date_input,
    today_paris_iso,
    touch_elevation_fraction,
    touch_end_elevation,
    wait_for_download,
)

ALL_LOOP_IDS = ["lure", "mourre_negre", "digne", "baronnies", "maures", "nesque"]

SAMPLE_BROUTER_PTS = [
    [43.80, 5.47, 420],
    [43.81, 5.48, 760],
    [43.82, 5.49, 1080],
]

SAMPLE_IGN_NAV_PTS = [
    [44.08, 6.24],
    [44.06, 6.25],
    [44.05, 6.26],
]

SAMPLE_IGN_ALTI = [640, 1020, 1340]


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        return None


def http_get(url: str, method: str = "GET", follow_redirects: bool = True) -> tuple[int, dict[str, str], bytes]:
    opener = (
        urllib.request.build_opener()
        if follow_redirects
        else urllib.request.build_opener(_NoRedirectHandler())
    )
    req = urllib.request.Request(url, method=method)
    try:
        with opener.open(req, timeout=5.0) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers.items()), exc.read()


def clean_log_errors(cdp: ChromiumCDP, ignored_substrings: tuple[str, ...] = ("/favicon.ico",)) -> list[dict]:
    return [
        err
        for err in cdp.log_errors
        if not any(sub in (err.get("url") or "") or sub in (err.get("text") or "") for sub in ignored_substrings)
    ]


def assert_no_js_errors(cdp: ChromiumCDP) -> None:
    assert not cdp.exceptions, f"Uncaught JS exceptions: {cdp.exceptions}"
    assert not cdp.console_errors, f"Console errors: {cdp.console_errors}"


def wait_lure_ready(cdp: ChromiumCDP) -> None:
    cdp.wait_for_js("document.querySelectorAll('#elevation-svg path').length >= 6")
    cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Montagne de Lure')")


def select_loop_via_ui(cdp: ChromiumCDP, loop_id: str) -> None:
    exists = cdp.eval_js(
        f"Boolean(document.querySelector('[data-action=\"select-view\"][data-view-id=\"{loop_id}\"]'))",
        await_promise=False,
    )
    if not exists:
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js(
            f"Boolean(document.querySelector('[data-action=\"select-view\"][data-view-id=\"{loop_id}\"]'))"
        )
    cdp.eval_js(
        f"document.querySelector('[data-action=\"select-view\"][data-view-id=\"{loop_id}\"]').click()"
    )


def build_brouter_echo(url: str) -> dict:
    """BRouter mock whose track follows the requested waypoints (each loop keeps its own geometry)."""
    import math as _m

    q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    wps = [tuple(map(float, ll.split(","))) for ll in q.get("lonlats", [""])[0].split("|") if ll]
    if len(wps) < 2:
        return build_brouter_geojson(SAMPLE_BROUTER_PTS)
    pts = []
    for (lo1, la1), (lo2, la2) in zip(wps, wps[1:]):
        for i in range(12):
            t = i / 12
            pts.append([la1 + (la2 - la1) * t, lo1 + (lo2 - lo1) * t, 500 + 350 * _m.sin(t * _m.pi)])
    pts.append([wps[-1][1], wps[-1][0], 500])
    return build_brouter_geojson(pts)


def setup_standard_mocks(
    cdp: ChromiumCDP,
    today_iso: str,
    days_override: dict[int, dict[str, float]] | None = None,
    open_meteo_urls: list[str] | None = None,
    brouter_urls: list[str] | None = None,
) -> None:
    payload = build_open_meteo_payload(today_iso, days_override=days_override)

    def handler(client: ChromiumCDP, params: dict) -> None:
        url = params["request"]["url"]
        req_id = params["requestId"]
        if "api.open-meteo.com" in url:
            if open_meteo_urls is not None:
                if "cloud_cover_1000hPa" not in url:  # track weather only (not the cloud section)
                    open_meteo_urls.append(url)
            client.fulfill_json(req_id, payload)
        elif "brouter.de" in url:
            if brouter_urls is not None:
                brouter_urls.append(url)
            client.fulfill_json(req_id, build_brouter_echo(url))
        else:
            client.continue_request(req_id)

    cdp.set_fetch_routes(
        [
            {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
            {"urlPattern": "*brouter.de*", "requestStage": "Request"},
        ],
        handler,
    )


def get_combined_readout(cdp: ChromiumCDP) -> str:
    return cdp.eval_js(
        """
        (() => {
          const e = document.getElementById('elev-readout')?.textContent || '';
          const w = document.getElementById('weather-readout')?.textContent || '';
          return (e + ' ' + w).trim();
        })()
        """,
        await_promise=False,
    ) or ""


def verify_gpx_file(gpx_path: Path, min_wpt: int = 4, expected_trkseg: int = 3) -> ET.Element:
    raw = gpx_path.read_text(encoding="utf-8")
    root = ET.fromstring(raw)
    assert root.tag.endswith("gpx"), f"Unexpected GPX root tag: {root.tag}"
    assert root.attrib.get("version") == "1.1", f"Expected GPX 1.1, got {root.attrib.get('version')}"
    ns = "{http://www.topografix.com/GPX/1/1}"
    wpts = root.findall(f"{ns}wpt") or root.findall("wpt")
    trksegs = root.findall(f".//{ns}trkseg") or root.findall(".//trkseg")
    eles = root.findall(f".//{ns}trkpt/{ns}ele") or root.findall(".//trkpt/ele")
    assert len(wpts) >= min_wpt, f"Expected >= {min_wpt} <wpt>, got {len(wpts)}"
    assert len(trksegs) == expected_trkseg, f"Expected {expected_trkseg} <trkseg>, got {len(trksegs)}"
    assert len(eles) >= expected_trkseg * 2, f"Expected <ele> elements in <trkpt>, got {len(eles)}"
    return root


# =========================================================================
# TIER 1 — FEATURE COVERAGE (26 TESTS: AREAS 1A - 1E)
# =========================================================================

def t1_1a_01_dist_relative_paths(srv: DualMountStaticServer) -> None:
    index_file = DIST_DIR / "index.html"
    assert index_file.exists(), f"Missing {index_file}"
    html = index_file.read_text(encoding="utf-8")
    assert "./js/app.js" in html, "Expected relative ./js/app.js in dist/index.html"
    assert 'src="/' not in html and "src='/" not in html, "Found root-relative src='/ in dist/index.html"
    assert 'href="/' not in html and "href='/" not in html, "Found root-relative href='/ in dist/index.html"
    js_files = list((DIST_DIR / "js").glob("*.js"))
    assert len(js_files) >= 3, f"Expected >=3 JS files in dist/js, got {js_files}"


def t1_1a_02_dual_mount_http_parity(srv: DualMountStaticServer) -> None:
    st_root, hdr_root, body_root = http_get(srv.base_url_root)
    st_redir, hdr_redir, _ = http_get(f"http://127.0.0.1:{srv.port}/hike-planner", follow_redirects=False)
    st_sub, hdr_sub, body_sub = http_get(srv.base_url_subpath)
    st_js, hdr_js, _ = http_get(f"{srv.base_url_subpath}js/app.js")

    assert st_root == 200, f"GET / returned {st_root}"
    assert st_redir == 301, f"GET /hike-planner returned {st_redir}"
    assert hdr_redir.get("Location") == "/hike-planner/", f"Unexpected Location: {hdr_redir}"
    assert st_sub == 200 and body_sub == body_root, "Subpath index.html differs from root index.html"
    assert "text/html" in hdr_root.get("Content-Type", "")
    assert st_js == 200, f"GET /hike-planner/js/app.js returned {st_js}"
    assert "javascript" in hdr_js.get("Content-Type", ""), f"Bad JS MIME: {hdr_js}"


def t1_1a_03_subpath_js_module_resolution(srv: DualMountStaticServer) -> None:
    srv.clear_log()
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        assert_no_js_errors(cdp)
        log = srv.get_log()
        sub_js = [p for m, p, s in log if p.startswith("/hike-planner/js/") and s == 200]
        bad_root_js = [p for m, p, s in log if p.startswith("/js/")]
        assert len(sub_js) >= 3, f"Expected >=3 /hike-planner/js/*.js requests, got {sub_js}"
        assert not bad_root_js, f"Unexpected root-relative /js/ requests: {bad_root_js}"


def t1_1a_04_brand_and_landmarks(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        info = cdp.eval_js(
            """
            (() => ({
              title: document.title,
              h1: document.querySelector('#sidebar h1')?.textContent?.trim(),
              hasMap: Boolean(document.getElementById('map')),
              hasElev: Boolean(document.getElementById('elevation-panel')),
              hasAllBtn: Boolean(document.getElementById('btn-view-all')),
              hasBadge: Boolean(document.getElementById('active-layer-badge')),
              ignBtnText: document.getElementById('open-ign-modal-btn')?.textContent?.trim()
            }))()
            """
        )
        assert info["title"] and info["h1"], f"Missing title/h1: {info}"
        assert all([info["hasMap"], info["hasElev"], info["hasAllBtn"], info["hasBadge"]]), f"Missing landmarks: {info}"
        assert "IGN" in (info["ignBtnText"] or ""), f"Unexpected IGN button: {info}"


def t1_1a_05_cdn_and_tailwind_boot(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_paris_iso())
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        assert_no_js_errors(cdp)
        res = cdp.eval_js(
            """
            (() => ({
              hasLeaflet: typeof window.L !== 'undefined' && typeof window.L.map === 'function',
              sidebarWidth: document.getElementById('sidebar').getBoundingClientRect().width,
              mapHeight: document.getElementById('map').getBoundingClientRect().height
            }))()
            """
        )
        assert res["hasLeaflet"], "Leaflet window.L not loaded"
        assert res["sidebarWidth"] >= 370, f"Tailwind sidebar width too small: {res['sidebarWidth']}"
        assert res["mapHeight"] > 300, f"Map container collapsed: {res['mapHeight']}"


def t1_1b_01_default_startup_loop_lure(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        state = cdp.eval_js(
            """
            (() => ({
              sidebar: document.getElementById('sidebar-content').textContent,
              allBtnCls: document.getElementById('btn-view-all').className,
              gpxHidden: document.getElementById('download-gpx-btn').classList.contains('hidden'),
              gpxLabel: document.getElementById('download-gpx-label').textContent
            }))()
            """
        )
        assert "Montagne de Lure" in state["sidebar"]
        assert "bg-emerald-600" not in state["allBtnCls"]
        assert not state["gpxHidden"] and "Lure" in state["gpxLabel"], f"Unexpected GPX btn: {state}"


def t1_1b_02_global_view(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        state = cdp.eval_js(
            """
            (() => ({
              allBtnCls: document.getElementById('btn-view-all').className,
              cards: document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length,
              markers: document.querySelectorAll('.leaflet-marker-pane .custom-div-icon').length,
              elevEmptyHidden: document.getElementById('elevation-empty').classList.contains('hidden'),
              gpxHidden: document.getElementById('download-gpx-btn').classList.contains('hidden')
            }))()
            """
        )
        assert "bg-emerald-600" in state["allBtnCls"]
        assert state["cards"] == 6, f"Expected 6 loop cards, got {state['cards']}"
        assert state["markers"] >= 7, f"Expected >=7 markers (Pertuis + 6 loops), got {state['markers']}"
        assert not state["elevEmptyHidden"]
        assert state["gpxHidden"]


def t1_1b_03_switch_all_six_loops(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_paris_iso())
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        for loop_id in ALL_LOOP_IDS:
            cdp.eval_js("document.getElementById('btn-view-all').click()")
            cdp.wait_for_js(
                f"Boolean(document.querySelector('[data-action=\"select-view\"][data-view-id=\"{loop_id}\"]'))"
            )
            select_loop_via_ui(cdp, loop_id)
            cdp.wait_for_js(
                "document.querySelectorAll('#sidebar-content [data-action=\"zoom-stage\"]').length === 3 "
                "&& document.querySelectorAll('#elevation-svg path').length >= 6"
            )
            info = cdp.eval_js(
                """
                (() => ({
                  title: document.querySelector('#sidebar-content h2')?.textContent?.trim(),
                  stages: document.querySelectorAll('#sidebar-content [data-action="zoom-stage"]').length,
                  bivouacs: document.querySelectorAll('#sidebar-content [data-action="focus-bivouac"]').length,
                  hasTips: document.getElementById('sidebar-content').textContent.includes('Infos hiver'),
                  hasStats: document.getElementById('sidebar-content').textContent.includes('Distance réelle'),
                  svgPaths: document.querySelectorAll('#elevation-svg path').length
                }))()
                """
            )
            assert info["title"] and info["stages"] == 3 and info["bivouacs"] == 2, f"Bad loop {loop_id}: {info}"
            assert info["hasTips"] and info["hasStats"] and info["svgPaths"] >= 6, f"Incomplete UI {loop_id}: {info}"
        assert_no_js_errors(cdp)


def t1_1b_04_stage_zoom_and_recenter(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.pump_events(0.9)
        before_d = cdp.eval_js(
            "Array.from(document.querySelectorAll('.leaflet-overlay-pane svg path')).map(p => p.getAttribute('d')).join('|')"
        )
        cdp.eval_js("document.querySelector('[data-action=\"zoom-stage\"][data-day=\"2\"]').click()")
        cdp.pump_events(1.0)
        after_stage = cdp.eval_js(
            "Array.from(document.querySelectorAll('.leaflet-overlay-pane svg path')).map(p => p.getAttribute('d')).join('|')"
        )
        cdp.eval_js("document.getElementById('recenter-map-btn').click()")
        cdp.pump_events(1.0)
        after_recenter = cdp.eval_js(
            "Array.from(document.querySelectorAll('.leaflet-overlay-pane svg path')).map(p => p.getAttribute('d')).join('|')"
        )
        assert before_d and before_d != after_stage, "Stage zoom did not update map SVG projection"
        assert after_recenter != after_stage, "Recenter did not restore loop projection from stage zoom"
        assert_no_js_errors(cdp)


def t1_1b_05_mobile_drawer_open_close(srv: DualMountStaticServer) -> None:
    with ChromiumCDP(viewport_width=390, viewport_height=844, mobile=True) as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        assert cdp.eval_js("document.getElementById('sidebar').classList.contains('-translate-x-full')")
        cdp.eval_js("document.getElementById('mobile-menu-btn').click()")
        cdp.pump_events(0.2)
        assert not cdp.eval_js("document.getElementById('sidebar').classList.contains('-translate-x-full')")
        assert not cdp.eval_js("document.getElementById('mobile-overlay').classList.contains('hidden')")
        cdp.eval_js("document.getElementById('close-sidebar-btn').click()")
        cdp.pump_events(0.2)
        assert cdp.eval_js("document.getElementById('sidebar').classList.contains('-translate-x-full')")
        assert cdp.eval_js("document.getElementById('mobile-overlay').classList.contains('hidden')")
        cdp.eval_js("document.getElementById('mobile-menu-btn').click()")
        cdp.pump_events(0.2)
        cdp.eval_js("document.getElementById('mobile-overlay').click()")
        cdp.pump_events(0.2)
        assert cdp.eval_js("document.getElementById('sidebar').classList.contains('-translate-x-full')")


def t1_1c_01_lure_static_geoportail(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        external_routing: list[str] = []

        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            external_routing.append(url)
            client.continue_request(params["requestId"])

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*data.geopf.fr/navigation*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        text = cdp.eval_js("document.getElementById('sidebar-content').textContent")
        assert "Trace Géoportail" in text, f"Expected Trace Géoportail badge, got {text[:200]}"
        assert external_routing == [], f"Lure should not hit BRouter/IGN Nav: {external_routing}"


def t1_1c_02_non_lure_brouter_primary(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        brouter_hits: list[str] = []

        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "brouter.de" in url:
                brouter_hits.append(url)
                client.fulfill_json_delayed(req_id, build_brouter_geojson(SAMPLE_BROUTER_PTS), delay_s=0.25)
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes([{"urlPattern": "*brouter.de*", "requestStage": "Request"}], handler)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("!document.getElementById('routing-loader').classList.contains('hidden')")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Sentiers réels BRouter')")
        loader_hidden = cdp.eval_js("document.getElementById('routing-loader').classList.contains('hidden')")
        polylines = cdp.eval_js("document.querySelectorAll('.leaflet-overlay-pane svg path').length")
        assert loader_hidden, "Routing loader stayed visible after completion"
        assert len(brouter_hits) == 3, f"Expected 3 BRouter stage requests, got {len(brouter_hits)}"
        assert polylines >= 6, f"Expected rendered route polylines, got {polylines}"


def t1_1c_03_brouter_fail_ign_fallback(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "brouter.de" in url:
                client.fulfill_text(req_id, "Service Unavailable", status=503)
            elif "data.geopf.fr/navigation" in url:
                client.fulfill_json(req_id, build_ign_nav_json(SAMPLE_IGN_NAV_PTS))
            elif "data.geopf.fr/altimetrie" in url:
                client.fulfill_json(req_id, build_ign_alti_json(SAMPLE_IGN_ALTI))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*data.geopf.fr/navigation*", "requestStage": "Request"},
                {"urlPattern": "*data.geopf.fr/altimetrie*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('IGN BD TOPO Piéton')")
        sidebar = cdp.eval_js("document.getElementById('sidebar-content').textContent")
        assert "1340" in sidebar or "640" in sidebar, f"IGN Alti elevations missing in sidebar: {sidebar}"
        assert_no_js_errors(cdp)


def t1_1c_04_route_caching_session_storage(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        brouter_hits: list[str] = []
        setup_standard_mocks(cdp, today_paris_iso(), brouter_urls=brouter_hits)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        first_hits = len(brouter_hits)
        assert first_hits == 3, f"Expected 3 BRouter calls on first visit, got {first_hits}"
        cached = cdp.eval_js("Boolean(sessionStorage.getItem('rando_ign_v3_mourre_negre'))")
        assert cached, "sessionStorage rando_ign_v3_mourre_negre not populated"
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        assert len(brouter_hits) == first_hits, f"Unexpected BRouter calls on revisit: {len(brouter_hits)}"


def t1_1c_05_layer_switcher_and_ign_key_modal(srv: DualMountStaticServer) -> None:
    tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "data.geopf.fr/private/wmts" in url:
                client._send_async(
                    "Fetch.fulfillRequest",
                    {
                        "requestId": req_id,
                        "responseCode": 200,
                        "responseHeaders": [{"name": "Content-Type", "value": "image/png"}],
                        "body": tiny_png_b64,
                    },
                )
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes([{"urlPattern": "*data.geopf.fr/private/wmts*", "requestStage": "Request"}], handler)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js(
            """
            (() => {
              const labels = Array.from(document.querySelectorAll('.leaflet-control-layers-base label'));
              const target = labels.find(l => l.textContent.includes('OpenTopoMap'));
              if (!target) throw new Error('OpenTopoMap radio not found');
              target.querySelector('input').click();
            })()
            """
        )
        cdp.pump_events(0.2)
        layer_text = cdp.eval_js("document.getElementById('layer-name-text').textContent")
        assert "OpenTopoMap" in layer_text, f"Layer badge did not update: {layer_text}"

        cdp.eval_js("document.getElementById('open-ign-modal-btn').click()")
        cdp.wait_for_js("!document.getElementById('ign-key-modal').classList.contains('hidden')")
        cdp.eval_js(
            """
            (() => {
              const inp = document.getElementById('ign-apikey-input');
              inp.value = 'test_key_123';
              document.getElementById('ign-modal-apply-btn').click();
            })()
            """
        )
        cdp.wait_for_js("document.getElementById('ign-key-modal').classList.contains('hidden')")
        toast_msg = cdp.eval_js("document.getElementById('toast-msg').textContent")
        assert "Clé IGN appliquée" in toast_msg, f"Unexpected toast: {toast_msg}"
        cdp.pump_events(0.3)
        tile_urls = [r["url"] for r in cdp.requests if "apikey=test_key_123" in r["url"]]
        assert tile_urls, f"No tile request used custom apikey=test_key_123: {[r['url'] for r in cdp.requests[-10:]]}"


def t1_1d_01_bivouac_focus_popup_and_circles(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.querySelector('[data-action=\"focus-bivouac\"][data-bivouac=\"1\"]').click()")
        cdp.wait_for_js("document.querySelector('.leaflet-popup-content') !== null")
        popup_text = cdp.eval_js("document.querySelector('.leaflet-popup-content').textContent")
        circles = cdp.eval_js(
            "document.querySelectorAll('.leaflet-overlay-pane svg path[stroke-dasharray=\"5, 5\"]').length"
        )
        assert "Bivouac Nuit 1" in popup_text
        assert "Copier les coordonnées GPS" in popup_text
        assert circles >= 2, f"Expected >=2 dashed 380m circles, got {circles}"


def t1_1d_02_copy_gps_toast(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.querySelector('#sidebar-content [data-action=\"copy-gps\"]').click()")
        cdp.pump_events(0.1)
        toast_visible = cdp.eval_js("document.getElementById('toast').classList.contains('opacity-100')")
        toast_msg = cdp.eval_js("document.getElementById('toast-msg').textContent")
        assert toast_visible, "Toast not visible after copy GPS"
        assert "Bivouac 1" in toast_msg and re.search(r"44\.\d+,\s*5\.\d+", toast_msg), f"Bad toast msg: {toast_msg}"


def t1_1d_03_gpx_export_xml(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        gpx_path = wait_for_download(cdp.download_dir, "boucle_lure_sentiers_reels.gpx")
        verify_gpx_file(gpx_path, min_wpt=4, expected_trkseg=3)
        toast_visible = cdp.eval_js("document.getElementById('toast').classList.contains('opacity-100')")
        assert toast_visible, "Expected GPX download toast"


def t1_1d_04_svg_profile_geometry(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        svg_info = cdp.eval_js(
            """
            (() => {
              const svg = document.getElementById('elevation-svg');
              const paths = Array.from(svg.querySelectorAll('path'));
              const texts = Array.from(svg.querySelectorAll('text')).map(t => t.textContent);
              return {
                areaPaths: paths.filter(p => p.getAttribute('fill') !== 'none').length,
                strokeColors: paths.filter(p => p.getAttribute('fill') === 'none').map(p => p.getAttribute('stroke')),
                texts,
                hasHoverLine: Boolean(document.getElementById('hover-line')),
                hasHoverDot: Boolean(document.getElementById('hover-dot'))
              };
            })()
            """
        )
        assert svg_info["areaPaths"] == 3, f"Expected 3 area paths: {svg_info}"
        assert svg_info["strokeColors"] == ["#2563eb", "#ea580c", "#16a34a"], f"Unexpected strokes: {svg_info}"
        joined = " | ".join(svg_info["texts"])
        assert "Biv. 1" in joined and "Biv. 2" in joined and "m" in joined, f"Missing markers: {joined}"
        assert svg_info["hasHoverLine"] and svg_info["hasHoverDot"]


def t1_1d_05_svg_hover_and_collapse_toggle(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        hover_elevation_fraction(cdp, 0.5)
        hover_state = cdp.eval_js(
            """
            (() => ({
              lineOp: Number(document.getElementById('hover-line').getAttribute('opacity')),
              dotOp: Number(document.getElementById('hover-dot').getAttribute('opacity')),
              readout: document.getElementById('elev-readout').textContent
            }))()
            """
        )
        assert hover_state["lineOp"] > 0 and hover_state["dotOp"] > 0, f"Hover markers invisible: {hover_state}"
        assert "J2" in hover_state["readout"] and "km" in hover_state["readout"] and "%" in hover_state["readout"]

        leave_elevation(cdp)
        leave_state = cdp.eval_js(
            """
            (() => ({
              lineOp: Number(document.getElementById('hover-line').getAttribute('opacity')),
              dotOp: Number(document.getElementById('hover-dot').getAttribute('opacity'))
            }))()
            """
        )
        assert leave_state["lineOp"] == 0 and leave_state["dotOp"] == 0

        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.pump_events(0.15)
        assert cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")
        assert cdp.eval_js("document.getElementById('toggle-elev-icon').classList.contains('rotate-180')")
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.pump_events(0.15)
        assert not cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")
        assert not cdp.eval_js("document.getElementById('toggle-elev-icon').classList.contains('rotate-180')")


def t1_1e_01_persistent_start_date_default(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    tomorrow_iso = add_days_iso(today_iso, 1)
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        info = cdp.eval_js(
            """
            (() => {
              const inp = document.getElementById('start-date-input');
              const sc = document.getElementById('sidebar-content');
              return {
                exists: Boolean(inp),
                type: inp?.type,
                value: inp?.value,
                outsideSidebarContent: Boolean(inp && sc && !sc.contains(inp)),
                visible: Boolean(inp && inp.getBoundingClientRect().width > 0 && inp.getBoundingClientRect().height > 0)
              };
            })()
            """
        )
        assert info["exists"] and info["type"] == "date" and info["visible"], f"Invalid #start-date-input: {info}"
        assert info["outsideSidebarContent"], "#start-date-input must be outside #sidebar-content"
        assert info["value"] in (today_iso, tomorrow_iso), f"Unexpected default date: {info['value']}"

        chosen = add_days_iso(today_iso, 3)
        set_date_input(cdp, "#start-date-input", chosen)
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        assert cdp.eval_js("document.getElementById('start-date-input').value") == chosen
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Digne')")
        assert cdp.eval_js("document.getElementById('start-date-input').value") == chosen


def t1_1e_02_open_meteo_query_contract(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 1))
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        digne_urls = [u for u in om_urls if "api.open-meteo.com/v1/forecast" in u]
        assert digne_urls, f"No Open-Meteo /v1/forecast call observed: {om_urls}"
        last_url = digne_urls[-1]
        for required_param in ("forecast_days=16", "elevation=", "timezone=auto", "hourly="):
            assert required_param in last_url, f"Missing {required_param} in Open-Meteo URL: {last_url}"
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(last_url).query)
        hourly = q["hourly"][0].split(",")
        for var in ("temperature_2m", "precipitation", "showers", "snowfall", "cloud_cover", "weather_code",
                    "wind_speed_10m", "wind_direction_10m", "wind_gusts_10m", "freezing_level_height"):
            assert var in hourly, f"Meteogram variable {var} missing: {hourly}"
        assert len(hourly) <= 10 and "daily" not in q, f"Fair-use weight: {q}"
        lats = [float(x) for x in q["latitude"][0].split(",")]
        assert len(lats) == len(q["elevation"][0].split(",")) and all(44.0 <= la <= 44.15 for la in lats), (
            f"Track samples of the digne loop expected: {lats}"
        )
        # separate, light request for the vertical cloud section: 14 pressure levels, trip dates only
        cdp.wait_for_js("performance.getEntriesByType('resource').some(e => e.name.includes('cloud_cover_1000hPa'))")
        cloud_url = cdp.eval_js("performance.getEntriesByType('resource').map(e => e.name).filter(n => n.includes('cloud_cover_1000hPa')).pop()")
        cq = urllib.parse.parse_qs(urllib.parse.urlsplit(cloud_url).query)
        assert len(cq["hourly"][0].split(",")) == 14 and "forecast_days" not in cq, cq
        assert cq["start_date"] == [add_days_iso(today_iso, 1)] and cq["end_date"] == [add_days_iso(today_iso, 3)], cq
        assert 2 <= len(cq["latitude"][0].split(",")) <= 6, f"key positions only: {cq['latitude']}"


def t1_1e_03_weather_band_metrics_and_alignment(srv: DualMountStaticServer) -> None:
    """Hourly chart: per-day rain/snow bars match the forecast and day separators align with the profile."""
    today_iso = today_paris_iso()
    overrides = {
        0: {"temperature_2m_min": -3.0, "temperature_2m_max": 5.0, "cloud_cover_mean": 30, "rain_sum": 0.0, "showers_sum": 0.0, "snowfall_sum": 0.0},
        1: {"temperature_2m_min": 1.0, "temperature_2m_max": 9.0, "cloud_cover_mean": 75, "rain_sum": 4.2, "showers_sum": 1.8, "snowfall_sum": 0.0},
        2: {"temperature_2m_min": -6.0, "temperature_2m_max": 2.0, "cloud_cover_mean": 90, "rain_sum": 0.5, "showers_sum": 0.0, "snowfall_sum": 3.4},
    }
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso, days_override=overrides)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", today_iso)
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok'")
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok' && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1")
        layout = cdp.eval_js(
            """
            (() => {
              const body = document.getElementById('elevation-body');
              const elev = document.getElementById('elevation-container');
              const band = document.getElementById('weather-band');
              // precipitation bars per calendar date (absolute hour 0-23 = J1 date, 24-47 = J2, 48-71 = J3)
              // the bar of hour h carries the amount stamped h+1 (Open-Meteo end-of-hour convention)
              const byDate = cls => [0, 1, 2].map(k => [...document.querySelectorAll(`#weather-timeline-svg .${cls}`)]
                .filter(e => Math.floor((+e.dataset.abs + 1) / 24) === k).length);
              const rain = byDate('mg-rain');
              const snow = byDate('mg-snow');
              const bars = [0, 1, 2].map(k => ({ day: k + 1, rain: rain[k], snow: snow[k] }));
              const walkLeft = [1, 2, 3].map(d => Math.min(...[...document.querySelectorAll(`#weather-timeline-svg .mg-walk[data-day="${d}"]`)].map(e => e.getBoundingClientRect().left)));
              const svgBox = document.getElementById('weather-timeline-svg').getBoundingClientRect();
              const seps = [svgBox.width, elev.getBoundingClientRect().width, ...walkLeft];
              const svgStrokes = Array.from(document.querySelectorAll('#elevation-svg path'))
                .filter(p => p.getAttribute('fill') === 'none')
                .map(p => p.getBoundingClientRect().left);
              return {
                bandInBody: body.contains(band),
                belowElev: band.getBoundingClientRect().top >= elev.getBoundingClientRect().bottom - 2,
                noDayCards: document.querySelectorAll('.weather-day-card').length === 0,
                bars, seps, svgStrokes
              };
            })()
            """
        )
        assert layout["bandInBody"] and layout["belowElev"], f"#weather-band layout wrong: {layout}"
        assert layout["noDayCards"], "Daily weather cards must be gone (hourly weather only)"
        b1, b2, b3 = layout["bars"]
        assert b1["rain"] == 0 and b1["snow"] == 0, f"J1 is dry: {layout['bars']}"
        assert b2["rain"] >= 3 and b2["snow"] == 0, f"J2 has rain (6.0 mm/day), no snow: {layout['bars']}"
        assert b3["snow"] >= 3, f"J3 has snow (3.4 cm/day): {layout['bars']}"
        assert len(layout["svgStrokes"]) == 3
        svg_w, elev_w, w1, w2, w3 = layout["seps"]
        assert abs(svg_w - elev_w) <= 8.0, f"Meteogram should span the panel like the profile: {svg_w} vs {elev_w}"
        assert w1 < w2 < w3, f"Walking windows J1 < J2 < J3 on the time axis: {(w1, w2, w3)}"


def t1_1e_04_hover_weather_readout_sync(srv: DualMountStaticServer) -> None:
    """Hovering the profile shows the exact hourly weather at that point (time, altitude, precip type)."""
    today_iso = today_paris_iso()
    overrides = {
        0: {"temperature_2m_min": 2.0, "temperature_2m_max": 11.0, "cloud_cover_mean": 15, "rain_sum": 0.0, "showers_sum": 0.0, "snowfall_sum": 0.0},
        1: {"temperature_2m_min": -1.0, "temperature_2m_max": 6.0, "cloud_cover_mean": 82, "rain_sum": 5.5, "showers_sum": 0.0, "snowfall_sum": 0.0},
        2: {"temperature_2m_min": -4.0, "temperature_2m_max": 3.0, "cloud_cover_mean": 95, "rain_sum": 0.0, "showers_sum": 0.0, "snowfall_sum": 4.5},
    }
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso, days_override=overrides)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", today_iso)
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok'")
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok' && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1")
        assert cdp.eval_js("document.getElementById('mg-hover-line').getAttribute('opacity')") == "0"
        for frac, day_tag, expected_snippet in [
            (0.12, "J1", "sec"),
            (0.50, "J2", "pluie 0,2 mm/h"),
            (0.88, "J3", "neige 0,2 cm/h"),
        ]:
            hover_elevation_fraction(cdp, frac)
            ro = get_combined_readout(cdp)
            assert day_tag in ro and "km" in ro and "%" in ro, f"Bad readout at {frac}: {ro}"
            assert re.search(r"\d\d:\d\d · [\d\s ]+ m · -?\d+,\d °C", ro) and "vent" in ro, f"Exact weather missing at {frac}: {ro}"
            assert expected_snippet in ro, f"Expected {expected_snippet!r} in readout at {frac}: {ro}"
            assert cdp.eval_js("document.getElementById('mg-hover-line').getAttribute('opacity')") != "0", (
                "Hour-by-hour chart cursor must follow the profile hover"
            )
        leave_elevation(cdp)
        assert cdp.eval_js("document.getElementById('mg-hover-line').getAttribute('opacity')") == "0"


def t1_1e_05_live_open_meteo_smoke(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        # NO Fetch mock on open-meteo.com — genuine live API call!
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3 "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')",
            timeout=15.0,
        )
        om_responses = [r for r in cdp.responses if "api.open-meteo.com/v1/forecast" in r["url"]]
        assert om_responses, "No live Open-Meteo response recorded"
        assert om_responses[-1]["status"] == 200, f"Open-Meteo returned {om_responses[-1]}"
        cdp.wait_for_js("document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1")
        chart = cdp.eval_js(
            "({ temps: document.querySelectorAll('#weather-timeline-svg .mg-temp').length,"
            " winds: document.querySelectorAll('#weather-timeline-svg .mg-barb').length })"
        )
        assert chart["temps"] >= 1 and chart["winds"] >= 5, f"Live hourly chart incomplete: {chart}"
        status_txt = cdp.eval_js("document.getElementById('weather-status')?.textContent || ''")
        assert "erreur" not in status_txt.lower() and "impossible" not in status_txt.lower(), f"Unexpected status: {status_txt}"
        assert_no_js_errors(cdp)


def t1_1e_06_date_updates_stage_cards_and_weather(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        d1 = add_days_iso(today_iso, 2)
        d2 = add_days_iso(today_iso, 3)
        d3 = add_days_iso(today_iso, 4)
        set_date_input(cdp, "#start-date-input", d1)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        combined = cdp.eval_js(
            "document.getElementById('sidebar-content').textContent + ' ' + document.getElementById('weather-band').textContent"
        )
        for iso in (d1, d2, d3):
            dd_mm = f"{iso[8:10]}/{iso[5:7]}"
            assert dd_mm in combined or iso in combined, f"Expected date {dd_mm} in UI after date change: {combined[:400]}"


# =========================================================================
# TIER 2 — BOUNDARY, ERROR & CORNER CASES (26 TESTS: AREAS 2A - 2E)
# =========================================================================

def t2_2a_01_missing_trailing_slash_301(srv: DualMountStaticServer) -> None:
    status, headers, _ = http_get(f"http://127.0.0.1:{srv.port}/hike-planner", follow_redirects=False)
    assert status == 301, f"Expected 301, got {status}"
    assert headers.get("Location") == "/hike-planner/", f"Unexpected Location: {headers}"


def t2_2a_02_missing_file_404(srv: DualMountStaticServer) -> None:
    status, _, _ = http_get(f"{srv.base_url_subpath}does-not-exist.js")
    assert status == 404, f"Expected 404, got {status}"


def t2_2a_03_path_traversal_rejected(srv: DualMountStaticServer) -> None:
    import http.client

    for bad_path in ("/hike-planner/../../etc/passwd", "/../package.json"):
        conn = http.client.HTTPConnection("127.0.0.1", srv.port, timeout=5.0)
        conn.request("GET", bad_path)
        resp = conn.getresponse()
        body = resp.read()
        conn.close()
        assert resp.status in (403, 404), f"Traversal {bad_path} returned {resp.status}"
        assert b"root:" not in body and b'"name"' not in body, f"Leaked content for {bad_path}"


def t2_2a_04_head_method_support(srv: DualMountStaticServer) -> None:
    for url in (srv.base_url_root, srv.base_url_subpath):
        st, hdrs, body = http_get(url, method="HEAD")
        assert st == 200, f"HEAD {url} returned {st}"
        assert "text/html" in hdrs.get("Content-Type", "")
        assert body == b"", f"HEAD returned non-empty body ({len(body)} bytes)"


def t2_2a_05_zero_root_relative_refs(srv: DualMountStaticServer) -> None:
    files = [DIST_DIR / "index.html", *(DIST_DIR / "js").glob("*.js")]
    for f in files:
        content = f.read_text(encoding="utf-8")
        for pat in ('src="/', "src='/", 'href="/', "href='/", "import '/", 'import "/', "fetch('/", 'fetch("/'):
            assert pat not in content, f"Root-relative pattern {pat!r} found in {f}"


def t2_2b_01_rapid_loop_switch_race_guard(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "brouter.de" in url:
                client.fulfill_json_delayed(req_id, build_brouter_geojson(SAMPLE_BROUTER_PTS), delay_s=0.9)
            elif "api.open-meteo.com" in url:
                client.fulfill_json(req_id, build_open_meteo_payload(today_paris_iso()))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "digne")
        cdp.pump_events(0.1)
        cdp.eval_js("selectView('lure')")
        cdp.pump_events(1.2)
        sidebar = cdp.eval_js("document.getElementById('sidebar-content').textContent")
        assert "Montagne de Lure" in sidebar and "Trace Géoportail" in sidebar, f"Race overwritten: {sidebar[:200]}"
        assert_no_js_errors(cdp)


def t2_2b_02_full_offline_routing_fallback(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "brouter.de" in url or "data.geopf.fr/navigation" in url:
                client.fail_request(req_id, "InternetDisconnected")
            elif "api.open-meteo.com" in url:
                client.fulfill_json(req_id, build_open_meteo_payload(today_paris_iso()))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*data.geopf.fr/navigation*", "requestStage": "Request"},
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "baronnies")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Hors-ligne (Waypoints)')")
        assert cdp.eval_js("document.getElementById('sidebar-content').textContent.includes('700 m')")
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        gpx_path = wait_for_download(cdp.download_dir, "boucle_baronnies_sentiers_reels.gpx")
        verify_gpx_file(gpx_path)
        assert_no_js_errors(cdp)


def t2_2b_03_ign_alti_failure_fallback(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "brouter.de" in url:
                client.fulfill_text(req_id, "error", status=503)
            elif "data.geopf.fr/navigation" in url:
                client.fulfill_json(req_id, build_ign_nav_json(SAMPLE_IGN_NAV_PTS))
            elif "data.geopf.fr/altimetrie" in url:
                client.fulfill_text(req_id, "error", status=500)
            elif "api.open-meteo.com" in url:
                client.fulfill_json(req_id, build_open_meteo_payload(today_paris_iso()))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*data.geopf.fr/navigation*", "requestStage": "Request"},
                {"urlPattern": "*data.geopf.fr/altimetrie*", "requestStage": "Request"},
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "nesque")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('IGN BD TOPO Piéton')")
        assert cdp.eval_js("document.getElementById('sidebar-content').textContent.includes('500 m')")
        assert_no_js_errors(cdp)


def t2_2b_04_scan25_three_error_auto_fallback(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "data.geopf.fr/private/wmts" in url:
                client.fulfill_text(req_id, "Forbidden", status=403)
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes([{"urlPattern": "*data.geopf.fr/private/wmts*", "requestStage": "Request"}], handler)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("document.getElementById('layer-name-text').textContent.includes('secours auto')", timeout=12.0)
        dot_cls = cdp.eval_js("document.getElementById('layer-dot').className")
        toast_msg = cdp.eval_js("document.getElementById('toast-msg').textContent")
        assert "bg-amber-500" in dot_cls, f"Expected amber dot: {dot_cls}"
        assert "Plan IGN v2" in toast_msg
        assert_no_js_errors(cdp)


def t2_2b_05_ign_key_modal_empty_and_cancel_guard(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.getElementById('open-ign-modal-btn').click()")
        cdp.wait_for_js("!document.getElementById('ign-key-modal').classList.contains('hidden')")
        for val in ("", "   "):
            cdp.eval_js(
                f"""
                (() => {{
                  document.getElementById('ign-apikey-input').value = {val!r};
                  document.getElementById('ign-modal-apply-btn').click();
                }})()
                """
            )
            cdp.pump_events(0.1)
            assert not cdp.eval_js("document.getElementById('ign-key-modal').classList.contains('hidden')"), (
                f"Modal closed on empty value {val!r}"
            )
            assert not cdp.eval_js("document.getElementById('toast').classList.contains('opacity-100')")
        cdp.eval_js("document.getElementById('ign-modal-cancel-btn').click()")
        cdp.pump_events(0.1)
        assert cdp.eval_js("document.getElementById('ign-key-modal').classList.contains('hidden')")


def t2_2c_01_gpx_xml_all_loops_escaping(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_paris_iso())
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        for loop_id in ALL_LOOP_IDS:
            if loop_id != "lure":
                select_loop_via_ui(cdp, loop_id)
                cdp.wait_for_js(
                    "document.querySelectorAll('#sidebar-content [data-action=\"zoom-stage\"]').length === 3 "
                    "&& !document.getElementById('download-gpx-btn').classList.contains('hidden')"
                )
            cdp.eval_js("document.getElementById('download-gpx-btn').click()")
            gpx_path = wait_for_download(cdp.download_dir, f"boucle_{loop_id}_sentiers_reels.gpx")
            verify_gpx_file(gpx_path)


def t2_2c_02_hover_clamped_left_and_right(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        rect = cdp.eval_js(
            "(() => { const r = document.getElementById('elevation-container').getBoundingClientRect(); return { left: r.left, right: r.right }; })()"
        )
        hover_elevation_client_x(cdp, rect["left"] + 5.0)
        left_ro = get_combined_readout(cdp)
        assert "J1" in left_ro and "0.0 km" in left_ro and "NaN" not in left_ro, f"Left clamp failed: {left_ro}"

        hover_elevation_client_x(cdp, rect["right"] - 5.0)
        right_ro = get_combined_readout(cdp)
        line_x = cdp.eval_js("document.getElementById('hover-line').getAttribute('x1')")
        assert "J3" in right_ro and "NaN" not in right_ro and "NaN" not in str(line_x), f"Right clamp failed: {right_ro}"


def t2_2c_03_touch_move_end_and_empty_touches(srv: DualMountStaticServer) -> None:
    with ChromiumCDP(viewport_width=390, viewport_height=844, mobile=True) as cdp:
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        touch_elevation_fraction(cdp, 0.25, end_touch=False)
        ro_touch = get_combined_readout(cdp)
        assert "km" in ro_touch and "%" in ro_touch, f"Touchmove failed: {ro_touch}"
        touch_end_elevation(cdp)
        ro_end = get_combined_readout(cdp)
        assert "–" in ro_end and "km" in ro_end, f"Touchend did not restore summary: {ro_end}"
        cdp.eval_js(
            "document.getElementById('elevation-container').dispatchEvent(new TouchEvent('touchmove', { touches: [], bubbles: true }))"
        )
        cdp.pump_events(0.1)
        assert_no_js_errors(cdp)


def t2_2c_04_collapse_before_loop_switch_then_expand(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_paris_iso())
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.pump_events(0.15)
        assert cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Digne')")
        assert cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.wait_for_js("document.querySelectorAll('#elevation-svg path').length >= 6")
        w = cdp.eval_js("document.getElementById('elevation-svg').getBoundingClientRect().width")
        assert w > 200, f"Expanded SVG has invalid width: {w}"


def t2_2c_05_window_resize_proportional_rescale(srv: DualMountStaticServer) -> None:
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        setup_standard_mocks(cdp, today_paris_iso())
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        w_1440 = cdp.eval_js("document.getElementById('elevation-container').getBoundingClientRect().width")
        cdp.set_viewport(1024, 768)
        cdp.eval_js("window.dispatchEvent(new Event('resize'))")
        cdp.pump_events(0.25)
        w_1024 = cdp.eval_js("document.getElementById('elevation-container').getBoundingClientRect().width")
        assert w_1024 < w_1440 - 150, f"Container did not shrink on resize: {w_1440} -> {w_1024}"
        alignment = cdp.eval_js(
            """
            (() => {
              // meteogram re-rendered to the panel width, walking windows J1 < J2 < J3 on the time axis
              const svgBox = document.getElementById('weather-timeline-svg').getBoundingClientRect();
              const elevBox = document.getElementById('elevation-container').getBoundingClientRect();
              const walks = [1, 2, 3].map(d => [...document.querySelectorAll(`#weather-timeline-svg .mg-walk[data-day="${d}"]`)].map(e => e.getBoundingClientRect()));
              const right = Math.max(...walks.flat().map(b => b.right));
              const ordered = walks.every(w => w.length) && walks[0][0].left < walks[1][0].left && walks[1][0].left < walks[2][0].left;
              return [Math.abs(svgBox.width - elevBox.width), ordered ? 0 : 999, right <= svgBox.right + 1 ? 0 : 999];
            })()
            """
        )
        assert all(diff <= 8.0 for diff in alignment), f"Hourly chart misaligned after resize: {alignment}"
        cdp.set_viewport(1440, 900)
        cdp.eval_js("window.dispatchEvent(new Event('resize'))")
        cdp.pump_events(0.2)


def t2_2d_01_past_date_notice(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, -1))
        cdp.wait_for_js("(document.getElementById('weather-band')?.textContent || '').length > 0")
        txt = cdp.eval_js(
            "(document.getElementById('weather-status')?.textContent || '') + ' ' + (document.getElementById('weather-band')?.textContent || '')"
        ).lower()
        assert any(k in txt for k in ("passé", "passee", "hors", "indisponible", "prévision", "antérieur")), (
            f"Expected French past-date notice, got: {txt}"
        )
        hover_elevation_fraction(cdp, 0.5)
        assert "km" in get_combined_readout(cdp)
        assert_no_js_errors(cdp)


def t2_2d_02_lower_boundary_today(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", today_iso)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        cdp.wait_for_js("document.getElementById('weather-band').dataset.weatherDays === '1:ok 2:ok 3:ok'")
        assert cdp.eval_js(
            "document.querySelectorAll('#weather-timeline-svg .mg-note').length === 0"
            " && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1"
        ), "hourly weather for J1-J3 (no out-of-window note)"


def t2_2d_03_upper_valid_boundary_plus_13(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 13))
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        cdp.wait_for_js("document.getElementById('weather-band').dataset.weatherDays === '1:ok 2:ok 3:ok'")
        assert cdp.eval_js(
            "document.querySelectorAll('#weather-timeline-svg .mg-note').length === 0"
            " && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1"
        ), "hourly weather for J1-J3 (no out-of-window note)"
        bad_400 = [r for r in cdp.responses if "open-meteo.com" in r["url"] and r["status"] >= 400]
        assert not bad_400, f"Unexpected Open-Meteo 4xx/5xx: {bad_400}"


def t2_2d_04_partial_horizon_plus_14(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 14))
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        cdp.wait_for_js("document.getElementById('weather-band').dataset.weatherDays === '1:ok 2:ok 3:out'")
        notes_days = cdp.eval_js("[...document.querySelectorAll('#weather-timeline-svg .mg-note')].map(n => n.dataset.day)")
        assert notes_days == ["3"], f"Only J3 should lack hourly weather: {notes_days}"
        assert cdp.eval_js("document.querySelectorAll('#weather-timeline-svg .mg-temp').length") >= 1
        note = cdp.eval_js("document.querySelector('#weather-timeline-svg .mg-note[data-day=\"3\"]')?.textContent || ''")
        assert "Hors fenêtre" in note, f"J3 (today+16) needs an out-of-range note in the chart: {note!r}"


def t2_2d_05_beyond_horizon_plus_16_and_30(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        for offset in (16, 30):
            set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, offset))
            cdp.pump_events(0.15)
            txt = cdp.eval_js(
                "(document.getElementById('weather-status')?.textContent || '') + ' ' + (document.getElementById('weather-band')?.textContent || '')"
            ).lower()
            assert "16" in txt or "hors" in txt or "indisponible" in txt, f"Missing >16d notice for +{offset}: {txt}"
            hover_elevation_fraction(cdp, 0.5)
            assert "km" in get_combined_readout(cdp)
            cdp.eval_js("document.getElementById('download-gpx-btn').click()")
            wait_for_download(cdp.download_dir, "boucle_lure_sentiers_reels.gpx")
        assert_no_js_errors(cdp)


def t2_2d_06_month_year_leap_rollover(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        for start_iso, expected_tokens in [
            ("2026-12-30", ("30/12", "31/12", "01/01")),
            ("2028-02-28", ("28/02", "29/02", "01/03")),
        ]:
            set_date_input(cdp, "#start-date-input", start_iso)
            cdp.pump_events(0.15)
            combined = cdp.eval_js(
                "(document.getElementById('weather-band')?.textContent || '') + ' ' + (document.getElementById('sidebar-content')?.textContent || '')"
            )
            for tok in expected_tokens:
                assert tok in combined, f"Expected {tok} for start={start_iso} in: {combined[:500]}"


def t2_2e_01_open_meteo_http_500(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            if "api.open-meteo.com" in params["request"]["url"]:
                client.fulfill_text(params["requestId"], "Internal Server Error", status=500)
            else:
                client.continue_request(params["requestId"])

        cdp.set_fetch_routes([{"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"}], handler)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "((document.getElementById('weather-status')?.textContent || '') + (document.getElementById('weather-band')?.textContent || '')).trim().length > 0"
        )
        txt = cdp.eval_js(
            "(document.getElementById('weather-status')?.textContent || '') + ' ' + (document.getElementById('weather-band')?.textContent || '')"
        ).lower()
        assert any(k in txt for k in ("indisponible", "erreur", "météo", "impossible", "échec")), f"Missing error notice: {txt}"
        hover_elevation_fraction(cdp, 0.5)
        assert "km" in get_combined_readout(cdp) and "m" in get_combined_readout(cdp)
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        verify_gpx_file(wait_for_download(cdp.download_dir, "boucle_lure_sentiers_reels.gpx"))
        assert_no_js_errors(cdp)


def t2_2e_02_open_meteo_network_offline(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            if "api.open-meteo.com" in params["request"]["url"]:
                client.fail_request(params["requestId"], "InternetDisconnected")
            else:
                client.continue_request(params["requestId"])

        cdp.set_fetch_routes([{"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"}], handler)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "((document.getElementById('weather-status')?.textContent || '') + (document.getElementById('weather-band')?.textContent || '')).trim().length > 0"
        )
        txt = cdp.eval_js(
            "(document.getElementById('weather-status')?.textContent || '') + ' ' + (document.getElementById('weather-band')?.textContent || '')"
        ).lower()
        assert any(k in txt for k in ("indisponible", "erreur", "réseau", "hors", "impossible")), f"Missing offline notice: {txt}"
        assert_no_js_errors(cdp)


def t2_2e_03_open_meteo_request_count_caching(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        seen_texts: set[str] = set()
        for offset in (0, 2, 5, 8):
            set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, offset))
            cdp.pump_events(0.15)
            seen_texts.add(cdp.eval_js("document.getElementById('weather-band').textContent"))
        assert len(om_urls) == 1, f"Expected exactly 1 cached Open-Meteo call across 4 date shifts, got {len(om_urls)}: {om_urls}"
        assert len(seen_texts) >= 3, f"Expected weather band text to change with date shifts: {seen_texts}"


def t2_2e_04_stale_async_open_meteo_race_guard(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    digne_payload = build_open_meteo_payload(
        today_iso,
        days_override={0: {"temperature_2m_min": -9.0, "temperature_2m_max": -2.0, "cloud_cover_mean": 99, "rain_sum": 12.3, "showers_sum": 0.0, "snowfall_sum": 9.9}},
    )
    lure_payload = build_open_meteo_payload(
        today_iso,
        days_override={0: {"temperature_2m_min": 4.0, "temperature_2m_max": 14.0, "cloud_cover_mean": 11, "rain_sum": 0.0, "showers_sum": 0.0, "snowfall_sum": 0.0}},
    )
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "brouter.de" in url:
                client.fulfill_json(req_id, build_brouter_echo(url))
            elif "api.open-meteo.com" in url:
                if "6.2" in url:  # digne lon ~6.25
                    client.fulfill_json_delayed(req_id, digne_payload, delay_s=0.9)
                else:
                    client.fulfill_json(req_id, lure_payload)
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        set_date_input(cdp, "#start-date-input", today_iso)
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Digne')")
        cdp.pump_events(0.1)
        cdp.eval_js("selectView('lure')")
        wait_lure_ready(cdp)
        cdp.pump_events(1.1)
        cdp.wait_for_js("document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1")
        j1 = cdp.eval_js(
            "({ precip: [...document.querySelectorAll('#weather-timeline-svg .mg-rain, #weather-timeline-svg .mg-snow')].filter(e => +e.dataset.abs < 24).length,"
            " title: document.getElementById('sidebar-content').textContent.includes('Montagne de Lure') })"
        )
        hover_elevation_fraction(cdp, 0.12)
        ro = get_combined_readout(cdp)
        assert j1["title"] and j1["precip"] == 0, f"Stale digne weather (rain/snow) overwrote lure J1: {j1}"
        assert "sec" in ro and re.search(r" \d+,\d °C", ro), f"Lure J1 should be dry and above 0 °C: {ro}"
        assert_no_js_errors(cdp)


def t2_2e_05_global_view_clears_weather_band(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        state = cdp.eval_js(
            """
            (() => {
              const wb = document.getElementById('weather-band');
              const rect = wb ? wb.getBoundingClientRect() : { height: 0 };
              return {
                hidden: !wb || wb.classList.contains('hidden') || rect.height === 0 || wb.children.length === 0,
                readout: document.getElementById('elev-readout').textContent.trim()
              };
            })()
            """
        )
        assert state["hidden"], f"#weather-band still visible in global view: {state}"
        assert state["readout"] == "Sélectionnez une boucle", f"Unexpected readout: {state['readout']}"


# =========================================================================
# TIER 3 — CROSS-FEATURE PAIRWISE INTERACTIONS (6 TESTS: T3-01 - T3-06)
# =========================================================================

def t3_01_subpath_x_date_persistence_x_loop_switch(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    srv.clear_log()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls)
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        target_date = add_days_iso(today_iso, 2)
        set_date_input(cdp, "#start-date-input", target_date)
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Digne')")
        assert cdp.eval_js("document.getElementById('start-date-input').value") == target_date
        assert any("44." in u and "6." in u for u in om_urls), f"Expected digne coords in Open-Meteo URLs: {om_urls}"
        bad_root_js = [p for _, p, _ in srv.get_log() if p.startswith("/js/")]
        assert not bad_root_js, f"Unexpected root-relative /js/ requests: {bad_root_js}"


def t3_02_partial_horizon_x_svg_hover(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 14))
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        hover_elevation_fraction(cdp, 0.12)
        ro1 = get_combined_readout(cdp)
        hover_elevation_fraction(cdp, 0.50)
        ro2 = get_combined_readout(cdp)
        hover_elevation_fraction(cdp, 0.88)
        ro3 = get_combined_readout(cdp)
        assert "J1" in ro1 and "°C" in ro1
        assert "J2" in ro2 and "°C" in ro2
        assert "J3" in ro3 and "km" in ro3 and "°C" not in ro3, f"J3 hover should show out-of-range notice: {ro3}"


def t3_03_weather_500_x_gpx_bivouac_hover(srv: DualMountStaticServer) -> None:
    with ChromiumCDP() as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            if "api.open-meteo.com" in params["request"]["url"]:
                client.fulfill_text(params["requestId"], "err", status=500)
            else:
                client.continue_request(params["requestId"])

        cdp.set_fetch_routes([{"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"}], handler)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.querySelector('[data-action=\"focus-bivouac\"][data-bivouac=\"2\"]').click()")
        cdp.wait_for_js("document.querySelector('.leaflet-popup-content') !== null")
        assert "Bivouac Nuit 2" in cdp.eval_js("document.querySelector('.leaflet-popup-content').textContent")
        cdp.eval_js("document.querySelector('.leaflet-popup-content [data-action=\"copy-gps\"]').click()")
        cdp.pump_events(0.1)
        assert cdp.eval_js("document.getElementById('toast').classList.contains('opacity-100')")
        hover_elevation_fraction(cdp, 0.5)
        assert "km" in get_combined_readout(cdp)
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        verify_gpx_file(wait_for_download(cdp.download_dir, "boucle_lure_sentiers_reels.gpx"))
        assert_no_js_errors(cdp)


def t3_04_collapse_x_weather_alignment_x_resize(srv: DualMountStaticServer) -> None:
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        setup_standard_mocks(cdp, today_paris_iso())
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.pump_events(0.15)
        assert cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")
        cdp.set_viewport(1000, 700)
        cdp.eval_js("window.dispatchEvent(new Event('resize'))")
        cdp.pump_events(0.15)
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.wait_for_js("document.querySelectorAll('#elevation-svg path').length >= 6")
        cdp.pump_events(0.15)
        alignment = cdp.eval_js(
            """
            (() => {
              // meteogram re-rendered to the panel width, walking windows J1 < J2 < J3 on the time axis
              const svgBox = document.getElementById('weather-timeline-svg').getBoundingClientRect();
              const elevBox = document.getElementById('elevation-container').getBoundingClientRect();
              const walks = [1, 2, 3].map(d => [...document.querySelectorAll(`#weather-timeline-svg .mg-walk[data-day="${d}"]`)].map(e => e.getBoundingClientRect()));
              const right = Math.max(...walks.flat().map(b => b.right));
              const ordered = walks.every(w => w.length) && walks[0][0].left < walks[1][0].left && walks[1][0].left < walks[2][0].left;
              return [Math.abs(svgBox.width - elevBox.width), ordered ? 0 : 999, right <= svgBox.right + 1 ? 0 : 999];
            })()
            """
        )
        assert all(diff <= 8.0 for diff in alignment), f"Misaligned at 1000x700 after expand: {alignment}"


def t3_05_route_and_weather_cache_roundtrip_multi_loop(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    brouter_urls: list[str] = []
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls, brouter_urls=brouter_urls)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        assert len(om_urls) == 2 and len(brouter_urls) == 3

        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        select_loop_via_ui(cdp, "lure")
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 3))
        cdp.pump_events(0.2)
        assert len(om_urls) == 2, f"Expected cached Open-Meteo count == 2, got {len(om_urls)}: {om_urls}"
        assert len(brouter_urls) == 3, f"Expected cached BRouter count == 3, got {len(brouter_urls)}"


def t3_06_scan25_fallback_x_ign_key_override_x_weather(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    with ChromiumCDP() as cdp:
        fail_tiles = True

        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "data.geopf.fr/private/wmts" in url:
                if fail_tiles:
                    client.fulfill_text(req_id, "Forbidden", status=403)
                else:
                    client._send_async(
                        "Fetch.fulfillRequest",
                        {
                            "requestId": req_id,
                            "responseCode": 200,
                            "responseHeaders": [{"name": "Content-Type", "value": "image/png"}],
                            "body": tiny_png_b64,
                        },
                    )
            elif "api.open-meteo.com" in url:
                client.fulfill_json(req_id, build_open_meteo_payload(today_iso))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*data.geopf.fr/private/wmts*", "requestStage": "Request"},
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("document.getElementById('layer-name-text').textContent.includes('secours auto')")
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        fail_tiles = False
        cdp.eval_js("document.getElementById('open-ign-modal-btn').click()")
        cdp.eval_js(
            "document.getElementById('ign-apikey-input').value = 'override_key_99'; document.getElementById('ign-modal-apply-btn').click();"
        )
        cdp.pump_events(0.25)
        assert "SCAN 25" in cdp.eval_js("document.getElementById('layer-name-text').textContent")
        assert cdp.eval_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        assert cdp.eval_js("document.querySelectorAll('#elevation-svg path').length >= 6")


# =========================================================================
# TIER 4 — REAL-WORLD BROWSER SCENARIOS (5 TESTS: T4-01 - T4-05)
# =========================================================================

def t4_01_desktop_subpath_live_open_meteo_journey(srv: DualMountStaticServer) -> None:
    srv.clear_log()
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3 "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')",
            timeout=15.0,
        )
        for frac, day in ((0.12, "J1"), (0.50, "J2"), (0.88, "J3")):
            hover_elevation_fraction(cdp, frac)
            ro = get_combined_readout(cdp)
            assert day in ro and "°C" in ro and "%" in ro, f"Hover {day} missing weather: {ro}"
        cdp.eval_js("document.querySelector('[data-action=\"focus-bivouac\"][data-bivouac=\"1\"]').click()")
        cdp.wait_for_js("document.querySelector('.leaflet-popup-content') !== null")
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        verify_gpx_file(wait_for_download(cdp.download_dir, "boucle_lure_sentiers_reels.gpx"))
        assert not [p for _, p, _ in srv.get_log() if p.startswith("/js/")]
        assert_no_js_errors(cdp)


def t4_02_desktop_multi_loop_date_shift_cache(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        shift = add_days_iso(today_iso, 3)
        set_date_input(cdp, "#start-date-input", shift)
        cdp.pump_events(0.15)
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Digne')")
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        assert cdp.eval_js("document.getElementById('start-date-input').value") == shift
        assert len(om_urls) == 3, f"Expected 1 Open-Meteo call per visited loop (lure, mourre_negre, digne), got {len(om_urls)}"
        assert_no_js_errors(cdp)


def t4_03_desktop_horizon_planning_boundaries(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 14))
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3 "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        assert cdp.eval_js("document.getElementById('weather-band').dataset.weatherDays") == "1:ok 2:ok 3:out"
        assert cdp.eval_js("Boolean(document.querySelector('#weather-timeline-svg .mg-note[data-day=\"3\"]'))")

        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 20))
        cdp.pump_events(0.15)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, -2))
        cdp.pump_events(0.15)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 1))
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok') "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('3:ok')"
        )
        hover_elevation_fraction(cdp, 0.5)
        assert "°C" in get_combined_readout(cdp)
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        verify_gpx_file(wait_for_download(cdp.download_dir, "boucle_lure_sentiers_reels.gpx"))
        assert_no_js_errors(cdp)


def t4_04_desktop_degraded_network_resilience(srv: DualMountStaticServer) -> None:
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "api.open-meteo.com" in url:
                client.fulfill_text(params["requestId"], "500", status=500)
            elif "brouter.de" in url or "data.geopf.fr/navigation" in url:
                client.fail_request(req_id, "InternetDisconnected")
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*data.geopf.fr/navigation*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        select_loop_via_ui(cdp, "baronnies")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Hors-ligne (Waypoints)')")
        hover_elevation_fraction(cdp, 0.5)
        assert "km" in get_combined_readout(cdp)
        cdp.eval_js("document.querySelector('#sidebar-content [data-action=\"copy-gps\"]').click()")
        cdp.pump_events(0.1)
        assert cdp.eval_js("document.getElementById('toast').classList.contains('opacity-100')")
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        verify_gpx_file(wait_for_download(cdp.download_dir, "boucle_baronnies_sentiers_reels.gpx"))
        assert_no_js_errors(cdp)


def t4_05_mobile_field_hiker_touch_journey(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP(viewport_width=390, viewport_height=844, mobile=True) as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        cdp.eval_js("document.getElementById('mobile-menu-btn').click()")
        cdp.pump_events(0.2)
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"select-view\"]').length === 6")
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 1))
        select_loop_via_ui(cdp, "maures")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Massif des Maures')")
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 3")
        assert cdp.eval_js("document.getElementById('sidebar').classList.contains('-translate-x-full')")
        overflow = cdp.eval_js("document.documentElement.scrollWidth <= window.innerWidth")
        assert overflow, "Mobile horizontal overflow detected"
        touch_elevation_fraction(cdp, 0.5, end_touch=False)
        ro = get_combined_readout(cdp)
        assert "km" in ro and "°C" in ro, f"Mobile touch weather readout missing: {ro}"
        touch_end_elevation(cdp)
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.pump_events(0.15)
        assert cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.pump_events(0.15)
        assert not cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")
        assert_no_js_errors(cdp)


# =========================================================================
# TIER 5 — ADVERSARIAL HARDENING (5 TESTS: T5-01 - T5-05)
# =========================================================================

def t5_01_open_meteo_500_and_200_error_retry_recovery(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    valid_payload = build_open_meteo_payload(today_iso)
    om_mode = {"state": "http_500"}
    om_calls: list[str] = []

    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "api.open-meteo.com" in url:
                if "cloud_cover_1000hPa" not in url:  # count the track weather calls only
                    om_calls.append(url)
                if om_mode["state"] == "http_500":
                    client.fulfill_text(req_id, "Internal Server Error", status=500)
                elif om_mode["state"] == "json_error":
                    client.fulfill_json(req_id, {"error": True, "reason": "Simulated API error"}, status=200)
                else:
                    client.fulfill_json(req_id, valid_payload)
            elif "brouter.de" in url:
                client.fulfill_json(req_id, build_brouter_geojson(SAMPLE_BROUTER_PTS))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& Boolean(document.querySelector('[data-action=\"retry-weather\"]'))"
        )
        err_status = cdp.eval_js("document.getElementById('weather-status').textContent")
        assert "indisponible" in err_status.lower() and "Réessayer" in err_status, f"Unexpected 500 status: {err_status}"

        om_mode["state"] = "ok"
        cdp.eval_js("document.querySelector('[data-action=\"retry-weather\"]').click()")
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& document.getElementById('weather-status').classList.contains('hidden') "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        assert len(om_calls) == 2, f"Expected 2 Open-Meteo calls after retry, got {len(om_calls)}"

        # Part B: HTTP 200 { error: true, reason: ... } on another loop + retry recovery
        om_mode["state"] = "json_error"
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Digne')")
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& Boolean(document.querySelector('[data-action=\"retry-weather\"]'))"
        )
        json_err_status = cdp.eval_js("document.getElementById('weather-status').textContent")
        assert "indisponible" in json_err_status.lower() and "Réessayer" in json_err_status
        assert "Simulated API error" not in json_err_status, f"Raw API reason leaked to DOM: {json_err_status}"

        om_mode["state"] = "ok"
        cdp.eval_js("document.querySelector('[data-action=\"retry-weather\"]').click()")
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& document.getElementById('weather-status').classList.contains('hidden') "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('3:ok')"
        )
        assert len(om_calls) == 4, f"Expected 4 Open-Meteo calls total, got {len(om_calls)}"
        assert_no_js_errors(cdp)


def t5_02_cleared_invalid_start_date_hover_switch_recovery(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )

        # Clear #start-date-input to ""
        set_date_input(cdp, "#start-date-input", "")
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-status')?.textContent || '').toLowerCase().includes('invalide')"
        )
        preview = cdp.eval_js("document.getElementById('date-range-preview').textContent")
        assert "Date invalide" in preview, f"Expected Date invalide in preview: {preview}"

        notes = cdp.eval_js("[...document.querySelectorAll('#weather-timeline-svg .mg-note')].map(n => n.textContent)")
        assert notes == ["J1 · Date invalide", "J2 · Date invalide", "J3 · Date invalide"], f"Bad invalid-date notes: {notes}"

        hover_elevation_fraction(cdp, 0.5)
        w_ro = cdp.eval_js("document.getElementById('weather-readout').textContent")
        assert "Date invalide" in w_ro and "Hors fenêtre" not in w_ro, f"Bad hover readout on invalid date: {w_ro}"

        # Switch loop while date remains cleared
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherLoading === 'false'")
        assert cdp.eval_js("document.getElementById('start-date-input').value") == ""
        cdp.wait_for_js("(document.querySelector('#weather-timeline-svg .mg-note[data-day=\"1\"]')?.textContent || '').includes('Date invalide')")

        # Restore valid date and verify full recovery
        set_date_input(cdp, "#start-date-input", today_iso)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& document.getElementById('weather-status').classList.contains('hidden') "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        hover_elevation_fraction(cdp, 0.5)
        ro = get_combined_readout(cdp)
        assert "°C" in ro and "vent" in ro and "Date invalide" not in ro, f"Weather hover did not recover: {ro}"
        assert not cdp.eval_js("document.querySelectorAll('#weather-timeline-svg .mg-note').length")
        assert_no_js_errors(cdp)


def t5_03_corrupted_session_storage_cache_recovery(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    brouter_urls: list[str] = []
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls, brouter_urls=brouter_urls)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )

        # Phase 1: Malformed JSON in both meteo_om_v1_* and rando_ign_v3_mourre_negre
        cdp.eval_js(
            """
            (() => {
              for (let i = 0; i < sessionStorage.length; i++) {
                const k = sessionStorage.key(i);
                if (k && (k.startsWith('meteo_om_v1_') || k === 'rando_ign_v3_mourre_negre')) {
                  sessionStorage.setItem(k, '{broken_json');
                }
              }
            })()
            """
        )
        om_before_reload = len(om_urls)
        br_before_reload = len(brouter_urls)

        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        assert len(om_urls) > om_before_reload, "Expected Open-Meteo refetch after malformed sessionStorage"
        assert len(brouter_urls) > br_before_reload, "Expected BRouter refetch after malformed sessionStorage"

        # Phase 2: Valid JSON but schema-invalid route & weather payloads (non-finite distanceKm, short coords, invalid date 2026-02-29)
        cdp.eval_js(
            """
            (() => {
              const badRoute = {
                stages: [
                  { points: [[43.8, 5.4, 400], [43.81, 5.41, 500]], stats: { distanceKm: 1 } },
                  { points: [[43.81, 5.41, 500], [43.82, 5.42, 600]], stats: { distanceKm: 1 } },
                  { points: [[43.82, 5.42, 600], [43.83, 5.43, 400]], stats: { distanceKm: 1 } }
                ],
                profile: [{ km: 0, lat: 43.8, lon: 5.4, alt: 400, day: 1 }, { km: 3, lat: 43.83, lon: 5.43, alt: 400, day: 3 }],
                stats: { distanceKm: null },
                bivouacSnapped: [{ coords: [43.81, 5.41] }, { coords: [43.82, 5.42, 600] }],
                summitSnapped: { coords: [43.82, 5.42] }
              };
              sessionStorage.setItem('rando_ign_v3_mourre_negre', JSON.stringify(badRoute));
              for (let i = 0; i < sessionStorage.length; i++) {
                const k = sessionStorage.key(i);
                if (k && k.startsWith('meteo_om_v1_')) {
                  sessionStorage.setItem(k, JSON.stringify({
                    cachedAt: Date.now(),
                    payload: { daily: { time: ['2026-02-29'], temperature_2m_min: [null], temperature_2m_max: [5] } }
                  }));
                }
              }
            })()
            """
        )
        om_before_schema = len(om_urls)
        br_before_schema = len(brouter_urls)

        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        select_loop_via_ui(cdp, "mourre_negre")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Mourre Nègre')")
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )
        assert len(om_urls) > om_before_schema, "Expected Open-Meteo refetch after schema-invalid sessionStorage"
        assert len(brouter_urls) > br_before_schema, "Expected BRouter refetch after schema-invalid sessionStorage"
        assert_no_js_errors(cdp)


def t5_04_collapsed_panel_asymmetric_loop_weather_cols(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    payload = build_open_meteo_payload(today_iso)
    stage_idx = {"n": 0}
    asymmetric_stages = [
        [[44.090, 6.230, 600], [44.099, 6.230, 650]],   # ~1 km
        [[44.099, 6.230, 650], [44.279, 6.230, 1200]],  # ~20 km
        [[44.279, 6.230, 1200], [44.288, 6.230, 600]],  # ~1 km
    ]

    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "api.open-meteo.com" in url:
                client.fulfill_json(req_id, payload)
            elif "brouter.de" in url:
                pts = asymmetric_stages[stage_idx["n"] % 3]
                stage_idx["n"] += 1
                client.fulfill_json(req_id, build_brouter_geojson(pts))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')"
        )

        # Collapse elevation panel BEFORE switching to asymmetric digne loop
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.pump_events(0.15)
        assert cdp.eval_js("document.getElementById('elevation-body').classList.contains('hidden')")

        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Digne')")
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherLoading === 'false'")

        # Weather keeps loading while the panel is collapsed (chart drawn on expand)
        assert cdp.eval_js("document.getElementById('weather-band').dataset.weatherDays") == "1:ok 2:ok 3:ok"

        # Expand panel and confirm alignment with rendered SVG
        cdp.eval_js("document.getElementById('toggle-elev-btn').click()")
        cdp.wait_for_js("document.querySelectorAll('#elevation-svg path').length >= 6")
        cdp.pump_events(0.15)
        alignment = cdp.eval_js(
            """
            (() => {
              // meteogram re-rendered to the panel width, walking windows J1 < J2 < J3 on the time axis
              const svgBox = document.getElementById('weather-timeline-svg').getBoundingClientRect();
              const elevBox = document.getElementById('elevation-container').getBoundingClientRect();
              const walks = [1, 2, 3].map(d => [...document.querySelectorAll(`#weather-timeline-svg .mg-walk[data-day="${d}"]`)].map(e => e.getBoundingClientRect()));
              const right = Math.max(...walks.flat().map(b => b.right));
              const ordered = walks.every(w => w.length) && walks[0][0].left < walks[1][0].left && walks[1][0].left < walks[2][0].left;
              return [Math.abs(svgBox.width - elevBox.width), ordered ? 0 : 999, right <= svgBox.right + 1 ? 0 : 999];
            })()
            """
        )
        assert all(diff <= 8.0 for diff in alignment), f"Hourly chart misaligned with asymmetric SVG after expand: {alignment}"
        assert_no_js_errors(cdp)


def t5_05_weather_inflight_dedup_mobile_date_btn_ign_x_global_popup(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    payload = build_open_meteo_payload(today_iso)
    digne_om_urls: list[str] = []

    # Part A & B: Desktop — weatherInFlight dedup, hover auto-refresh, #ign-modal-close-x, Plan IGN v2 / IGN Satellite, global popup CTA
    with ChromiumCDP(viewport_width=1440, viewport_height=900) as cdp:
        def handler(client: ChromiumCDP, params: dict) -> None:
            url = params["request"]["url"]
            req_id = params["requestId"]
            if "api.open-meteo.com" in url:
                if "6.2" in url:  # digne lon ~6.25
                    if "cloud_cover_1000hPa" not in url:
                        digne_om_urls.append(url)
                    client.fulfill_json_delayed(req_id, payload, delay_s=1.2)
                else:
                    client.fulfill_json(req_id, payload)
            elif "brouter.de" in url:
                client.fulfill_json(req_id, build_brouter_echo(url))
            else:
                client.continue_request(req_id)

        cdp.set_fetch_routes(
            [
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherLoading === 'false'")

        # Switch to digne (post-CDN load) so Open-Meteo is deterministically in flight when SVG renders
        select_loop_via_ui(cdp, "digne")
        cdp.wait_for_js(
            "document.getElementById('sidebar-content').textContent.includes('Digne') "
            "&& document.querySelectorAll('#elevation-svg path').length >= 6"
        )

        # Hover while digne's Open-Meteo request is still in flight; verify unit-free loading skeleton & loading readout
        hover_elevation_fraction(cdp, 0.12)
        loading_state = cdp.eval_js(
            """
            (() => ({
              attr: document.getElementById('weather-band')?.dataset.weatherLoading,
              temps: document.querySelectorAll('#weather-timeline-svg .mg-temp').length,
              note1: document.querySelector('#weather-timeline-svg .mg-note[data-day="1"]')?.textContent || '',
              ro: document.getElementById('weather-readout')?.textContent || ''
            }))()
            """
        )
        assert loading_state["attr"] == "true", f"Expected loading=true: {loading_state}"
        assert loading_state["temps"] == 0 and "Chargement" in loading_state["note1"], (
            f"Loading chart should show no values, only a loading note: {loading_state}"
        )
        assert "Chargement météo" in loading_state["ro"], f"Expected loading hover readout: {loading_state['ro']}"

        # Rapidly shift dates while digne's Open-Meteo request is still in flight
        target_shift = add_days_iso(today_iso, 3)
        for offset in (1, 2, 3):
            set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, offset))
        cdp.wait_for_js(
            "document.getElementById('weather-band')?.dataset.weatherLoading === 'false' "
            "&& (document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').includes('1:ok')",
            timeout=10.0,
        )
        assert len(digne_om_urls) == 1, f"Expected weatherInFlight deduplication to 1 call, got {len(digne_om_urls)}: {digne_om_urls}"
        target_label = cdp.eval_js(
            "new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })"
            f".format(new Date('{target_shift}T00:00:00Z'))"
        )
        # Active hover readout must auto-refresh with the loaded forecast of the last date, without moving the pointer
        refreshed_ro = cdp.eval_js("document.getElementById('weather-readout').textContent")
        assert f"J1 {target_label}" in refreshed_ro, f"Readout should follow the last date ({target_label}): {refreshed_ro}"
        assert "°C" in refreshed_ro and "vent" in refreshed_ro, f"Hover readout did not auto-refresh after load: {refreshed_ro}"
        leave_elevation(cdp)

        # #ign-modal-close-x closes modal
        cdp.eval_js("document.getElementById('open-ign-modal-btn').click()")
        cdp.wait_for_js("!document.getElementById('ign-key-modal').classList.contains('hidden')")
        cdp.eval_js("document.getElementById('ign-modal-close-x').click()")
        cdp.pump_events(0.1)
        assert cdp.eval_js("document.getElementById('ign-key-modal').classList.contains('hidden')")

        # Switch to Plan IGN v2 and IGN Satellite layers
        for layer_label in ("Plan IGN v2", "IGN Satellite"):
            cdp.eval_js(
                f"""
                (() => {{
                  const labels = Array.from(document.querySelectorAll('.leaflet-control-layers-base label'));
                  const target = labels.find(l => l.textContent.includes({layer_label!r}));
                  if (!target) throw new Error('Layer radio not found: ' + {layer_label!r});
                  target.querySelector('input').click();
                }})()
                """
            )
            cdp.pump_events(0.15)
            badge = cdp.eval_js("document.getElementById('layer-name-text').textContent")
            assert layer_label in badge, f"Expected {layer_label} in badge, got {badge}"

        # Global view marker popup CTA "Tracer sur sentiers réels →"
        cdp.eval_js("document.getElementById('btn-view-all').click()")
        cdp.wait_for_js("document.querySelectorAll('.leaflet-marker-pane .custom-div-icon').length >= 7")
        cdp.pump_events(0.8)
        cdp.eval_js("document.querySelectorAll('.leaflet-marker-pane .custom-div-icon')[2].click()")
        cdp.wait_for_js("Boolean(document.querySelector('.leaflet-popup-content [data-action=\"select-view\"]'))")
        cta_text = cdp.eval_js("document.querySelector('.leaflet-popup-content [data-action=\"select-view\"]').textContent")
        assert "Tracer sur sentiers réels" in cta_text
        cdp.eval_js("document.querySelector('.leaflet-popup-content [data-action=\"select-view\"]').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"zoom-stage\"]').length === 3")
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherLoading === 'false'")
        assert_no_js_errors(cdp)

    # Part C: Mobile 390x844 #mobile-date-btn opens sidebar and focuses #start-date-input
    with ChromiumCDP(viewport_width=390, viewport_height=844, mobile=True) as mcdp:
        setup_standard_mocks(mcdp, today_iso)
        mcdp.navigate(srv.base_url_root)
        wait_lure_ready(mcdp)
        assert mcdp.eval_js("document.getElementById('sidebar').classList.contains('-translate-x-full')")
        mcdp.eval_js("document.getElementById('mobile-date-btn').click()")
        mcdp.pump_events(0.35)
        assert not mcdp.eval_js("document.getElementById('sidebar').classList.contains('-translate-x-full')")
        assert mcdp.eval_js("document.activeElement?.id") == "start-date-input"
        assert_no_js_errors(mcdp)


# =========================================================================
# TEST REGISTRY & CLI RUNNER
# =========================================================================

# =========================================================================
# TIER 6 — GENERIC TOOL: ACCOUNTS & PERSISTENCE, SEARCH, N-DAY HIKES,
#          HOURLY TRACK WEATHER, WEATHER MAP LAYERS
# =========================================================================

def _login_via_modal(cdp: ChromiumCDP, user: str = E2E_USER, password: str = E2E_PASSWORD) -> None:
    cdp.wait_for_js("document.querySelector('#account-box [data-action=\"open-login\"]')", timeout=10)
    cdp.eval_js("document.querySelector('#account-box [data-action=\"open-login\"]').click()")
    cdp.wait_for_js("document.querySelector('#auth-modal form input[name=\"username\"]')")
    cdp.eval_js(
        "(() => { const f = document.querySelector('#auth-modal form');"
        f" f.username.value = {json.dumps(user)}; f.password.value = {json.dumps(password)};"
        " f.requestSubmit(); })()"
    )
    cdp.wait_for_js("document.getElementById('account-name') !== null", timeout=10)


def t6_01_accounts_and_per_user_persistence(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        # anonymous: save requires a login, "Mes randos" shows the login form
        cdp.wait_for_js("document.querySelector('#hike-actions [data-action=\"open-login\"]')", timeout=10)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("document.getElementById('login-form') !== null")
        # wrong password -> visible error, no session
        cdp.eval_js(
            "(() => { const f = document.getElementById('login-form'); f.username.value = 'e2e';"
            " f.password.value = 'not-the-password'; f.requestSubmit(); })()"
        )
        cdp.wait_for_js("!document.getElementById('login-error').classList.contains('hidden')")
        assert "incorrect" in cdp.eval_js("document.getElementById('login-error').textContent")
        cdp.eval_js(
            "(() => { const f = document.getElementById('login-form'); f.username.value = 'e2e';"
            f" f.password.value = {json.dumps(E2E_PASSWORD)}; f.requestSubmit(); }})()"
        )
        cdp.wait_for_js("document.getElementById('saved-hikes-list') !== null", timeout=10)
        assert cdp.eval_js("document.querySelectorAll('.saved-hike-card').length") == 0
        # save the catalogue loop "Montagne de Lure"
        cdp.eval_js("selectView('lure')")
        cdp.wait_for_js("document.querySelector('[data-action=\"save-hike\"]')", timeout=10)
        cdp.eval_js("document.querySelector('[data-action=\"save-hike\"]').click()")
        cdp.wait_for_js("document.querySelector('#hike-actions [data-action=\"delete-hike\"]')", timeout=10)
        assert_no_js_errors(cdp)

    # New browser profile, same server: the hike is stored server-side for this user
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        _login_via_modal(cdp)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("document.querySelectorAll('.saved-hike-card').length === 1", timeout=10)
        assert "Montagne de Lure" in cdp.eval_js("document.querySelector('.saved-hike-card').textContent")
        cdp.eval_js("document.querySelector('.saved-hike-card').click()")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Enregistrée dans le profil')", timeout=15)
        cdp.wait_for_js("document.querySelectorAll('#elevation-svg path').length >= 6", timeout=15)
        # saved hikes render from stored geometry: no routing call
        assert cdp.eval_js("document.querySelectorAll('#sidebar-content [data-action=\"zoom-stage\"]').length") == 3
        assert_no_js_errors(cdp)

    # Another user does not see Arnaud's... e2e user's hikes
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("document.querySelector('#login-form [data-action=\"toggle-register\"]')")
        cdp.eval_js("document.querySelector('#login-form [data-action=\"toggle-register\"]').click()")
        cdp.eval_js(
            "(() => { const f = document.getElementById('login-form'); f.username.value = 'other-user';"
            " f.password.value = 'other-password-1'; f.display_name.value = 'Autre'; f.requestSubmit(); })()"
        )
        cdp.wait_for_js("document.getElementById('account-name')?.textContent === 'Autre'", timeout=10)
        cdp.wait_for_js("document.getElementById('saved-hikes-list') !== null", timeout=10)
        assert cdp.eval_js("document.querySelectorAll('.saved-hike-card').length") == 0
        # logout clears the session
        cdp.eval_js("document.querySelector('#account-box [data-action=\"logout\"]').click()")
        cdp.wait_for_js("document.querySelector('#account-box [data-action=\"open-login\"]') !== null", timeout=10)
        assert_no_js_errors(cdp)


def t6_02_search_flow_n_day_result_and_save(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        _login_via_modal(cdp)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"search\"]').click()")
        cdp.wait_for_js("document.getElementById('search-form') !== null")
        assert cdp.eval_js("document.getElementById('search-place').value") == "Pertuis"
        cdp.eval_js(
            "(() => { const f = document.getElementById('search-form'); f.days.value = '2';"
            " f.maxKmDay.value = '20'; f.description.value = 'boucle avec sommet';"
            " f.requestSubmit(); })()"
        )
        cdp.wait_for_js("document.getElementById('search-progress') !== null || document.querySelector('.search-result-card')", timeout=10)
        cdp.wait_for_js("document.querySelectorAll('.search-result-card').length === 1", timeout=20)
        card = cdp.eval_js("document.querySelector('.search-result-card').textContent")
        assert "Boucle E2E du Mont Test" in card and "2 j" in card and "35 min" in card, card
        # isochrone polygon + result track drawn on the map
        n_paths = cdp.eval_js("document.querySelectorAll('.leaflet-overlay-pane path').length")
        assert n_paths >= 3, f"isochrone + result track expected on the map, got {n_paths} paths"
        cdp.eval_js("document.querySelector('.search-result-card').click()")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Pourquoi cette proposition')", timeout=15)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 2", timeout=15)
        detail = cdp.eval_js(
            """(() => ({
              stages: document.querySelectorAll('#sidebar-content [data-action="zoom-stage"]').length,
              bivouacs: document.querySelectorAll('#sidebar-content [data-action="focus-bivouac"]').length,
              back: document.querySelector('#sidebar-content [data-view-id="search"]')?.textContent || '',
              preview: document.querySelectorAll('#date-range-preview > span').length
            }))()"""
        )
        # N-day date preview follows the hike length
        assert detail == {"stages": 2, "bivouacs": 1, "back": detail["back"], "preview": 2}, detail
        assert "Résultats" in detail["back"], detail
        cdp.eval_js("document.querySelector('[data-action=\"save-hike\"]').click()")
        cdp.wait_for_js("document.querySelector('#hike-actions [data-action=\"delete-hike\"]')", timeout=10)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("[...document.querySelectorAll('.saved-hike-card')].some(c => c.textContent.includes('Mont Test'))", timeout=10)
        # back to the search tab keeps the last results
        cdp.eval_js("document.querySelector('[data-nav-tab=\"search\"]').click()")
        cdp.wait_for_js("document.querySelectorAll('.search-result-card').length === 1")
        assert_no_js_errors(cdp)


def t6_03_hourly_track_weather_timeline_and_exact_hover(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 1))
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok' && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1", timeout=15)
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(om_urls[-1]).query)
        lats = q["latitude"][0].split(",")
        assert 6 <= len(lats) <= 16, f"one request with the track samples, got {len(lats)} positions"
        assert len(q["elevation"][0].split(",")) == len(lats)
        assert "wind_direction_10m" in q["hourly"][0] and q["forecast_days"] == ["16"]
        chart = cdp.eval_js(
            """(() => ({
              winds: document.querySelectorAll('#weather-timeline-svg .mg-barb').length,
              nights: document.querySelectorAll('#weather-timeline-svg .mg-bivouac').length,
              bars: document.querySelectorAll('#weather-timeline-svg .mg-rain, #weather-timeline-svg .mg-snow').length,
              durations: [...document.querySelectorAll('[data-stage-duration-day]')].map(e => e.textContent)
            }))()"""
        )
        assert chart["winds"] >= 10 and chart["nights"] == 2 and chart["bars"] >= 5, chart
        assert all(re.match(r"^\d+h\d\d \(08:00 → \d\d:\d\d\)$", d) for d in chart["durations"]), chart
        # exact weather on hover: time of passage, altitude, temperature, wind
        hover_elevation_fraction(cdp, 0.5)
        pt = cdp.eval_js("document.getElementById('weather-readout').textContent")
        assert re.search(r"J2 [^·]+ · \d\d:\d\d · [\d\s ]+ m · -?\d+,\d °C", pt) and "vent" in pt, pt
        # starting later shifts every passage time; pace changes durations
        before = cdp.eval_js("document.querySelector('[data-stage-duration-day=\"1\"]').textContent")
        cdp.eval_js(
            "(() => { const i = document.getElementById('start-hour-input'); i.value = '10:30';"
            " i.dispatchEvent(new Event('change')); })()"
        )
        cdp.wait_for_js("document.querySelector('[data-stage-duration-day=\"1\"]').textContent.includes('(10:30')")
        cdp.eval_js(
            "(() => { const s = document.getElementById('pace-select'); s.value = 'slow';"
            " s.dispatchEvent(new Event('change')); })()"
        )
        after = cdp.eval_js("document.querySelector('[data-stage-duration-day=\"1\"]').textContent")
        assert after != before and after.startswith(tuple("0123456789")), (before, after)
        # settings persist across reloads
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        assert cdp.eval_js("document.getElementById('start-hour-input').value") == "10:30"
        assert cdp.eval_js("document.getElementById('pace-select').value") == "slow"
        assert_no_js_errors(cdp)


def t6_04_weather_map_layers(srv: DualMountStaticServer) -> None:
    today_iso = today_paris_iso()
    grid_urls: list[str] = []
    payload = build_open_meteo_payload(today_iso)
    radar_index = {
        "version": "2.0", "generated": 1, "host": "https://tilecache.rainviewer.com",
        "radar": {"past": [{"time": 1766170800, "path": "/v2/radar/1766170800"}], "nowcast": []},
    }
    png_1x1 = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    )

    def handler(client: ChromiumCDP, params: dict) -> None:
        url = params["request"]["url"]
        req_id = params["requestId"]
        if "api.open-meteo.com" in url:
            if "hourly=precipitation,snowfall" in url:
                grid_urls.append(url)
                q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
                n = len(q["latitude"][0].split(","))
                client.fulfill_json(req_id, [payload] * n)
            else:
                client.fulfill_json(req_id, payload)
        elif "weather-maps.json" in url:
            client.fulfill_json(req_id, radar_index)
        elif "tilecache.rainviewer.com" in url:
            client._send_async("Fetch.fulfillRequest", {
                "requestId": req_id, "responseCode": 200,
                "responseHeaders": [{"name": "Content-Type", "value": "image/png"}],
                "body": base64.b64encode(png_1x1).decode("ascii"),
            })
        elif "brouter.de" in url:
            client.fulfill_json(req_id, build_brouter_geojson(SAMPLE_BROUTER_PTS))
        else:
            client.continue_request(req_id)

    with ChromiumCDP() as cdp:
        cdp.set_fetch_routes(
            [
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
                {"urlPattern": "*rainviewer.com*", "requestStage": "Request"},
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 1))
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok' && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1", timeout=15)
        overlays = cdp.eval_js("[...document.querySelectorAll('.leaflet-control-layers-overlays label')].map(l => l.textContent.trim())")
        assert any("Prévision des précipitations" in o for o in overlays) and any("Radar des précipitations" in o for o in overlays), overlays
        # clicking an hour of the timeline enables the forecast grid at that hour
        rect = cdp.eval_js("(() => { const b = document.getElementById('weather-timeline-container').getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })()")
        x = rect[0] + 42 + (rect[2] - 56) * 0.55
        y = rect[1] + rect[3] / 2
        for t in ("mousePressed", "mouseReleased"):
            cdp.call("Input.dispatchMouseEvent", {"type": t, "x": x, "y": y, "button": "left", "clickCount": 1})
        cdp.wait_for_js("document.querySelector('.wx-precip-overlay') !== null", timeout=15)
        label = cdp.eval_js("document.getElementById('weather-map-time').textContent")
        assert label.startswith("Prévision précip. :") and re.search(r"\d\dh$", label), label
        # ◀ ▶ step through the hike hours
        cdp.eval_js("document.getElementById('map-time-next').click()")
        cdp.wait_for_js(f"document.getElementById('weather-map-time').textContent !== {json.dumps(label)}")
        # 55 % of the Lure track falls on day 2 (J1 covers the first ~10 km of 40)
        assert grid_urls and f"start_date={add_days_iso(today_iso, 2)}" in grid_urls[-1], grid_urls
        # radar overlay loads the latest RainViewer frame as tiles
        cdp.eval_js(
            "[...document.querySelectorAll('.leaflet-control-layers-overlays label')]"
            ".find(l => l.textContent.includes('Radar des précipitations')).querySelector('input').click()"
        )
        cdp.wait_for_js("[...document.querySelectorAll('.leaflet-tile')].some(t => t.src.includes('tilecache.rainviewer.com/v2/radar/1766170800'))", timeout=15)
        cdp.wait_for_js("document.getElementById('weather-radar-time').textContent.includes('Radar')")
        assert not cdp.eval_js("document.getElementById('radar-play').classList.contains('hidden')")
        assert_no_js_errors(cdp)


def _touch_swipe_up(cdp: ChromiumCDP, x: float, y0: float, dist: float) -> None:
    cdp.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y0}]})
    for i in range(1, 16):
        cdp.call("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x, "y": y0 - dist * i / 15}]})
        time.sleep(0.015)
    cdp.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    cdp.pump_events(0.6)


def t6_05_mobile_small_screen_scrolls_to_bottom(srv: DualMountStaticServer) -> None:
    """Phones: app height = visible height, hourly weather visible without scrolling, expand button,
    and on a small screen the weather panel and the side drawer scroll to their last element."""
    today_iso = today_paris_iso()
    # Typical phone (visible area 390x664): the whole hourly chart is on screen, no scrolling needed
    with ChromiumCDP(viewport_width=390, viewport_height=664, mobile=True) as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok' && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1")
        geo = cdp.eval_js(
            """(() => { const t = document.getElementById('weather-timeline-container').getBoundingClientRect();
              return { vh: Math.round(visualViewport.height), body: Math.round(document.body.getBoundingClientRect().height),
                       appH: getComputedStyle(document.documentElement).getPropertyValue('--app-h').trim(),
                       chartTop: t.top, chartBottom: t.bottom, chartH: t.height }; })()"""
        )
        assert geo["body"] == geo["vh"] and geo["appH"] == f"{geo['vh']}px", f"App must use the visible height: {geo}"
        assert geo["chartBottom"] <= geo["vh"] + 1 and geo["chartTop"] > 0, f"Hourly weather not fully visible: {geo}"
        assert cdp.eval_js("getComputedStyle(document.getElementById('expand-panel-btn')).display") != "none"
        cdp.eval_js("document.getElementById('expand-panel-btn').click()")
        cdp.pump_events(0.4)
        big = cdp.eval_js(
            "(() => { const t = document.getElementById('weather-timeline-container').getBoundingClientRect();"
            " return { h: t.height, bottom: t.bottom, label: document.getElementById('expand-panel-label').textContent,"
            " temps: document.querySelectorAll('#weather-timeline-svg .mg-temp').length }; })()"
        )
        assert big["h"] >= geo["chartH"] * 1.5 and big["bottom"] <= geo["vh"] + 1, f"Expanded chart: {big} vs {geo}"
        assert "Réduire" in big["label"] and big["temps"] >= 1, big
        assert_no_js_errors(cdp)

    # Small phone (375x560) with real touch events
    with ChromiumCDP(viewport_width=375, viewport_height=560, mobile=True) as cdp:
        cdp.call("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5})
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok' && document.querySelectorAll('#weather-timeline-svg .mg-temp').length >= 1")
        vh = cdp.eval_js("innerHeight")
        assert cdp.eval_js("document.documentElement.scrollWidth") <= 375, "horizontal overflow"
        for _ in range(3):
            _touch_swipe_up(cdp, 330, vh - 40, 220)
        body = cdp.eval_js(
            """(() => { const b = document.getElementById('elevation-body');
              const last = document.getElementById('weather-map-time').getBoundingClientRect();
              return { top: b.scrollTop, max: b.scrollHeight - b.clientHeight, lastBottom: last.bottom }; })()"""
        )
        assert body["top"] >= body["max"] - 2, f"Weather panel did not scroll to the end: {body}"
        assert body["lastBottom"] <= vh + 1, f"Last weather line still below the screen: {body}"
        cdp.eval_js("document.getElementById('mobile-menu-btn').click()")
        cdp.pump_events(0.5)
        for _ in range(8):
            _touch_swipe_up(cdp, 150, vh - 60, 380)
        drawer = cdp.eval_js(
            """(() => { const d = document.getElementById('sidebar');
              const g = document.getElementById('download-gpx-btn').getBoundingClientRect();
              return { top: d.scrollTop, max: d.scrollHeight - d.clientHeight, gpxBottom: g.bottom }; })()"""
        )
        assert drawer["top"] >= drawer["max"] - 2, f"Drawer did not scroll to the end: {drawer}"
        assert drawer["gpxBottom"] <= vh + 1, f"GPX button not reachable on mobile: {drawer}"
        assert_no_js_errors(cdp)

    # Landscape phone (844x390): the map keeps some room, the panel scrolls
    with ChromiumCDP(viewport_width=844, viewport_height=390, mobile=True) as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        land = cdp.eval_js(
            "(() => { const m = document.getElementById('map').getBoundingClientRect();"
            " const b = document.getElementById('elevation-body'); return { mapH: m.height, scrollable: b.scrollHeight > b.clientHeight,"
            " overflowY: getComputedStyle(b).overflowY }; })()"
        )
        assert land["mapH"] >= 100 and land["overflowY"] == "auto", f"Landscape layout: {land}"
        assert_no_js_errors(cdp)


def t6_06_meteogram_cloud_section_iso0_codes(srv: DualMountStaticServer) -> None:
    """Vertical cloud section (pressure levels), freezing level, WMO-code icons, symbol strip."""
    today_iso = today_paris_iso()
    payload = build_open_meteo_payload(
        today_iso,
        days_override={2: {"snowfall_sum": 6.0, "rain_sum": 0.0, "showers_sum": 0.0}},
    )
    levels = [1000, 975, 950, 925, 900, 850, 800, 700, 600, 500, 400, 300, 250, 200]
    cloud_requests: list[str] = []

    def cloud_payload(url: str) -> list[dict]:
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        start, end = q["start_date"][0], q["end_date"][0]
        times = []
        d = start
        while d <= end:
            times += [f"{d}T{h:02d}:00" for h in range(24)]
            d = add_days_iso(d, 1)
        hourly = {"time": times}
        for lvl in levels:
            # thick low cloud deck (850-1000 hPa), clear above
            hourly[f"cloud_cover_{lvl}hPa"] = [95 if lvl >= 850 else 0 for _ in times]
        n = len(q["latitude"][0].split(","))
        return [{"utc_offset_seconds": 3600, "hourly": hourly}] * n

    def handler(client: ChromiumCDP, params: dict) -> None:
        url = params["request"]["url"]
        req_id = params["requestId"]
        if "api.open-meteo.com" in url:
            if "cloud_cover_1000hPa" in url:
                cloud_requests.append(url)
                client.fulfill_json(req_id, cloud_payload(url))
            else:
                client.fulfill_json(req_id, payload)
        elif "brouter.de" in url:
            client.fulfill_json(req_id, build_brouter_echo(url))
        else:
            client.continue_request(req_id)

    with ChromiumCDP(viewport_width=1440, viewport_height=1000) as cdp:
        cdp.set_fetch_routes(
            [
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        set_date_input(cdp, "#start-date-input", add_days_iso(today_iso, 1))
        cdp.wait_for_js("document.querySelector('#weather-timeline-svg .mg-clouds') !== null", timeout=15)
        info = cdp.eval_js(
            """(() => { const q = c => document.querySelectorAll('#weather-timeline-svg .' + c);
              const img = q('mg-clouds')[0];
              return { href: (img.getAttribute('href') || '').slice(0, 22), iso0: q('mg-iso0').length,
                terrain: q('mg-terrain').length, feels: q('mg-feels').length,
                snowIcons: [...q('mg-icon')].filter(i => i.dataset.precip === 'snow').length,
                marks: [...q('mg-mark')].map(m => m.textContent).join(''),
                dates: [...q('mg-date')].map(d => d.textContent),
                legend: document.getElementById('meteogram-legend').textContent }; })()"""
        )
        assert info["href"] == "data:image/png;base64,", info
        assert info["iso0"] >= 1 and info["terrain"] == 1 and info["feels"] >= 1, info
        assert info["snowIcons"] >= 1 and "✱" in info["marks"], info
        assert len(info["dates"]) == 3 and all(re.match(r"^\w+ \d\d\.\d\d$", d) for d in info["dates"]), info
        assert "90 %" in info["legend"] and "iso 0 °C" in info["legend"], info
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(cloud_requests[-1]).query)
        assert q["start_date"] == [add_days_iso(today_iso, 1)], q
        # the low cloud deck is painted at the bottom of the section, the sky above stays clear
        alpha = cdp.eval_js(
            """(async () => { const img = new Image(); img.src = document.querySelector('#weather-timeline-svg .mg-clouds').getAttribute('href');
              await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
              const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0); const x = Math.floor(img.width / 2);
              return { low: ctx.getImageData(x, img.height - 5, 1, 1).data[3], high: ctx.getImageData(x, 3, 1, 1).data[3] }; })()"""
        )
        assert alpha["low"] > 150 and alpha["high"] == 0, alpha
        hover_elevation_fraction(cdp, 0.5)
        ro = get_combined_readout(cdp)
        assert "iso 0°" in ro and re.search(r"J2 [^·]+ · \d\d:\d\d", ro), ro
        assert_no_js_errors(cdp)


def t6_07_search_with_ai_assistance(srv: DualMountStaticServer) -> None:
    """AI option: login required, AI summary + advice, AI score and verdict on cards and detail,
    and a plain search when the option is unchecked."""
    today_iso = today_paris_iso()
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_subpath)
        wait_lure_ready(cdp)
        cdp.wait_for_js("document.querySelector('#account-box [data-action=\"open-login\"]')", timeout=10)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"search\"]').click()")
        cdp.wait_for_js("document.getElementById('search-form') !== null")
        anon = cdp.eval_js(
            "(() => { const c = document.querySelector('#search-form input[name=\"useAi\"]');"
            " return { exists: !!c, disabled: c?.disabled, login: !!document.querySelector('#search-form [data-action=\"open-login\"]') }; })()"
        )
        assert anon == {"exists": True, "disabled": True, "login": True}, anon
        _login_via_modal(cdp)
        cdp.wait_for_js("document.querySelector('#search-form input[name=\"useAi\"]')?.disabled === false", timeout=10)
        assert cdp.eval_js("document.querySelector('#search-form input[name=\"useAi\"]').checked")
        cdp.eval_js(
            "(() => { const f = document.getElementById('search-form'); f.days.value = '2';"
            " f.description.value = 'boucle avec sommet, bivouac près d\\'une source'; f.requestSubmit(); })()"
        )
        cdp.wait_for_js("document.querySelectorAll('.search-result-card').length === 1", timeout=20)
        res = cdp.eval_js(
            """(() => ({ summary: document.getElementById('search-ai-summary')?.textContent || '',
              score: document.querySelector('.search-result-card .search-ai-score')?.textContent || '',
              card: document.querySelector('.search-result-card').textContent }))()"""
        )
        assert "Compris" in res["summary"] and "Conseil" in res["summary"], res
        assert "87" in res["score"] and "Belle boucle par le Mont Test" in res["card"], res
        cdp.eval_js("document.querySelector('.search-result-card').click()")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Avis de l')", timeout=15)
        detail = cdp.eval_js("document.getElementById('sidebar-content').textContent")
        assert "87/100" in detail and "Source au bivouac" in detail and "Dernier jour plus long" in detail
        # unchecked option -> plain search
        cdp.eval_js("document.querySelector('[data-nav-tab=\"search\"]').click()")
        cdp.wait_for_js("document.getElementById('search-form') !== null")
        cdp.eval_js(
            "(() => { const f = document.getElementById('search-form'); f.useAi.checked = false; f.requestSubmit(); })()"
        )
        cdp.wait_for_js("document.querySelectorAll('.search-result-card').length === 1 && !document.getElementById('search-progress')", timeout=20)
        assert not cdp.eval_js("!!document.getElementById('search-ai-summary') || !!document.querySelector('.search-ai-score')")
        assert not cdp.eval_js("document.querySelector('#search-form input[name=\"useAi\"]').checked"), "choice is remembered"
        assert_no_js_errors(cdp)


def t6_08_search_selectable_criteria_and_flexibility(srv: DualMountStaticServer) -> None:
    """Selectable criteria chips, tolerance, flexible days, optional D+: sent to the API and
    remembered across reloads."""
    today_iso = today_paris_iso()
    payload = build_open_meteo_payload(today_iso)
    bodies: list[dict] = []

    def handler(client: ChromiumCDP, params: dict) -> None:
        url = params["request"]["url"]
        req_id = params["requestId"]
        if "api.open-meteo.com" in url:
            client.fulfill_json(req_id, payload)
        elif "brouter.de" in url:
            client.fulfill_json(req_id, build_brouter_echo(url))
        else:
            if url.endswith("/api/search") and params["request"].get("method") == "POST":
                bodies.append(json.loads(params["request"].get("postData") or "{}"))
            client.continue_request(req_id)

    with ChromiumCDP(viewport_width=390, viewport_height=844, mobile=True) as cdp:
        cdp.set_fetch_routes(
            [
                {"urlPattern": "*api.open-meteo.com*", "requestStage": "Request"},
                {"urlPattern": "*brouter.de*", "requestStage": "Request"},
                {"urlPattern": "*/api/search", "requestStage": "Request"},
            ],
            handler,
        )
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("selectView('search')")
        cdp.wait_for_js("document.getElementById('search-form') !== null")
        info = cdp.eval_js(
            """(() => ({ chips: document.querySelectorAll('#search-criteria input[name="want"]').length,
              checked: document.querySelectorAll('#search-criteria input[name="want"]:checked').length,
              tol: document.querySelector('#search-form [name="tolerance"]').value,
              dplusOn: document.querySelector('#search-form [name="limitDPlus"]').checked }))()"""
        )
        assert info == {"chips": 13, "checked": 0, "tol": "normal", "dplusOn": True}, info
        # chips are tappable (the visible pill toggles the hidden checkbox)
        for key in ("f:summit", "f:lake", "g:gr", "g:bivouac"):
            cdp.eval_js(f"document.querySelector('#search-criteria input[value=\"{key}\"]').nextElementSibling.click()")
        cdp.eval_js(
            """(() => { const f = document.getElementById('search-form');
              f.tolerance.value = 'flexible'; f.flexDays.checked = true;
              f.limitDPlus.click(); })()"""
        )
        assert cdp.eval_js("document.querySelector('#search-form [name=\"maxDPlusDay\"]').disabled"), "D+ input disabled"
        cdp.pump_events(0.4)  # chip colour transition
        bg = cdp.eval_js(
            "getComputedStyle(document.querySelector('#search-criteria input[value=\"f:summit\"]').nextElementSibling).backgroundColor"
        )
        assert bg not in ("rgb(255, 255, 255)", "rgba(0, 0, 0, 0)"), f"checked chip must be highlighted: {bg}"
        cdp.eval_js("document.getElementById('search-form').requestSubmit()")
        cdp.wait_for_js("document.querySelectorAll('.search-result-card').length === 1", timeout=20)
        assert bodies, "search request not captured"
        body = bodies[-1]
        assert body["wanted"] == {"features": ["summit", "lake", "water"], "flags": ["gr", "bivouac"]}, body["wanted"]
        assert (body["tolerance"], body["flexDays"], body["limitDPlus"]) == ("flexible", True, False), body
        assert cdp.eval_js("document.documentElement.scrollWidth") <= 390, "horizontal overflow"
        # reload: the choices are remembered
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.eval_js("selectView('search')")
        cdp.wait_for_js("document.getElementById('search-form') !== null")
        again = cdp.eval_js(
            """(() => ({ checked: [...document.querySelectorAll('#search-criteria input[name="want"]:checked')].map(i => i.value),
              tol: document.querySelector('#search-form [name="tolerance"]').value,
              flex: document.querySelector('#search-form [name="flexDays"]').checked,
              dplusOff: document.querySelector('#search-form [name="maxDPlusDay"]').disabled }))()"""
        )
        assert again == {"checked": ["f:summit", "f:lake", "g:gr", "g:bivouac"], "tol": "flexible",
                         "flex": True, "dplusOff": True}, again
        assert_no_js_errors(cdp)


# =========================================================================
# TIER 7 — ÉDITION DU TRACÉ AU DOIGT (smartphone)
# =========================================================================
def _map_offset(cdp: ChromiumCDP) -> dict:
    return cdp.eval_js(
        "(() => { const r = document.getElementById('map').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()"
    )


def _touch_tap(cdp: ChromiumCDP, x: float, y: float) -> None:
    cdp.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
    time.sleep(0.05)
    cdp.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    cdp.pump_events(0.5)


def _touch_drag(cdp: ChromiumCDP, x0: float, y0: float, dx: float, dy: float, steps: int = 14) -> None:
    cdp.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x0, "y": y0}]})
    for i in range(1, steps + 1):
        cdp.call(
            "Input.dispatchTouchEvent",
            {"type": "touchMove", "touchPoints": [{"x": x0 + dx * i / steps, "y": y0 + dy * i / steps}]},
        )
        time.sleep(0.02)
    cdp.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    cdp.pump_events(0.5)


def _edit_state(cdp: ChromiumCDP) -> dict:
    return cdp.eval_js(
        """(() => { const e = window.__trackEditor(); if (!e) return null; const s = e.state();
          return { cps: s.controlPoints, pending: s.segments.some(g => g.source === 'pending'), busy: e.isBusy(),
                   markers: e.markerPositions(), stats: document.getElementById('edit-stats').textContent }; })()"""
    )


def _enter_edit(cdp: ChromiumCDP) -> None:
    cdp.wait_for_js("document.querySelector('#hike-actions [data-action=\"edit-track\"]')", timeout=10)
    cdp.eval_js("document.querySelector('#hike-actions [data-action=\"edit-track\"]').click()")
    cdp.wait_for_js("window.__trackEditor() && document.body.classList.contains('editing-track')", timeout=5)
    cdp.pump_events(0.8)  # fin de l'animation éventuelle de la carte


def _isolated_via_markers(cdp: ChromiumCDP) -> list[dict]:
    off = _map_offset(cdp)
    ms = _edit_state(cdp)["markers"]
    out = []
    for m in ms:
        if m["kind"] != "via" or not (60 < m["x"] < off["w"] - 60 and 90 < m["y"] < off["h"] - 140):
            continue
        if all(o is m or (o["x"] - m["x"]) ** 2 + (o["y"] - m["y"]) ** 2 > 45 ** 2 for o in ms):
            out.append(m)
    return out


def _drag_first_visible_via(cdp: ChromiumCDP, dx: float = 50, dy: float = -40) -> tuple[int, dict, dict]:
    """Glisse au doigt un point de passage isolé à l'écran ; renvoie (index, avant, après)."""
    cand = _isolated_via_markers(cdp)
    for _ in range(4):
        if cand:
            break
        cdp.eval_js("void window.__trackEditor().zoomIn()")
        cdp.pump_events(0.6)
        cand = _isolated_via_markers(cdp)
    assert cand, f"no isolated via point on screen: {_edit_state(cdp)['markers']}"
    off = _map_offset(cdp)
    m = cand[0]
    before_all = _edit_state(cdp)["cps"]
    before = dict(before_all[m["index"]])
    _touch_drag(cdp, off["x"] + m["x"], off["y"] + m["y"], dx, dy)
    cdp.wait_for_js(
        "(() => { const e = window.__trackEditor(); return e && !e.isBusy() && !e.state().segments.some(g => g.source === 'pending'); })()",
        timeout=10,
    )
    after = _edit_state(cdp)["cps"][m["index"]]
    return m["index"], before, after


def _register_fresh_user(cdp: ChromiumCDP, username: str, password: str) -> None:
    cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
    cdp.wait_for_js("document.querySelector('#login-form [data-action=\"toggle-register\"]')", timeout=10)
    cdp.eval_js("document.querySelector('#login-form [data-action=\"toggle-register\"]').click()")
    cdp.eval_js(
        "(() => { const f = document.getElementById('login-form');"
        f" f.username.value = {json.dumps(username)}; f.password.value = {json.dumps(password)};"
        " f.display_name.value = 'Éditeur'; f.requestSubmit(); })()"
    )
    cdp.wait_for_js("document.getElementById('saved-hikes-list') !== null", timeout=10)


def t7_01_mobile_touch_edit_drag_insert_bivouac_undo(srv: DualMountStaticServer) -> None:
    """Téléphone tactile : glisser un point (re-routage BRouter), toucher le tracé (+1 point),
    « Bivouac ici » (+1 jour), annuler / rétablir, Terminer (1 appel météo), GPX modifié, garde-fou."""
    today_iso = today_paris_iso()
    om_urls: list[str] = []
    br_urls: list[str] = []
    with ChromiumCDP(viewport_width=390, viewport_height=844, mobile=True) as cdp:
        cdp.call("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5})
        setup_standard_mocks(cdp, today_iso, open_meteo_urls=om_urls, brouter_urls=br_urls)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        cdp.wait_for_js("document.getElementById('weather-band')?.dataset.weatherDays === '1:ok 2:ok 3:ok'", timeout=15)
        _enter_edit(cdp)
        ui = cdp.eval_js(
            """(() => ({ drawerClosed: document.getElementById('sidebar').classList.contains('-translate-x-full'),
              toolbar: !document.getElementById('edit-toolbar').classList.contains('hidden'),
              undoDisabled: document.getElementById('edit-undo').disabled }))()"""
        )
        assert ui == {"drawerClosed": True, "toolbar": True, "undoDisabled": True}, ui
        st0 = _edit_state(cdp)
        kinds = [c["kind"] for c in st0["cps"]]
        assert kinds[0] == "start" and kinds[-1] == "end" and kinds.count("bivouac") == 2, kinds
        assert st0["stats"].endswith("3 j"), st0["stats"]
        assert not br_urls, "no routing before the first change"

        # 1) glisser un point au doigt -> les deux tronçons voisins sont re-routés
        idx, before, after = _drag_first_visible_via(cdp)
        assert abs(after["lat"] - before["lat"]) + abs(after["lon"] - before["lon"]) > 1e-4, (before, after)
        assert len(br_urls) == 2, f"2 neighbour segments routed, got {len(br_urls)}"
        assert any(f"{after['lon']:.5f},{after['lat']:.5f}" in u for u in br_urls), (after, br_urls)
        st1 = _edit_state(cdp)
        assert st1["stats"] != st0["stats"], "live stats follow the edit"
        # 2) annuler / rétablir
        cdp.eval_js("document.getElementById('edit-undo').click()")
        cdp.pump_events(0.3)
        assert _edit_state(cdp)["cps"][idx] == before
        cdp.eval_js("document.getElementById('edit-redo').click()")
        cdp.pump_events(0.3)
        assert _edit_state(cdp)["cps"][idx] == after
        # 3) toucher le tracé -> +1 point de passage (sans routage)
        n_before, n_routes = len(_edit_state(cdp)["cps"]), len(br_urls)
        off = _map_offset(cdp)
        seg = None
        for k in range(n_before - 1):
            pt = cdp.eval_js(f"window.__trackEditor().segmentScreenPoint({k})")
            if pt and 40 < pt["x"] < off["w"] - 40 and 90 < pt["y"] < off["h"] - 140:
                seg = (k, pt)
                break
        assert seg, "no track segment on screen"
        _touch_tap(cdp, off["x"] + seg[1]["x"], off["y"] + seg[1]["y"])
        st3 = _edit_state(cdp)
        assert len(st3["cps"]) == n_before + 1, f"tap on track must add a point: {n_before} -> {len(st3['cps'])}"
        new_idx = seg[0] + 1
        assert st3["cps"][new_idx]["kind"] == "via" and len(br_urls) == n_routes
        # 4) toucher le nouveau point -> menu -> « Bivouac ici » = 4 jours
        m = next(x for x in st3["markers"] if x["index"] == new_idx)
        _touch_tap(cdp, off["x"] + m["x"], off["y"] + m["y"])
        cdp.wait_for_js("document.querySelector('.edit-popup [data-edit-act=\"bivouac\"]')", timeout=5)
        cdp.eval_js("document.querySelector('.edit-popup [data-edit-act=\"bivouac\"]').click()")
        cdp.pump_events(0.3)
        st4 = _edit_state(cdp)
        assert st4["cps"][new_idx]["kind"] == "bivouac" and st4["stats"].endswith("4 j"), st4["stats"]
        assert cdp.eval_js("document.documentElement.scrollWidth") <= 390, "horizontal overflow"

        # 5) Terminer -> vue détail sur 4 jours, météo recalculée une seule fois
        n_om = len(om_urls)
        cdp.eval_js("document.getElementById('edit-done').click()")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"zoom-stage\"]').length === 4", timeout=10)
        cdp.wait_for_js("(document.getElementById('weather-band')?.dataset.weatherDays || '').split(' ').filter(Boolean).length === 4", timeout=15)
        cdp.pump_events(0.8)
        assert len(om_urls) == n_om + 1, f"exactly one track-weather call after Terminer: {len(om_urls) - n_om}"
        detail = cdp.eval_js(
            """(() => ({ badge: document.getElementById('sidebar-content').textContent.includes('Tracé modifié'),
              unsaved: !!document.getElementById('edit-unsaved'), editing: document.body.classList.contains('editing-track'),
              bivouacs: document.querySelectorAll('#sidebar-content [data-action="focus-bivouac"]').length }))()"""
        )
        assert detail == {"badge": True, "unsaved": True, "editing": False, "bivouacs": 3}, detail
        # 6) le GPX exporte le tracé modifié (4 jours)
        cdp.eval_js("document.getElementById('download-gpx-btn').click()")
        gpx_path = wait_for_download(cdp.download_dir, "boucle_lure_sentiers_reels.gpx")
        verify_gpx_file(gpx_path, min_wpt=4, expected_trkseg=4)
        # 7) garde-fou : quitter sans enregistrer demande confirmation
        cdp.eval_js("window.__confirms = []; window.confirm = (m) => { window.__confirms.push(m); return false; }")
        cdp.eval_js("selectView('all')")
        cdp.pump_events(0.3)
        assert cdp.eval_js("window.__confirms.length") == 1
        assert cdp.eval_js("!!document.getElementById('edit-unsaved')"), "refused confirm keeps the edited hike"
        cdp.eval_js("window.confirm = () => true")
        cdp.eval_js("selectView('all')")
        cdp.pump_events(0.5)
        cdp.eval_js("selectView('lure')")
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"zoom-stage\"]').length === 3", timeout=10)
        assert not cdp.eval_js("!!document.getElementById('edit-unsaved')"), "discarded edits restore the original"
        # 8) abandon en cours d'édition = tracé d'origine
        _enter_edit(cdp)
        _drag_first_visible_via(cdp)
        cdp.eval_js("document.getElementById('edit-cancel').click()")
        cdp.wait_for_js("!document.body.classList.contains('editing-track')", timeout=5)
        cdp.wait_for_js("document.querySelectorAll('#sidebar-content [data-action=\"zoom-stage\"]').length === 3", timeout=10)
        assert not cdp.eval_js("!!document.getElementById('edit-unsaved')")
        assert_no_js_errors(cdp)


def t7_02_save_edited_hike_update_and_copy(srv: DualMountStaticServer) -> None:
    """Catalogue modifié -> nouvelle rando du profil ; rando du profil modifiée -> mise à jour sur place
    (points de contrôle conservés) ; « Enregistrer une copie » -> 2e rando."""
    today_iso = today_paris_iso()
    user, password = "edit-user", "edit-password-123"
    with ChromiumCDP(viewport_width=390, viewport_height=844, mobile=True) as cdp:
        cdp.call("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5})
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        _register_fresh_user(cdp, user, password)
        cdp.eval_js("selectView('lure')")
        wait_lure_ready(cdp)
        _enter_edit(cdp)
        _drag_first_visible_via(cdp)
        cdp.eval_js("document.getElementById('edit-done').click()")
        cdp.wait_for_js("document.querySelector('#edit-unsaved [data-action=\"save-hike\"]')", timeout=10)
        dist_edited = cdp.eval_js("document.getElementById('sidebar-content').textContent.match(/Distance réelle\\s*([0-9.]+) km/)[1]")
        cdp.eval_js("document.querySelector('#edit-unsaved [data-action=\"save-hike\"]').click()")
        cdp.wait_for_js("String(window.__trackEditor === undefined ? '' : document.querySelector('#sidebar-content h2')?.textContent).includes('(modifiée)')", timeout=15)
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Enregistrée dans le profil')", timeout=10)
        saved_dist = cdp.eval_js("document.getElementById('sidebar-content').textContent.match(/Distance réelle\\s*([0-9.]+) km/)[1]")
        assert saved_dist == dist_edited, (saved_dist, dist_edited)
        # le catalogue garde le tracé d'origine
        orig = cdp.eval_js(
            "(async () => { await selectView('lure'); return document.getElementById('sidebar-content').textContent.match(/Distance réelle\\s*([0-9.]+) km/)[1]; })()"
        )
        assert orig != dist_edited, f"catalogue loop must be restored: {orig} vs {dist_edited} saved={saved_dist}"
        # rouvrir la rando enregistrée, la modifier et mettre à jour sur place (PUT)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("document.querySelectorAll('.saved-hike-card').length === 1", timeout=10)
        cdp.eval_js("document.querySelector('.saved-hike-card').click()")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Enregistrée dans le profil')", timeout=15)
        _enter_edit(cdp)
        n_cps = len(_edit_state(cdp)["cps"])
        _drag_first_visible_via(cdp, dx=-45, dy=35)
        cdp.eval_js("document.getElementById('edit-done').click()")
        cdp.wait_for_js("document.querySelector('#edit-unsaved [data-action=\"save-hike-copy\"]')", timeout=10)
        dist_v2 = cdp.eval_js("document.getElementById('sidebar-content').textContent.match(/Distance réelle\\s*([0-9.]+) km/)[1]")
        cdp.eval_js("document.querySelector('#edit-unsaved [data-action=\"save-hike\"]').click()")
        cdp.wait_for_js("!document.getElementById('edit-unsaved') && document.getElementById('sidebar-content').textContent.includes('Enregistrée dans le profil')", timeout=10)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("document.querySelectorAll('.saved-hike-card').length === 1", timeout=10)
        # copie (POST)
        cdp.eval_js("document.querySelector('.saved-hike-card').click()")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Enregistrée dans le profil')", timeout=15)
        _enter_edit(cdp)
        _drag_first_visible_via(cdp, dx=30, dy=30)
        cdp.eval_js("document.getElementById('edit-done').click()")
        cdp.wait_for_js("document.querySelector('#edit-unsaved [data-action=\"save-hike-copy\"]')", timeout=10)
        cdp.eval_js("document.querySelector('#edit-unsaved [data-action=\"save-hike-copy\"]').click()")
        cdp.wait_for_js("(document.querySelector('#sidebar-content h2')?.textContent || '').includes('(copie)')", timeout=15)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("document.querySelectorAll('.saved-hike-card').length === 2", timeout=10)
        assert_no_js_errors(cdp)

    # Nouveau navigateur : la mise à jour est stockée côté serveur, avec ses points de contrôle
    with ChromiumCDP() as cdp:
        setup_standard_mocks(cdp, today_iso)
        cdp.navigate(srv.base_url_root)
        wait_lure_ready(cdp)
        _login_via_modal(cdp, user, password)
        cdp.eval_js("document.querySelector('[data-nav-tab=\"mine\"]').click()")
        cdp.wait_for_js("document.querySelectorAll('.saved-hike-card').length === 2", timeout=10)
        cdp.eval_js("[...document.querySelectorAll('.saved-hike-card')].find(c => !c.textContent.includes('(copie)')).click()")
        cdp.wait_for_js("document.getElementById('sidebar-content').textContent.includes('Tracé modifié')", timeout=15)
        dist_reload = cdp.eval_js("document.getElementById('sidebar-content').textContent.match(/Distance réelle\\s*([0-9.]+) km/)[1]")
        assert dist_reload == dist_v2, (dist_reload, dist_v2)
        _enter_edit(cdp)
        assert len(_edit_state(cdp)["cps"]) == n_cps, "saved control points are reused"
        cdp.eval_js("document.getElementById('edit-cancel').click()")
        assert_no_js_errors(cdp)


TESTS: list[tuple[int, str, Callable[[DualMountStaticServer], None]]] = [
    # Tier 1 (26)
    (1, "T1-1A-01", t1_1a_01_dist_relative_paths),
    (1, "T1-1A-02", t1_1a_02_dual_mount_http_parity),
    (1, "T1-1A-03", t1_1a_03_subpath_js_module_resolution),
    (1, "T1-1A-04", t1_1a_04_brand_and_landmarks),
    (1, "T1-1A-05", t1_1a_05_cdn_and_tailwind_boot),
    (1, "T1-1B-01", t1_1b_01_default_startup_loop_lure),
    (1, "T1-1B-02", t1_1b_02_global_view),
    (1, "T1-1B-03", t1_1b_03_switch_all_six_loops),
    (1, "T1-1B-04", t1_1b_04_stage_zoom_and_recenter),
    (1, "T1-1B-05", t1_1b_05_mobile_drawer_open_close),
    (1, "T1-1C-01", t1_1c_01_lure_static_geoportail),
    (1, "T1-1C-02", t1_1c_02_non_lure_brouter_primary),
    (1, "T1-1C-03", t1_1c_03_brouter_fail_ign_fallback),
    (1, "T1-1C-04", t1_1c_04_route_caching_session_storage),
    (1, "T1-1C-05", t1_1c_05_layer_switcher_and_ign_key_modal),
    (1, "T1-1D-01", t1_1d_01_bivouac_focus_popup_and_circles),
    (1, "T1-1D-02", t1_1d_02_copy_gps_toast),
    (1, "T1-1D-03", t1_1d_03_gpx_export_xml),
    (1, "T1-1D-04", t1_1d_04_svg_profile_geometry),
    (1, "T1-1D-05", t1_1d_05_svg_hover_and_collapse_toggle),
    (1, "T1-1E-01", t1_1e_01_persistent_start_date_default),
    (1, "T1-1E-02", t1_1e_02_open_meteo_query_contract),
    (1, "T1-1E-03", t1_1e_03_weather_band_metrics_and_alignment),
    (1, "T1-1E-04", t1_1e_04_hover_weather_readout_sync),
    (1, "T1-1E-05", t1_1e_05_live_open_meteo_smoke),
    (1, "T1-1E-06", t1_1e_06_date_updates_stage_cards_and_weather),
    # Tier 2 (26)
    (2, "T2-2A-01", t2_2a_01_missing_trailing_slash_301),
    (2, "T2-2A-02", t2_2a_02_missing_file_404),
    (2, "T2-2A-03", t2_2a_03_path_traversal_rejected),
    (2, "T2-2A-04", t2_2a_04_head_method_support),
    (2, "T2-2A-05", t2_2a_05_zero_root_relative_refs),
    (2, "T2-2B-01", t2_2b_01_rapid_loop_switch_race_guard),
    (2, "T2-2B-02", t2_2b_02_full_offline_routing_fallback),
    (2, "T2-2B-03", t2_2b_03_ign_alti_failure_fallback),
    (2, "T2-2B-04", t2_2b_04_scan25_three_error_auto_fallback),
    (2, "T2-2B-05", t2_2b_05_ign_key_modal_empty_and_cancel_guard),
    (2, "T2-2C-01", t2_2c_01_gpx_xml_all_loops_escaping),
    (2, "T2-2C-02", t2_2c_02_hover_clamped_left_and_right),
    (2, "T2-2C-03", t2_2c_03_touch_move_end_and_empty_touches),
    (2, "T2-2C-04", t2_2c_04_collapse_before_loop_switch_then_expand),
    (2, "T2-2C-05", t2_2c_05_window_resize_proportional_rescale),
    (2, "T2-2D-01", t2_2d_01_past_date_notice),
    (2, "T2-2D-02", t2_2d_02_lower_boundary_today),
    (2, "T2-2D-03", t2_2d_03_upper_valid_boundary_plus_13),
    (2, "T2-2D-04", t2_2d_04_partial_horizon_plus_14),
    (2, "T2-2D-05", t2_2d_05_beyond_horizon_plus_16_and_30),
    (2, "T2-2D-06", t2_2d_06_month_year_leap_rollover),
    (2, "T2-2E-01", t2_2e_01_open_meteo_http_500),
    (2, "T2-2E-02", t2_2e_02_open_meteo_network_offline),
    (2, "T2-2E-03", t2_2e_03_open_meteo_request_count_caching),
    (2, "T2-2E-04", t2_2e_04_stale_async_open_meteo_race_guard),
    (2, "T2-2E-05", t2_2e_05_global_view_clears_weather_band),
    # Tier 3 (6)
    (3, "T3-01", t3_01_subpath_x_date_persistence_x_loop_switch),
    (3, "T3-02", t3_02_partial_horizon_x_svg_hover),
    (3, "T3-03", t3_03_weather_500_x_gpx_bivouac_hover),
    (3, "T3-04", t3_04_collapse_x_weather_alignment_x_resize),
    (3, "T3-05", t3_05_route_and_weather_cache_roundtrip_multi_loop),
    (3, "T3-06", t3_06_scan25_fallback_x_ign_key_override_x_weather),
    # Tier 4 (5)
    (4, "T4-01", t4_01_desktop_subpath_live_open_meteo_journey),
    (4, "T4-02", t4_02_desktop_multi_loop_date_shift_cache),
    (4, "T4-03", t4_03_desktop_horizon_planning_boundaries),
    (4, "T4-04", t4_04_desktop_degraded_network_resilience),
    (4, "T4-05", t4_05_mobile_field_hiker_touch_journey),
    # Tier 5 (5)
    (5, "T5-01", t5_01_open_meteo_500_and_200_error_retry_recovery),
    (5, "T5-02", t5_02_cleared_invalid_start_date_hover_switch_recovery),
    (5, "T5-03", t5_03_corrupted_session_storage_cache_recovery),
    (5, "T5-04", t5_04_collapsed_panel_asymmetric_loop_weather_cols),
    (5, "T5-05", t5_05_weather_inflight_dedup_mobile_date_btn_ign_x_global_popup),
    (6, "T6-01", t6_01_accounts_and_per_user_persistence),
    (6, "T6-02", t6_02_search_flow_n_day_result_and_save),
    (6, "T6-03", t6_03_hourly_track_weather_timeline_and_exact_hover),
    (6, "T6-04", t6_04_weather_map_layers),
    (6, "T6-05", t6_05_mobile_small_screen_scrolls_to_bottom),
    (6, "T6-06", t6_06_meteogram_cloud_section_iso0_codes),
    (6, "T6-07", t6_07_search_with_ai_assistance),
    (6, "T6-08", t6_08_search_selectable_criteria_and_flexibility),
    (7, "T7-01", t7_01_mobile_touch_edit_drag_insert_bivouac_undo),
    (7, "T7-02", t7_02_save_edited_hike_update_and_copy),
]


def main() -> int:
    parser = argparse.ArgumentParser(description="Run hike-planner opaque-box E2E tests (Tiers 1-6)")
    parser.add_argument("--tier", choices=["1", "2", "3", "4", "5", "6", "7", "all"], default="all", help="Tier to execute")
    parser.add_argument("--filter", default="", help="Run only tests whose ID contains this substring")
    args = parser.parse_args()

    selected = [
        (tier, tid, fn)
        for tier, tid, fn in TESTS
        if (args.tier == "all" or str(tier) == args.tier)
        and (not args.filter or args.filter.lower() in tid.lower())
    ]
    if not selected:
        print(f"No tests matched --tier {args.tier} --filter {args.filter!r}")
        return 2

    passed = 0
    failed = 0
    failures: list[tuple[str, str]] = []
    t0_all = time.monotonic()

    with DualMountStaticServer(DIST_DIR) as srv:
        print(f"Serving dist/ on {srv.base_url_root} and {srv.base_url_subpath} ({len(selected)} tests)")
        for tier, tid, fn in selected:
            t0 = time.monotonic()
            try:
                fn(srv)
                dt = time.monotonic() - t0
                print(f"[PASS] [Tier {tier}] {tid} ({dt:.2f}s)")
                passed += 1
            except Exception as exc:
                dt = time.monotonic() - t0
                msg = f"{type(exc).__name__}: {exc}"
                print(f"[FAIL] [Tier {tier}] {tid} ({dt:.2f}s) -> {msg}")
                failed += 1
                failures.append((tid, msg))

    total_dt = time.monotonic() - t0_all
    print(f"\nSummary: {passed} passed, {failed} failed, {len(selected)} total in {total_dt:.2f}s")
    if failures:
        print("Failures:")
        for tid, msg in failures:
            print(f"  - {tid}: {msg}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
