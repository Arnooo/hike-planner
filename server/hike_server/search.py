"""Hike search: find multi-day hikes within a driving-time radius matching user criteria.

Pipeline
  1. Driving isochrone around the chosen place (IGN Géoplateforme, Valhalla car).
  2. Waymarked hiking routes (OSM relations via Waymarked Trails) inside that area.
  3. Candidate hikes = whole loops, or sections of linear routes sized to the criteria,
     plus BRouter loops generated around summits when the description asks for them.
  4. Elevation (IGN RGE Alti), split into N days honouring max km/day and D+/day.
  5. Enrichment (IGN BD TOPO: summits, lakes, water points), real driving time (IGN),
     scoring and ranking.

Every network call goes through an injectable ``Http`` object so tests run offline.
"""

from __future__ import annotations

import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from . import geo
from .db import ValidationError
from . import llm as llm_mod
from .prefs import apply_wanted, interpret, merge_ai, normalize, parse_wanted

UA = "hike-planner/1.0 (+https://arnaud.joubel.ovh/hike-planner/)"
IGN = "https://data.geopf.fr"
WMT = "https://hiking.waymarkedtrails.org/api/v1"
BROUTER = "https://brouter.de/brouter"

DAY_COLORS = ["#2563eb", "#ea580c", "#16a34a", "#9333ea", "#db2777", "#0891b2", "#ca8a04"]
BIV_COLORS = ["#2563eb", "#16a34a", "#9333ea", "#db2777", "#0891b2", "#ca8a04"]
RESULT_COLORS = ["#dc2626", "#2563eb", "#16a34a", "#d97706", "#7c3aed", "#0891b2", "#db2777",
                 "#65a30d"]

Progress = Callable[[str, float], None]

# Souplesse des limites chiffrées (km/jour, D+/jour, longueur totale, temps de route).
TOLERANCES = {"strict": 0.0, "normal": 0.15, "flexible": 0.35}


class Http:
    """JSON over HTTP with timeouts, size cap and polite retries on 429/5xx."""

    def __init__(self, timeout: float = 25.0, max_bytes: int = 12 * 1024 * 1024) -> None:
        self.timeout = timeout
        self.max_bytes = max_bytes

    def get_json(self, url: str, *, retries: int = 2) -> Any:
        last: Exception | None = None
        for attempt in range(retries + 1):
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:  # noqa: S310
                    raw = resp.read(self.max_bytes + 1)
                if len(raw) > self.max_bytes:
                    raise ValueError(f"response too large: {url[:80]}")
                return json.loads(raw)
            except urllib.error.HTTPError as exc:
                last = exc
                if exc.code != 429 and exc.code < 500:
                    raise
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                last = exc
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
        assert last is not None
        raise last


# --------------------------------------------------------------------------------------
# Criteria
# --------------------------------------------------------------------------------------


def _num(params: dict[str, Any], key: str, default: float, lo: float, hi: float) -> float:
    try:
        value = float(params.get(key, default))
    except (TypeError, ValueError) as exc:
        raise ValidationError(f"Paramètre invalide : {key}") from exc
    if not math.isfinite(value):
        raise ValidationError(f"Paramètre invalide : {key}")
    return max(lo, min(hi, value))


def parse_criteria(params: dict[str, Any]) -> dict[str, Any]:
    origin = params.get("origin") or {}
    try:
        lat = float(origin.get("lat"))
        lon = float(origin.get("lon"))
    except (TypeError, ValueError) as exc:
        raise ValidationError("Choisissez un lieu de départ.") from exc
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValidationError("Coordonnées du lieu invalides.")
    description = str(params.get("description", ""))[:500]
    tolerance = params.get("tolerance") if params.get("tolerance") in TOLERANCES else "normal"
    wanted = parse_wanted(params.get("wanted"))
    return {
        "origin": {"lat": lat, "lon": lon, "name": str(origin.get("name", "Lieu choisi"))[:120]},
        "maxDriveMin": round(_num(params, "maxDriveMin", 60, 10, 240)),
        "days": round(_num(params, "days", 3, 1, 10)),
        "maxKmDay": _num(params, "maxKmDay", 18, 4, 60),
        "maxDPlusDay": round(_num(params, "maxDPlusDay", 1000, 150, 3500)),
        "description": description,
        "loopOnly": bool(params.get("loopOnly", False)),
        "tolerance": tolerance,
        "tol": TOLERANCES[tolerance],
        "flexDays": bool(params.get("flexDays", False)),
        "limitDPlus": params.get("limitDPlus", True) is not False,
        "wanted": wanted,
        "prefs": apply_wanted(interpret(description), wanted),
    }


def min_days(crit: dict[str, Any]) -> int:
    return max(1, crit["days"] - 1) if crit["flexDays"] else crit["days"]


def max_days(crit: dict[str, Any]) -> int:
    return min(10, crit["days"] + 1) if crit["flexDays"] else crit["days"]


def km_ceiling(crit: dict[str, Any], margin: float = 1.05) -> float:
    """Longest acceptable total distance (extra day + tolerance)."""
    return max_days(crit) * crit["maxKmDay"] * (margin + crit["tol"])


def choose_days(crit: dict[str, Any], km: float, dplus: float) -> int:
    """Requested days, or ±1 day (flexible mode) when the route is clearly longer / shorter."""
    days = crit["days"]
    if not crit["flexDays"]:
        return days
    soft = 1 + crit["tol"] / 2
    need = math.ceil(km / (crit["maxKmDay"] * soft) - 1e-9)
    if crit["limitDPlus"]:
        need = max(need, math.ceil(dplus / (crit["maxDPlusDay"] * soft) - 1e-9))
    if need > days:
        return min(max_days(crit), need)
    if days > 1 and km <= (days - 1) * crit["maxKmDay"] * 0.75:
        return min_days(crit)
    return days


# --------------------------------------------------------------------------------------
# External sources
# --------------------------------------------------------------------------------------


def fetch_isochrone(http: Http, origin: dict[str, Any], minutes: int) -> tuple[list, str]:
    """Driving isochrone ring ([lon, lat] list) + source label; circle fallback."""
    url = (
        f"{IGN}/navigation/isochrone?resource=bdtopo-valhalla&profile=car&costType=time"
        f"&costValue={minutes * 60}&timeUnit=second&direction=departure"
        f"&point={origin['lon']:.5f},{origin['lat']:.5f}&geometryFormat=geojson"
    )
    try:
        data = http.get_json(url)
        geom = data.get("geometry") or {}
        if geom.get("type") == "Polygon":
            return geom["coordinates"][0], "IGN (temps de route réel)"
        if geom.get("type") == "MultiPolygon":
            rings = [poly[0] for poly in geom["coordinates"]]
            return max(rings, key=len), "IGN (temps de route réel)"
    except Exception:  # noqa: BLE001 — degrade to an approximate radius
        pass
    radius = minutes * 0.75  # ~45 km/h average on mixed roads
    return geo.circle_ring(origin["lat"], origin["lon"], radius), "Rayon approximatif (45 km/h)"


def list_trails(http: Http, ring: list, tiles: int = 3) -> list[dict[str, Any]]:
    """Waymarked routes in the area, queried per tile so local loops are not crowded out."""
    min_lat, min_lon, max_lat, max_lon = geo.ring_bbox(ring)
    seen: dict[int, dict[str, Any]] = {}
    dlat = (max_lat - min_lat) / tiles
    dlon = (max_lon - min_lon) / tiles
    for i in range(tiles):
        for j in range(tiles):
            la1, lo1 = min_lat + i * dlat, min_lon + j * dlon
            x1, y1 = geo.latlon_to_merc(la1, lo1)
            x2, y2 = geo.latlon_to_merc(la1 + dlat, lo1 + dlon)
            url = f"{WMT}/list/by_area?bbox={x1:.0f},{y1:.0f},{x2:.0f},{y2:.0f}&limit=100"
            try:
                data = http.get_json(url)
            except Exception:  # noqa: BLE001
                continue
            for r in data.get("results", []):
                if r.get("type") == "relation" and r.get("id") not in seen:
                    seen[r["id"]] = r
    return list(seen.values())


def _way_coords(way: dict[str, Any]) -> list[list[float]]:
    g = way.get("geometry") or {}
    coords = g.get("coordinates") or []
    pts = [list(geo.merc_to_latlon(c[0], c[1])) for c in coords]
    if way.get("direction") == -1 or way.get("direction") == 2:
        pts.reverse()
    return pts


def _collect_ways(node: Any, out: list[list[list[float]]]) -> None:
    if isinstance(node, dict):
        if "ways" in node and isinstance(node["ways"], list):
            for w in node["ways"]:
                if w.get("route_type") == "base" or "geometry" in w:
                    pts = _way_coords(w)
                    if len(pts) >= 2:
                        out.append(pts)
                else:
                    _collect_ways(w, out)
        elif "main" in node:
            _collect_ways(node["main"], out)
    elif isinstance(node, list):
        for item in node:
            _collect_ways(item, out)


def chain_ways(ways: list[list[list[float]]], gap_km: float = 0.25) -> list[list[float]]:
    """Concatenate ordered ways, flipping each to connect; keep the longest chain."""
    chains: list[list[list[float]]] = []
    cur: list[list[float]] = []
    for w in ways:
        if not cur:
            cur = list(w)
            continue
        end = cur[-1]
        d_fwd = geo.haversine_km(end, w[0])
        d_rev = geo.haversine_km(end, w[-1])
        if len(cur) == len(ways[0]) and len(chains) == 0:
            # first way may itself be reversed: test all four joins
            d_cur_rev = geo.haversine_km(cur[0], w[0])
            d_cur_rev2 = geo.haversine_km(cur[0], w[-1])
            if min(d_cur_rev, d_cur_rev2) < min(d_fwd, d_rev):
                cur.reverse()
                end = cur[-1]
                d_fwd = geo.haversine_km(end, w[0])
                d_rev = geo.haversine_km(end, w[-1])
        nxt = w if d_fwd <= d_rev else list(reversed(w))
        if min(d_fwd, d_rev) > gap_km:
            chains.append(cur)
            cur = list(nxt)
        else:
            cur.extend(nxt[1:])
    if cur:
        chains.append(cur)
    return max(chains, key=geo.polyline_km) if chains else []


def fetch_trail_geometry(http: Http, relation_id: int) -> dict[str, Any] | None:
    data = http.get_json(f"{WMT}/details/relation/{int(relation_id)}")
    ways: list[list[list[float]]] = []
    _collect_ways(data.get("route", {}), ways)
    line = chain_ways(ways)
    if len(line) < 2:
        return None
    tags = data.get("tags") or {}
    return {
        "id": data.get("id"),
        "name": data.get("name") or tags.get("name") or "",
        "ref": data.get("ref") or tags.get("ref") or "",
        "group": data.get("group", ""),
        "operator": data.get("operator") or tags.get("operator", ""),
        "linear": data.get("linear", ""),
        "line": line,
        "lengthKm": geo.polyline_km(line),
    }


def fetch_elevations(http: Http, pts: list[list[float]], batch: int = 180) -> list[list[float]]:
    """Add IGN RGE Alti elevation to [lat, lon] points (keeps BRouter elevation if present)."""
    out: list[list[float]] = []
    for i in range(0, len(pts), batch):
        chunk = pts[i : i + batch]
        lons = "|".join(f"{p[1]:.5f}" for p in chunk)
        lats = "|".join(f"{p[0]:.5f}" for p in chunk)
        url = (
            f"{IGN}/altimetrie/1.0/calcul/alti/rest/elevation.json?lon={lons}&lat={lats}"
            "&resource=ign_rge_alti_wld&zonly=true"
        )
        try:
            elev = http.get_json(url).get("elevations") or []
        except Exception:  # noqa: BLE001
            elev = []
        for j, p in enumerate(chunk):
            z = elev[j] if j < len(elev) and isinstance(elev[j], int | float) and elev[j] > -999 else None
            if z is None:
                z = out[-1][2] if out else (p[2] if len(p) > 2 else 0)
            out.append([p[0], p[1], float(z)])
    return out


def fetch_features(http: Http, bbox: tuple[float, float, float, float]) -> dict[str, list]:
    """Named summits, lakes and water points from IGN BD TOPO inside a bbox."""
    min_lat, min_lon, max_lat, max_lon = bbox
    layers = {
        "summit": ("BDTOPO_V3:detail_orographique", {"Sommet", "Col", "Pic", "Crête"}),
        "lake": ("BDTOPO_V3:plan_d_eau", None),
        "water": ("BDTOPO_V3:detail_hydrographique", {"Source", "Point d'eau", "Fontaine",
                                                      "Source captée", "Cascade"}),
    }
    out: dict[str, list] = {"summit": [], "lake": [], "water": [], "waterfall": []}
    for key, (layer, natures) in layers.items():
        url = (
            f"{IGN}/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature"
            f"&outputFormat=application/json&count=1500&TYPENAMES={layer}"
            f"&BBOX={min_lat:.4f},{min_lon:.4f},{max_lat:.4f},{max_lon:.4f},"
            "urn:ogc:def:crs:EPSG::4326"
        )
        try:
            feats = http.get_json(url).get("features") or []
        except Exception:  # noqa: BLE001
            continue
        for f in feats:
            props = f.get("properties") or {}
            nature = props.get("nature") or ""
            if natures is not None and nature not in natures:
                continue
            pt = _feature_point(f.get("geometry") or {})
            if pt is None:
                continue
            item = {"name": props.get("toponyme") or "", "nature": nature, "lat": pt[0], "lon": pt[1]}
            target = "waterfall" if nature == "Cascade" else key
            out[target].append(item)
    return out


def _feature_point(g: dict[str, Any]) -> tuple[float, float] | None:
    t = g.get("type")
    c = g.get("coordinates")
    try:
        if t == "Point":
            return c[1], c[0]
        if t == "MultiPoint":
            return c[0][1], c[0][0]
        if t in ("Polygon", "MultiPolygon"):
            ring = c[0] if t == "Polygon" else c[0][0]
            return sum(p[1] for p in ring) / len(ring), sum(p[0] for p in ring) / len(ring)
    except (TypeError, IndexError, ZeroDivisionError):
        return None
    return None


def drive_minutes(http: Http, origin: dict[str, Any], dest: list[float]) -> float | None:
    url = (
        f"{IGN}/navigation/itineraire?resource=bdtopo-osrm&profile=car&optimization=fastest"
        f"&start={origin['lon']:.5f},{origin['lat']:.5f}&end={dest[1]:.5f},{dest[0]:.5f}"
        "&geometryFormat=geojson&getSteps=false&timeUnit=minute"
    )
    try:
        return float(http.get_json(url)["duration"])
    except Exception:  # noqa: BLE001
        return None


def reverse_city(http: Http, p: list[float]) -> str:
    try:
        data = http.get_json(
            f"{IGN}/geocodage/reverse?lon={p[1]:.5f}&lat={p[0]:.5f}&limit=1&index=address"
        )
        feats = data.get("features") or []
        return (feats[0]["properties"].get("city") or "") if feats else ""
    except Exception:  # noqa: BLE001
        return ""


def brouter_route(http: Http, waypoints: list[tuple[float, float]]) -> list[list[float]]:
    lonlats = "|".join(f"{lon:.5f},{lat:.5f}" for lat, lon in waypoints)
    url = f"{BROUTER}?lonlats={lonlats}&profile=hiking-mountain&alternativeidx=0&format=geojson"
    data = http.get_json(url, retries=1)
    coords = data["features"][0]["geometry"]["coordinates"]
    return [[c[1], c[0], float(c[2]) if len(c) > 2 else 0.0] for c in coords]


# --------------------------------------------------------------------------------------
# Candidates
# --------------------------------------------------------------------------------------


def build_trail_candidates(
    trail: dict[str, Any], crit: dict[str, Any], area: geo.Area, *, section_ratio: float = 0.9
) -> list[dict]:
    """Whole loop or a criteria-sized section of a linear route, starting inside the area.

    ``section_ratio`` sizes linear sections (0.6 leaves room for a return leg when the
    user wants a loop).
    """
    line = trail["line"]
    total_pref = crit["days"] * crit["maxKmDay"]
    target = total_pref * section_ratio
    lower = min_days(crit) * crit["maxKmDay"] * 0.35
    stride = max(1, len(line) // 1500)
    inside_idx = [i for i in range(0, len(line), stride) if area.contains(line[i][0], line[i][1])]
    if not inside_idx:
        return []
    origin = (crit["origin"]["lat"], crit["origin"]["lon"])
    is_loop = geo.haversine_km(line[0], line[-1]) < 0.4 and trail["lengthKm"] > 3
    start_idx = min(inside_idx, key=lambda i: geo.haversine_km(origin, line[i]))
    cands: list[dict] = []
    if is_loop and lower <= trail["lengthKm"] <= km_ceiling(crit):
        rotated = line[start_idx:] + line[1 : start_idx + 1]
        cands.append({"kind": "loop", "line": rotated, "trail": trail})
        return cands
    # Linear section (or section of a loop too long for the criteria).
    cum = geo.cumulative_km(line)
    fwd_len = cum[-1] - cum[start_idx]
    back_len = cum[start_idx]
    if max(fwd_len, back_len) < lower:
        return []
    if fwd_len >= back_len:
        end_km = cum[start_idx] + min(target, fwd_len)
        end_idx = next(i for i in range(start_idx, len(line)) if cum[i] >= end_km - 1e-6)
        section = line[start_idx : end_idx + 1]
    else:
        start_km = cum[start_idx] - min(target, back_len)
        first = next(i for i in range(len(line)) if cum[i] >= start_km - 1e-6)
        section = list(reversed(line[first : start_idx + 1]))
    if geo.polyline_km(section) < total_pref * min(0.35, section_ratio * 0.6) * min_days(crit) / crit["days"]:
        return []
    cands.append({"kind": "traverse", "line": section, "trail": trail})
    return cands


def build_generated_candidates(
    http: Http, crit: dict[str, Any], summits: list[dict], area: geo.Area, limit: int = 2
) -> list[dict]:
    """BRouter loops through a summit: start toward the origin, summit, back via a side arc."""
    total = crit["days"] * crit["maxKmDay"] * 0.85
    origin = (crit["origin"]["lat"], crit["origin"]["lon"])
    named = [s for s in summits if s["name"] and area.contains(s["lat"], s["lon"])]
    hints = crit["prefs"].get("placeHints") or []
    named.sort(key=lambda s: (not _matches_hint(s["name"], hints),
                              geo.haversine_km(origin, (s["lat"], s["lon"]))))
    out: list[dict] = []
    for s in named[: limit * 3]:
        if len(out) >= limit:
            break
        summit = (s["lat"], s["lon"])
        # triangle-ish loop: radius so that the routed perimeter ≈ total (tortuosity ~1.35)
        radius = max(1.5, total / (2 * math.pi * 1.2))
        b = geo.bearing(summit, origin)
        start = geo.destination(summit[0], summit[1], b, radius)
        side1 = geo.destination(summit[0], summit[1], b + 110, radius * 0.9)
        side2 = geo.destination(summit[0], summit[1], b - 110, radius * 0.9)
        try:
            line = brouter_route(http, [start, side1, summit, side2, start])
        except Exception:  # noqa: BLE001
            continue
        length = geo.polyline_km(line)
        if not (total * 0.5 * min_days(crit) / crit["days"] <= length <= km_ceiling(crit, 1.1)):
            continue
        out.append(
            {
                "kind": "loop",
                "line": line,
                "trail": {"id": None, "name": f"Boucle par {s['name']}", "ref": "",
                          "group": "GEN", "operator": "", "lengthKm": length},
                "generated": True,
                "summitName": s["name"],
            }
        )
    return out


# --------------------------------------------------------------------------------------
# Splitting into days, enrichment, scoring
# --------------------------------------------------------------------------------------


def close_loop(http: Http, cand: dict[str, Any], crit: dict[str, Any]) -> dict[str, Any] | None:
    """Turn a trail section into a loop: return to the start by BRouter's hiking network."""
    line = cand["line"]
    try:
        back = brouter_route(http, [(line[-1][0], line[-1][1]), (line[0][0], line[0][1])])
    except Exception:  # noqa: BLE001
        return None
    total = geo.polyline_km(line) + geo.polyline_km(back)
    if total > km_ceiling(crit):
        return None
    # Section points have no elevation yet; the return leg has BRouter's: drop it, the
    # whole loop is re-sampled through IGN RGE Alti later.
    merged = [p[:2] for p in line] + [p[:2] for p in back[1:]]
    return {**cand, "kind": "loop", "line": merged, "closedLoop": True}


def split_days(pts: list[list[float]], days: int) -> list[list[list[float]]]:
    """Split by equal effort (km + D+/100 m, Naismith-like) into ``days`` stages."""
    if days <= 1 or len(pts) < days + 1:
        return [pts]
    effort = [0.0]
    for i in range(1, len(pts)):
        d = geo.haversine_km(pts[i - 1], pts[i])
        up = max(0.0, pts[i][2] - pts[i - 1][2])
        effort.append(effort[-1] + d + up / 100.0)
    total = effort[-1] or 1.0
    cuts = [0]
    for k in range(1, days):
        goal = total * k / days
        idx = min(range(cuts[-1] + 1, len(pts) - 1), key=lambda i: abs(effort[i] - goal),
                  default=cuts[-1] + 1)
        cuts.append(idx)
    cuts.append(len(pts) - 1)
    return [pts[cuts[i] : cuts[i + 1] + 1] for i in range(days)]


def enrich(track: list[list[float]], feats: dict[str, list], bivouacs: list[list[float]]) -> dict:
    lats = [p[0] for p in track]
    lons = [p[1] for p in track]
    box = (min(lats) - 0.02, min(lons) - 0.03, max(lats) + 0.02, max(lons) + 0.03)
    feats = {
        k: [f for f in v if box[0] <= f["lat"] <= box[2] and box[1] <= f["lon"] <= box[3]]
        for k, v in feats.items()
    }
    near = lambda f, km: geo.min_distance_to_track_km((f["lat"], f["lon"]), track) <= km  # noqa: E731
    summits = [f for f in feats.get("summit", []) if f["name"] and near(f, 0.25)]
    lakes = [f for f in feats.get("lake", []) if near(f, 0.6)]
    water = [f for f in feats.get("water", []) if near(f, 0.4)]
    falls = [f for f in feats.get("waterfall", []) if near(f, 0.4)]
    biv_water = [
        any(geo.haversine_km(b, (w["lat"], w["lon"])) <= 1.2 for w in feats.get("water", []))
        for b in bivouacs
    ]
    uniq = lambda items: list(dict.fromkeys(i["name"] for i in items if i["name"]))  # noqa: E731
    return {
        "summits": uniq(summits)[:8],
        "lakes": uniq(lakes)[:6] or ([f"{len(lakes)} plan(s) d'eau"] if lakes else []),
        "waterPoints": len(water),
        "waterfalls": len(falls),
        "bivouacWater": biv_water,
    }


def score_candidate(c: dict[str, Any], crit: dict[str, Any]) -> tuple[float, list[str]]:
    prefs = crit["prefs"]
    feats, flags = set(prefs["features"]), prefs["flags"]
    reasons: list[str] = []
    score = 100.0
    for v in c["violations"]:
        score -= 18
        reasons.append(f"⚠ {v}")
    for v in c.get("tolerated", []):
        score -= 4
        reasons.append(f"≈ {v}")
    n_days = len(c["stages"])
    if n_days != crit["days"]:
        score -= 6 * abs(n_days - crit["days"])
        reasons.append(f"Proposée en {n_days} jour{'s' if n_days > 1 else ''} (au lieu de {crit['days']})")
    used = c["stats"]["distanceKm"] / (n_days * crit["maxKmDay"])
    score -= abs(0.85 - used) * 40
    if c["driveMin"] is not None:
        score -= c["driveMin"] * 0.12
    if c["kind"] == "traverse":
        score -= 4 if flags.get("traverse") else (18 if flags.get("loop") else 12)
        reasons.append("Traversée : prévoir le retour (navette / transport)")
    else:
        if c.get("closedLoop"):
            reasons.append("Boucle : section balisée + retour au départ par d'autres sentiers")
        if flags.get("loop"):
            score += 10
    trail_name = normalize(c["trail"].get("name", "") + " " + c["trail"].get("ref", ""))
    for kw in prefs["keywords"]:
        if f" {kw}" in trail_name:
            score += 15
            reasons.append(f"Correspond à « {kw} »")
    e = c["enrich"]
    if "summit" in feats:
        score += min(24, 8 * len(e["summits"])) + min(10, c["stats"]["altMax"] / 250)
    if "lake" in feats and e["lakes"]:
        score += 15
        reasons.append("Passe près d'un lac")
    if "water" in feats:
        score += min(12, 2 * e["waterPoints"]) + 4 * sum(e["bivouacWater"])
    if "waterfall" in feats and e["waterfalls"]:
        score += 10
    if flags.get("gr") and c["trail"].get("group") == "NAT":
        score += 10
        reasons.append("Itinéraire GR")
    if flags.get("quiet") and c["trail"].get("group") in ("LOC", "REG", "GEN"):
        score += 6
    if flags.get("easy"):
        score -= c["stats"]["dPlus"] / max(1, n_days) / 120
    if flags.get("hard"):
        score += c["stats"]["dPlus"] / max(1, n_days) / 150
    for name in e["summits"] + [x for x in e["lakes"] if "plan(s)" not in x]:
        if _matches_hint(name, prefs.get("placeHints") or []):
            score += 12
            reasons.append(f"Passe par {name} (suggéré)")
    if e["summits"]:
        reasons.append("Sommets : " + ", ".join(e["summits"][:4]))
    if any(e["bivouacWater"]):
        reasons.append("Eau à proximité de bivouac(s)")
    return round(score, 1), reasons


def to_hike_doc(c: dict[str, Any], crit: dict[str, Any], rank: int) -> dict[str, Any]:
    trail = c["trail"]
    stages_pts = c["stages"]
    stages = []
    for i, pts in enumerate(stages_pts):
        st = geo.elevation_stats(pts)
        stages.append(
            {
                "day": i + 1,
                "color": DAY_COLORS[i % len(DAY_COLORS)],
                "title": f"Jour {i + 1} — {st['distanceKm']:.1f} km, +{st['dPlus']} m",
                "points": [[round(p[0], 5), round(p[1], 5), round(p[2])] for p in pts],
            }
        )
    start = stages_pts[0][0]
    hi = max((p for s in stages_pts for p in s), key=lambda p: p[2])
    label = trail.get("ref") or ""
    name = trail.get("name") or label or "Itinéraire balisé"
    title = f"{label} — {name}" if label and label not in name else name
    kind_txt = "Boucle" if c["kind"] == "loop" else "Traversée"
    drive = c["driveMin"]
    drive_txt = f"~{int(drive // 60)}h{int(drive % 60):02d}" if drive and drive >= 60 else (
        f"~{round(drive)} min" if drive else "?")
    origin_name = crit["origin"]["name"]
    if c.get("generated"):
        source = {"type": "generated", "label": "Boucle générée (BRouter)",
                  "cls": "bg-violet-100 text-violet-800 border-violet-200"}
    else:
        source = {"type": "osm", "label": "Itinéraire balisé OSM",
                  "cls": "bg-emerald-100 text-emerald-800 border-emerald-200",
                  "osmRelation": trail.get("id")}
    return {
        "schema": 1,
        "title": title[:150],
        "shortName": (label or name)[:40],
        "subtitle": f"{kind_txt} · départ {c['startCity'] or 'sentier'} · {trail.get('operator') or ''}".rstrip(" ·"),
        "driveTime": f"{drive_txt} de {origin_name}",
        "driveMinutes": round(drive) if drive else None,
        "kind": c["kind"],
        "color": RESULT_COLORS[rank % len(RESULT_COLORS)],
        "tips": " ".join(c["reasons"]),
        "origin": crit["origin"],
        "start": {"name": c["startCity"] or "Départ", "coords": [start[0], start[1], round(start[2])],
                  "desc": "Départ de l'itinéraire (accès voiture)."},
        "summit": {"name": "Point culminant", "coords": [hi[0], hi[1], round(hi[2])],
                   "desc": (", ".join(c["enrich"]["summits"][:3]) or "Point le plus haut du parcours.")},
        "bivouacs": [
            {"num": i + 1, "name": f"Bivouac {i + 1} (fin J{i + 1})",
             "desc": "Point d'eau à moins de 1,2 km." if c["enrich"]["bivouacWater"][i] else
             "Pas de point d'eau recensé à proximité : prévoir l'eau.",
             "color": BIV_COLORS[i % len(BIV_COLORS)],
             "coords": [s[-1][0], s[-1][1], round(s[-1][2])]}
            for i, s in enumerate(stages_pts[:-1])
        ],
        "stages": stages,
        "stats": c["stats"],
        "source": source,
        "search": {
            "score": c["score"],
            "reasons": c["reasons"],
            "violations": c["violations"],
            "matches": c["enrich"],
            **({"ai": c["ai"]} if c.get("ai") else {}),
            "criteria": {k: crit[k] for k in ("maxDriveMin", "days", "maxKmDay", "maxDPlusDay",
                                               "description", "tolerance", "flexDays",
                                               "limitDPlus", "wanted")},
        },
        "notes": "",
    }


# --------------------------------------------------------------------------------------
# Orchestration
# --------------------------------------------------------------------------------------


def run_search(params: dict[str, Any], progress: Progress, http: Http | None = None,
               max_results: int = 8, llm: llm_mod.GeminiClient | None = None) -> dict[str, Any]:
    http = http or Http()
    crit = parse_criteria(params)
    use_ai = llm is not None and params.get("_ai") is True
    crit["ai"] = {"enabled": use_ai,
                  "model": f"{llm.model} + {llm.fast_model}" if use_ai and llm else None,
                  "summary": None, "overall": None, "error": params.get("_aiNote")}
    if use_ai:
        progress("Analyse de votre demande par l'IA (Gemini)…", 0.02)
        try:
            interpreted = llm_mod.interpret_request(llm, crit["description"], crit)
            crit["prefs"] = apply_wanted(merge_ai(crit["prefs"], interpreted), crit["wanted"])
            crit["ai"]["summary"] = interpreted["summary"]
        except llm_mod.LLMError as exc:
            crit["ai"]["error"] = f"Analyse IA indisponible ({exc}) : recherche par mots-clés."
    progress("Zone accessible en voiture (isochrone)…", 0.05)
    ring, iso_source = fetch_isochrone(http, crit["origin"], crit["maxDriveMin"])
    area = geo.Area(ring)
    ring = area.ring

    progress("Itinéraires balisés dans la zone…", 0.15)
    try:
        trails = list_trails(http, ring)
    except Exception:  # noqa: BLE001
        trails = []
    trails = [t for t in trails if t.get("group") in ("NAT", "REG", "LOC")]
    want_loop = crit["loopOnly"] or crit["prefs"]["flags"].get("loop")
    want_gr = crit["prefs"]["flags"].get("gr")
    kws = crit["prefs"]["keywords"]

    def priority(t: dict[str, Any]) -> tuple[int, int, int]:
        name = normalize(f"{t.get('name', '')} {t.get('ref', '')}")
        kw_hit = 0 if any(f" {k}" in name for k in kws) else 1
        loop_rank = 0 if (t.get("linear") == "no") == bool(want_loop) else 1
        group_rank = {"NAT": 0 if want_gr else 1, "REG": 0, "LOC": 1}.get(t.get("group", ""), 2)
        return kw_hit, loop_rank, group_rank

    trails.sort(key=priority)
    trails = trails[:32]

    geoms: list[dict] = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        for i, g in enumerate(pool.map(lambda t: _safe(fetch_trail_geometry, http, t["id"]), trails)):
            progress(f"Géométrie des itinéraires ({i + 1}/{len(trails)})…", 0.15 + 0.25 * (i + 1) / max(1, len(trails)))
            if g:
                geoms.append(g)

    candidates: list[dict] = []
    for g in geoms:
        candidates.extend(build_trail_candidates(g, crit, area))
    if want_loop:
        sections: list[dict] = []
        for g in geoms:
            sections.extend(
                c for c in build_trail_candidates(g, crit, area, section_ratio=0.55)
                if c["kind"] == "traverse"
            )
        sections.sort(key=lambda c: c["trail"].get("group") != "NAT")
        for i, sec in enumerate(sections[:5]):
            progress(f"Boucles sur itinéraires balisés ({i + 1}/5)…", 0.42 + 0.02 * i)
            looped = close_loop(http, sec, crit)
            if looped:
                candidates.append(looped)

    bbox = geo.ring_bbox(ring)
    progress("Sommets, lacs et points d'eau (IGN BD TOPO)…", 0.45)
    area_feats = fetch_features(http, bbox) if (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) < 4.0 else {
        "summit": [], "lake": [], "water": [], "waterfall": []}

    hint_summits = any(_matches_hint(s["name"], crit["prefs"].get("placeHints") or [])
                       for s in area_feats["summit"])
    if "summit" in crit["prefs"]["features"] or hint_summits or len(candidates) < 3:
        progress("Génération de boucles autour des sommets (BRouter)…", 0.5)
        n_gen = 3 if want_loop else 2
        candidates.extend(
            build_generated_candidates(http, crit, area_feats["summit"], area, limit=n_gen)
        )
    loop_fallback_note = None
    if crit["loopOnly"]:  # "boucle" souhaitée = bonus ; « boucles uniquement » = filtre
        if any(c["kind"] == "loop" for c in candidates):
            candidates = [c for c in candidates if c["kind"] == "loop"]
        else:
            loop_fallback_note = (
                "Aucune boucle compatible trouvée : voici des traversées (prévoir le retour)."
            )

    if not candidates:
        return {"criteria": _public_crit(crit), "isochrone": ring, "isochroneSource": iso_source,
                "results": [], "message": "Aucun itinéraire compatible trouvé dans cette zone. "
                "Essayez d'augmenter le temps de route ou la distance par jour."}

    # Pre-rank cheaply by length fit, keep the best few for the expensive steps.
    total_pref = crit["days"] * crit["maxKmDay"]
    candidates.sort(key=lambda c: abs(geo.polyline_km(c["line"]) - 0.85 * total_pref))
    candidates = _dedupe(candidates)[: max_results + (6 if use_ai else 4)]

    finished: list[dict] = []
    for i, c in enumerate(candidates):
        progress(f"Altitude, étapes et accès ({i + 1}/{len(candidates)})…", 0.55 + 0.4 * i / len(candidates))
        pts = geo.resample(c["line"], 0.1)
        if not c.get("generated"):
            pts = fetch_elevations(http, [p[:2] for p in pts])
        stats = geo.elevation_stats(pts)
        stages = split_days(pts, choose_days(crit, stats["distanceKm"], stats["dPlus"]))
        violations: list[str] = []
        tolerated: list[str] = []
        for d, s in enumerate(stages, start=1):
            st = geo.elevation_stats(s)
            km, lim_km = st["distanceKm"], crit["maxKmDay"]
            if km > lim_km * (1.03 + crit["tol"]):
                violations.append(f"J{d} : {km:.1f} km > {lim_km:.0f} km")
            elif km > lim_km * 1.03:
                tolerated.append(f"J{d} : {km:.1f} km (max {lim_km:.0f}, toléré)")
            if crit["limitDPlus"]:
                lim_d = crit["maxDPlusDay"]
                if st["dPlus"] > lim_d * (1.05 + crit["tol"]):
                    violations.append(f"J{d} : +{st['dPlus']} m > +{lim_d} m")
                elif st["dPlus"] > lim_d * 1.05:
                    tolerated.append(f"J{d} : +{st['dPlus']} m (max +{lim_d}, toléré)")
        c.update(stages=stages, stats=stats, violations=violations, tolerated=tolerated)
        c["enrich"] = enrich(geo.resample(pts, 0.1), area_feats, [s[-1] for s in stages[:-1]])
        c["driveMin"] = drive_minutes(http, crit["origin"], pts[0])
        if c["driveMin"] is not None and c["driveMin"] > crit["maxDriveMin"] * (1.15 + crit["tol"]):
            continue
        c["startCity"] = reverse_city(http, pts[0])
        c["score"], c["reasons"] = score_candidate(c, crit)
        finished.append(c)

    finished.sort(key=lambda c: c["score"], reverse=True)
    if use_ai and finished:
        progress("Comparaison des itinéraires par l'IA…", 0.96)
        pool = finished[: max_results + 4]
        try:
            judged = llm_mod.judge_candidates(llm, crit, pool)
            for i, c in enumerate(pool):
                c["ai"] = judged["ranking"].get(i)
            crit["ai"]["overall"] = judged["overall"] or None
            # AI fit first, rule score breaks ties; unranked candidates go last
            pool.sort(key=lambda c: (c.get("ai") is not None, (c.get("ai") or {}).get("score", 0),
                                     c["score"]), reverse=True)
            finished = pool
        except llm_mod.LLMError as exc:
            note = f"Classement IA indisponible ({exc}) : classement par règles."
            crit["ai"]["error"] = f"{crit['ai']['error']} {note}" if crit["ai"]["error"] else note
    results = [to_hike_doc(c, crit, i) for i, c in enumerate(finished[:max_results])]
    progress("Terminé", 1.0)
    return {"criteria": _public_crit(crit), "isochrone": ring, "isochroneSource": iso_source,
            "results": results,
            "message": (loop_fallback_note if results else
                        "Aucun itinéraire ne respecte le temps de route demandé.")}


def _matches_hint(name: str, hints: list[str]) -> bool:
    if not name or not hints:
        return False
    n = normalize(name)
    return any(f" {h} " in n or normalize(h).strip() == n.strip() for h in hints)


def _public_crit(crit: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in crit.items()}


def _safe(fn: Callable[..., Any], *args: Any) -> Any:
    try:
        return fn(*args)
    except Exception:  # noqa: BLE001
        return None


def _dedupe(cands: list[dict]) -> list[dict]:
    """Drop candidates whose start and end are both within 1 km of a better one."""
    kept: list[dict] = []
    for c in cands:
        a, b = c["line"][0], c["line"][-1]
        if any(
            geo.haversine_km(a, k["line"][0]) < 1 and geo.haversine_km(b, k["line"][-1]) < 1
            for k in kept
        ):
            continue
        kept.append(c)
    return kept
