"""Offline tests of the search engine (geometry, description parsing, full pipeline)."""

from __future__ import annotations

import math
import unittest

from hike_server import geo
from hike_server import search as S
from hike_server.db import ValidationError
from hike_server.prefs import interpret


def line_east(lat: float, lon: float, km: float, step_km: float = 0.2) -> list[list[float]]:
    n = int(km / step_km)
    return [list(geo.destination(lat, lon, 90, i * step_km)) for i in range(n + 1)]


class GeoTests(unittest.TestCase):
    def test_resample_and_length(self) -> None:
        line = line_east(44.0, 5.0, 10, step_km=1.0)
        self.assertAlmostEqual(geo.polyline_km(line), 10, delta=0.05)
        res = geo.resample(line, 0.1)
        self.assertAlmostEqual(len(res), 101, delta=1)
        self.assertAlmostEqual(geo.polyline_km(res), 10, delta=0.05)

    def test_area_contains_and_simplify(self) -> None:
        ring = geo.circle_ring(44.0, 5.0, 10, n=2000)
        area = geo.Area(ring)
        self.assertLessEqual(len(area.ring), 302)
        self.assertTrue(area.contains(44.0, 5.0))
        self.assertTrue(area.contains(*geo.destination(44.0, 5.0, 45, 9.5)))
        self.assertFalse(area.contains(*geo.destination(44.0, 5.0, 45, 10.6)))

    def test_mercator_roundtrip(self) -> None:
        x, y = geo.latlon_to_merc(43.6945, 5.503)
        lat, lon = geo.merc_to_latlon(x, y)
        self.assertAlmostEqual(lat, 43.6945, places=6)
        self.assertAlmostEqual(lon, 5.503, places=6)

    def test_elevation_stats_hysteresis(self) -> None:
        pts = [[44, 5, 100], [44.001, 5, 101], [44.002, 5, 110], [44.003, 5, 104]]
        st = geo.elevation_stats(pts)
        self.assertEqual((st["dPlus"], st["dMinus"], st["altMin"], st["altMax"]), (10, 6, 100, 110))


class PrefsTests(unittest.TestCase):
    def test_interpret_features_flags_keywords(self) -> None:
        p = interpret("Une boucle sauvage avec des sommets, un lac et une source près du bivouac, Ventoux")
        self.assertEqual(set(p["features"]), {"summit", "lake", "water"})
        self.assertTrue(p["flags"]["loop"] and p["flags"]["quiet"] and p["flags"]["bivouac"])
        self.assertEqual(p["keywords"], ["ventoux"])
        self.assertIn("Lacs", p["labels"])

    def test_interpret_empty(self) -> None:
        p = interpret("")
        self.assertEqual((p["features"], p["keywords"]), ([], []))


class CriteriaTests(unittest.TestCase):
    def test_parse_and_clamp(self) -> None:
        c = S.parse_criteria(
            {"origin": {"lat": 43.69, "lon": 5.5, "name": "Pertuis"}, "maxDriveMin": 999,
             "days": 0, "maxKmDay": "18", "maxDPlusDay": 50, "description": "x" * 900}
        )
        self.assertEqual((c["maxDriveMin"], c["days"], c["maxKmDay"], c["maxDPlusDay"]),
                         (240, 1, 18.0, 150))
        self.assertEqual(len(c["description"]), 500)
        with self.assertRaises(ValidationError):
            S.parse_criteria({"origin": {}})
        with self.assertRaises(ValidationError):
            S.parse_criteria({"origin": {"lat": 91, "lon": 0}})
        with self.assertRaises(ValidationError):
            S.parse_criteria({"origin": {"lat": 44, "lon": 5}, "days": "abc"})


class CandidateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.crit = S.parse_criteria(
            {"origin": {"lat": 44.0, "lon": 5.0}, "days": 3, "maxKmDay": 15, "maxDPlusDay": 900}
        )
        self.area = geo.Area(geo.circle_ring(44.0, 5.0, 60))

    def test_chain_ways_flips_reversed_ways(self) -> None:
        a = line_east(44.0, 5.0, 2)
        b = line_east(*a[-1][:2], 2)
        c = line_east(*b[-1][:2], 2)
        chained = S.chain_ways([a, list(reversed(b)), c])
        self.assertAlmostEqual(geo.polyline_km(chained), 6, delta=0.1)

    def test_linear_section_sized_to_criteria(self) -> None:
        trail = {"line": line_east(44.0, 5.0, 120), "lengthKm": 120.0, "name": "GR test",
                 "group": "NAT"}
        (cand,) = S.build_trail_candidates(trail, self.crit, self.area)
        self.assertEqual(cand["kind"], "traverse")
        self.assertAlmostEqual(geo.polyline_km(cand["line"]), 45 * 0.9, delta=0.5)
        self.assertLess(geo.haversine_km(cand["line"][0], (44.0, 5.0)), 0.3)

    def test_loop_kept_whole_and_rotated_to_nearest_start(self) -> None:
        ring = geo.circle_ring(44.05, 5.05, 6, n=300)  # ~38 km loop
        line = [[p[1], p[0]] for p in ring]
        trail = {"line": line, "lengthKm": geo.polyline_km(line), "name": "Tour", "group": "REG"}
        (cand,) = S.build_trail_candidates(trail, self.crit, self.area)
        self.assertEqual(cand["kind"], "loop")
        nearest = min(geo.haversine_km((44.0, 5.0), p) for p in line)
        self.assertAlmostEqual(geo.haversine_km((44.0, 5.0), cand["line"][0]), nearest, delta=0.3)

    def test_trail_outside_area_ignored(self) -> None:
        trail = {"line": line_east(46.0, 7.0, 40), "lengthKm": 40.0, "name": "Far", "group": "NAT"}
        self.assertEqual(S.build_trail_candidates(trail, self.crit, self.area), [])

    def test_split_days_balances_effort(self) -> None:
        flat = [[*p, 100.0] for p in line_east(44.0, 5.0, 30, step_km=0.1)]
        stages = S.split_days(flat, 3)
        self.assertEqual(len(stages), 3)
        lengths = [geo.polyline_km(s) for s in stages]
        for length in lengths:
            self.assertAlmostEqual(length, 10, delta=0.3)
        self.assertEqual(stages[0][-1], stages[1][0])  # contiguous


class FakeHttp:
    """Routes URL patterns to canned payloads (no network)."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        ring = geo.circle_ring(44.0, 5.0, 50, n=80)
        self.ring = ring
        gr = line_east(44.0, 5.02, 90)  # linear GR heading east from near the origin
        loop_ring = geo.circle_ring(44.1, 5.1, 6.5, n=260)
        self.routes = {
            101: {"id": 101, "name": "Grande traversée", "ref": "GR 99", "group": "NAT",
                  "linear": "yes", "line": gr},
            102: {"id": 102, "name": "Tour du Mont Test", "ref": "GRP", "group": "REG",
                  "linear": "no", "line": [[p[1], p[0]] for p in loop_ring]},
        }

    def _details(self, rid: int) -> dict:
        r = self.routes[rid]
        coords = [list(geo.latlon_to_merc(p[0], p[1])) for p in r["line"]]
        return {
            "id": rid, "name": r["name"], "ref": r["ref"], "group": r["group"],
            "linear": r["linear"], "operator": "FFRP", "tags": {},
            "route": {"main": [{"route_type": "linear", "ways": [
                {"route_type": "base", "direction": 0, "geometry": {"type": "LineString",
                                                                    "coordinates": coords}}]}]},
        }

    def get_json(self, url: str, *, retries: int = 2):  # noqa: ANN201
        self.calls.append(url)
        if "/isochrone" in url:
            return {"geometry": {"type": "Polygon", "coordinates": [self.ring]}}
        if "/list/by_area" in url:
            return {"results": [
                {"type": "relation", "id": rid, "name": r["name"], "ref": r["ref"],
                 "group": r["group"], "linear": r["linear"]} for rid, r in self.routes.items()]}
        if "/details/relation/" in url:
            return self._details(int(url.rsplit("/", 1)[-1]))
        if "/elevation.json" in url:
            lats = url.split("lat=")[1].split("&")[0].split("|")
            return {"elevations": [600 + 400 * math.sin(float(la) * 300) for la in lats]}
        if "/wfs/" in url:
            if "orographique" in url:
                return {"features": [{"geometry": {"type": "Point", "coordinates": [5.4, 44.001]},
                                      "properties": {"nature": "Sommet", "toponyme": "Mont Test"}}]}
            if "hydrographique" in url:
                return {"features": [{"geometry": {"type": "Point", "coordinates": [5.2, 44.0]},
                                      "properties": {"nature": "Source", "toponyme": None}}]}
            return {"features": []}
        if "/itineraire" in url:
            return {"duration": 35.0}
        if "/reverse" in url:
            return {"features": [{"properties": {"city": "Testville"}}]}
        if "brouter" in url:
            pts = [tuple(map(float, ll.split(","))) for ll in url.split("lonlats=")[1].split("&")[0].split("|")]
            coords = []
            for (lo1, la1), (lo2, la2) in zip(pts, pts[1:]):
                for t in [i / 20 for i in range(21)]:
                    coords.append([lo1 + (lo2 - lo1) * t, la1 + (la2 - la1) * t, 700.0])
            return {"features": [{"geometry": {"coordinates": coords}}]}
        raise AssertionError(f"unexpected URL {url}")


class PipelineTests(unittest.TestCase):
    def test_run_search_end_to_end_offline(self) -> None:
        http = FakeHttp()
        events: list[tuple[str, float]] = []
        res = S.run_search(
            {"origin": {"lat": 44.0, "lon": 5.0, "name": "Testville"}, "maxDriveMin": 60,
             "days": 3, "maxKmDay": 16, "maxDPlusDay": 1500,
             "description": "traversée sur un GR avec un sommet"},
            lambda m, f: events.append((m, f)),
            http=http,
        )
        self.assertEqual(res["isochroneSource"], "IGN (temps de route réel)")
        self.assertTrue(res["results"], res.get("message"))
        fractions = [f for _, f in events]
        self.assertEqual(fractions, sorted(fractions))
        self.assertEqual(fractions[-1], 1.0)
        for hike in res["results"]:
            self.assertEqual(len(hike["stages"]), 3)
            self.assertEqual(len(hike["bivouacs"]), 2)
            self.assertLessEqual(hike["stats"]["distanceKm"], 3 * 16 * 1.05)
            self.assertIn("score", hike["search"])
            self.assertEqual(hike["driveMinutes"], 35)
            for st in hike["stages"]:
                self.assertTrue(all(len(p) == 3 for p in st["points"]))
            # stages chain without gaps
            for a, b in zip(hike["stages"], hike["stages"][1:]):
                self.assertEqual(a["points"][-1], b["points"][0])
        titles = [h["title"] for h in res["results"]]
        self.assertTrue(any("GR 99" in t for t in titles), titles)
        gr = next(h for h in res["results"] if "GR 99" in h["title"])
        self.assertEqual(gr["kind"], "traverse")
        self.assertIn("Itinéraire GR", " ".join(gr["search"]["reasons"]))

    def test_run_search_loop_mode_closes_sections(self) -> None:
        http = FakeHttp()
        res = S.run_search(
            {"origin": {"lat": 44.0, "lon": 5.0}, "maxDriveMin": 60, "days": 3, "maxKmDay": 16,
             "maxDPlusDay": 1500, "description": "une boucle", "loopOnly": True},
            lambda m, f: None,
            http=http,
        )
        kinds = {h["kind"] for h in res["results"]}
        self.assertEqual(kinds, {"loop"})
        for h in res["results"]:
            first = h["stages"][0]["points"][0]
            last = h["stages"][-1]["points"][-1]
            self.assertLess(geo.haversine_km(first, last), 0.6)

    def test_loop_in_description_is_a_preference_not_a_filter(self) -> None:
        res = S.run_search(
            {"origin": {"lat": 44.0, "lon": 5.0}, "maxDriveMin": 60, "days": 3, "maxKmDay": 16,
             "maxDPlusDay": 1500, "description": "une boucle"},
            lambda m, f: None, http=FakeHttp(),
        )
        kinds = [h["kind"] for h in res["results"]]
        self.assertIn("loop", kinds)
        self.assertEqual(kinds[0], "loop")  # loops ranked first, traverses still proposed

    def test_ticked_criteria_tolerance_and_flexible_days(self) -> None:
        base = {"origin": {"lat": 44.0, "lon": 5.0}, "maxDriveMin": 60, "days": 3, "maxKmDay": 16,
                "maxDPlusDay": 1500, "description": ""}
        crit = S.parse_criteria({**base, "wanted": {"features": ["summit", "nope"],
                                                    "flags": ["gr", "bivouac", "evil"]},
                                 "tolerance": "flexible", "flexDays": True, "limitDPlus": False})
        self.assertEqual(crit["wanted"], {"features": ["summit"], "flags": ["gr", "bivouac"]})
        self.assertIn("summit", crit["prefs"]["features"])
        self.assertTrue(crit["prefs"]["flags"]["gr"])
        self.assertEqual((crit["tol"], crit["flexDays"], crit["limitDPlus"]), (0.35, True, False))
        self.assertEqual(S.parse_criteria({**base, "tolerance": "??"})["tolerance"], "normal")
        # flexible days: longer route -> 4 days, short route -> 2 days, otherwise 3
        self.assertEqual(S.choose_days(crit, 60, 2000), 4)
        self.assertEqual(S.choose_days(crit, 20, 500), 2)
        self.assertEqual(S.choose_days(crit, 42, 2000), 3)
        strict = S.parse_criteria({**base, "tolerance": "strict"})
        self.assertEqual(S.choose_days(strict, 60, 2000), 3)
        self.assertLess(S.km_ceiling(strict), S.km_ceiling(crit))
        res = S.run_search({**base, "wanted": {"features": ["summit"], "flags": ["gr"]},
                            "flexDays": True, "tolerance": "flexible"},
                           lambda m, f: None, http=FakeHttp())
        self.assertTrue(res["results"])
        self.assertIn("Sentiers GR", res["criteria"]["prefs"]["labels"])
        for h in res["results"]:
            self.assertIn(len(h["stages"]), (2, 3, 4))
            self.assertEqual(len(h["bivouacs"]), len(h["stages"]) - 1)
            self.assertEqual(h["search"]["criteria"]["tolerance"], "flexible")

    def test_isochrone_failure_falls_back_to_radius(self) -> None:
        class Broken(FakeHttp):
            def get_json(self, url, *, retries=2):  # noqa: ANN001, ANN201
                if "/isochrone" in url:
                    raise OSError("down")
                return super().get_json(url, retries=retries)

        res = S.run_search(
            {"origin": {"lat": 44.0, "lon": 5.0}, "maxDriveMin": 60, "days": 2, "maxKmDay": 20},
            lambda m, f: None,
            http=Broken(),
        )
        self.assertIn("approximatif", res["isochroneSource"])


if __name__ == "__main__":
    unittest.main()
