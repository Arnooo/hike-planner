// =========================================================================
// COUCHES MÉTÉO SUR LA CARTE (Leaflet)
// =========================================================================
// 1. Radar précipitations RainViewer (observé, temps réel, gratuit)
// 2. Grille de prévision Open-Meteo à l'heure choisie : température (couleur),
//    pluie / neige et vent (flèche + km/h), recalculée selon l'emprise de la carte.

import { windDirLabel } from './trackweather.js';

export const RAINVIEWER_INDEX = 'https://api.rainviewer.com/public/weather-maps.json';
const GRID_COLS = 7;
const GRID_ROWS = 5;

/** Couleur de température (palette froide → chaude). */
export function tempColor(t) {
  if (!Number.isFinite(t)) return '#94a3b8';
  const stops = [
    [-15, [49, 46, 129]], [-5, [37, 99, 235]], [0, [96, 165, 250]], [5, [52, 211, 153]],
    [12, [250, 204, 21]], [20, [249, 115, 22]], [30, [220, 38, 38]]
  ];
  if (t <= stops[0][0]) return `rgb(${stops[0][1].join(',')})`;
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1];
      const [t1, c1] = stops[i];
      const f = (t - t0) / (t1 - t0);
      return `rgb(${c0.map((c, k) => Math.round(c + (c1[k] - c) * f)).join(',')})`;
    }
  }
  return `rgb(${stops[stops.length - 1][1].join(',')})`;
}

/** Points de grille couvrant l'emprise (bounds Leaflet) : [{lat, lon, row, col}]. */
export function gridPoints(south, west, north, east, cols = GRID_COLS, rows = GRID_ROWS) {
  const pts = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      pts.push({
        row: r,
        col: c,
        lat: Number((south + (north - south) * (r + 0.5) / rows).toFixed(3)),
        lon: Number((west + (east - west) * (c + 0.5) / cols).toFixed(3))
      });
    }
  }
  return pts;
}

export function buildGridUrl(points, dateISO) {
  const p = new URLSearchParams();
  p.set('latitude', points.map(x => x.lat).join(','));
  p.set('longitude', points.map(x => x.lon).join(','));
  p.set('hourly', 'temperature_2m,precipitation,rain,snowfall,wind_speed_10m,wind_direction_10m,wind_gusts_10m');
  p.set('timezone', 'auto');
  p.set('start_date', dateISO);
  p.set('end_date', dateISO);
  p.set('wind_speed_unit', 'kmh');
  return `https://api.open-meteo.com/v1/forecast?${p.toString().replace(/%2C/g, ',')}`;
}

/** Valeurs de chaque point de grille à l'heure `hour` (entier 0-23). */
export function gridValuesAt(payload, hour) {
  const locs = Array.isArray(payload) ? payload : [payload];
  return locs.map(loc => {
    const h = loc?.hourly;
    if (!h) return null;
    const i = Math.max(0, Math.min((h.time?.length || 1) - 1, hour));
    const j = Math.min((h.time?.length || 1) - 1, hour + 1); // precip stamped at the end of the hour
    return {
      tempC: h.temperature_2m?.[i],
      rainMm: h.rain?.[j] ?? 0,
      snowCm: h.snowfall?.[j] ?? 0,
      windKmh: h.wind_speed_10m?.[i],
      windDirDeg: h.wind_direction_10m?.[i],
      gustKmh: h.wind_gusts_10m?.[i]
    };
  });
}

export function createRainRadarLayer(L) {
  const group = L.layerGroup();
  let tileLayer = null;
  group.on('add', async () => {
    if (tileLayer) return;
    try {
      const res = await fetch(RAINVIEWER_INDEX);
      const idx = await res.json();
      const frames = [...(idx.radar?.past || []), ...(idx.radar?.nowcast || [])];
      const last = idx.radar?.past?.[idx.radar.past.length - 1] || frames[frames.length - 1];
      if (!last) return;
      tileLayer = L.tileLayer(`${idx.host}${last.path}/256/{z}/{x}/{y}/2/1_1.png`, {
        opacity: 0.6,
        maxNativeZoom: 7,
        maxZoom: 18,
        attribution: 'Radar © RainViewer'
      });
      group.addLayer(tileLayer);
      group.fire('frame', { time: last.time });
    } catch (_) {
      group.fire('error');
    }
  });
  return group;
}

/**
 * Grille de prévision Open-Meteo. `getTime()` renvoie { dateISO, hour } à afficher.
 * Appeler `layer.refresh()` quand l'heure choisie change.
 */
export function createForecastGridLayer(L, map, getTime) {
  const group = L.layerGroup();
  const cache = new Map();
  let timer = null;
  let seq = 0;

  async function render() {
    if (!map.hasLayer(group)) return;
    const t = getTime();
    if (!t?.dateISO) return;
    const b = map.getBounds();
    const pts = gridPoints(b.getSouth(), b.getWest(), b.getNorth(), b.getEast());
    const url = buildGridUrl(pts, t.dateISO);
    const mySeq = ++seq;
    let payload = cache.get(url);
    if (!payload) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        payload = await res.json();
        cache.set(url, payload);
      } catch (_) {
        group.fire('error');
        return;
      }
    }
    if (mySeq !== seq) return;
    const values = gridValuesAt(payload, Math.floor(t.hour));
    group.clearLayers();
    const dLat = (b.getNorth() - b.getSouth()) / GRID_ROWS;
    const dLon = (b.getEast() - b.getWest()) / GRID_COLS;
    pts.forEach((p, i) => {
      const v = values[i];
      if (!v || !Number.isFinite(v.tempC)) return;
      L.rectangle(
        [[p.lat - dLat / 2, p.lon - dLon / 2], [p.lat + dLat / 2, p.lon + dLon / 2]],
        { stroke: false, fillColor: tempColor(v.tempC), fillOpacity: 0.32, interactive: false }
      ).addTo(group);
      const precip = v.snowCm > 0.05 ? `❄${v.snowCm.toFixed(1)}` : v.rainMm > 0.05 ? `💧${v.rainMm.toFixed(1)}` : '';
      const rot = ((v.windDirDeg ?? 0) + 180) % 360;
      const html = `
        <div class="wx-grid-cell" title="${windDirLabel(v.windDirDeg)} ${Math.round(v.windKmh ?? 0)} km/h">
          <div class="wx-grid-temp">${Math.round(v.tempC)}°</div>
          <div class="wx-grid-wind"><span style="display:inline-block;transform:rotate(${rot}deg)">↑</span>${Math.round(v.windKmh ?? 0)}</div>
          ${precip ? `<div class="wx-grid-precip">${precip}</div>` : ''}
        </div>`;
      L.marker([p.lat, p.lon], {
        interactive: false,
        keyboard: false,
        icon: L.divIcon({ className: 'wx-grid-icon', html, iconSize: [46, 40], iconAnchor: [23, 20] })
      }).addTo(group);
    });
    group.fire('rendered', { ...t });
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(render, 450);
  }

  group.on('add', () => {
    map.on('moveend', schedule);
    render();
  });
  group.on('remove', () => {
    map.off('moveend', schedule);
    group.clearLayers();
  });
  group.refresh = schedule;
  return group;
}
