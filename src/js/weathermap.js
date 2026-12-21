// =========================================================================
// CALQUES MÉTÉO DE LA CARTE (Leaflet)
// =========================================================================
// 1. Radar des précipitations en direct (RainViewer) : dernière image + animation ~2 h.
// 2. Prévision des précipitations (Open-Meteo) à l'heure choisie : grille de points sur
//    l'emprise de la carte, interpolée en image lissée (pluie en bleu→rouge, neige en violet).

export const RAINVIEWER_INDEX = 'https://api.rainviewer.com/public/weather-maps.json';
export const PRECIP_GRID = Object.freeze({ cols: 10, rows: 7 });

const RAIN_STOPS = [
  [0.1, [147, 197, 253]], [0.5, [59, 130, 246]], [1, [34, 197, 94]], [2, [250, 204, 21]],
  [4, [249, 115, 22]], [8, [220, 38, 38]], [16, [190, 24, 93]]
];
const SNOW_STOPS = [
  [0.1, [233, 213, 255]], [0.5, [196, 181, 253]], [1, [167, 139, 250]], [2, [139, 92, 246]],
  [4, [109, 40, 217]], [8, [76, 29, 149]], [16, [59, 7, 100]]
];

function rampColor(stops, mmh) {
  if (mmh <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (mmh <= stops[i][0]) {
      const [v0, c0] = stops[i - 1];
      const [v1, c1] = stops[i];
      const f = (Math.log(mmh) - Math.log(v0)) / (Math.log(v1) - Math.log(v0));
      return c0.map((c, k) => Math.round(c + (c1[k] - c) * f));
    }
  }
  return stops[stops.length - 1][1];
}

/** Couleur radar d'une intensité (mm/h), dégradé continu ; neige mélangée selon sa part. null = rien. */
export function precipColor(mmh, snowFraction = 0) {
  if (!Number.isFinite(mmh) || mmh < 0.1) return null;
  const r = rampColor(RAIN_STOPS, mmh);
  const sn = rampColor(SNOW_STOPS, mmh);
  const f = Math.max(0, Math.min(1, snowFraction));
  return r.map((c, k) => Math.round(c + (sn[k] - c) * f));
}

/** Opacité (0-255) : faible bruine presque transparente, fortes pluies opaques. */
export function precipAlpha(mmh) {
  if (!Number.isFinite(mmh) || mmh < 0.1) return 0;
  return Math.round(Math.min(0.85, 0.3 + 0.18 * Math.log2(1 + mmh * 2)) * 255);
}

/** Points de grille (centres de cellules) couvrant l'emprise. */
export function gridPoints(south, west, north, east, cols = PRECIP_GRID.cols, rows = PRECIP_GRID.rows) {
  const pts = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      pts.push({
        row: r,
        col: c,
        lat: Number((south + ((north - south) * (r + 0.5)) / rows).toFixed(3)),
        lon: Number((west + ((east - west) * (c + 0.5)) / cols).toFixed(3))
      });
    }
  }
  return pts;
}

export function buildPrecipGridUrl(points, dateISO) {
  const p = new URLSearchParams();
  p.set('latitude', points.map(x => x.lat).join(','));
  p.set('longitude', points.map(x => x.lon).join(','));
  p.set('hourly', 'precipitation,snowfall');
  p.set('timezone', 'auto');
  p.set('start_date', dateISO);
  p.set('end_date', dateISO);
  return `https://api.open-meteo.com/v1/forecast?${p.toString().replace(/%2C/g, ',')}`;
}

/** Intensité (mm/h) et part de neige de chaque point pour l'heure `hour` (cumul de l'heure). */
export function precipValuesAt(payload, hour, count) {
  const locs = Array.isArray(payload) ? payload : Array.from({ length: count }, () => payload);
  return locs.map(loc => {
    const h = loc?.hourly;
    if (!h?.time) return { mmh: 0, snowFraction: 0 };
    const j = Math.min(h.time.length - 1, hour + 1); // stamped at the end of the hour
    const mmh = Number(h.precipitation?.[j]) || 0;
    const snowWater = (Number(h.snowfall?.[j]) || 0) / 0.7;
    return { mmh, snowFraction: mmh > 0 ? Math.min(1, snowWater / mmh) : 0 };
  });
}

/** Interpolation bilinéaire de la grille -> pixels RGBA (largeur w, hauteur h). */
export function rasterizePrecip(values, cols, rows, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  const at = (r, c) => values[Math.max(0, Math.min(rows - 1, r)) * cols + Math.max(0, Math.min(cols - 1, c))];
  for (let py = 0; py < h; py++) {
    // image row 0 is north; grid row 0 is south
    const gy = (1 - (py + 0.5) / h) * rows - 0.5;
    const r0 = Math.floor(gy);
    const fy = gy - r0;
    for (let px = 0; px < w; px++) {
      const gx = ((px + 0.5) / w) * cols - 0.5;
      const c0 = Math.floor(gx);
      const fx = gx - c0;
      const q = [at(r0, c0), at(r0, c0 + 1), at(r0 + 1, c0), at(r0 + 1, c0 + 1)];
      const wts = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
      let mm = 0;
      let sf = 0;
      for (let k = 0; k < 4; k++) {
        mm += (q[k]?.mmh || 0) * wts[k];
        sf += (q[k]?.snowFraction || 0) * wts[k];
      }
      const col = precipColor(mm, sf);
      if (!col) continue;
      const o = (py * w + px) * 4;
      out[o] = col[0];
      out[o + 1] = col[1];
      out[o + 2] = col[2];
      out[o + 3] = precipAlpha(mm);
    }
  }
  return out;
}

/** Radar RainViewer : `layer.play()` / `layer.stop()`, événement 'frame' { time, index, count }. */
export function createRainRadarLayer(L) {
  const group = L.layerGroup();
  let tile = null;
  let frames = [];
  let host = '';
  let index = 0;
  let timer = null;
  const urlOf = f => `${host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`;
  const show = i => {
    if (!frames.length) return;
    index = (i + frames.length) % frames.length;
    if (tile) tile.setUrl(urlOf(frames[index]));
    group.fire('frame', { time: frames[index].time, index, count: frames.length, live: index === frames.length - 1 });
  };
  group.play = () => {
    if (!frames.length || timer) return;
    show(0);
    timer = setInterval(() => {
      show(index + 1);
      if (index === frames.length - 1) group.stop();
    }, 650);
  };
  group.stop = () => {
    clearInterval(timer);
    timer = null;
  };
  group.isPlaying = () => Boolean(timer);
  group.on('add', async () => {
    if (tile) {
      show(frames.length - 1);
      return;
    }
    try {
      const res = await fetch(RAINVIEWER_INDEX);
      const idx = await res.json();
      host = idx.host;
      frames = idx.radar?.past || [];
      if (!frames.length) throw new Error('no frame');
      tile = L.tileLayer(urlOf(frames[frames.length - 1]), {
        opacity: 0.65,
        maxNativeZoom: 7,
        maxZoom: 18,
        attribution: 'Radar © RainViewer'
      });
      group.addLayer(tile);
      show(frames.length - 1);
    } catch (_) {
      group.fire('error');
    }
  });
  group.on('remove', () => group.stop());
  return group;
}

/**
 * Prévision des précipitations Open-Meteo à l'heure choisie (`getTime()` -> { dateISO, hour }).
 * `layer.refresh()` après un changement d'heure ; événement 'rendered' { dateISO, hour, maxMmh }.
 */
export function createPrecipForecastLayer(L, map, getTime) {
  const group = L.layerGroup();
  const cache = new Map();
  let overlay = null;
  let timer = null;
  let seq = 0;

  async function render() {
    if (!map.hasLayer(group)) return;
    const t = getTime();
    if (!t?.dateISO) return;
    const b = map.getBounds().pad(0.05);
    const key = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map(v => v.toFixed(2)).join(',');
    const pts = gridPoints(b.getSouth(), b.getWest(), b.getNorth(), b.getEast());
    const url = buildPrecipGridUrl(pts, t.dateISO);
    const mySeq = ++seq;
    let payload = cache.get(`${key}|${t.dateISO}`);
    if (!payload) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        payload = await res.json();
        cache.set(`${key}|${t.dateISO}`, payload);
      } catch (_) {
        group.fire('error');
        return;
      }
    }
    if (mySeq !== seq || !map.hasLayer(group)) return;
    const values = precipValuesAt(payload, Math.floor(t.hour), pts.length);
    const W = 200;
    const H = 140;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(W, H);
    img.data.set(rasterizePrecip(values, PRECIP_GRID.cols, PRECIP_GRID.rows, W, H));
    ctx.putImageData(img, 0, 0);
    if (overlay) group.removeLayer(overlay);
    overlay = L.imageOverlay(canvas.toDataURL('image/png'), b, { opacity: 0.75, interactive: false, className: 'wx-precip-overlay' });
    group.addLayer(overlay);
    group.fire('rendered', { ...t, maxMmh: Math.max(0, ...values.map(v => v.mmh)) });
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(render, 350);
  }
  group.on('add', () => {
    map.on('moveend', schedule);
    render();
  });
  group.on('remove', () => {
    map.off('moveend', schedule);
    if (overlay) group.removeLayer(overlay);
    overlay = null;
  });
  group.refresh = schedule;
  return group;
}
