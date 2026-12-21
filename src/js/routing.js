// =========================================================================
// ROUTAGE SUR SENTIERS RÉELS (BRouter -> IGN BD TOPO + RGE Alti) — sans DOM
// =========================================================================

export async function fetchWithTimeout(url, timeoutMs = 11000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(id);
    return res;
  } catch (e) {
    clearTimeout(id);
    throw e;
  }
}

export async function routeSegmentBRouter(waypointsLatLon) {
  const lonlats = waypointsLatLon.map(([lat, lon]) => `${lon.toFixed(5)},${lat.toFixed(5)}`).join('|');
  const url = `https://brouter.de/brouter?lonlats=${lonlats}&profile=hiking-mountain&alternativeidx=0&format=geojson`;
  const res = await fetchWithTimeout(url, 12000);
  if (!res.ok) throw new Error(`BRouter HTTP ${res.status}`);
  const geojson = await res.json();
  const coords = geojson?.features?.[0]?.geometry?.coordinates;
  if (!coords || coords.length < 2) throw new Error('BRouter géométrie vide');
  return coords.map(c => [c[1], c[0], Math.round(c[2] ?? 0)]);
}

export async function routeSegmentIGN(waypointsLatLon) {
  const start = waypointsLatLon[0];
  const end = waypointsLatLon[waypointsLatLon.length - 1];
  const intermediates = waypointsLatLon.slice(1, -1);

  let url =
    `https://data.geopf.fr/navigation/itineraire?resource=bdtopo-osrm&profile=pedestrian` +
    `&start=${start[1].toFixed(5)},${start[0].toFixed(5)}` +
    `&end=${end[1].toFixed(5)},${end[0].toFixed(5)}&geometryFormat=geojson`;
  if (intermediates.length) {
    url += `&intermediates=${intermediates.map(([lat, lon]) => `${lon.toFixed(5)},${lat.toFixed(5)}`).join('|')}`;
  }

  const res = await fetchWithTimeout(url, 12000);
  if (!res.ok) throw new Error(`IGN Nav HTTP ${res.status}`);
  const data = await res.json();
  const coords = data?.geometry?.coordinates;
  if (!coords || coords.length < 2) throw new Error('IGN géométrie vide');

  const step = Math.max(1, Math.floor(coords.length / 75));
  const sampled = coords.filter((_, idx) => idx % step === 0 || idx === coords.length - 1);
  const lons = sampled.map(c => c[0].toFixed(5)).join('|');
  const lats = sampled.map(c => c[1].toFixed(5)).join('|');

  try {
    const altiUrl = `https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json?lon=${lons}&lat=${lats}&resource=ign_rge_alti_wld&zonly=true`;
    const altiRes = await fetchWithTimeout(altiUrl, 8000);
    if (altiRes.ok) {
      const altiData = await altiRes.json();
      const elevations = altiData?.elevations || [];
      if (elevations.length === sampled.length) {
        return sampled.map((c, i) => [c[1], c[0], Math.round(elevations[i] > -999 ? elevations[i] : 500)]);
      }
    }
  } catch (_) {}
  return sampled.map(c => [c[1], c[0], 500]);
}

/** Altitudes IGN RGE Alti pour des points [lat, lon] (par lots de 150) ; null si indisponible. */
export async function fetchElevationsIGN(pointsLatLon) {
  const out = [];
  for (let i = 0; i < pointsLatLon.length; i += 150) {
    const chunk = pointsLatLon.slice(i, i + 150);
    const lons = chunk.map(p => p[1].toFixed(5)).join('|');
    const lats = chunk.map(p => p[0].toFixed(5)).join('|');
    const url = `https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json?lon=${lons}&lat=${lats}&resource=ign_rge_alti_wld&zonly=true`;
    const res = await fetchWithTimeout(url, 8000);
    if (!res.ok) return null;
    const data = await res.json();
    const elev = data?.elevations || [];
    if (elev.length !== chunk.length) return null;
    out.push(...elev.map(z => (z > -999 ? Math.round(z) : null)));
  }
  return out;
}

/** Ligne droite densifiée (pas ~50 m) entre a et b, en [lat, lon]. */
export function densifyStraight(a, b, stepKm = 0.05) {
  const R = 6371;
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLon = ((b[1] - a[1]) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((a[0] * Math.PI) / 180) * Math.cos((b[0] * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  const km = 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  const n = Math.max(1, Math.min(400, Math.ceil(km / stepKm)));
  return Array.from({ length: n + 1 }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
}

const segmentRouteCache = new Map();

/**
 * Tronçon entre deux points [lat, lon] : sentiers BRouter, sinon IGN piéton, sinon ligne droite
 * (altitudes IGN). Résultat { points: [[lat, lon, alt]], source: 'brouter' | 'ign' | 'straight' }.
 */
export async function routeBetween(a, b) {
  const key = `${a[0].toFixed(5)},${a[1].toFixed(5)}>${b[0].toFixed(5)},${b[1].toFixed(5)}`;
  if (segmentRouteCache.has(key)) return segmentRouteCache.get(key);
  let result;
  try {
    result = { points: await routeSegmentBRouter([a, b]), source: 'brouter' };
  } catch (_errBRouter) {
    try {
      result = { points: await routeSegmentIGN([a, b]), source: 'ign' };
    } catch (_errIGN) {
      const line = densifyStraight(a, b);
      let elev = null;
      try {
        elev = await fetchElevationsIGN(line);
      } catch (_) {}
      let last = 0;
      result = {
        points: line.map((p, i) => {
          const z = elev?.[i];
          if (Number.isFinite(z)) last = z;
          return [p[0], p[1], Number.isFinite(z) ? z : last];
        }),
        source: 'straight'
      };
      return result; // never cache a degraded result: retry the trails next time
    }
  }
  segmentRouteCache.set(key, result);
  return result;
}

/** Vide le cache des tronçons (tests). */
export function clearRouteCache() {
  segmentRouteCache.clear();
}
