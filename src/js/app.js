import { PERTUIS_COORDS, LOOPS, getLoopById } from './loops.js';
import {
  PROFILE_PADDING,
  finalizeRoutedLoop,
  computeProfileBounds,
  computeStageKmSpans,
  buildProfileDaySegments,
  buildSvgAreaPath,
  buildSvgLinePath,
  hoverClientXToKm,
  interpolateProfileAtKm,
  buildGpxXml,
  getGpxFilename
} from './geo.js';
import {
  getTodayParisISO,
  mapStageDates,
  classifyForecastWindow
} from './dates.js';
import {
  buildOpenMeteoUrl,
  getWeatherCacheKey,
  parseOpenMeteoForecast,
  resolveStagesWeather,
  formatHoverWeatherText
} from './weather.js';

// =========================================================================
// 1. MOTEUR DE ROUTAGE SUR SENTIERS RÉELS (BRouter -> IGN -> Fallback)
// =========================================================================
const routeCache = new Map();
const CACHE_PREFIX = 'rando_ign_v3_';

async function fetchWithTimeout(url, timeoutMs = 11000) {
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

async function routeSegmentBRouter(waypointsLatLon) {
  const lonlats = waypointsLatLon.map(([lat, lon]) => `${lon.toFixed(5)},${lat.toFixed(5)}`).join('|');
  const url = `https://brouter.de/brouter?lonlats=${lonlats}&profile=hiking-mountain&alternativeidx=0&format=geojson`;
  const res = await fetchWithTimeout(url, 12000);
  if (!res.ok) throw new Error(`BRouter HTTP ${res.status}`);
  const geojson = await res.json();
  const coords = geojson?.features?.[0]?.geometry?.coordinates;
  if (!coords || coords.length < 2) throw new Error('BRouter géométrie vide');
  return coords.map(c => [c[1], c[0], Math.round(c[2] ?? 0)]);
}

async function routeSegmentIGN(waypointsLatLon) {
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

function isValidCachedRoute(parsed) {
  return Boolean(
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray(parsed.stages) &&
    parsed.stages.length === 3 &&
    parsed.stages.every(
      s => s && Array.isArray(s.points) && s.points.length >= 2 && s.stats && Number.isFinite(s.stats.distanceKm)
    ) &&
    Array.isArray(parsed.profile) &&
    parsed.profile.length >= 2 &&
    parsed.stats &&
    Number.isFinite(parsed.stats.distanceKm) &&
    Array.isArray(parsed.bivouacSnapped) &&
    parsed.bivouacSnapped.length === 2 &&
    parsed.bivouacSnapped.every(b => Array.isArray(b?.coords) && b.coords.length >= 3) &&
    parsed.summitSnapped &&
    Array.isArray(parsed.summitSnapped.coords) &&
    parsed.summitSnapped.coords.length >= 3
  );
}

async function computeLoopRoute(loop) {
  if (routeCache.has(loop.id)) return routeCache.get(loop.id);

  try {
    const saved = sessionStorage.getItem(CACHE_PREFIX + loop.id);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (isValidCachedRoute(parsed)) {
        routeCache.set(loop.id, parsed);
        return parsed;
      }
      sessionStorage.removeItem(CACHE_PREFIX + loop.id);
    }
  } catch (_) {
    try {
      sessionStorage.removeItem(CACHE_PREFIX + loop.id);
    } catch (_) {}
  }

  if (loop.useStaticGeojson) {
    const stages = loop.stagesDef.map(s => ({
      day: s.day,
      color: s.color,
      title: s.title,
      durationDry: s.durationDry || null,
      durationWinter: s.durationWinter || null,
      points: s.staticPoints
    }));
    const result = finalizeRoutedLoop(loop, stages, 'Trace Géoportail', 'bg-sky-100 text-sky-800 border-sky-200');
    routeCache.set(loop.id, result);
    return result;
  }

  let sourceLabel = 'Sentiers réels BRouter';
  let sourceCls = 'bg-emerald-100 text-emerald-800 border-emerald-200';
  const routedStages = [];

  for (const s of loop.stagesDef) {
    let pts = null;
    try {
      pts = await routeSegmentBRouter(s.waypoints);
    } catch (_errBRouter) {
      try {
        pts = await routeSegmentIGN(s.waypoints);
        sourceLabel = 'IGN BD TOPO Piéton';
        sourceCls = 'bg-blue-100 text-blue-800 border-blue-200';
      } catch (_errIGN) {
        pts = s.waypoints.map(([lat, lon]) => [lat, lon, 700]);
        sourceLabel = 'Hors-ligne (Waypoints)';
        sourceCls = 'bg-rose-100 text-rose-800 border-rose-200';
      }
    }
    routedStages.push({ day: s.day, color: s.color, title: s.title, points: pts });
  }

  const result = finalizeRoutedLoop(loop, routedStages, sourceLabel, sourceCls);
  routeCache.set(loop.id, result);
  try {
    sessionStorage.setItem(CACHE_PREFIX + loop.id, JSON.stringify(result));
  } catch (_) {}
  return result;
}

// =========================================================================
// 2. INITIALISATION CARTE LEAFLET & FONDS IGN
// =========================================================================
const L = window.L;

const map = L.map('map', {
  zoomControl: false,
  center: [43.92, 5.85],
  zoom: 9
});

L.control.zoom({ position: 'topright' }).addTo(map);

let currentIgnApiKey = 'ign_scan_ws';
let scan25ErrorCount = 0;
let hasFallenBack = false;

function createScan25Layer(apiKey) {
  return L.tileLayer(
    `https://data.geopf.fr/private/wmts?apikey=${encodeURIComponent(apiKey)}&SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.MAPS.SCAN25TOUR&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}`,
    { attribution: '© IGN - Géoplateforme (SCAN 25)', maxZoom: 16 }
  );
}

const planIgnV2 = L.tileLayer(
  'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
  { attribution: '© IGN - Géoplateforme (Plan IGN v2)', maxZoom: 18 }
);

const ignSatellite = L.tileLayer(
  'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
  { attribution: '© IGN - Géoplateforme (Ortho)', maxZoom: 18 }
);

const openTopoMap = L.tileLayer(
  'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
  { attribution: '© OpenStreetMap, SRTM | © OpenTopoMap', maxZoom: 17 }
);

let scan25Layer = createScan25Layer(currentIgnApiKey);

function updateLayerBadge(name, dotColor = 'bg-emerald-500') {
  document.getElementById('layer-name-text').textContent = name;
  document.getElementById('layer-dot').className = `w-2 h-2 rounded-full shrink-0 ${dotColor}`;
}

function attachScan25Fallback(layer) {
  scan25ErrorCount = 0;
  hasFallenBack = false;
  layer.on('tileerror', () => {
    scan25ErrorCount++;
    if (scan25ErrorCount >= 3 && !hasFallenBack && map.hasLayer(layer)) {
      hasFallenBack = true;
      map.removeLayer(layer);
      planIgnV2.addTo(map);
      updateLayerBadge('Plan IGN v2 (secours auto)', 'bg-amber-500');
      showToast('SCAN 25 restreint : bascule auto sur Plan IGN v2');
    }
  });
}

attachScan25Fallback(scan25Layer);
scan25Layer.addTo(map);
updateLayerBadge('IGN Topo 1:25 000 (SCAN 25)', 'bg-emerald-500');

let layerControl = L.control.layers(
  {
    'IGN Topo 1:25 000 (SCAN 25)': scan25Layer,
    'Plan IGN v2': planIgnV2,
    'IGN Satellite': ignSatellite,
    'OpenTopoMap': openTopoMap
  },
  null,
  { position: 'topright' }
).addTo(map);

map.on('baselayerchange', e => updateLayerBadge(e.name, 'bg-emerald-500'));

function openIgnKeyModal() {
  const modal = document.getElementById('ign-key-modal');
  document.getElementById('ign-apikey-input').value = currentIgnApiKey;
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeIgnKeyModal() {
  const modal = document.getElementById('ign-key-modal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

function applyCustomIgnKey() {
  const val = document.getElementById('ign-apikey-input').value.trim();
  if (!val) return;
  currentIgnApiKey = val;
  [scan25Layer, planIgnV2, ignSatellite, openTopoMap].forEach(l => {
    if (map.hasLayer(l)) map.removeLayer(l);
  });
  layerControl.remove();
  scan25Layer = createScan25Layer(currentIgnApiKey);
  attachScan25Fallback(scan25Layer);
  scan25Layer.addTo(map);
  updateLayerBadge('IGN Topo 1:25 000 (SCAN 25)', 'bg-emerald-500');
  layerControl = L.control.layers(
    {
      'IGN Topo 1:25 000 (SCAN 25)': scan25Layer,
      'Plan IGN v2': planIgnV2,
      'IGN Satellite': ignSatellite,
      'OpenTopoMap': openTopoMap
    },
    null,
    { position: 'topright' }
  ).addTo(map);
  closeIgnKeyModal();
  showToast('Clé IGN appliquée — chargement SCAN 25');
}

const activeLayerGroup = L.layerGroup().addTo(map);

// =========================================================================
// 3. ICÔNES PERSONNALISÉES
// =========================================================================
function createBadgeIcon(bgColor, svgPath, size = 32) {
  return L.divIcon({
    className: 'custom-div-icon',
    html: `
      <div style="width:${size}px;height:${size}px;background:${bgColor};border:2.5px solid #ffffff;border-radius:9999px;box-shadow:0 4px 10px rgba(15,23,42,0.35);display:flex;align-items:center;justify-content:center;color:#ffffff;">
        <svg width="${Math.round(size * 0.54)}" height="${Math.round(size * 0.54)}" viewBox="0 0 24 24" fill="currentColor">
          ${svgPath}
        </svg>
      </div>
    `,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -size / 2]
  });
}

const SVG_FLAG = `<path d="M5 21V4h11l-2 4 2 4H7v9H5z"/>`;
const SVG_TENT = `<path d="M12 3L2 20h20L12 3zm0 5.8L16.8 18h-3.6L12 14.5 10.8 18H7.2L12 8.8z"/>`;
const SVG_SUMMIT = `<path d="M12 4L2 20h20L12 4zm0 4.5L17.4 18H6.6L12 8.5z"/>`;
const SVG_HOME = `<path d="M12 3l9 8h-3v9h-5v-6h-2v6H6v-9H3l9-8z"/>`;

// =========================================================================
// 4. EXTENSION POINTS (M2) & GESTION DES VUES (GLOBALE / BOUCLE ROUTÉE)
// =========================================================================
const appHooks = {
  onGlobalRendered: null,
  onLoopRendered: null,
  onProfileLayout: null,
  onProfileHover: null,
  onProfileHoverClear: null
};

let currentView = 'all';
let currentRoutedData = null;
let currentBounds = null;
let activeBivouacMarkers = {};
let activeStageBounds = {};
let isElevationCollapsed = false;

let viewSeq = 0;
let weatherReqSeq = 0;
let selectedStartDate = getTodayParisISO();
let lastProfileLayout = null;
let currentWeatherState = null;
let lastHoverClientX = null;
let activeHoverUpdate = null;

const weatherCache = new Map();
const weatherInFlight = new Map();
const WEATHER_STORAGE_PREFIX = 'meteo_om_v1_';
const WEATHER_TTL_MS = 20 * 60 * 1000;

const DAY_THEMES = {
  1: { accent: '#2563eb', pillCls: 'bg-blue-600 text-white', activeCls: 'ring-2 ring-inset ring-blue-500 bg-blue-50/90' },
  2: { accent: '#ea580c', pillCls: 'bg-orange-600 text-white', activeCls: 'ring-2 ring-inset ring-orange-500 bg-orange-50/90' },
  3: { accent: '#16a34a', pillCls: 'bg-emerald-600 text-white', activeCls: 'ring-2 ring-inset ring-emerald-600 bg-emerald-50/90' }
};

function formatShortDDMM(iso) {
  if (!iso || iso.length < 10) return '';
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

function getLoopWeatherReference(loop, routed) {
  const keyPts = [
    loop.start.coords,
    loop.summit.coords,
    ...loop.bivouacs.map(b => b.coords)
  ];
  const lat = keyPts.reduce((s, p) => s + p[0], 0) / keyPts.length;
  const lon = keyPts.reduce((s, p) => s + p[1], 0) / keyPts.length;

  const hasProfile = Boolean(routed && Array.isArray(routed.profile) && routed.profile.length > 0);
  const hasValidProfileElev = Boolean(
    hasProfile && routed.stats && routed.stats.altMax > routed.stats.altMin
  );
  const elev = hasValidProfileElev
    ? routed.profile.reduce((s, p) => s + p.alt, 0) / routed.profile.length
    : keyPts.reduce((s, p) => s + p[2], 0) / keyPts.length;

  return {
    lat: Number(lat.toFixed(4)),
    lon: Number(lon.toFixed(4)),
    elevation: Math.round(elev)
  };
}

async function fetchOpenMeteoForecastCached(ref, todayISO) {
  const baseKey = getWeatherCacheKey(ref.lat, ref.lon, ref.elevation);
  const cacheKey = `${todayISO}_${baseKey}`;
  const now = Date.now();

  const mem = weatherCache.get(cacheKey);
  if (mem && now - mem.cachedAt < WEATHER_TTL_MS) {
    return mem.forecastByDate;
  }

  const storageKey = WEATHER_STORAGE_PREFIX + cacheKey;
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.cachedAt === 'number' &&
        now - parsed.cachedAt < WEATHER_TTL_MS &&
        parsed.payload?.daily?.time
      ) {
        const forecastByDate = parseOpenMeteoForecast(parsed.payload);
        if (forecastByDate.size > 0) {
          weatherCache.set(cacheKey, { cachedAt: parsed.cachedAt, forecastByDate });
          return forecastByDate;
        }
      }
      sessionStorage.removeItem(storageKey);
    }
  } catch (_) {
    try {
      sessionStorage.removeItem(storageKey);
    } catch (_) {}
  }

  if (weatherInFlight.has(cacheKey)) {
    return weatherInFlight.get(cacheKey);
  }

  const promise = (async () => {
    const url = buildOpenMeteoUrl({
      lat: ref.lat,
      lon: ref.lon,
      elevation: ref.elevation,
      forecastDays: 16
    });
    const res = await fetchWithTimeout(url, 10000);
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const payload = await res.json();
    const forecastByDate = parseOpenMeteoForecast(payload);
    if (!forecastByDate || forecastByDate.size === 0) {
      throw new Error('Réponse Open-Meteo vide');
    }
    const ts = Date.now();
    weatherCache.set(cacheKey, { cachedAt: ts, forecastByDate });
    try {
      sessionStorage.setItem(
        WEATHER_STORAGE_PREFIX + cacheKey,
        JSON.stringify({ cachedAt: ts, payload })
      );
    } catch (_) {}
    return forecastByDate;
  })();

  weatherInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    weatherInFlight.delete(cacheKey);
  }
}

function updateDateSelectorUI(startDateISO) {
  const stageDates = mapStageDates(startDateISO);
  const preview = document.getElementById('date-range-preview');
  const mobileLabel = document.getElementById('mobile-date-btn-label');

  if (!stageDates || stageDates.length === 0) {
    if (preview) preview.textContent = 'Date invalide';
    if (mobileLabel) mobileLabel.textContent = 'Date';
    document.querySelectorAll('[data-stage-date-day]').forEach(el => {
      el.textContent = '';
    });
    return;
  }

  const colors = ['#2563eb', '#ea580c', '#16a34a'];
  if (preview) {
    preview.innerHTML = stageDates
      .map((sd, idx) => `
        <span class="inline-flex items-center gap-1 bg-white border border-slate-200 px-1.5 py-0.5 rounded-md truncate">
          <span class="w-1.5 h-1.5 rounded-full shrink-0" style="background:${colors[idx]}"></span>
          <span>J${sd.day} ${formatShortDDMM(sd.dateISO)}</span>
        </span>
      `)
      .join('');
  }
  if (mobileLabel) {
    mobileLabel.textContent = `${formatShortDDMM(stageDates[0].dateISO)}→${formatShortDDMM(stageDates[2].dateISO)}`;
  }

  stageDates.forEach(sd => {
    const badge = document.querySelector(`[data-stage-date-day="${sd.day}"]`);
    if (badge) {
      const ddmm = formatShortDDMM(sd.dateISO);
      badge.textContent = sd.labelFr.includes(ddmm) ? sd.labelFr : `${sd.labelFr} (${ddmm})`;
    }
  });
}

function syncWeatherGridColumns(stageSpans) {
  const grid = document.getElementById('weather-cards-grid');
  if (!grid || !Array.isArray(stageSpans) || stageSpans.length !== 3) return;
  const p1 = Number((stageSpans[0].fraction * 100).toFixed(4));
  const p2 = Number((stageSpans[1].fraction * 100).toFixed(4));
  const p3 = Number(Math.max(0, 100 - p1 - p2).toFixed(4));
  grid.style.setProperty(
    '--weather-cols',
    `minmax(0, ${p1}%) minmax(0, ${p2}%) minmax(0, ${p3}%)`
  );
}

function setActiveWeatherDay(activeDay) {
  document.querySelectorAll('#weather-cards-grid .weather-day-card').forEach(card => {
    const day = Number(card.dataset.day);
    const theme = DAY_THEMES[day];
    if (!theme) return;
    const clsList = theme.activeCls.split(' ');
    if (day === activeDay) {
      card.dataset.active = 'true';
      card.setAttribute('aria-current', 'true');
      card.classList.remove('bg-slate-50/80');
      card.classList.add(...clsList);
    } else {
      delete card.dataset.active;
      card.removeAttribute('aria-current');
      card.classList.remove(...clsList);
      card.classList.add('bg-slate-50/80');
    }
  });
}

function renderWeatherBand(state) {
  const band = document.getElementById('weather-band');
  const statusEl = document.getElementById('weather-status');
  const grid = document.getElementById('weather-cards-grid');
  if (!band || !statusEl || !grid || !state) return;

  band.classList.remove('hidden');
  band.dataset.weatherLoading = state.loading ? 'true' : 'false';

  const spans = lastProfileLayout?.stageSpans || computeStageKmSpans(state.routed);
  syncWeatherGridColumns(spans);

  if (state.loading) {
    statusEl.className = 'text-[11px] font-medium px-2.5 py-1 rounded-lg border flex flex-wrap items-center justify-between gap-2 bg-sky-50 text-sky-800 border-sky-200';
    statusEl.textContent = `Chargement météo Open-Meteo (alt. réf. ${state.ref.elevation} m)...`;
  } else if (state.resolved?.status === 'ok') {
    statusEl.className = 'hidden text-[11px] font-medium px-2.5 py-1 rounded-lg border flex flex-wrap items-center justify-between gap-2';
    statusEl.textContent = '';
  } else if (state.resolved?.status === 'error') {
    statusEl.className = 'text-[11px] font-medium px-2.5 py-1 rounded-lg border flex flex-wrap items-center justify-between gap-2 bg-rose-50 text-rose-900 border-rose-200';
    statusEl.innerHTML = '';
    const msgSpan = document.createElement('span');
    msgSpan.textContent = state.resolved.noticeFr || 'Météo Open-Meteo indisponible.';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.dataset.action = 'retry-weather';
    retryBtn.className = 'px-2 py-0.5 rounded bg-white border border-rose-300 text-rose-800 font-semibold hover:bg-rose-100 transition shrink-0';
    retryBtn.textContent = 'Réessayer';
    statusEl.append(msgSpan, retryBtn);
  } else {
    statusEl.className = 'text-[11px] font-medium px-2.5 py-1 rounded-lg border flex flex-wrap items-center justify-between gap-2 bg-amber-50 text-amber-900 border-amber-200';
    statusEl.textContent = state.resolved?.noticeFr || 'Prévisions hors fenêtre Open-Meteo (16 jours).';
  }

  const isInvalidDate = state.windowInfo?.status === 'invalid';
  const stageDates = state.stageDates && state.stageDates.length === 3
    ? state.stageDates
    : [1, 2, 3].map(day => ({ day, dateISO: '', labelFr: '' }));

  const radiusClasses = {
    1: 'rounded-lg sm:rounded-none sm:rounded-l-lg border border-slate-200',
    2: 'rounded-lg sm:rounded-none border border-slate-200 sm:border-l-0',
    3: 'rounded-lg sm:rounded-none sm:rounded-r-lg border border-slate-200 sm:border-l-0'
  };

  grid.innerHTML = stageDates
    .map(sd => {
      const day = sd.day;
      const theme = DAY_THEMES[day];
      const ddmm = formatShortDDMM(sd.dateISO);
      const shortWeekday = sd.labelFr ? sd.labelFr.split(' ')[0] : '';
      const dateHeader = isInvalidDate
        ? ''
        : (ddmm ? `${shortWeekday} ${ddmm}`.trim() : (sd.labelFr && sd.labelFr !== `J${day}` ? sd.labelFr : ''));
      const w = state.resolved?.days?.[day] || null;

      let bodyHtml;
      if (state.loading) {
        bodyHtml = `
          <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] sm:text-[11px] leading-tight mt-0.5 text-slate-400">
            <span class="font-bold whitespace-nowrap">-- / --</span>
            <span class="whitespace-nowrap">☁ --</span>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] sm:text-[11px] leading-tight text-slate-400">
            <span class="whitespace-nowrap">💧 --</span>
            <span class="whitespace-nowrap">❄ --</span>
          </div>
        `;
      } else if (w) {
        bodyHtml = `
          <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] sm:text-[11px] leading-tight mt-0.5">
            <span class="font-bold text-slate-900 whitespace-nowrap">${Math.round(w.tempMinC)}/${Math.round(w.tempMaxC)}°C</span>
            <span class="text-slate-600 whitespace-nowrap" title="Couverture nuageuse">☁ ${Math.round(w.cloudPct)}%</span>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] sm:text-[11px] leading-tight text-slate-600">
            <span class="whitespace-nowrap" title="Pluie">💧 ${w.rainMm.toFixed(1)} mm</span>
            <span class="whitespace-nowrap" title="Neige">❄ ${w.snowfallCm.toFixed(1)} cm</span>
          </div>
        `;
      } else if (isInvalidDate) {
        bodyHtml = `<div class="text-[10px] font-medium text-amber-800 mt-1 leading-tight">Date invalide</div>`;
      } else if (state.resolved?.status === 'error') {
        bodyHtml = `<div class="text-[10px] font-medium text-rose-700 mt-1 leading-tight">Indisponible</div>`;
      } else if (state.windowInfo?.minDateISO && sd.dateISO && sd.dateISO < state.windowInfo.minDateISO) {
        bodyHtml = `<div class="text-[10px] font-medium text-amber-800 mt-1 leading-tight">Date passée</div>`;
      } else {
        bodyHtml = `<div class="text-[10px] font-medium text-amber-800 mt-1 leading-tight">Hors fenêtre (16 j)</div>`;
      }

      return `
        <div class="weather-day-card bg-slate-50/80 ${radiusClasses[day]} px-1.5 sm:px-2 py-1.5 flex flex-col justify-between gap-0.5 overflow-hidden transition-colors"
             data-day="${day}" style="border-top: 2px solid ${theme.accent}">
          <div class="flex items-center justify-between gap-1 min-w-0">
            <span class="px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 leading-none ${theme.pillCls}">J${day}</span>
            ${dateHeader ? `<span class="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">${dateHeader}</span>` : ''}
          </div>
          ${bodyHtml}
        </div>
      `;
    })
    .join('');

  setActiveWeatherDay(null);
  if (!state.loading && !isElevationCollapsed && lastHoverClientX !== null && typeof activeHoverUpdate === 'function') {
    activeHoverUpdate();
  }
}

async function refreshWeatherForLoop(loop, routed, expectedViewSeq) {
  if (!loop || !routed || expectedViewSeq !== viewSeq || currentView !== loop.id) return;
  const reqSeq = ++weatherReqSeq;
  const todayISO = getTodayParisISO();
  const stageDates = mapStageDates(selectedStartDate);
  const windowInfo = classifyForecastWindow(selectedStartDate, todayISO, 16);
  const ref = getLoopWeatherReference(loop, routed);

  if (windowInfo.availableDays.length === 0) {
    const resolved = resolveStagesWeather(null, stageDates, windowInfo);
    currentWeatherState = {
      loopId: loop.id,
      routed,
      ref,
      stageDates,
      windowInfo,
      resolved,
      loading: false
    };
    renderWeatherBand(currentWeatherState);
    return;
  }

  currentWeatherState = {
    loopId: loop.id,
    routed,
    ref,
    stageDates,
    windowInfo,
    resolved: null,
    loading: true
  };
  renderWeatherBand(currentWeatherState);

  try {
    const forecastByDate = await fetchOpenMeteoForecastCached(ref, todayISO);
    if (reqSeq !== weatherReqSeq || expectedViewSeq !== viewSeq || currentView !== loop.id) return;
    const resolved = resolveStagesWeather(forecastByDate, stageDates, windowInfo);
    currentWeatherState = {
      loopId: loop.id,
      routed,
      ref,
      stageDates,
      windowInfo,
      resolved,
      loading: false
    };
    renderWeatherBand(currentWeatherState);
  } catch (_err) {
    if (reqSeq !== weatherReqSeq || expectedViewSeq !== viewSeq || currentView !== loop.id) return;
    const resolved = resolveStagesWeather(null, stageDates, windowInfo);
    currentWeatherState = {
      loopId: loop.id,
      routed,
      ref,
      stageDates,
      windowInfo,
      resolved,
      loading: false
    };
    renderWeatherBand(currentWeatherState);
  }
}

appHooks.onGlobalRendered = () => {
  ++weatherReqSeq;
  currentWeatherState = null;
  lastProfileLayout = null;
  lastHoverClientX = null;
  activeHoverUpdate = null;
  setActiveWeatherDay(null);
  const band = document.getElementById('weather-band');
  const statusEl = document.getElementById('weather-status');
  const grid = document.getElementById('weather-cards-grid');
  const weatherReadout = document.getElementById('weather-readout');
  if (band) {
    band.classList.add('hidden');
    delete band.dataset.weatherLoading;
  }
  if (statusEl) {
    statusEl.classList.add('hidden');
    statusEl.textContent = '';
  }
  if (grid) grid.innerHTML = '';
  if (weatherReadout) {
    weatherReadout.classList.add('hidden');
    weatherReadout.textContent = '';
  }
};

appHooks.onLoopRendered = (loop, routed, seq) => {
  refreshWeatherForLoop(loop, routed, seq ?? viewSeq);
};

appHooks.onProfileLayout = (_routed, layout) => {
  lastProfileLayout = layout;
  syncWeatherGridColumns(layout?.stageSpans);
};

appHooks.onProfileHover = ({ day, baseText }) => {
  const weatherReadout = document.getElementById('weather-readout');
  if (weatherReadout && currentWeatherState) {
    const sd = currentWeatherState.stageDates?.[day - 1];
    const ddmm = sd ? formatShortDDMM(sd.dateISO) : '';
    const dateLabel = sd
      ? (sd.labelFr.includes(ddmm) ? sd.labelFr : `${sd.labelFr} (${ddmm})`)
      : `J${day}`;
    if (currentWeatherState.loading) {
      weatherReadout.textContent = `${dateLabel} • Chargement météo...`;
    } else {
      const dayInfo = currentWeatherState.resolved?.days?.[day] || null;
      let statusOpt = currentWeatherState.resolved?.status;
      if (currentWeatherState.windowInfo?.status === 'invalid') {
        statusOpt = 'invalid';
      } else if (!dayInfo && statusOpt !== 'error') {
        statusOpt = currentWeatherState.windowInfo?.minDateISO && sd?.dateISO && sd.dateISO < currentWeatherState.windowInfo.minDateISO
          ? 'past'
          : 'beyond-horizon';
      }
      weatherReadout.textContent = formatHoverWeatherText(dayInfo, dateLabel, { status: statusOpt });
    }
    weatherReadout.classList.remove('hidden');
  }
  setActiveWeatherDay(day);
  return baseText;
};

appHooks.onProfileHoverClear = () => {
  const weatherReadout = document.getElementById('weather-readout');
  if (weatherReadout) {
    weatherReadout.classList.add('hidden');
    weatherReadout.textContent = '';
  }
  setActiveWeatherDay(null);
};

const hoverMarker = L.circleMarker(PERTUIS_COORDS, {
  radius: 7,
  color: '#ffffff',
  weight: 2.5,
  fillColor: '#0f172a',
  fillOpacity: 1
});

function setLoader(visible, text = 'Calcul sur sentiers réels...') {
  const el = document.getElementById('routing-loader');
  document.getElementById('routing-loader-text').textContent = text;
  if (visible) el.classList.remove('hidden');
  else el.classList.add('hidden');
}

async function selectView(viewId) {
  const seq = ++viewSeq;
  currentView = viewId;
  currentRoutedData = null;
  lastProfileLayout = null;
  lastHoverClientX = null;
  activeHoverUpdate = null;
  activeLayerGroup.clearLayers();
  activeBivouacMarkers = {};
  activeStageBounds = {};
  if (map.hasLayer(hoverMarker)) map.removeLayer(hoverMarker);

  const allBtn = document.getElementById('btn-view-all');
  if (viewId === 'all') {
    allBtn.className = 'w-full text-left px-3 py-2 rounded-xl text-xs font-semibold transition flex items-center justify-between border bg-emerald-600 text-white border-emerald-400 shadow-sm';
    renderGlobalView();
  } else {
    allBtn.className = 'w-full text-left px-3 py-2 rounded-xl text-xs font-semibold transition flex items-center justify-between border bg-white/10 text-slate-200 border-white/15 hover:bg-white/20';
    const loop = getLoopById(viewId);
    if (loop) await renderSingleLoop(loop, seq);
  }
  closeMobileSidebar();
}

function renderGlobalView() {
  setLoader(false);
  const allPts = [PERTUIS_COORDS];

  L.marker(PERTUIS_COORDS, {
    icon: createBadgeIcon('#0f172a', SVG_HOME, 34)
  }).addTo(activeLayerGroup).bindPopup(`
    <div>
      <div class="bg-slate-900 text-white px-3.5 py-2.5">
        <div class="text-[11px] uppercase tracking-wider text-emerald-300 font-semibold">Point de départ route</div>
        <div class="text-sm font-bold">Pertuis (Vaucluse)</div>
      </div>
      <div class="p-3 text-xs text-slate-600">
        Les 7 boucles de 3 jours sont situées entre <strong>30 min et 1h30</strong> de route.
      </div>
    </div>
  `);

  LOOPS.forEach(loop => {
    const startPt = [loop.start.coords[0], loop.start.coords[1]];
    allPts.push(startPt);

    const cached = routeCache.get(loop.id);
    if (cached) {
      const coords2D = cached.profile.map(p => [p.lat, p.lon]);
      L.polyline(coords2D, { color: '#ffffff', weight: 5, opacity: 0.75 }).addTo(activeLayerGroup);
      const poly = L.polyline(coords2D, { color: loop.globalColor, weight: 3, opacity: 0.95 }).addTo(activeLayerGroup);
      poly.on('click', () => selectView(loop.id));
    }

    const startMarker = L.marker(startPt, {
      icon: createBadgeIcon(loop.globalColor, SVG_FLAG, 32)
    }).addTo(activeLayerGroup).bindPopup(`
      <div>
        <div class="text-white px-3.5 py-2.5" style="background:${loop.globalColor}">
          <div class="text-[11px] uppercase tracking-wider opacity-90 font-semibold">${loop.driveTime}</div>
          <div class="text-sm font-bold">${loop.title}</div>
        </div>
        <div class="p-3 text-xs text-slate-700 space-y-2">
          <p class="text-slate-600">${loop.subtitle}</p>
          <button type="button" data-action="select-view" data-view-id="${loop.id}" class="w-full bg-slate-900 hover:bg-slate-800 text-white font-semibold py-1.5 rounded-lg transition">
            Tracer sur sentiers réels →
          </button>
        </div>
      </div>
    `);

    startMarker.on('popupopen', e => {
      const popupEl = e.popup.getElement();
      const btn = popupEl?.querySelector('[data-action="select-view"]');
      if (btn && !btn.dataset.bound) {
        btn.dataset.bound = '1';
        btn.addEventListener('click', () => selectView(btn.dataset.viewId));
      }
    });
  });

  currentBounds = L.latLngBounds(allPts);
  map.flyToBounds(currentBounds, { padding: [45, 45], duration: 0.7 });

  document.getElementById('download-gpx-btn').classList.add('hidden');
  document.getElementById('sidebar-content').innerHTML = `
    <div class="space-y-2.5">
      ${LOOPS.map((loop, idx) => `
        <div data-action="select-view" data-view-id="${loop.id}" class="cursor-pointer group bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 rounded-xl p-3 transition shadow-sm">
          <div class="flex items-start gap-2.5">
            <span class="w-3 h-3 rounded-full mt-1 shrink-0" style="background:${loop.globalColor}"></span>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-bold text-slate-900 group-hover:text-emerald-900 leading-snug">${idx + 1}. ${loop.title}</div>
              <div class="text-[11px] text-slate-500 mt-0.5">${loop.subtitle}</div>
            </div>
          </div>
          <div class="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px]">
            <span class="font-semibold text-emerald-700">${loop.driveTime}</span>
            <span class="px-2 py-0.5 rounded-full border font-medium ${loop.coldBadge.cls}">${loop.coldBadge.text}</span>
          </div>
        </div>
      `).join('')}
    </div>
  `;

  document.getElementById('elevation-empty').classList.remove('hidden');
  document.getElementById('elevation-container').classList.add('hidden');
  document.getElementById('elev-readout').textContent = 'Sélectionnez une boucle';

  if (typeof appHooks.onGlobalRendered === 'function') {
    appHooks.onGlobalRendered();
  }
}

async function renderSingleLoop(loop, seq = viewSeq) {
  const previewPts = loop.stagesDef.flatMap(s => s.waypoints);
  map.flyToBounds(L.latLngBounds(previewPts), { padding: [50, 50], duration: 0.5 });

  setLoader(true, `Calcul sur sentiers réels (${loop.shortName})...`);
  const routed = await computeLoopRoute(loop);
  if (seq !== viewSeq || currentView !== loop.id) return;
  setLoader(false);

  currentRoutedData = routed;

  const allCoords = [];

  routed.stages.forEach(stage => {
    const coords2D = stage.points.map(p => [p[0], p[1]]);
    allCoords.push(...coords2D);
    activeStageBounds[stage.day] = L.latLngBounds(coords2D);

    L.polyline(coords2D, { color: '#ffffff', weight: 7, opacity: 0.8 }).addTo(activeLayerGroup);
    L.polyline(coords2D, { color: stage.color, weight: 4.5, opacity: 0.95 }).addTo(activeLayerGroup);
  });

  const startPt = routed.stages[0].points[0];
  L.marker([startPt[0], startPt[1]], {
    icon: createBadgeIcon('#1e293b', SVG_FLAG, 34)
  }).addTo(activeLayerGroup).bindPopup(`
    <div>
      <div class="bg-slate-800 text-white px-3.5 py-2.5">
        <div class="text-[11px] uppercase tracking-wider text-slate-300 font-semibold">Départ / Arrivée</div>
        <div class="text-sm font-bold">${loop.start.name}</div>
      </div>
      <div class="p-3 text-xs text-slate-700 space-y-1.5">
        <div class="flex justify-between"><span class="text-slate-500">Altitude :</span><span class="font-semibold">${Math.round(startPt[2])} m</span></div>
        <div class="flex justify-between"><span class="text-slate-500">GPS :</span><span class="font-mono">${startPt[0].toFixed(4)}, ${startPt[1].toFixed(4)}</span></div>
        <p class="pt-1 text-slate-600 leading-relaxed">${loop.start.desc}</p>
      </div>
    </div>
  `);

  const sum = routed.summitSnapped;
  L.marker([sum.coords[0], sum.coords[1]], {
    icon: createBadgeIcon('#ea580c', SVG_SUMMIT, 34)
  }).addTo(activeLayerGroup).bindPopup(`
    <div>
      <div class="bg-orange-600 text-white px-3.5 py-2.5">
        <div class="text-[11px] uppercase tracking-wider text-orange-100 font-semibold">Point culminant • km ${sum.km.toFixed(1)}</div>
        <div class="text-sm font-bold">${sum.name}</div>
      </div>
      <div class="p-3 text-xs text-slate-700 space-y-1.5">
        <div class="flex justify-between"><span class="text-slate-500">Altitude réelle :</span><span class="font-semibold">${sum.coords[2]} m</span></div>
        <div class="flex justify-between"><span class="text-slate-500">GPS :</span><span class="font-mono">${sum.coords[0].toFixed(4)}, ${sum.coords[1].toFixed(4)}</span></div>
        <p class="pt-1 text-slate-600 leading-relaxed">${sum.desc}</p>
      </div>
    </div>
  `);

  routed.bivouacSnapped.forEach(biv => {
    const gpsStr = `${biv.coords[0].toFixed(4)}, ${biv.coords[1].toFixed(4)}`;

    L.circle([biv.coords[0], biv.coords[1]], {
      radius: 380,
      color: biv.color,
      weight: 1.8,
      dashArray: '5, 5',
      fillColor: biv.color,
      fillOpacity: 0.16
    }).addTo(activeLayerGroup);

    const marker = L.marker([biv.coords[0], biv.coords[1]], {
      icon: createBadgeIcon(biv.color, SVG_TENT, 38)
    }).addTo(activeLayerGroup).bindPopup(`
      <div>
        <div class="text-white px-3.5 py-2.5" style="background:${biv.color}">
          <div class="text-[11px] uppercase tracking-wider opacity-90 font-semibold">Bivouac Nuit ${biv.num} • km ${biv.km.toFixed(1)}</div>
          <div class="text-sm font-bold">${biv.name}</div>
        </div>
        <div class="p-3 text-xs text-slate-700 space-y-1.5">
          <div class="flex justify-between"><span class="text-slate-500">Altitude :</span><span class="font-semibold">${biv.coords[2]} m</span></div>
          <div class="flex justify-between"><span class="text-slate-500">GPS :</span><span class="font-mono">${gpsStr}</span></div>
          <p class="pt-1 text-slate-600 leading-relaxed">${biv.desc}</p>
          <button type="button" data-action="copy-gps" data-gps="${gpsStr}" data-label="Bivouac ${biv.num}" class="mt-1.5 w-full bg-slate-100 hover:bg-slate-200 text-slate-800 font-semibold py-1.5 rounded-lg border border-slate-300 transition">
            Copier les coordonnées GPS
          </button>
        </div>
      </div>
    `);

    marker.on('popupopen', e => {
      const popupEl = e.popup.getElement();
      const btn = popupEl?.querySelector('[data-action="copy-gps"]');
      if (btn && !btn.dataset.bound) {
        btn.dataset.bound = '1';
        btn.addEventListener('click', () => copyGPS(btn.dataset.gps, btn.dataset.label));
      }
    });

    activeBivouacMarkers[biv.num] = marker;
  });

  currentBounds = L.latLngBounds(allCoords);
  map.flyToBounds(currentBounds, { padding: [40, 40], duration: 0.7 });

  const gpxBtn = document.getElementById('download-gpx-btn');
  gpxBtn.classList.remove('hidden');
  document.getElementById('download-gpx-label').textContent = `Télécharger GPX (${loop.shortName})`;

  const st = routed.stats;
  document.getElementById('sidebar-content').innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <button type="button" data-action="select-view" data-view-id="all" class="text-xs font-semibold text-emerald-700 hover:text-emerald-900 flex items-center gap-1">
        <span>←</span><span>Les 7 boucles</span>
      </button>
      <span class="text-[10px] px-2 py-0.5 rounded-full border font-semibold ${routed.sourceCls}">${routed.sourceLabel}</span>
    </div>

    <div>
      <h2 class="text-base font-bold text-slate-900 leading-snug">${loop.title}</h2>
      <p class="text-xs text-slate-500 mt-0.5">${loop.driveTime} • ${loop.subtitle}</p>
    </div>

    <div class="grid grid-cols-2 gap-2">
      <div class="bg-slate-50 border border-slate-200/80 rounded-xl p-2.5">
        <div class="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">Distance réelle</div>
        <div class="text-sm font-bold text-slate-900 mt-0.5">${st.distanceKm.toFixed(1)} km</div>
      </div>
      <div class="bg-slate-50 border border-slate-200/80 rounded-xl p-2.5">
        <div class="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">Dénivelé réel</div>
        <div class="text-sm font-bold text-slate-900 mt-0.5">+${st.dPlus} m / -${st.dMinus} m</div>
      </div>
      <div class="bg-slate-50 border border-slate-200/80 rounded-xl p-2.5">
        <div class="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">Alt. min / max</div>
        <div class="text-sm font-bold text-slate-900 mt-0.5">${st.altMin} m → ${st.altMax} m</div>
      </div>
      <div class="bg-slate-50 border border-slate-200/80 rounded-xl p-2.5">
        <div class="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">Points sentier</div>
        <div class="text-sm font-bold text-slate-900 mt-0.5">${routed.profile.length} pts GPS</div>
      </div>
    </div>

    <div class="bg-amber-50/80 border border-amber-200 rounded-xl p-3 text-[11px] text-amber-950 leading-relaxed">
      <strong class="block mb-0.5">Infos hiver & bivouac :</strong>
      ${loop.tips}
    </div>

    <div>
      <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">Étapes routées (J1 / J2 / J3)</div>
      <div class="space-y-2">
        ${(() => {
          const stageDates = mapStageDates(selectedStartDate);
          return routed.stages.map(stage => {
            const sd = stageDates[stage.day - 1];
            const ddmm = sd ? formatShortDDMM(sd.dateISO) : '';
            const stageDateText = sd ? (sd.labelFr.includes(ddmm) ? sd.labelFr : `${sd.labelFr} (${ddmm})`) : '';
            return `
          <div data-action="zoom-stage" data-day="${stage.day}" class="cursor-pointer bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 rounded-xl p-2.5 transition shadow-sm">
            <div class="flex items-center justify-between gap-2">
              <span class="flex items-center gap-2 text-xs font-bold text-slate-800 min-w-0">
                <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${stage.color}"></span>
                <span class="truncate">${stage.title}</span>
              </span>
              <span data-stage-date-day="${stage.day}" class="text-[10px] font-semibold text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded-md shrink-0">${stageDateText}</span>
            </div>
            <div class="mt-1 flex items-center gap-3 text-[11px] font-semibold text-slate-500">
              <span>${stage.stats.distanceKm.toFixed(1)} km</span>
              <span>+${stage.stats.dPlus} m</span>
              <span>-${stage.stats.dMinus} m</span>
            </div>
            ${stage.durationDry ? `
              <div class="mt-1.5 pt-1.5 border-t border-slate-100 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]">
                <span class="text-slate-600">⏱ Sec : <strong>${stage.durationDry}</strong></span>
                <span class="text-sky-700">❄️ Hiver : <strong>${stage.durationWinter}</strong></span>
              </div>
            ` : ''}
          </div>
        `;
          }).join('');
        })()}
      </div>
    </div>

    <div>
      <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">Bivouacs sur le sentier</div>
      <div class="space-y-2.5">
        ${routed.bivouacSnapped.map(biv => {
          const gpsStr = `${biv.coords[0].toFixed(4)}, ${biv.coords[1].toFixed(4)}`;
          return `
            <div data-action="focus-bivouac" data-bivouac="${biv.num}" class="cursor-pointer bg-slate-50 hover:bg-emerald-50/50 border border-slate-200 hover:border-emerald-300 rounded-xl p-3 transition shadow-sm">
              <div class="flex items-start gap-2.5">
                <div class="w-7 h-7 rounded-lg text-white flex items-center justify-center shrink-0 mt-0.5" style="background:${biv.color}">
                  <svg class="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 24 24">${SVG_TENT}</svg>
                </div>
                <div class="min-w-0 flex-1">
                  <div class="text-xs font-bold text-slate-900 leading-snug">${biv.name}</div>
                  <div class="text-[11px] font-medium text-slate-500">km ${biv.km.toFixed(1)} • ${biv.coords[2]} m</div>
                  <p class="text-[11px] text-slate-600 mt-1 leading-relaxed">${biv.desc}</p>
                </div>
              </div>
              <div class="mt-2 pt-2 border-t border-slate-200/70 flex items-center justify-between">
                <code class="text-[11px] text-slate-600 font-mono">${gpsStr}</code>
                <button type="button" data-action="copy-gps" data-gps="${gpsStr}" data-label="Bivouac ${biv.num}"
                  class="text-[11px] font-semibold text-emerald-800 hover:text-emerald-950 bg-white hover:bg-emerald-100/70 border border-emerald-200 px-2.5 py-1 rounded-lg transition">
                  Copier GPS
                </button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;

  document.getElementById('elevation-empty').classList.add('hidden');
  document.getElementById('elevation-container').classList.remove('hidden');
  setTimeout(() => {
    if (seq === viewSeq && currentView === loop.id) renderElevationProfile(routed);
  }, 40);

  if (typeof appHooks.onLoopRendered === 'function') {
    appHooks.onLoopRendered(loop, routed, seq);
  }
}

// =========================================================================
// 5. PROFIL ALTIMÉTRIQUE SVG HAUTE PRÉCISION SYNCHRONISÉ
// =========================================================================
function renderElevationProfile(routed) {
  if (!routed || !routed.profile || routed.profile.length < 2) return;
  const container = document.getElementById('elevation-container');
  const svg = document.getElementById('elevation-svg');
  const width = container.clientWidth;
  const height = container.clientHeight;
  if (!width || !height) return;

  const bounds = computeProfileBounds(routed, width, height, PROFILE_PADDING);
  const { padLeft, padRight, padTop, plotW, maxKm, minAlt, maxAlt, xScale, yScale } = bounds;

  const pts = routed.profile;
  const daySegments = buildProfileDaySegments(pts, routed.stages, 350);

  const altStep = Math.max(100, Math.ceil((maxAlt - minAlt) / 3 / 100) * 100);
  let gridSvg = '';
  for (let a = minAlt; a <= maxAlt; a += altStep) {
    const y = yScale(a);
    gridSvg += `
      <line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" stroke="#e2e8f0" stroke-dasharray="3,3" stroke-width="1" />
      <text x="${padLeft - 6}" y="${y + 3}" text-anchor="end" font-size="10" fill="#64748b">${a}m</text>
    `;
  }

  const kmStep = maxKm > 45 ? 10 : 5;
  let kmTicksSvg = '';
  for (let k = 0; k <= maxKm; k += kmStep) {
    kmTicksSvg += `<text x="${xScale(k)}" y="${height - 4}" text-anchor="middle" font-size="10" fill="#64748b">${k} km</text>`;
  }

  const keyMarkers = [
    { km: routed.bivouacSnapped[0].km, alt: routed.bivouacSnapped[0].coords[2], label: 'Biv. 1', color: '#2563eb' },
    { km: routed.bivouacSnapped[1].km, alt: routed.bivouacSnapped[1].coords[2], label: 'Biv. 2', color: '#16a34a' },
    { km: routed.summitSnapped.km, alt: routed.summitSnapped.coords[2], label: `${routed.summitSnapped.coords[2]}m`, color: '#ea580c' }
  ];

  const markersSvg = keyMarkers
    .map(m => {
      const x = xScale(m.km);
      const y = yScale(m.alt);
      return `
        <line x1="${x}" y1="${y}" x2="${x}" y2="${yScale(minAlt)}" stroke="${m.color}" stroke-width="1.2" stroke-dasharray="2,2" opacity="0.65" />
        <circle cx="${x}" cy="${y}" r="4" fill="${m.color}" stroke="#ffffff" stroke-width="1.5" />
        <text x="${x}" y="${Math.max(12, y - 7)}" text-anchor="middle" font-size="10" font-weight="700" fill="${m.color}">${m.label}</text>
      `;
    })
    .join('');

  svg.innerHTML = `
    ${gridSvg}
    ${kmTicksSvg}
    ${daySegments.map(s => `<path d="${buildSvgAreaPath(s.pts, xScale, yScale, minAlt)}" fill="${s.color}" opacity="0.16" />`).join('')}
    ${daySegments.map(s => `<path d="${buildSvgLinePath(s.pts, xScale, yScale)}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />`).join('')}
    ${markersSvg}
    <line id="hover-line" x1="0" y1="${padTop}" x2="0" y2="${yScale(minAlt)}" stroke="#0f172a" stroke-width="1.5" opacity="0" />
    <circle id="hover-dot" cx="0" cy="0" r="5" fill="#0f172a" stroke="#ffffff" stroke-width="2" opacity="0" />
  `;

  const hoverLine = document.getElementById('hover-line');
  const hoverDot = document.getElementById('hover-dot');
  const readout = document.getElementById('elev-readout');
  readout.textContent = `${routed.stats.altMin}–${routed.stats.altMax} m • ${routed.stats.distanceKm.toFixed(1)} km`;

  const stageSpans = computeStageKmSpans(routed);
  if (typeof appHooks.onProfileLayout === 'function') {
    appHooks.onProfileLayout(routed, {
      width,
      padLeft,
      padRight,
      plotW,
      stageWidthsPx: stageSpans.map(s => s.fraction * plotW),
      stageSpans
    });
  }

  function updateHover(clientX) {
    lastHoverClientX = clientX;
    const rect = container.getBoundingClientRect();
    const km = hoverClientXToKm({
      clientX,
      rectLeft: rect.left,
      width,
      maxKm,
      padLeft,
      padRight
    });
    const sample = interpolateProfileAtKm(pts, km);
    if (!sample) return;

    const cx = xScale(sample.km);
    const cy = yScale(sample.alt);

    hoverLine.setAttribute('x1', cx);
    hoverLine.setAttribute('x2', cx);
    hoverLine.setAttribute('opacity', '0.6');
    hoverDot.setAttribute('cx', cx);
    hoverDot.setAttribute('cy', cy);
    hoverDot.setAttribute('opacity', '1');

    const baseText = `J${sample.day} • ${sample.km.toFixed(1)} km • ${sample.alt} m (${sample.slopeStr})`;
    if (typeof appHooks.onProfileHover === 'function') {
      readout.textContent = appHooks.onProfileHover({ ...sample, baseText, routed }) || baseText;
    } else {
      readout.textContent = baseText;
    }

    hoverMarker.setLatLng([sample.lat, sample.lon]);
    if (!map.hasLayer(hoverMarker)) hoverMarker.addTo(map);
  }

  function clearHover() {
    lastHoverClientX = null;
    hoverLine.setAttribute('opacity', '0');
    hoverDot.setAttribute('opacity', '0');
    readout.textContent = `${routed.stats.altMin}–${routed.stats.altMax} m • ${routed.stats.distanceKm.toFixed(1)} km`;
    if (map.hasLayer(hoverMarker)) map.removeLayer(hoverMarker);
    if (typeof appHooks.onProfileHoverClear === 'function') {
      appHooks.onProfileHoverClear(routed);
    }
  }

  activeHoverUpdate = () => {
    if (lastHoverClientX !== null) updateHover(lastHoverClientX);
  };

  container.onmousemove = e => updateHover(e.clientX);
  container.onmouseleave = clearHover;
  container.ontouchmove = e => {
    if (e.touches && e.touches.length) updateHover(e.touches[0].clientX);
  };
  container.ontouchend = clearHover;
}

function toggleElevationPanel() {
  isElevationCollapsed = !isElevationCollapsed;
  const body = document.getElementById('elevation-body');
  const icon = document.getElementById('toggle-elev-icon');
  if (isElevationCollapsed) {
    lastHoverClientX = null;
    body.classList.add('hidden');
    icon.classList.add('rotate-180');
  } else {
    body.classList.remove('hidden');
    icon.classList.remove('rotate-180');
    if (currentRoutedData) {
      setTimeout(() => {
        if (currentRoutedData && !isElevationCollapsed) renderElevationProfile(currentRoutedData);
      }, 50);
    }
  }
  setTimeout(() => map.invalidateSize(), 220);
}

window.addEventListener('resize', () => {
  if (currentRoutedData && !isElevationCollapsed) renderElevationProfile(currentRoutedData);
});

// =========================================================================
// 6. INTERACTIONS : ZOOM, COPIE GPS & EXPORT GPX RÉEL
// =========================================================================
function zoomToStage(dayNum) {
  const bounds = activeStageBounds[dayNum];
  if (!bounds) return;
  map.flyToBounds(bounds, { padding: [50, 50], duration: 0.7 });
  closeMobileSidebar();
}

function focusBivouac(bivNum) {
  const marker = activeBivouacMarkers[bivNum];
  if (!marker) return;
  map.flyTo(marker.getLatLng(), 14, { duration: 0.75 });
  setTimeout(() => marker.openPopup(), 450);
  closeMobileSidebar();
}

function recenterMap() {
  if (currentBounds) map.flyToBounds(currentBounds, { padding: [36, 36], duration: 0.65 });
}

let toastTimer = null;
function showToast(msg) {
  const toast = document.getElementById('toast');
  document.getElementById('toast-msg').textContent = msg;
  toast.classList.remove('opacity-0', '-translate-y-2');
  toast.classList.add('opacity-100', 'translate-y-0');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('opacity-0', '-translate-y-2');
    toast.classList.remove('opacity-100', 'translate-y-0');
  }, 2600);
}

function copyGPS(coordsStr, label) {
  const textarea = document.createElement('textarea');
  textarea.value = coordsStr;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    document.execCommand('copy');
    showToast(`GPS ${label} copié (${coordsStr})`);
  } catch (_) {
    showToast(`GPS : ${coordsStr}`);
  }
  document.body.removeChild(textarea);
}

function downloadCurrentGPX() {
  const loop = getLoopById(currentView);
  if (!loop || !currentRoutedData) return;

  const gpx = buildGpxXml(loop, currentRoutedData);
  const blob = new Blob([gpx], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = getGpxFilename(loop.id);
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast(`GPX ${loop.shortName} téléchargé !`);
}

// =========================================================================
// 7. TIROIR MOBILE, LIAISONS DOM & DÉMARRAGE
// =========================================================================
const sidebar = document.getElementById('sidebar');
const overlay = document.getElementById('mobile-overlay');
const mobileMenuBtn = document.getElementById('mobile-menu-btn');
const closeSidebarBtn = document.getElementById('close-sidebar-btn');

function openMobileSidebar() {
  sidebar.classList.remove('-translate-x-full');
  overlay.classList.remove('hidden');
}

function closeMobileSidebar() {
  sidebar.classList.add('-translate-x-full');
  overlay.classList.add('hidden');
}

mobileMenuBtn.addEventListener('click', openMobileSidebar);
closeSidebarBtn.addEventListener('click', closeMobileSidebar);
overlay.addEventListener('click', closeMobileSidebar);

document.getElementById('ign-modal-close-x').addEventListener('click', closeIgnKeyModal);
document.getElementById('ign-modal-cancel-btn').addEventListener('click', closeIgnKeyModal);
document.getElementById('ign-modal-apply-btn').addEventListener('click', applyCustomIgnKey);
document.getElementById('btn-view-all').addEventListener('click', () => selectView('all'));
document.getElementById('download-gpx-btn').addEventListener('click', downloadCurrentGPX);
document.getElementById('open-ign-modal-btn').addEventListener('click', openIgnKeyModal);
document.getElementById('recenter-map-btn').addEventListener('click', recenterMap);
document.getElementById('toggle-elev-btn').addEventListener('click', toggleElevationPanel);

const startDateInput = document.getElementById('start-date-input');
startDateInput.value = selectedStartDate;
updateDateSelectorUI(selectedStartDate);

function handleStartDateChange() {
  const nextVal = startDateInput.value;
  if (nextVal === selectedStartDate) return;
  selectedStartDate = nextVal;
  updateDateSelectorUI(selectedStartDate);
  if (currentView !== 'all' && currentRoutedData) {
    const loop = getLoopById(currentView);
    if (loop) refreshWeatherForLoop(loop, currentRoutedData, viewSeq);
  }
}

startDateInput.addEventListener('input', handleStartDateChange);
startDateInput.addEventListener('change', handleStartDateChange);

document.getElementById('mobile-date-btn').addEventListener('click', () => {
  openMobileSidebar();
  setTimeout(() => startDateInput.focus(), 180);
});

document.getElementById('weather-status').addEventListener('click', e => {
  const retryBtn = e.target.closest('[data-action="retry-weather"]');
  if (!retryBtn) return;
  if (currentView !== 'all' && currentRoutedData) {
    const loop = getLoopById(currentView);
    if (loop) refreshWeatherForLoop(loop, currentRoutedData, viewSeq);
  }
});

document.getElementById('sidebar-content').addEventListener('click', e => {
  const copyBtn = e.target.closest('[data-action="copy-gps"]');
  if (copyBtn) {
    e.stopPropagation();
    copyGPS(copyBtn.dataset.gps, copyBtn.dataset.label);
    return;
  }

  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const { action } = actionEl.dataset;
  if (action === 'select-view') selectView(actionEl.dataset.viewId);
  else if (action === 'zoom-stage') zoomToStage(Number(actionEl.dataset.day));
  else if (action === 'focus-bivouac') focusBivouac(Number(actionEl.dataset.bivouac));
});

// Compatibilité globale optionnelle pour inspection / débogage
Object.assign(window, {
  selectView,
  openIgnKeyModal,
  closeIgnKeyModal,
  applyCustomIgnKey,
  downloadCurrentGPX,
  recenterMap,
  toggleElevationPanel,
  zoomToStage,
  focusBivouac,
  copyGPS
});

// Démarrage direct sur la boucle Montagne de Lure
selectView('lure');
