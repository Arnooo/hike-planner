"""Offline tests of the Gemini assistance (fake transport, no network, no real key)."""

from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from hike_server import llm as L
from hike_server import search as S
from hike_server.app import make_server
from hike_server.db import Store
from hike_server.prefs import interpret, merge_ai

from tests.test_search import FakeHttp

FAKE_KEY = "test-key-not-real"


def reply(obj) -> dict:
    return {"candidates": [{"content": {"parts": [{"text": json.dumps(obj, ensure_ascii=False)}]}}]}


class Recorder:
    """Fake transport: answers by system prompt (interpretation / judging)."""

    def __init__(self, interpret_out=None, judge=None, fail=None):
        self.calls: list[tuple[str, dict, dict]] = []
        self.interpret_out = interpret_out
        self.judge = judge
        self.fail = fail or {}

    def __call__(self, url, body, headers, timeout):
        self.calls.append((url, body, headers))
        system = body["systemInstruction"]["parts"][0]["text"]
        kind = "judge" if "itinéraires RÉELS" in system else "interpret"
        if kind in self.fail:
            raise L.LLMError(self.fail[kind])
        if kind == "interpret":
            return reply(self.interpret_out or {
                "features": ["summit", "lake", "bogus"],
                "flags": {"loop": False, "traverse": True, "gr": True, "quiet": False,
                          "easy": False, "hard": False, "bivouac": True},
                "keywords": ["GR 99", "GR 99"],
                "placeHints": ["Mont Test"],
                "avoid": ["le bitume"],
                "summary": "Traversée sur le GR 99 avec un sommet.",
            })
        prompt = json.loads(body["contents"][0]["parts"][0]["text"])
        ids = [c["id"] for c in prompt["itineraires"]]
        return reply(self.judge(ids) if self.judge else {
            "overall": "Prenez la dernière.",
            # reverse order, out-of-range id ignored, score clamped
            "ranking": [{"id": i, "score": 50 + 10 * k, "verdict": f"Avis {i}",
                         "pros": ["Beau"], "cons": []} for k, i in enumerate(ids)]
            + [{"id": 999, "score": 500, "verdict": "x", "pros": [], "cons": []}],
        })


def client(transport, **kw) -> L.GeminiClient:
    return L.GeminiClient(FAKE_KEY, "gemini-test", transport=transport, **kw)


SEARCH = {"origin": {"lat": 44.0, "lon": 5.0, "name": "Testville"}, "maxDriveMin": 60,
          "days": 3, "maxKmDay": 16, "maxDPlusDay": 1500,
          "description": "traversée sur un GR avec un sommet"}


class ClientTests(unittest.TestCase):
    def test_key_in_header_only_and_json_mode(self) -> None:
        rec = Recorder()
        c = client(rec)
        out = c.generate_json("sys", "prompt", {"type": "OBJECT"})
        self.assertIn("features", out)
        url, body, headers = rec.calls[0]
        self.assertNotIn(FAKE_KEY, url)
        self.assertEqual(headers["x-goog-api-key"], FAKE_KEY)
        self.assertEqual(body["generationConfig"]["responseMimeType"], "application/json")
        self.assertIn("gemini-test:generateContent", url)
        self.assertNotIn(FAKE_KEY, repr(c))

    def test_daily_budget_and_retry(self) -> None:
        c = client(Recorder(), daily_limit=1)
        c.generate_json("s", "p", {})
        with self.assertRaises(L.LLMError):
            c.generate_json("s", "p", {})
        attempts = []

        def flaky(url, body, headers, timeout):
            attempts.append(1)
            if len(attempts) == 1:
                raise L.LLMError("HTTP 503")
            return reply({"ok": True})

        L.time.sleep, real = (lambda s: None), L.time.sleep
        try:
            self.assertEqual(client(flaky).generate_json("s", "p", {}), {"ok": True})
        finally:
            L.time.sleep = real
        self.assertEqual(len(attempts), 2)
        with self.assertRaises(L.LLMError):
            client(lambda *a: {"candidates": []}).generate_json("s", "p", {})

    def test_light_thinking_and_fallback_when_rejected(self) -> None:
        seen = []

        def picky(url, body, headers, timeout):
            seen.append(dict(body["generationConfig"]))
            if "thinkingConfig" in body["generationConfig"]:
                raise L.LLMError("HTTP 400")
            return reply({"ok": 1})

        self.assertEqual(client(picky).generate_json("s", "p", {}), {"ok": 1})
        self.assertEqual(seen[0]["thinkingConfig"], {"thinkingLevel": "low"})
        self.assertNotIn("thinkingConfig", seen[1])
        with self.assertRaises(L.LLMError):
            client(lambda *a: (_ for _ in ()).throw(L.LLMError("HTTP 403"))).generate_json("s", "p", {})

    def test_models_split_and_interpret_falls_back_to_fast_model(self) -> None:
        crit = S.parse_criteria(SEARCH)
        rec = Recorder()

        def slow_main(url, body, headers, timeout):
            if "/gemini-test:" in url:
                raise L.LLMError("réseau : TimeoutError")
            return rec(url, body, headers, timeout)

        c = client(slow_main, fast_model="gemini-fast")
        self.assertEqual(L.interpret_request(c, crit["description"], crit)["features"], ["summit", "lake"])
        self.assertIn("/gemini-fast:", rec.calls[-1][0])

    def test_load_client_from_file(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "k"
            self.assertIsNone(L.load_client(f))
            f.write_text(" abc \n")
            c = L.load_client(f, "m")
            self.assertEqual((c._key, c.model), ("abc", "m"))

    def test_interpretation_is_cleaned_and_merged(self) -> None:
        crit = S.parse_criteria(SEARCH)
        ai = L.interpret_request(client(Recorder()), crit["description"], crit)
        self.assertEqual(ai["features"], ["summit", "lake"])
        self.assertEqual(ai["keywords"], ["GR 99"])
        merged = merge_ai(interpret(SEARCH["description"]), ai)
        self.assertIn("gr 99", merged["keywords"])
        self.assertIn("mont test", merged["placeHints"])
        self.assertTrue(merged["flags"]["gr"] and merged["flags"]["traverse"])
        self.assertIn("Éviter : le bitume", merged["labels"])
        self.assertEqual(merged["aiSummary"], "Traversée sur le GR 99 avec un sommet.")


class PipelineTests(unittest.TestCase):
    def test_ai_reranks_real_candidates(self) -> None:
        rec = Recorder()
        events: list[str] = []
        res = S.run_search({**SEARCH, "_ai": True}, lambda m, f: events.append(m),
                           http=FakeHttp(), llm=client(rec))
        self.assertEqual(len(rec.calls), 2)
        self.assertIn("/gemini-test:", rec.calls[0][0])
        self.assertIn("/gemini-flash-lite-latest:", rec.calls[1][0])  # judging = fast model
        ai = res["criteria"]["ai"]
        self.assertTrue(ai["enabled"])
        self.assertEqual(ai["summary"], "Traversée sur le GR 99 avec un sommet.")
        self.assertEqual(ai["overall"], "Prenez la dernière.")
        scores = [h["search"]["ai"]["score"] for h in res["results"]]
        self.assertEqual(scores, sorted(scores, reverse=True))
        self.assertTrue(all(0 <= s <= 100 for s in scores))
        self.assertTrue(all(h["search"]["ai"]["verdict"].startswith("Avis") for h in res["results"]))
        self.assertTrue(any("IA" in m for m in events))
        # the judge only received real, computed facts
        judged = json.loads(rec.calls[1][1]["contents"][0]["parts"][0]["text"])
        self.assertTrue(all("distance_km" in c and "jours" in c for c in judged["itineraires"]))
        self.assertEqual(judged["contraintes"]["jours"], 3)

    def test_ai_failures_fall_back_to_rules(self) -> None:
        base = S.run_search(SEARCH, lambda m, f: None, http=FakeHttp())
        for fail in ({"interpret": "HTTP 500"}, {"judge": "réseau : TimeoutError"}):
            res = S.run_search({**SEARCH, "_ai": True}, lambda m, f: None, http=FakeHttp(),
                               llm=client(Recorder(fail=fail)))
            self.assertIn("indisponible", res["criteria"]["ai"]["error"])
            self.assertTrue(res["results"])
            if "judge" in fail:
                self.assertEqual([h["title"] for h in res["results"]],
                                 [h["title"] for h in base["results"]][: len(res["results"])])

    def test_ai_not_used_without_server_flag(self) -> None:
        rec = Recorder()
        res = S.run_search({**SEARCH, "ai": True}, lambda m, f: None, http=FakeHttp(),
                           llm=client(rec))
        self.assertEqual(rec.calls, [])
        self.assertFalse(res["criteria"]["ai"]["enabled"])


class ApiAiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "t.db")
        self.store.create_user("arnaud", "secret-pass", "Arnaud")
        self.server = make_server("127.0.0.1", 0, self.store,
                                  search_runner=lambda p, prog: {"results": [], "echo": p},
                                  ai_enabled=True, ai_per_hour=1)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def call(self, method, path, body=None, cookie=""):
        headers = {"Content-Type": "application/json", "X-Requested-With": "hike-planner"}
        if cookie:
            headers["Cookie"] = cookie
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read() or b"null"), r.headers.get("Set-Cookie")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null"), None

    def echo(self, body, cookie=""):
        _, res, _ = self.call("POST", "/api/search", body, cookie)
        for _ in range(60):
            state = self.call("GET", f"/api/search/{res['job']}")[1]
            if state["status"] == "done":
                return state["result"]["echo"]
            time.sleep(0.05)
        self.fail("search job did not finish")

    def test_ai_requires_login_and_has_hourly_quota(self) -> None:
        self.assertTrue(self.call("GET", "/api/health")[1]["ai"])
        self.assertTrue(self.call("GET", "/api/me")[1]["ai"])
        anon = self.echo({"origin": {"lat": 44, "lon": 5}, "ai": True, "_ai": True})
        self.assertNotIn("_ai", anon)
        self.assertIn("Connectez-vous", anon["_aiNote"])
        _, _, ck = self.call("POST", "/api/auth/login", {"username": "arnaud", "password": "secret-pass"})
        ck = ck.split(";")[0]
        self.assertIs(self.echo({"ai": True}, ck)["_ai"], True)
        self.assertIn("Quota", self.echo({"ai": True}, ck)["_aiNote"])
        self.assertNotIn("_ai", self.echo({"ai": False}, ck))


if __name__ == "__main__":
    unittest.main()
