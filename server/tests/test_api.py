"""Accounts, sessions, per-user hike persistence and search jobs over real HTTP."""

from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from hike_server.app import make_server
from hike_server.db import Store, ValidationError, hash_password, verify_password

HIKE = {
    "title": "Montagne de Lure",
    "subtitle": "3 jours",
    "stats": {"distanceKm": 40.5, "dPlus": 2634},
    "stages": [
        {"day": 1, "points": [[44.13, 5.95, 494], [44.11, 5.85, 1569]]},
        {"day": 2, "points": [[44.11, 5.85, 1569], [44.13, 5.82, 1147]]},
    ],
}


class StoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "t.db")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_password_hashing(self) -> None:
        h = hash_password("correct horse")
        self.assertTrue(verify_password("correct horse", h))
        self.assertFalse(verify_password("wrong horse", h))
        self.assertFalse(verify_password("x", "garbage"))

    def test_users_are_case_insensitive_and_validated(self) -> None:
        self.store.create_user("Arnaud", "secret-pass", "Arnaud")
        with self.assertRaises(ValidationError):
            self.store.create_user("arnaud", "another-pass")
        with self.assertRaises(ValidationError):
            self.store.create_user("a b", "secret-pass")
        with self.assertRaises(ValidationError):
            self.store.create_user("bob", "short")
        self.assertIsNotNone(self.store.authenticate("ARNAUD", "secret-pass"))
        self.assertIsNone(self.store.authenticate("arnaud", "nope-nope"))
        self.assertIsNone(self.store.authenticate("ghost", "secret-pass"))

    def test_hike_crud_is_scoped_per_user(self) -> None:
        a = self.store.create_user("arnaud", "secret-pass")
        b = self.store.create_user("bob", "secret-pass")
        saved = self.store.save_hike(a["id"], dict(HIKE))
        self.assertEqual(self.store.list_hikes(a["id"])[0]["days"], 2)
        self.assertEqual(self.store.list_hikes(b["id"]), [])
        self.assertIsNone(self.store.get_hike(b["id"], saved["id"]))
        self.assertFalse(self.store.delete_hike(b["id"], saved["id"]))
        with self.assertRaises(KeyError):
            self.store.save_hike(b["id"], dict(HIKE), hike_id=saved["id"])
        updated = self.store.save_hike(
            a["id"], {**HIKE, "title": "Lure (hiver)"}, hike_id=saved["id"]
        )
        self.assertEqual(updated["title"], "Lure (hiver)")
        self.assertTrue(self.store.delete_hike(a["id"], saved["id"]))

    def test_hike_validation(self) -> None:
        u = self.store.create_user("arnaud", "secret-pass")
        for bad in (
            [],
            {"title": "", "stages": HIKE["stages"]},
            {"title": "x", "stages": []},
            {"title": "x", "stages": [{"points": [[1, 2, 3]]}]},
            {"title": "x", "stages": [{"points": [[95, 2, 3], [1, 2, 3]]}]},
            {"title": "x", "stages": [{"points": [["a", 2], [1, 2]]}]},
        ):
            with self.assertRaises(ValidationError, msg=str(bad)):
                self.store.save_hike(u["id"], bad)

    def test_hike_control_points(self) -> None:
        u = self.store.create_user("arnaud", "secret-pass")
        cps = [
            {"lat": 44.13, "lon": 5.95, "kind": "start"},
            {"lat": 44.11, "lon": 5.85, "kind": "bivouac"},
            {"lat": 44.13, "lon": 5.82, "kind": "end"},
        ]
        saved = self.store.save_hike(u["id"], {**HIKE, "controlPoints": cps})
        self.assertEqual(self.store.get_hike(u["id"], saved["id"])["controlPoints"], cps)
        too_many = [{"lat": 44.0, "lon": 5.0, "kind": "via"}] * 301
        for bad in (
            "nope",
            too_many,
            [{"lat": 44.0, "lon": 5.0, "kind": "summit"}],
            [{"lat": 95.0, "lon": 5.0, "kind": "via"}],
            [{"lat": "44", "lon": 5.0, "kind": "via"}],
            [{"lat": True, "lon": 5.0, "kind": "via"}],
            ["x"],
        ):
            with self.assertRaises(ValidationError, msg=str(bad)[:80]):
                self.store.save_hike(u["id"], {**HIKE, "controlPoints": bad})

    def test_password_change_revokes_sessions(self) -> None:
        u = self.store.create_user("arnaud", "secret-pass")
        token = self.store.create_session(u["id"])
        self.assertIsNotNone(self.store.session_user(token))
        self.store.set_password(u["id"], "new-secret-pass")
        self.assertIsNone(self.store.session_user(token))


class ApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "t.db")
        self.store.create_user("arnaud", "secret-pass", "Arnaud")
        dist = Path(self.tmp.name) / "dist"
        (dist / "js").mkdir(parents=True)
        (dist / "index.html").write_text("<html>hike</html>", encoding="utf-8")
        (dist / "js" / "app.js").write_text("export {}", encoding="utf-8")

        def runner(params, progress):
            progress("Recherche…", 0.5)
            if params.get("fail"):
                raise ValidationError("Choisissez un lieu de départ.")
            return {"results": [{"title": "Boucle test"}], "echo": params}

        self.server = make_server(
            "127.0.0.1", 0, self.store, search_runner=runner, static_dir=dist, max_users=3,
            proxy_secret="secret of nginx",
        )
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def call(self, method, path, body=None, cookie="", csrf=True, extra=None):
        headers = {"Content-Type": "application/json", **(extra or {})}
        if csrf:
            headers["X-Requested-With"] = "hike-planner"
        if cookie:
            headers["Cookie"] = cookie
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read() or b"null"), r.headers.get("Set-Cookie")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null"), None

    def test_only_the_proxy_tells_the_address(self) -> None:
        def attempt(ip, secret, pw="wrong"):
            headers = {"X-Real-IP": ip, "X-Proxy-Secret": secret, "X-Forwarded-Proto": "https"}
            body = {"username": "arnaud", "password": pw}
            return self.call("POST", "/api/auth/login", body, extra=headers)

        for i in range(8):  # another container, which changes the address each time
            self.assertEqual(attempt(f"198.51.100.{i}", "guess")[0], 401)
        self.assertEqual(attempt("198.51.100.9", "")[0], 429)
        status, _, cookie = attempt("198.51.100.9", "secret of nginx", "secret-pass")
        self.assertEqual(status, 200)
        self.assertIn("Secure", cookie)

    def login(self, user="arnaud", pw="secret-pass", prefix="/hike-planner"):
        status, body, cookie = self.call(
            "POST", f"{prefix}/api/auth/login", {"username": user, "password": pw}
        )
        self.assertEqual(status, 200, body)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Lax", cookie)
        return cookie.split(";")[0]

    def test_login_me_logout(self) -> None:
        self.assertIsNone(self.call("GET", "/api/me")[1]["user"])
        ck = self.login()
        self.assertEqual(self.call("GET", "/api/me", cookie=ck)[1]["user"]["username"], "arnaud")
        status, _, cleared = self.call("POST", "/api/auth/logout", {}, cookie=ck)
        self.assertEqual(status, 200)
        self.assertIn("Max-Age=0", cleared)
        self.assertIsNone(self.call("GET", "/api/me", cookie=ck)[1]["user"])

    def test_bad_login_and_csrf(self) -> None:
        self.assertEqual(
            self.call("POST", "/api/auth/login", {"username": "arnaud", "password": "x"})[0], 401
        )
        self.assertEqual(
            self.call("POST", "/api/auth/login", {"username": "arnaud", "password": "secret-pass"},
                      csrf=False)[0],
            403,
        )

    def test_hikes_require_login_and_are_isolated(self) -> None:
        self.assertEqual(self.call("GET", "/api/hikes")[0], 401)
        ck = self.login()
        status, saved, _ = self.call("POST", "/api/hikes", HIKE, cookie=ck)
        self.assertEqual(status, 201)
        hike_id = saved["id"]
        listed = self.call("GET", "/hike-planner/api/hikes", cookie=ck)[1]["hikes"]
        self.assertEqual([h["title"] for h in listed], ["Montagne de Lure"])
        self.assertNotIn("stages", listed[0])  # summaries only
        full = self.call("GET", f"/api/hikes/{hike_id}", cookie=ck)[1]
        self.assertEqual(len(full["stages"]), 2)

        status, _, bob_cookie = self.call(
            "POST", "/api/auth/register",
            {"username": "bob", "password": "bob-secret-pass", "display_name": "Bob"},
        )
        self.assertEqual(status, 201)
        bob = bob_cookie.split(";")[0]
        self.assertEqual(self.call("GET", "/api/hikes", cookie=bob)[1]["hikes"], [])
        self.assertEqual(self.call("GET", f"/api/hikes/{hike_id}", cookie=bob)[0], 404)
        self.assertEqual(self.call("DELETE", f"/api/hikes/{hike_id}", cookie=bob)[0], 404)

        status, renamed, _ = self.call(
            "PUT", f"/api/hikes/{hike_id}", {**HIKE, "title": "Lure (renommée)"}, cookie=ck
        )
        self.assertEqual((status, renamed["title"]), (200, "Lure (renommée)"))
        self.assertEqual(self.call("POST", "/api/hikes", {"title": ""}, cookie=ck)[0], 400)
        self.assertEqual(self.call("DELETE", f"/api/hikes/{hike_id}", cookie=ck)[0], 200)

    def test_register_validation_and_user_cap(self) -> None:
        self.assertEqual(
            self.call("POST", "/api/auth/register", {"username": "arnaud", "password": "xxxxxxxx1"})[0],
            400,
        )
        self.call("POST", "/api/auth/register", {"username": "u2", "password": "password-2"})
        self.call("POST", "/api/auth/register", {"username": "u3", "password": "password-3"})
        self.assertFalse(self.call("GET", "/api/me")[1]["signup"])
        self.assertEqual(
            self.call("POST", "/api/auth/register", {"username": "u4", "password": "password-4"})[0],
            403,
        )

    def test_password_change(self) -> None:
        ck = self.login()
        self.assertEqual(
            self.call("POST", "/api/auth/password", {"current": "bad", "password": "new-pass-123"},
                      cookie=ck)[0],
            403,
        )
        status, _, new_cookie = self.call(
            "POST", "/api/auth/password", {"current": "secret-pass", "password": "new-pass-123"},
            cookie=ck,
        )
        self.assertEqual(status, 200)
        self.assertIsNone(self.call("GET", "/api/me", cookie=ck)[1]["user"])  # old session revoked
        self.assertIsNotNone(self.call("GET", "/api/me", cookie=new_cookie.split(";")[0])[1]["user"])
        self.login(pw="new-pass-123")

    def test_search_job_lifecycle(self) -> None:
        status, body, _ = self.call("POST", "/api/search", {"origin": {"lat": 44, "lon": 5}})
        self.assertEqual(status, 202)
        job = body["job"]
        for _ in range(50):
            state = self.call("GET", f"/api/search/{job}")[1]
            if state["status"] == "done":
                break
            time.sleep(0.05)
        self.assertEqual(state["status"], "done")
        self.assertEqual(state["result"]["results"][0]["title"], "Boucle test")
        _, body, _ = self.call("POST", "/api/search", {"fail": True})
        for _ in range(50):
            state = self.call("GET", f"/api/search/{body['job']}")[1]
            if state["status"] == "error":
                break
            time.sleep(0.05)
        self.assertEqual(state["error"], "Choisissez un lieu de départ.")
        self.assertEqual(self.call("GET", "/api/search/unknown")[0], 404)

    def test_static_dual_mount_and_traversal(self) -> None:
        for path in ("/", "/hike-planner/", "/hike-planner/js/app.js"):
            with urllib.request.urlopen(self.base + path) as r:
                self.assertEqual(r.status, 200)
        req = urllib.request.Request(self.base + "/hike-planner")
        opener = urllib.request.build_opener(_NoRedirect)
        with self.assertRaises(urllib.error.HTTPError) as info:
            opener.open(req)
        self.assertEqual(info.exception.code, 301)
        with self.assertRaises(urllib.error.HTTPError) as info:
            urllib.request.urlopen(self.base + "/hike-planner/../../etc/passwd")
        self.assertIn(info.exception.code, (403, 404))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        return None


if __name__ == "__main__":
    unittest.main()
