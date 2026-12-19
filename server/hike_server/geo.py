"""Small geometry toolkit (WGS84 + Web Mercator), no dependencies."""

from __future__ import annotations

import math
from collections.abc import Sequence

R_EARTH_KM = 6371.0088
MERC_R = 6378137.0

LatLon = tuple[float, float]


def haversine_km(a: Sequence[float], b: Sequence[float]) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = (
        math.sin((lat2 - lat1) / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    )
    return 2 * R_EARTH_KM * math.asin(min(1.0, math.sqrt(h)))


def merc_to_latlon(x: float, y: float) -> LatLon:
    lon = math.degrees(x / MERC_R)
    lat = math.degrees(2 * math.atan(math.exp(y / MERC_R)) - math.pi / 2)
    return lat, lon


def latlon_to_merc(lat: float, lon: float) -> tuple[float, float]:
    x = MERC_R * math.radians(lon)
    y = MERC_R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
    return x, y


def polyline_km(pts: Sequence[Sequence[float]]) -> float:
    return sum(haversine_km(pts[i - 1], pts[i]) for i in range(1, len(pts)))


def cumulative_km(pts: Sequence[Sequence[float]]) -> list[float]:
    out = [0.0]
    for i in range(1, len(pts)):
        out.append(out[-1] + haversine_km(pts[i - 1], pts[i]))
    return out


def resample(pts: Sequence[Sequence[float]], step_km: float) -> list[list[float]]:
    """Points every ``step_km`` along the polyline (keeps first and last)."""
    if len(pts) < 2:
        return [list(p) for p in pts]
    out = [list(pts[0])]
    carry = 0.0
    for i in range(1, len(pts)):
        a, b = pts[i - 1], pts[i]
        seg = haversine_km(a, b)
        if seg <= 0:
            continue
        pos = step_km - carry
        while pos <= seg:
            t = pos / seg
            out.append([a[k] + (b[k] - a[k]) * t for k in range(len(a))])
            pos += step_km
        carry = seg - (pos - step_km)
    if haversine_km(out[-1], pts[-1]) > 1e-4:
        out.append(list(pts[-1]))
    return out


def point_in_polygon(lat: float, lon: float, ring: Sequence[Sequence[float]]) -> bool:
    """Ray casting; ``ring`` is a list of [lon, lat] (GeoJSON order)."""
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if (yi > lat) != (yj > lat):
            x_cross = (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi
            if lon < x_cross:
                inside = not inside
        j = i
    return inside


def simplify_ring(ring: Sequence[Sequence[float]], max_pts: int = 300) -> list[list[float]]:
    """Keep at most ``max_pts`` vertices (uniform decimation, ring stays closed)."""
    if len(ring) <= max_pts:
        return [list(p) for p in ring]
    step = math.ceil(len(ring) / max_pts)
    out = [list(p) for p in ring[::step]]
    if out[-1] != list(ring[-1]):
        out.append(list(ring[-1]))
    return out


class Area:
    """Point-in-area test with a bbox pre-filter on a simplified ring."""

    def __init__(self, ring: Sequence[Sequence[float]]) -> None:
        self.ring = simplify_ring(ring)
        self.bbox = ring_bbox(self.ring)

    def contains(self, lat: float, lon: float) -> bool:
        b = self.bbox
        if not (b[0] <= lat <= b[2] and b[1] <= lon <= b[3]):
            return False
        return point_in_polygon(lat, lon, self.ring)


def fast_km(a: Sequence[float], b: Sequence[float]) -> float:
    """Equirectangular approximation (good to <0.5 % under ~50 km)."""
    x = math.radians(b[1] - a[1]) * math.cos(math.radians((a[0] + b[0]) / 2))
    y = math.radians(b[0] - a[0])
    return R_EARTH_KM * math.hypot(x, y)


def ring_bbox(ring: Sequence[Sequence[float]]) -> tuple[float, float, float, float]:
    """(min_lat, min_lon, max_lat, max_lon) of a [lon, lat] ring."""
    lons = [p[0] for p in ring]
    lats = [p[1] for p in ring]
    return min(lats), min(lons), max(lats), max(lons)


def circle_ring(lat: float, lon: float, radius_km: float, n: int = 36) -> list[list[float]]:
    ring = []
    for i in range(n + 1):
        ang = 2 * math.pi * i / n
        dlat = radius_km / 111.32 * math.cos(ang)
        dlon = radius_km / (111.32 * math.cos(math.radians(lat))) * math.sin(ang)
        ring.append([lon + dlon, lat + dlat])
    return ring


def destination(lat: float, lon: float, bearing_deg: float, dist_km: float) -> LatLon:
    br = math.radians(bearing_deg)
    d = dist_km / R_EARTH_KM
    la1, lo1 = math.radians(lat), math.radians(lon)
    la2 = math.asin(math.sin(la1) * math.cos(d) + math.cos(la1) * math.sin(d) * math.cos(br))
    lo2 = lo1 + math.atan2(
        math.sin(br) * math.sin(d) * math.cos(la1), math.cos(d) - math.sin(la1) * math.sin(la2)
    )
    return math.degrees(la2), (math.degrees(lo2) + 540) % 360 - 180


def bearing(a: Sequence[float], b: Sequence[float]) -> float:
    la1, la2 = math.radians(a[0]), math.radians(b[0])
    dlon = math.radians(b[1] - a[1])
    y = math.sin(dlon) * math.cos(la2)
    x = math.cos(la1) * math.sin(la2) - math.sin(la1) * math.cos(la2) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def min_distance_to_track_km(p: Sequence[float], track: Sequence[Sequence[float]]) -> float:
    """Distance from a point to the nearest track vertex (track pre-resampled ~100 m)."""
    return min(fast_km(p, t) for t in track) if track else math.inf


def elevation_stats(pts: Sequence[Sequence[float]]) -> dict[str, float]:
    """Distance, D+/D- with a 2.5 m hysteresis (same rule as the frontend)."""
    dist = 0.0
    up = down = 0.0
    ref = pts[0][2] if pts else 0.0
    alts = [p[2] for p in pts] or [0.0]
    for i in range(1, len(pts)):
        dist += haversine_km(pts[i - 1], pts[i])
        diff = pts[i][2] - ref
        if diff >= 2.5:
            up += diff
            ref = pts[i][2]
        elif diff <= -2.5:
            down -= diff
            ref = pts[i][2]
    return {
        "distanceKm": round(dist, 1),
        "dPlus": round(up),
        "dMinus": round(down),
        "altMin": round(min(alts)),
        "altMax": round(max(alts)),
    }
