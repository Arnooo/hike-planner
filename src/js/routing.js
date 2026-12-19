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
