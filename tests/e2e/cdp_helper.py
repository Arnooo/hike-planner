#!/usr/bin/env python3
"""
Opaque-box E2E test infrastructure for hike-planner:
- DualMountStaticServer: serves dist/ simultaneously at / and /hike-planner/
- ChromiumCDP: drives headless /usr/bin/chromium over CDP WebSocket
- Input, Open-Meteo, BRouter, IGN payload & DOM helpers
"""

from __future__ import annotations

import base64
import datetime
import http.server
import json
import os
import posixpath
import shutil
import socketserver
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable
from zoneinfo import ZoneInfo

import websocket

REPO_ROOT = Path(__file__).resolve().parents[2]
DIST_DIR = REPO_ROOT / "dist"
SERVER_DIR = REPO_ROOT / "server"

E2E_USER = "e2e"
E2E_PASSWORD = "e2e-password-123"


def _fake_search_result(params: dict[str, Any]) -> dict[str, Any]:
    """Deterministic search result (2-day loop near the chosen place) for E2E tests."""
    import math as _m

    origin = params.get("origin") or {"lat": 43.6945, "lon": 5.503, "name": "Pertuis"}
    lat0, lon0 = float(origin["lat"]) + 0.12, float(origin["lon"]) + 0.05
    days = int(params.get("days", 2) or 2)
    pts = []
    n = 120
    for i in range(n + 1):
        ang = 2 * _m.pi * i / n
        pts.append([round(lat0 + 0.05 * _m.cos(ang), 5), round(lon0 + 0.07 * _m.sin(ang), 5),
                    round(600 + 500 * _m.sin(ang) ** 2)])
    per = n // days
    stages = []
    for d in range(days):
        seg = pts[d * per : (n + 1) if d == days - 1 else (d + 1) * per + 1]
        stages.append({"day": d + 1, "color": ["#2563eb", "#ea580c", "#16a34a", "#9333ea"][d % 4],
                       "title": f"Jour {d + 1} — étape test", "points": seg})
    ring = [[lon0 + 0.4 * _m.cos(a / 10), lat0 + 0.3 * _m.sin(a / 10)] for a in range(63)]
    hike = {
        "schema": 1, "title": "Boucle E2E du Mont Test", "shortName": "Mont Test",
        "subtitle": "Boucle · départ Testville", "driveTime": "~35 min de " + origin.get("name", "?"),
        "driveMinutes": 35, "kind": "loop", "color": "#dc2626", "tips": "Correspond au test.",
        "start": {"name": "Testville", "coords": pts[0], "desc": "Départ test"},
        "summit": {"name": "Mont Test", "coords": max(pts, key=lambda p: p[2]), "desc": "Sommet"},
        "bivouacs": [{"num": d + 1, "name": f"Bivouac {d + 1}", "desc": "Source proche",
                      "color": "#2563eb", "coords": stages[d]["points"][-1]} for d in range(days - 1)],
        "stages": stages,
        "stats": {"distanceKm": 37.4, "dPlus": 1500, "dMinus": 1500, "altMin": 600, "altMax": 1100},
        "source": {"type": "osm", "label": "Itinéraire balisé OSM",
                   "cls": "bg-emerald-100 text-emerald-800 border-emerald-200"},
        "search": {"score": 120.5, "reasons": ["Sommets : Mont Test"], "violations": [],
                   "matches": {"summits": ["Mont Test"], "lakes": [], "waterPoints": 2,
                               "waterfalls": 0, "bivouacWater": [True] * (days - 1)}},
        "notes": "",
    }
    ai = {"enabled": False, "summary": None, "overall": None, "error": params.get("_aiNote")}
    if params.get("_ai") is True:  # simulated Gemini assistance (no network in E2E)
        ai = {"enabled": True, "model": "simulated", "error": None,
              "summary": "Boucle avec un sommet, bivouac près d'une source (simulé).",
              "overall": "La boucle du Mont Test coche toutes les cases."}
        hike["search"]["ai"] = {"score": 87, "verdict": "Belle boucle par le Mont Test, eau aux bivouacs.",
                                "pros": ["Sommet panoramique", "Source au bivouac"],
                                "cons": ["Dernier jour plus long"]}
    return {"criteria": {**params, "prefs": {"labels": ["Sommets / panoramas"]}, "ai": ai},
            "isochrone": ring, "isochroneSource": "IGN (temps de route réel)",
            "results": [hike], "message": None}


def start_embedded_api() -> tuple[Any, Any, Path]:
    """Real hike_server app (temp SQLite, seeded E2E user, fake search) on a free port."""
    import sys as _sys

    if str(SERVER_DIR) not in _sys.path:
        _sys.path.insert(0, str(SERVER_DIR))
    from hike_server.app import make_server as _make_api
    from hike_server.db import Store as _Store

    tmp = Path(tempfile.mkdtemp(prefix="hike_e2e_api_"))
    store = _Store(tmp / "e2e.db")
    store.create_user(E2E_USER, E2E_PASSWORD, "Testeur E2E")

    def runner(params: dict[str, Any], progress: Callable[[str, float], None]) -> dict[str, Any]:
        progress("Recherche simulée…", 0.5)
        time.sleep(0.2)
        return _fake_search_result(params)

    api_server = _make_api("127.0.0.1", 0, store, search_runner=runner, ai_enabled=True)
    threading.Thread(target=api_server.serve_forever, daemon=True).start()
    return api_server, store, tmp
CHROMIUM_BIN = "/usr/bin/chromium"
PARIS_TZ = ZoneInfo("Europe/Paris")

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".gpx": "application/gpx+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
}


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class DualMountStaticServer:
    """
    Serves `dist_dir` simultaneously at `/` and `/hike-planner/` with:
    - 301 redirect from `/hike-planner` -> `/hike-planner/`
    - Path traversal protection (`403`)
    - Explicit MIME types (`application/javascript; charset=utf-8` for `.js`)
    - Thread-safe request log `[(method, path, status), ...]`
    """

    def __init__(self, dist_dir: Path = DIST_DIR, host: str = "127.0.0.1", port: int = 0) -> None:
        self.dist_dir = dist_dir.resolve()
        self.host = host
        self._lock = threading.Lock()
        self.request_log: list[tuple[str, str, int]] = []
        self.api_server, self.api_store, self._api_tmp = start_embedded_api()
        self.api_port = int(self.api_server.server_address[1])
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _record(self, method: str, path: str, status: int) -> None:
                with outer._lock:
                    outer.request_log.append((method, path, status))

            def _send_response_bytes(
                self,
                method: str,
                raw_path: str,
                status: int,
                body: bytes = b"",
                content_type: str = "text/plain; charset=utf-8",
                extra_headers: dict[str, str] | None = None,
            ) -> None:
                self._record(method, raw_path, status)
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                if extra_headers:
                    for k, v in extra_headers.items():
                        self.send_header(k, v)
                self.end_headers()
                if method != "HEAD" and body:
                    self.wfile.write(body)

            def _proxy_api(self, method: str, raw_path: str) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else None
                headers = {
                    k: v for k, v in self.headers.items()
                    if k.lower() in ("cookie", "content-type", "x-requested-with", "accept")
                }
                req = urllib.request.Request(
                    f"http://127.0.0.1:{outer.api_port}{self.path}",
                    data=body, method=method, headers=headers,
                )
                try:
                    with urllib.request.urlopen(req, timeout=20) as resp:
                        status, resp_headers, data = resp.status, resp.headers, resp.read()
                except urllib.error.HTTPError as exc:
                    status, resp_headers, data = exc.code, exc.headers, exc.read()
                extra = {}
                if resp_headers.get("Set-Cookie"):
                    extra["Set-Cookie"] = resp_headers["Set-Cookie"]
                self._send_response_bytes(
                    method, raw_path, status, data,
                    resp_headers.get("Content-Type") or "application/json", extra,
                )

            def _handle_request(self, method: str) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                raw_path = urllib.parse.unquote(parsed.path)

                if raw_path.startswith("/api/") or raw_path.startswith("/hike-planner/api/"):
                    self._proxy_api(method, raw_path)
                    return
                if method not in ("GET", "HEAD"):
                    self._send_response_bytes(method, raw_path, 405, b"Method Not Allowed")
                    return

                if raw_path == "/hike-planner":
                    self._send_response_bytes(
                        method,
                        raw_path,
                        301,
                        b"",
                        "text/html; charset=utf-8",
                        {"Location": "/hike-planner/"},
                    )
                    return

                # Explicit path traversal check before normalization
                segments = [seg for seg in raw_path.split("/") if seg]
                if ".." in segments or "\\" in raw_path:
                    self._send_response_bytes(method, raw_path, 403, b"Forbidden")
                    return

                if raw_path == "/" or raw_path == "/hike-planner/":
                    rel = "index.html"
                elif raw_path.startswith("/hike-planner/"):
                    rel = raw_path[len("/hike-planner/"):]
                elif raw_path.startswith("/"):
                    rel = raw_path[1:]
                else:
                    self._send_response_bytes(method, raw_path, 404, b"Not Found")
                    return

                if rel == "" or rel.endswith("/"):
                    rel = rel + "index.html"

                norm_rel = posixpath.normpath(rel)
                if norm_rel.startswith("..") or norm_rel.startswith("/"):
                    self._send_response_bytes(method, raw_path, 403, b"Forbidden")
                    return

                target = (outer.dist_dir / norm_rel).resolve()
                if not target.is_relative_to(outer.dist_dir):
                    self._send_response_bytes(method, raw_path, 403, b"Forbidden")
                    return

                if not target.exists() or not target.is_file():
                    self._send_response_bytes(method, raw_path, 404, b"Not Found")
                    return

                mime = MIME_TYPES.get(target.suffix.lower(), "application/octet-stream")
                data = target.read_bytes()
                self._send_response_bytes(method, raw_path, 200, data, mime)

            def do_GET(self) -> None:
                self._handle_request("GET")

            def do_HEAD(self) -> None:
                self._handle_request("HEAD")

            def do_POST(self) -> None:
                self._handle_request("POST")

            def do_PUT(self) -> None:
                self._handle_request("PUT")

            def do_DELETE(self) -> None:
                self._handle_request("DELETE")

        self._server = _ThreadedHTTPServer((host, port), Handler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    @property
    def base_url_root(self) -> str:
        return f"http://{self.host}:{self.port}/"

    @property
    def base_url_subpath(self) -> str:
        return f"http://{self.host}:{self.port}/hike-planner/"

    def clear_log(self) -> None:
        with self._lock:
            self.request_log.clear()

    def get_log(self) -> list[tuple[str, str, int]]:
        with self._lock:
            return list(self.request_log)

    def close(self) -> None:
        try:
            self._server.shutdown()
        finally:
            self._server.server_close()
            self.api_server.shutdown()
            self.api_server.server_close()
            shutil.rmtree(self._api_tmp, ignore_errors=True)

    def __enter__(self) -> DualMountStaticServer:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()


class CDPError(RuntimeError):
    """Raised on CDP protocol/evaluation/timeout failures."""


class ChromiumCDP:
    """
    Headless Chromium CDP client over RFC 6455 WebSocket with:
    - Console error, JS exception, Log error, and Network lifecycle recording
    - Non-blocking targeted Fetch.enable interception + delayed async fulfillment
    - Browser.setDownloadBehavior support for GPX download verification
    """

    def __init__(
        self,
        viewport_width: int = 1440,
        viewport_height: int = 900,
        mobile: bool = False,
        chromium_bin: str = CHROMIUM_BIN,
    ) -> None:
        self.chromium_bin = chromium_bin
        self.user_data_dir = Path(tempfile.mkdtemp(prefix="hike_cdp_profile_"))
        self.download_dir = Path(tempfile.mkdtemp(prefix="hike_cdp_dl_"))
        self._proc: subprocess.Popen[bytes] | None = None
        self._ws: websocket.WebSocket | None = None
        self._send_lock = threading.Lock()
        self._next_id = 1
        self._ignored_ack_ids: set[int] = set()
        self._timers: list[threading.Timer] = []
        self._closed = False

        self._fetch_handler: Callable[[ChromiumCDP, dict[str, Any]], None] | None = None
        self.intercepted_urls: list[str] = []

        self.console_errors: list[str] = []
        self.exceptions: list[str] = []
        self.log_errors: list[dict[str, Any]] = []
        self.requests: list[dict[str, Any]] = []
        self.responses: list[dict[str, Any]] = []
        self.failed_requests: list[dict[str, Any]] = []
        self._load_event_fired = False

        self._launch(viewport_width, viewport_height, mobile)

    def _launch(self, width: int, height: int, mobile: bool) -> None:
        cmd = [
            self.chromium_bin,
            "--headless",
            "--no-sandbox",
            "--disable-gpu",
            "--enable-unsafe-swiftshader",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--remote-debugging-port=0",
            f"--user-data-dir={self.user_data_dir}",
            "about:blank",
        ]
        self._proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        port_file = self.user_data_dir / "DevToolsActivePort"
        deadline = time.monotonic() + 12.0
        port: int | None = None
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                raise CDPError(f"Chromium exited prematurely with code {self._proc.returncode}")
            if port_file.exists():
                lines = port_file.read_text(encoding="utf-8", errors="replace").splitlines()
                if lines and lines[0].strip().isdigit():
                    port = int(lines[0].strip())
                    break
            time.sleep(0.05)
        if port is None:
            raise CDPError("Timed out waiting for DevToolsActivePort")

        ws_url: str | None = None
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2.0) as resp:
                    targets = json.loads(resp.read().decode("utf-8"))
                for t in targets:
                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                        ws_url = t["webSocketDebuggerUrl"]
                        break
                if ws_url:
                    break
            except Exception:
                pass
            time.sleep(0.05)

        if not ws_url:
            raise CDPError("Could not discover page WebSocket debugger URL")

        self._ws = websocket.create_connection(ws_url, timeout=15.0)
        self._ws.settimeout(0.25)

        self.call("Page.enable")
        self.call("Runtime.enable")
        self.call("Network.enable")
        self.call("Log.enable")
        self.call(
            "Browser.setDownloadBehavior",
            {"behavior": "allow", "downloadPath": str(self.download_dir)},
        )
        self.set_viewport(width, height, mobile=mobile)
        if mobile:
            self.call("Emulation.setTouchEmulationEnabled", {"enabled": True})

    def set_viewport(self, width: int, height: int, mobile: bool = False) -> None:
        self.call(
            "Emulation.setDeviceMetricsOverride",
            {
                "width": int(width),
                "height": int(height),
                "deviceScaleFactor": 2 if mobile else 1,
                "mobile": bool(mobile),
            },
        )

    def clear_events(self) -> None:
        self.console_errors.clear()
        self.exceptions.clear()
        self.log_errors.clear()
        self.requests.clear()
        self.responses.clear()
        self.failed_requests.clear()
        self.intercepted_urls.clear()

    def _allocate_id(self) -> int:
        with self._send_lock:
            cmd_id = self._next_id
            self._next_id += 1
            return cmd_id

    def _send_raw(self, payload: dict[str, Any]) -> None:
        if self._closed or self._ws is None:
            return
        msg = json.dumps(payload)
        with self._send_lock:
            if not self._closed and self._ws is not None:
                self._ws.send(msg)

    def _send_async(self, method: str, params: dict[str, Any] | None = None) -> int:
        cmd_id = self._allocate_id()
        self._ignored_ack_ids.add(cmd_id)
        self._send_raw({"id": cmd_id, "method": method, "params": params or {}})
        return cmd_id

    def _handle_event(self, msg: dict[str, Any]) -> None:
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "Page.loadEventFired":
            self._load_event_fired = True
        elif method == "Runtime.consoleAPICalled":
            if params.get("type") == "error":
                args = params.get("args") or []
                parts = []
                for a in args:
                    if "value" in a:
                        parts.append(str(a["value"]))
                    elif "description" in a:
                        parts.append(str(a["description"]))
                self.console_errors.append(" ".join(parts) or "console.error")
        elif method == "Runtime.exceptionThrown":
            details = params.get("exceptionDetails") or {}
            exc = details.get("exception") or {}
            text = exc.get("description") or details.get("text") or "Uncaught exception"
            self.exceptions.append(str(text))
        elif method == "Log.entryAdded":
            entry = params.get("entry") or {}
            if entry.get("level") == "error":
                self.log_errors.append(
                    {
                        "text": entry.get("text", ""),
                        "url": entry.get("url", ""),
                        "source": entry.get("source", ""),
                    }
                )
        elif method == "Network.requestWillBeSent":
            req = params.get("request") or {}
            self.requests.append(
                {
                    "requestId": params.get("requestId"),
                    "url": req.get("url", ""),
                    "method": req.get("method", "GET"),
                }
            )
        elif method == "Network.responseReceived":
            resp = params.get("response") or {}
            self.responses.append(
                {
                    "requestId": params.get("requestId"),
                    "url": resp.get("url", ""),
                    "status": resp.get("status"),
                    "mimeType": resp.get("mimeType", ""),
                }
            )
        elif method == "Network.loadingFailed":
            self.failed_requests.append(
                {
                    "requestId": params.get("requestId"),
                    "errorText": params.get("errorText", ""),
                }
            )
        elif method == "Fetch.requestPaused":
            req = params.get("request") or {}
            url = req.get("url", "")
            self.intercepted_urls.append(url)
            if self._fetch_handler is not None:
                try:
                    self._fetch_handler(self, params)
                except Exception:
                    self.continue_request(params["requestId"])
            else:
                self.continue_request(params["requestId"])

    def call(self, method: str, params: dict[str, Any] | None = None, timeout: float = 15.0) -> dict[str, Any]:
        if self._ws is None:
            raise CDPError("CDP WebSocket is closed")
        cmd_id = self._allocate_id()
        self._send_raw({"id": cmd_id, "method": method, "params": params or {}})

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                raw = self._ws.recv()
            except websocket.WebSocketTimeoutException:
                continue
            except Exception as exc:
                raise CDPError(f"WebSocket recv failed during {method}: {exc}") from exc

            if not raw:
                continue
            msg = json.loads(raw)
            if "id" in msg:
                msg_id = msg["id"]
                if msg_id in self._ignored_ack_ids:
                    self._ignored_ack_ids.discard(msg_id)
                    continue
                if msg_id == cmd_id:
                    if "error" in msg:
                        raise CDPError(f"CDP error in {method}: {msg['error']}")
                    return msg.get("result") or {}
            else:
                self._handle_event(msg)

        raise CDPError(f"Timed out waiting for CDP response to {method}")

    def pump_events(self, duration_s: float = 0.2) -> None:
        if self._ws is None or self._closed:
            return
        deadline = time.monotonic() + duration_s
        while time.monotonic() < deadline:
            try:
                raw = self._ws.recv()
            except websocket.WebSocketTimeoutException:
                continue
            except Exception:
                break
            if not raw:
                continue
            msg = json.loads(raw)
            if "id" in msg:
                self._ignored_ack_ids.discard(msg["id"])
            else:
                self._handle_event(msg)

    def set_fetch_routes(
        self,
        patterns: list[dict[str, str]],
        handler: Callable[[ChromiumCDP, dict[str, Any]], None],
    ) -> None:
        self._fetch_handler = handler
        self.call("Fetch.enable", {"patterns": patterns})

    def disable_fetch(self) -> None:
        self._fetch_handler = None
        try:
            self.call("Fetch.disable")
        except CDPError:
            pass

    def fulfill_json(
        self,
        request_id: str,
        payload: Any,
        status: int = 200,
        headers: dict[str, str] | None = None,
    ) -> None:
        body_bytes = json.dumps(payload).encode("utf-8")
        hdrs = {
            "Content-Type": "application/json; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
        }
        if headers:
            hdrs.update(headers)
        self._send_async(
            "Fetch.fulfillRequest",
            {
                "requestId": request_id,
                "responseCode": status,
                "responseHeaders": [{"name": k, "value": v} for k, v in hdrs.items()],
                "body": base64.b64encode(body_bytes).decode("ascii"),
            },
        )

    def fulfill_text(
        self,
        request_id: str,
        text: str,
        status: int = 200,
        content_type: str = "text/plain; charset=utf-8",
    ) -> None:
        body_bytes = text.encode("utf-8")
        hdrs = {
            "Content-Type": content_type,
            "Access-Control-Allow-Origin": "*",
        }
        self._send_async(
            "Fetch.fulfillRequest",
            {
                "requestId": request_id,
                "responseCode": status,
                "responseHeaders": [{"name": k, "value": v} for k, v in hdrs.items()],
                "body": base64.b64encode(body_bytes).decode("ascii"),
            },
        )

    def fulfill_json_delayed(
        self,
        request_id: str,
        payload: Any,
        delay_s: float = 0.8,
        status: int = 200,
    ) -> None:
        timer = threading.Timer(delay_s, self.fulfill_json, args=(request_id, payload, status))
        timer.daemon = True
        self._timers.append(timer)
        timer.start()

    def fail_request(self, request_id: str, reason: str = "InternetDisconnected") -> None:
        self._send_async(
            "Fetch.failRequest",
            {"requestId": request_id, "errorReason": reason},
        )

    def continue_request(self, request_id: str) -> None:
        self._send_async("Fetch.continueRequest", {"requestId": request_id})

    def navigate(self, url: str, timeout: float = 15.0) -> None:
        self._load_event_fired = False
        self.call("Page.navigate", {"url": url}, timeout=timeout)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump_events(0.08)
            if self._load_event_fired:
                try:
                    ready = self.eval_js("document.readyState", await_promise=False)
                    if ready == "complete":
                        return
                except CDPError:
                    pass

    def eval_js(self, expr: str, await_promise: bool = True, timeout: float = 15.0) -> Any:
        res = self.call(
            "Runtime.evaluate",
            {
                "expression": expr,
                "returnByValue": True,
                "awaitPromise": await_promise,
            },
            timeout=timeout,
        )
        if "exceptionDetails" in res:
            exc = res["exceptionDetails"]
            raise CDPError(f"JS evaluation error: {exc}")
        result_obj = res.get("result") or {}
        if result_obj.get("type") == "undefined":
            return None
        return result_obj.get("value")

    def wait_for_js(self, expr: str, timeout: float = 12.0, poll_s: float = 0.05) -> Any:
        deadline = time.monotonic() + timeout
        last_err: Exception | None = None
        while time.monotonic() < deadline:
            self.pump_events(poll_s)
            try:
                val = self.eval_js(f"Boolean({expr})", await_promise=False)
                if val:
                    return val
            except CDPError as exc:
                last_err = exc
        raise CDPError(f"Timed out after {timeout}s waiting for JS: {expr} (last_err={last_err})")

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for t in self._timers:
            t.cancel()
        self._timers.clear()
        if self._ws is not None:
            try:
                self._ws.close()
            except Exception:
                pass
            self._ws = None
        if self._proc is not None:
            try:
                self._proc.terminate()
                self._proc.wait(timeout=3.0)
            except Exception:
                try:
                    self._proc.kill()
                    self._proc.wait(timeout=2.0)
                except Exception:
                    pass
            self._proc = None
        shutil.rmtree(self.user_data_dir, ignore_errors=True)
        shutil.rmtree(self.download_dir, ignore_errors=True)

    def __enter__(self) -> ChromiumCDP:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()


# =========================================================================
# Date & Mock Payload Builders
# =========================================================================

def today_paris_iso() -> str:
    return datetime.datetime.now(PARIS_TZ).date().isoformat()


def add_days_iso(iso_date: str, days: int) -> str:
    return (datetime.date.fromisoformat(iso_date) + datetime.timedelta(days=days)).isoformat()


def build_open_meteo_payload(
    today_iso: str,
    days_override: dict[int, dict[str, float]] | None = None,
    elevation: float = 1200.0,
    lat: float = 44.125,
    lon: float = 5.802,
) -> dict[str, Any]:
    """
    Build a deterministic 16-day Open-Meteo `/v1/forecast` payload matching the live schema:
    - 16 daily slots (`[today_iso .. today_iso + 15]`)
    - 384 hourly slots (`16 * 24`)
    """
    overrides = days_override or {}
    daily_times: list[str] = []
    t_min: list[float] = []
    t_max: list[float] = []
    cloud_mean: list[int] = []
    rain_sum: list[float] = []
    showers_sum: list[float] = []
    precip_sum: list[float] = []
    snow_sum: list[float] = []

    hourly_times: list[str] = []
    h_temp: list[float] = []
    h_cloud: list[int] = []
    h_rain: list[float] = []
    h_showers: list[float] = []
    h_precip: list[float] = []
    h_snow: list[float] = []
    h_apparent: list[float] = []
    h_wind: list[float] = []
    h_wind_dir: list[float] = []
    h_gust: list[float] = []
    h_code: list[int] = []
    h_freeze: list[float] = []

    for i in range(16):
        d_iso = add_days_iso(today_iso, i)
        ov = overrides.get(i, {})
        mn = float(ov.get("temperature_2m_min", round(-2.0 + i * 0.5, 1)))
        mx = float(ov.get("temperature_2m_max", round(7.0 + i * 0.5, 1)))
        cl = int(ov.get("cloud_cover_mean", (25 + i * 7) % 100))
        rn = float(ov.get("rain_sum", round(0.4 * (i % 3), 1)))
        sh = float(ov.get("showers_sum", round(0.2 * (i % 2), 1)))
        pr = float(ov.get("precipitation_sum", round(rn + sh, 1)))
        sn = float(ov.get("snowfall_sum", 0.5 if i % 4 == 0 else 0.0))

        daily_times.append(d_iso)
        t_min.append(mn)
        t_max.append(mx)
        cloud_mean.append(cl)
        rain_sum.append(rn)
        showers_sum.append(sh)
        precip_sum.append(pr)
        snow_sum.append(sn)

        for hr in range(24):
            hourly_times.append(f"{d_iso}T{hr:02d}:00")
            frac = 0.5 if 11 <= hr <= 15 else 0.2
            h_temp.append(round(mn + (mx - mn) * frac, 1))
            h_cloud.append(cl)
            h_rain.append(round(rn / 24.0, 2))
            h_showers.append(round(sh / 24.0, 2))
            h_precip.append(round(pr / 24.0, 2))
            h_snow.append(round(sn / 24.0, 2))
            h_apparent.append(round(h_temp[-1] - 3.0, 1))
            h_wind.append(float(10 + (hr % 6) * 5))  # 10..35 km/h
            h_wind_dir.append(float((270 + hr * 15) % 360))
            h_gust.append(float(20 + (hr % 6) * 9))
            h_code.append(73 if sn > 0 else (61 if rn > 0 else 3))
            h_freeze.append(float(1500 - i * 20))

    return {
        "latitude": lat,
        "longitude": lon,
        "generationtime_ms": 0.42,
        "utc_offset_seconds": 3600,
        "timezone": "Europe/Paris",
        "timezone_abbreviation": "CET",
        "elevation": elevation,
        "daily_units": {
            "time": "iso8601",
            "temperature_2m_min": "°C",
            "temperature_2m_max": "°C",
            "cloud_cover_mean": "%",
            "rain_sum": "mm",
            "showers_sum": "mm",
            "precipitation_sum": "mm",
            "snowfall_sum": "cm",
        },
        "daily": {
            "time": daily_times,
            "temperature_2m_min": t_min,
            "temperature_2m_max": t_max,
            "cloud_cover_mean": cloud_mean,
            "rain_sum": rain_sum,
            "showers_sum": showers_sum,
            "precipitation_sum": precip_sum,
            "snowfall_sum": snow_sum,
        },
        "hourly_units": {
            "time": "iso8601",
            "temperature_2m": "°C",
            "cloud_cover": "%",
            "rain": "mm",
            "showers": "mm",
            "precipitation": "mm",
            "snowfall": "cm",
        },
        "hourly": {
            "time": hourly_times,
            "apparent_temperature": h_apparent,
            "wind_speed_10m": h_wind,
            "wind_direction_10m": h_wind_dir,
            "wind_gusts_10m": h_gust,
            "weather_code": h_code,
            "freezing_level_height": h_freeze,
            "temperature_2m": h_temp,
            "cloud_cover": h_cloud,
            "rain": h_rain,
            "showers": h_showers,
            "precipitation": h_precip,
            "snowfall": h_snow,
        },
    }


def build_brouter_geojson(points_lat_lon_ele: list[list[float]]) -> dict[str, Any]:
    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[lon, lat, ele] for lat, lon, ele in points_lat_lon_ele],
                },
                "properties": {},
            }
        ],
    }


def build_ign_nav_json(points_lat_lon: list[list[float]]) -> dict[str, Any]:
    return {
        "geometry": {
            "type": "LineString",
            "coordinates": [[lon, lat] for lat, lon in points_lat_lon],
        }
    }


def build_ign_alti_json(elevations: list[float]) -> dict[str, Any]:
    return {"elevations": elevations}


# =========================================================================
# Real DOM Input & Mouse/Touch Helpers
# =========================================================================

def set_date_input(cdp: ChromiumCDP, selector: str, iso_date: str) -> None:
    cdp.eval_js(
        f"""
        (() => {{
          const el = document.querySelector({json.dumps(selector)});
          if (!el) throw new Error('Date input not found: ' + {json.dumps(selector)});
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, {json.dumps(iso_date)});
          el.dispatchEvent(new Event('input', {{ bubbles: true }}));
          el.dispatchEvent(new Event('change', {{ bubbles: true }}));
          return el.value;
        }})()
        """
    )
    cdp.pump_events(0.15)


def _get_elevation_rect(cdp: ChromiumCDP) -> dict[str, float]:
    rect = cdp.eval_js(
        """
        (() => {
          const el = document.getElementById('elevation-container');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
        })()
        """,
        await_promise=False,
    )
    if not rect or rect["width"] <= 56 or rect["height"] <= 0:
        raise CDPError(f"Invalid #elevation-container bounding rect: {rect}")
    return rect


def hover_elevation_fraction(cdp: ChromiumCDP, frac: float, y_frac: float = 0.5) -> dict[str, float]:
    rect = _get_elevation_rect(cdp)
    plot_w = rect["width"] - 56.0  # padLeft=42, padRight=14
    x = rect["left"] + 42.0 + frac * plot_w
    y = rect["top"] + rect["height"] * y_frac
    cdp.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
    cdp.pump_events(0.1)
    return {"x": x, "y": y, **rect}


def hover_elevation_client_x(cdp: ChromiumCDP, client_x: float, y_frac: float = 0.5) -> None:
    rect = _get_elevation_rect(cdp)
    y = rect["top"] + rect["height"] * y_frac
    cdp.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": client_x, "y": y})
    cdp.pump_events(0.1)


def leave_elevation(cdp: ChromiumCDP) -> None:
    rect = _get_elevation_rect(cdp)
    x = max(0.0, rect["left"] - 25.0)
    y = max(0.0, rect["top"] - 25.0)
    cdp.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
    cdp.pump_events(0.1)


def touch_elevation_fraction(cdp: ChromiumCDP, frac: float, y_frac: float = 0.5, end_touch: bool = True) -> None:
    rect = _get_elevation_rect(cdp)
    plot_w = rect["width"] - 56.0
    x = round(rect["left"] + 42.0 + frac * plot_w, 1)
    y = round(rect["top"] + rect["height"] * y_frac, 1)
    # Cross Blink touch-slop threshold (~10px) so touchmove fires instead of tap-hold
    x_start = round(x - 16.0 if x - 16.0 >= rect["left"] + 2.0 else x + 16.0, 1)
    x_mid = round((x_start + x) / 2.0, 1)
    cdp.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x_start, "y": y, "id": 1}]})
    cdp.call("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x_mid, "y": y, "id": 1}]})
    cdp.call("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x, "y": y, "id": 1}]})
    cdp.pump_events(0.15)
    if end_touch:
        cdp.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        cdp.pump_events(0.15)


def touch_end_elevation(cdp: ChromiumCDP) -> None:
    cdp.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    cdp.pump_events(0.15)


def wait_for_download(download_dir: Path, filename: str, timeout: float = 10.0) -> Path:
    target = download_dir / filename
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if target.exists() and target.stat().st_size > 0:
            cr = download_dir / f"{filename}.crdownload"
            if not cr.exists():
                return target
        time.sleep(0.05)
    existing = [p.name for p in download_dir.iterdir()] if download_dir.exists() else []
    raise CDPError(f"Timed out waiting for downloaded file {filename}; found: {existing}")
