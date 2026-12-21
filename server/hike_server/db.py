"""SQLite persistence: users, sessions and saved hikes (one JSON document per hike)."""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

PBKDF2_ITERATIONS = 310_000
SESSION_TTL_S = 30 * 24 * 3600
MAX_HIKE_BYTES = 4 * 1024 * 1024
MAX_HIKES_PER_USER = 500

_SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hikes (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hikes_user ON hikes (user_id, updated_at);
"""


class ValidationError(ValueError):
    """Invalid client input (mapped to HTTP 400)."""


def hash_password(password: str, *, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iters, salt_hex, digest_hex = stored.split("$")
    except ValueError:
        return False
    if algo != "pbkdf2_sha256":
        return False
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt_hex), int(iters))
    return hmac.compare_digest(digest.hex(), digest_hex)


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def validate_username(username: str) -> str:
    name = username.strip()
    if not (2 <= len(name) <= 32) or not all(c.isalnum() or c in "._-" for c in name):
        raise ValidationError("Identifiant : 2 à 32 caractères (lettres, chiffres, . _ -).")
    return name


def validate_password(password: str) -> str:
    if not (8 <= len(password) <= 200):
        raise ValidationError("Mot de passe : 8 caractères minimum.")
    return password


MAX_CONTROL_POINTS = 300
CONTROL_POINT_KINDS = frozenset({"start", "via", "bivouac", "end"})


def validate_hike(data: Any) -> dict[str, Any]:
    """Structural check of a hike document (the frontend owns the richer schema)."""
    if not isinstance(data, dict):
        raise ValidationError("Randonnée : objet JSON attendu.")
    title = str(data.get("title", "")).strip()
    if not title or len(title) > 160:
        raise ValidationError("Randonnée : titre obligatoire (160 caractères max).")
    stages = data.get("stages")
    if not isinstance(stages, list) or not 1 <= len(stages) <= 14:
        raise ValidationError("Randonnée : 1 à 14 étapes attendues.")
    for stage in stages:
        pts = stage.get("points") if isinstance(stage, dict) else None
        if not isinstance(pts, list) or len(pts) < 2:
            raise ValidationError("Randonnée : chaque étape doit contenir au moins 2 points.")
        for p in pts[:: max(1, len(pts) // 50)]:
            if (
                not isinstance(p, list)
                or len(p) < 2
                or not all(isinstance(v, int | float) for v in p[:3])
                or not (-90 <= p[0] <= 90 and -180 <= p[1] <= 180)
            ):
                raise ValidationError("Randonnée : points [lat, lon, alt] invalides.")
    control = data.get("controlPoints")
    if control is not None:
        if not isinstance(control, list) or len(control) > MAX_CONTROL_POINTS:
            raise ValidationError(
                f"Randonnée : {MAX_CONTROL_POINTS} points de contrôle maximum."
            )
        for cp in control:
            if (
                not isinstance(cp, dict)
                or cp.get("kind") not in CONTROL_POINT_KINDS
                or not all(
                    isinstance(cp.get(k), int | float) and not isinstance(cp.get(k), bool)
                    for k in ("lat", "lon")
                )
                or not (-90 <= cp["lat"] <= 90 and -180 <= cp["lon"] <= 180)
            ):
                raise ValidationError("Randonnée : points de contrôle invalides.")
    if len(json.dumps(data)) > MAX_HIKE_BYTES:
        raise ValidationError("Randonnée trop volumineuse.")
    return data


class Store:
    def __init__(self, path: Path) -> None:
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as conn:
            conn.executescript(_SCHEMA)

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    # --- users -------------------------------------------------------------------

    def create_user(self, username: str, password: str, display_name: str = "") -> dict[str, Any]:
        name = validate_username(username)
        validate_password(password)
        display = (display_name.strip() or name)[:60]
        try:
            with self._conn() as conn:
                cur = conn.execute(
                    "INSERT INTO users (username, display_name, pw_hash, created_at) "
                    "VALUES (?, ?, ?, ?)",
                    (name, display, hash_password(password), int(time.time())),
                )
        except sqlite3.IntegrityError as exc:
            raise ValidationError("Cet identifiant est déjà pris.") from exc
        return {"id": cur.lastrowid, "username": name, "display_name": display}

    def count_users(self) -> int:
        with self._conn() as conn:
            return int(conn.execute("SELECT COUNT(*) FROM users").fetchone()[0])

    def get_user(self, username: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT id, username, display_name FROM users WHERE username = ?", (username,)
            ).fetchone()
        return dict(row) if row else None

    def authenticate(self, username: str, password: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT id, username, display_name, pw_hash FROM users WHERE username = ?",
                (username.strip(),),
            ).fetchone()
        if row is None:
            hash_password(password)  # equalize timing for unknown users
            return None
        if not verify_password(password, row["pw_hash"]):
            return None
        return {"id": row["id"], "username": row["username"], "display_name": row["display_name"]}

    def set_password(self, user_id: int, password: str) -> None:
        validate_password(password)
        with self._conn() as conn:
            conn.execute(
                "UPDATE users SET pw_hash = ? WHERE id = ?", (hash_password(password), user_id)
            )
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))

    # --- sessions ----------------------------------------------------------------

    def create_session(self, user_id: int) -> str:
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        with self._conn() as conn:
            conn.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
            conn.execute(
                "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
                (_token_hash(token), user_id, now + SESSION_TTL_S),
            )
        return token

    def session_user(self, token: str) -> dict[str, Any] | None:
        if not token:
            return None
        with self._conn() as conn:
            row = conn.execute(
                "SELECT u.id, u.username, u.display_name FROM sessions s "
                "JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at >= ?",
                (_token_hash(token), int(time.time())),
            ).fetchone()
        return dict(row) if row else None

    def delete_session(self, token: str) -> None:
        with self._conn() as conn:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))

    # --- hikes -------------------------------------------------------------------

    def list_hikes(self, user_id: int) -> list[dict[str, Any]]:
        """Summaries only (no geometry) — the list endpoint stays light."""
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT id, title, data, created_at, updated_at FROM hikes "
                "WHERE user_id = ? ORDER BY updated_at DESC",
                (user_id,),
            ).fetchall()
        out = []
        for r in rows:
            data = json.loads(r["data"])
            out.append(
                {
                    "id": r["id"],
                    "title": r["title"],
                    "subtitle": data.get("subtitle", ""),
                    "days": len(data.get("stages", [])),
                    "stats": data.get("stats"),
                    "driveTime": data.get("driveTime", ""),
                    "color": data.get("color", ""),
                    "start": data.get("start"),
                    "kind": data.get("kind", "loop"),
                    "source": data.get("source"),
                    "notes": data.get("notes", ""),
                    "created_at": r["created_at"],
                    "updated_at": r["updated_at"],
                }
            )
        return out

    def get_hike(self, user_id: int, hike_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT id, data, created_at, updated_at FROM hikes WHERE id = ? AND user_id = ?",
                (hike_id, user_id),
            ).fetchone()
        if row is None:
            return None
        data = json.loads(row["data"])
        data.update(id=row["id"], created_at=row["created_at"], updated_at=row["updated_at"])
        return data

    def save_hike(self, user_id: int, data: Any, *, hike_id: str | None = None) -> dict[str, Any]:
        hike = validate_hike(data)
        for key in ("id", "created_at", "updated_at"):
            hike.pop(key, None)
        now = int(time.time())
        with self._conn() as conn:
            if hike_id is None:
                count = conn.execute(
                    "SELECT COUNT(*) FROM hikes WHERE user_id = ?", (user_id,)
                ).fetchone()[0]
                if count >= MAX_HIKES_PER_USER:
                    raise ValidationError("Nombre maximal de randonnées atteint.")
                hike_id = uuid.uuid4().hex
                conn.execute(
                    "INSERT INTO hikes (id, user_id, title, data, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (hike_id, user_id, hike["title"].strip(), json.dumps(hike), now, now),
                )
            else:
                cur = conn.execute(
                    "UPDATE hikes SET title = ?, data = ?, updated_at = ? "
                    "WHERE id = ? AND user_id = ?",
                    (hike["title"].strip(), json.dumps(hike), now, hike_id, user_id),
                )
                if cur.rowcount == 0:
                    raise KeyError(hike_id)
        saved = self.get_hike(user_id, hike_id)
        assert saved is not None
        return saved

    def delete_hike(self, user_id: int, hike_id: str) -> bool:
        with self._conn() as conn:
            cur = conn.execute(
                "DELETE FROM hikes WHERE id = ? AND user_id = ?", (hike_id, user_id)
            )
            return cur.rowcount > 0
