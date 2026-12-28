"""HTTP API (stdlib): accounts, saved hikes per user and hike-search jobs.

Mounted behind nginx at ``/hike-planner/api/`` (prefix stripped or kept, both work).
Optionally serves the static ``dist/`` build for local development and E2E tests.
"""

from __future__ import annotations

import hmac
import json
import mimetypes
import threading
import time
import urllib.parse
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .db import Store, ValidationError

SESSION_COOKIE = "hp_session"
MAX_BODY = 6 * 1024 * 1024
MOUNT_PREFIX = "/hike-planner"

SearchRunner = Callable[[dict[str, Any], Callable[[str, float], None]], dict[str, Any]]


class RateLimiter:
    """Sliding-window limiter per key (login / signup / search abuse)."""

    def __init__(self, max_events: int, window_s: float) -> None:
        self.max_events = max_events
        self.window_s = window_s
        self._lock = threading.Lock()
        self._events: dict[str, list[float]] = {}

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            recent = [t for t in self._events.get(key, []) if now - t < self.window_s]
            if len(recent) >= self.max_events:
                self._events[key] = recent
                return False
            recent.append(now)
            self._events[key] = recent
            return True


class SearchJobs:
    """Runs hike searches in a small thread pool; clients poll the job status."""

    def __init__(self, runner: SearchRunner, workers: int = 2, keep_s: float = 3600) -> None:
        self.runner = runner
        self.keep_s = keep_s
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="hike-search")
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}

    def submit(self, params: dict[str, Any]) -> str:
        job_id = uuid.uuid4().hex
        job = {
            "id": job_id,
            "status": "queued",
            "progress": 0.0,
            "message": "En attente…",
            "result": None,
            "error": None,
            "created": time.time(),
        }
        with self._lock:
            self._prune()
            self._jobs[job_id] = job

        def progress(message: str, fraction: float) -> None:
            with self._lock:
                job.update(status="running", message=message, progress=round(fraction, 3))

        def run() -> None:
            progress("Démarrage…", 0.01)
            try:
                result = self.runner(params, progress)
            except ValidationError as exc:
                with self._lock:
                    job.update(status="error", error=str(exc))
            except Exception as exc:  # report any failure to the polling client
                with self._lock:
                    job.update(status="error", error=f"Recherche impossible : {exc}")
            else:
                with self._lock:
                    job.update(status="done", progress=1.0, message="Terminé", result=result)

        self._pool.submit(run)
        return job_id

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return dict(job) if job else None

    def _prune(self) -> None:
        cutoff = time.time() - self.keep_s
        for key in [k for k, j in self._jobs.items() if j["created"] < cutoff]:
            del self._jobs[key]


def make_server(
    host: str,
    port: int,
    store: Store,
    *,
    search_runner: SearchRunner | None = None,
    static_dir: Path | None = None,
    allow_signup: bool = True,
    max_users: int = 200,
    secure_cookies: bool | None = None,
    ai_enabled: bool = False,
    ai_per_hour: int = 12,
    proxy_secret: str = "",
) -> ThreadingHTTPServer:
    jobs = SearchJobs(search_runner) if search_runner else None
    login_limiter = RateLimiter(8, 15 * 60)
    signup_limiter = RateLimiter(5, 3600)
    search_limiter = RateLimiter(20, 3600)
    ai_limiter = RateLimiter(ai_per_hour, 3600)

    class Handler(BaseHTTPRequestHandler):
        server_version = "hike-planner"
        sys_version = ""

        def log_message(self, format: str, *args: object) -> None:  # quiet access log
            return

        # --- helpers -------------------------------------------------------------

        def _from_proxy(self, header: str) -> str:
            """What our reverse proxy says. Another container could send the same headers, not its secret."""
            sent = (self.headers.get("X-Proxy-Secret") or "").encode()
            if not proxy_secret or not hmac.compare_digest(sent, proxy_secret.encode()):
                return ""
            return (self.headers.get(header) or "").strip()

        def _client_ip(self) -> str:
            return self._from_proxy("X-Real-IP") or self.client_address[0]

        def _api_path(self) -> str | None:
            path = urllib.parse.urlsplit(self.path).path
            if path.startswith(MOUNT_PREFIX + "/api/"):
                path = path[len(MOUNT_PREFIX) :]
            return path if path.startswith("/api/") else None

        def _send_json(
            self,
            payload: Any,
            status: int = 200,
            headers: dict[str, str] | None = None,
        ) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _error(self, status: int, message: str) -> None:
            self._send_json({"error": message}, status)

        def _read_json(self) -> Any:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                raise ValidationError("Requête trop volumineuse.")
            raw = self.rfile.read(length) if length else b"{}"
            try:
                return json.loads(raw or b"{}")
            except json.JSONDecodeError as exc:
                raise ValidationError("JSON invalide.") from exc

        def _token(self) -> str:
            jar: SimpleCookie = SimpleCookie()
            try:
                jar.load(self.headers.get("Cookie") or "")
            except Exception:
                return ""
            morsel = jar.get(SESSION_COOKIE)
            return morsel.value if morsel else ""

        def _user(self) -> dict[str, Any] | None:
            return store.session_user(self._token())

        def _cookie(self, value: str, max_age: int) -> str:
            secure = secure_cookies
            if secure is None:
                secure = self._from_proxy("X-Forwarded-Proto").lower() == "https"
            flags = f"Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}"
            return f"{SESSION_COOKIE}={value}; {flags}{'; Secure' if secure else ''}"

        def _csrf_ok(self) -> bool:
            # Mutating calls must be same-origin JSON with our custom header (forces preflight).
            return self.headers.get("X-Requested-With") == "hike-planner"

        # --- static (dev / tests) -------------------------------------------------

        def _serve_static(self, head_only: bool = False) -> None:
            if static_dir is None:
                self._error(404, "Not found")
                return
            path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
            if path == MOUNT_PREFIX:
                self.send_response(HTTPStatus.MOVED_PERMANENTLY)
                self.send_header("Location", MOUNT_PREFIX + "/")
                self.end_headers()
                return
            if path.startswith(MOUNT_PREFIX + "/"):
                path = path[len(MOUNT_PREFIX) :]
            rel = path.lstrip("/") or "index.html"
            if rel.endswith("/"):
                rel += "index.html"
            target = (static_dir / rel).resolve()
            root = static_dir.resolve()
            if root not in target.parents and target != root or ".." in rel.split("/"):
                self._error(403, "Forbidden")
                return
            if not target.is_file():
                self._error(404, "Not found")
                return
            data = target.read_bytes()
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if target.suffix in (".js", ".mjs"):
                ctype = "application/javascript; charset=utf-8"
            elif target.suffix == ".html":
                ctype = "text/html; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if not head_only:
                self.wfile.write(data)

        # --- routing ----------------------------------------------------------------

        def do_HEAD(self) -> None:
            if self._api_path() is None:
                self._serve_static(head_only=True)
            else:
                self._error(405, "Method not allowed")

        def do_GET(self) -> None:
            path = self._api_path()
            if path is None:
                self._serve_static()
                return
            if path == "/api/health":
                self._send_json({"ok": True, "search": jobs is not None, "ai": ai_enabled})
                return
            if path == "/api/me":
                user = self._user()
                self._send_json(
                    {"user": user, "signup": allow_signup and store.count_users() < max_users,
                     "ai": ai_enabled}
                )
                return
            if path.startswith("/api/search/"):
                if jobs is None:
                    self._error(503, "Recherche indisponible.")
                    return
                job = jobs.get(path.rsplit("/", 1)[-1])
                if job is None:
                    self._error(404, "Recherche introuvable ou expirée.")
                    return
                job.pop("created", None)
                self._send_json(job)
                return
            user = self._user()
            if path.startswith("/api/hikes") and user is None:
                self._error(401, "Connexion requise.")
                return
            if path == "/api/hikes" and user:
                self._send_json({"hikes": store.list_hikes(user["id"])})
                return
            if path.startswith("/api/hikes/") and user:
                hike = store.get_hike(user["id"], path.rsplit("/", 1)[-1])
                if hike is None:
                    self._error(404, "Randonnée introuvable.")
                else:
                    self._send_json(hike)
                return
            self._error(404, "Not found")

        def do_POST(self) -> None:
            self._mutate("POST")

        def do_PUT(self) -> None:
            self._mutate("PUT")

        def do_DELETE(self) -> None:
            self._mutate("DELETE")

        def _mutate(self, method: str) -> None:
            path = self._api_path()
            if path is None:
                self._error(405, "Method not allowed")
                return
            if not self._csrf_ok():
                self._error(403, "Requête refusée (CSRF).")
                return
            try:
                self._route_mutation(method, path)
            except ValidationError as exc:
                self._error(400, str(exc))
            except KeyError:
                self._error(404, "Randonnée introuvable.")

        def _route_mutation(self, method: str, path: str) -> None:
            ip = self._client_ip()
            if method == "POST" and path == "/api/auth/login":
                if not login_limiter.allow(ip):
                    self._error(429, "Trop de tentatives, réessayez dans 15 minutes.")
                    return
                body = self._read_json()
                user = store.authenticate(
                    str(body.get("username", "")), str(body.get("password", ""))
                )
                if user is None:
                    self._error(401, "Identifiant ou mot de passe incorrect.")
                    return
                token = store.create_session(user["id"])
                self._send_json(
                    {"user": user},
                    headers={"Set-Cookie": self._cookie(token, 30 * 24 * 3600)},
                )
                return
            if method == "POST" and path == "/api/auth/register":
                if not allow_signup or store.count_users() >= max_users:
                    self._error(403, "Les inscriptions sont fermées.")
                    return
                if not signup_limiter.allow(ip):
                    self._error(429, "Trop d'inscriptions depuis cette adresse.")
                    return
                body = self._read_json()
                user = store.create_user(
                    str(body.get("username", "")),
                    str(body.get("password", "")),
                    str(body.get("display_name", "")),
                )
                token = store.create_session(user["id"])
                self._send_json(
                    {"user": user},
                    status=201,
                    headers={"Set-Cookie": self._cookie(token, 30 * 24 * 3600)},
                )
                return
            if method == "POST" and path == "/api/auth/logout":
                store.delete_session(self._token())
                self._send_json({"ok": True}, headers={"Set-Cookie": self._cookie("", 0)})
                return
            if method == "POST" and path == "/api/search":
                if jobs is None:
                    self._error(503, "Recherche indisponible.")
                    return
                if not search_limiter.allow(ip):
                    self._error(429, "Trop de recherches, réessayez plus tard.")
                    return
                body = self._read_json()
                if not isinstance(body, dict):
                    raise ValidationError("Paramètres de recherche invalides.")
                # AI assistance: server-side decision only (logged-in users, hourly quota)
                wants_ai = body.pop("ai", False) is True
                body.pop("_ai", None)
                body.pop("_aiNote", None)
                if wants_ai and ai_enabled:
                    user = self._user()
                    if user is None:
                        body["_aiNote"] = "Connectez-vous pour utiliser l'IA : recherche classique."
                    elif not ai_limiter.allow(f"u{user['id']}"):
                        body["_aiNote"] = (
                            f"Quota IA atteint ({ai_per_hour} recherches / heure) : recherche classique."
                        )
                    else:
                        body["_ai"] = True
                self._send_json({"job": jobs.submit(body)}, status=202)
                return

            user = self._user()
            if user is None:
                self._error(401, "Connexion requise.")
                return
            if method == "POST" and path == "/api/auth/password":
                body = self._read_json()
                if store.authenticate(user["username"], str(body.get("current", ""))) is None:
                    self._error(403, "Mot de passe actuel incorrect.")
                    return
                store.set_password(user["id"], str(body.get("password", "")))
                token = store.create_session(user["id"])
                self._send_json(
                    {"ok": True}, headers={"Set-Cookie": self._cookie(token, 30 * 24 * 3600)}
                )
                return
            if method == "POST" and path == "/api/hikes":
                self._send_json(store.save_hike(user["id"], self._read_json()), status=201)
                return
            if path.startswith("/api/hikes/"):
                hike_id = path.rsplit("/", 1)[-1]
                if method == "PUT":
                    self._send_json(store.save_hike(user["id"], self._read_json(), hike_id=hike_id))
                    return
                if method == "DELETE":
                    if not store.delete_hike(user["id"], hike_id):
                        raise KeyError(hike_id)
                    self._send_json({"ok": True})
                    return
            self._error(404, "Not found")

    return ThreadingHTTPServer((host, port), Handler)
