import { PERTUIS_COORDS, LOOPS } from './loops.js';
import { fetchWithTimeout, routeSegmentBRouter, routeSegmentIGN, routeBetween } from './routing.js';
import { initFromRouted, toStages, dayCount as editDayCount } from './trackedit.js';
import { createTrackEditor } from './editor.js';
import {
  dayColor,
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
  classifyForecastWindow,
  formatDateLabelFr,
  addDaysISO,
  parseISODateUTC
} from './dates.js';
import { resolveStagesWeather } from './weather.js';
import { computeTimeline, timeAtKm, formatClock, formatDuration, PACE_PRESETS } from './timing.js';
import {
  pickTrackSamples,
  buildTrackWeatherUrl,
  splitTrackPayload,
  indexHourly,
  buildDayForecastMap,
  weatherAt,
  buildTripHours,
  absHourOf,
  formatPointWeather,
  pickCloudPositions,
  buildCloudProfileUrl,
  indexCloudProfile,
  cloudColumnAt,
  CLOUD_LEVELS
} from './trackweather.js';
import { renderCloudSection } from './clouds.js';
import { buildMeteogramSvg } from './meteogram.js';
import { createRainRadarLayer, createPrecipForecastLayer } from './weathermap.js';
import * as API from './api.js';
import { hikeDocToLoop, loopToHikeDoc, formatHikeSummary } from './hikes.js';

// =========================================================================
// 0. REGISTRE DES RANDONNÉES (catalogue intégré, profil utilisateur, recherche)
// =========================================================================
const hikeRegistry = new Map(LOOPS.map(l => [l.id, { ...l, navOrigin: 'all' }]));

function getLoopById(id) {
  return hikeRegistry.get(id) ?? null;
}

function registerHike(id, loop, navOrigin) {
  const entry = { ...loop, id, navOrigin };
  hikeRegistry.set(id, entry);
  routeCache.delete(id);
  return entry;
}

function escHtml(str) {
  return String(str ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
}

const SETTINGS_KEY = 'hp_settings_v1';
function loadSettings() {
  try {
    return { startHour: 8, pace: 'normal', ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch (_) {
    return { startHour: 8, pace: 'normal' };
  }
}
function saveSettings(patch) {
  Object.assign(settings, patch);
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (_) {}
}
const settings = loadSettings();

// =========================================================================
// 1. MOTEUR DE ROUTAGE SUR SENTIERS RÉELS (BRouter -> IGN -> Fallback)
// =========================================================================
const routeCache = new Map();
const CACHE_PREFIX = 'rando_ign_v3_';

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
    const result = finalizeRoutedLoop(
      loop,
      stages,
      loop.sourceLabel || 'Trace Géoportail',
      loop.sourceCls || 'bg-sky-100 text-sky-800 border-sky-200'
    );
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

// Couches météo (superposables) : radar observé + grille de prévision à l'heure choisie
let weatherMapTime = null; // { dateISO, hour }
let radarFrame = null; // { time, index, count, live }
const rainRadarLayer = createRainRadarLayer(L);
const forecastGridLayer = createPrecipForecastLayer(L, map, () => weatherMapTime);
const WEATHER_OVERLAYS = {
  'Radar des précipitations (direct)': rainRadarLayer,
  'Prévision des précipitations (heure choisie)': forecastGridLayer
};
forecastGridLayer.on('error', () => showToast('Prévision des précipitations Open-Meteo indisponible'));
rainRadarLayer.on('error', () => showToast('Radar RainViewer indisponible'));
rainRadarLayer.on('frame', e => {
  radarFrame = e;
  updateWeatherMapLabel();
});
forecastGridLayer.on('rendered', () => updateWeatherMapLabel());
map.on('overlayadd overlayremove', () => updateWeatherMapLabel());

function buildLayerControl() {
  return L.control.layers(
    {
      'IGN Topo 1:25 000 (SCAN 25)': scan25Layer,
      'Plan IGN v2': planIgnV2,
      'IGN Satellite': ignSatellite,
      'OpenTopoMap': openTopoMap
    },
    WEATHER_OVERLAYS,
    { position: 'topright' }
  ).addTo(map);
}

let layerControl = buildLayerControl();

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
  layerControl = buildLayerControl();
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

function currentDayCount() {
  return currentRoutedData?.stages?.length || 3;
}

function formatShortDDMM(iso) {
  if (!iso || iso.length < 10) return '';
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

function samplesCacheKey(samples) {
  let h = 0;
  for (const smp of samples) {
    const str = `${smp.lat},${smp.lon},${smp.alt};`;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return `${samples.length}_${(h >>> 0).toString(36)}`;
}

function decodeTrackPayload(payload, sampleCount) {
  const seriesList = splitTrackPayload(payload, sampleCount).map(p => indexHourly(p));
  return { seriesList, forecastByDate: buildDayForecastMap(seriesList) };
}

/** Une seule requête Open-Meteo par randonnée : tous les échantillons du tracé, à leur altitude. */
async function fetchTrackWeatherCached(samples, todayISO) {
  const cacheKey = `${todayISO}_${samplesCacheKey(samples)}`;
  const now = Date.now();
  const mem = weatherCache.get(cacheKey);
  if (mem && now - mem.cachedAt < WEATHER_TTL_MS) return mem.data;

  const storageKey = WEATHER_STORAGE_PREFIX + cacheKey;
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.cachedAt === 'number' && now - parsed.cachedAt < WEATHER_TTL_MS && parsed.payload) {
        const data = decodeTrackPayload(parsed.payload, samples.length);
        if (data.forecastByDate.size > 0) {
          weatherCache.set(cacheKey, { cachedAt: parsed.cachedAt, data });
          return data;
        }
      }
      sessionStorage.removeItem(storageKey);
    }
  } catch (_) {
    try {
      sessionStorage.removeItem(storageKey);
    } catch (_) {}
  }

  if (weatherInFlight.has(cacheKey)) return weatherInFlight.get(cacheKey);
  const promise = (async () => {
    const res = await fetchWithTimeout(buildTrackWeatherUrl(samples, 16), 15000);
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const payload = await res.json();
    if (payload && payload.error === true) throw new Error(String(payload.reason || 'Open-Meteo'));
    const data = decodeTrackPayload(payload, samples.length);
    if (data.forecastByDate.size === 0) throw new Error('Réponse Open-Meteo vide');
    const ts = Date.now();
    weatherCache.set(cacheKey, { cachedAt: ts, data });
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ cachedAt: ts, payload }));
    } catch (_) {}
    return data;
  })();
  weatherInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    weatherInFlight.delete(cacheKey);
  }
}

/**
 * Profils nuageux (14 niveaux de pression) aux positions clés, limités aux dates du séjour
 * comprises dans la fenêtre de prévision. Optionnel : en cas d'échec, pas de coupe verticale.
 */
const cloudCache = new Map();
async function fetchCloudProfilesCached(positions, stageDates, todayISO) {
  if (!positions.length || !stageDates.length) return null;
  const maxISO = addDaysISO(todayISO, 15);
  const start = stageDates[0].dateISO < todayISO ? todayISO : stageDates[0].dateISO;
  const end = stageDates[stageDates.length - 1].dateISO > maxISO ? maxISO : stageDates[stageDates.length - 1].dateISO;
  if (start > end) return null;
  const url = buildCloudProfileUrl(positions, start, end);
  const hit = cloudCache.get(url);
  if (hit && Date.now() - hit.cachedAt < WEATHER_TTL_MS) return hit.promise;
  const promise = (async () => {
    const res = await fetchWithTimeout(url, 15000);
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const payload = await res.json();
    const list = Array.isArray(payload) ? payload : [payload];
    const profiles = positions.map((_, i) => indexCloudProfile(list[Math.min(i, list.length - 1)]));
    return profiles.some(Boolean) ? profiles : null;
  })();
  cloudCache.set(url, { cachedAt: Date.now(), promise });
  promise.catch(() => cloudCache.delete(url));
  return promise;
}

/** Heure absolue (depuis minuit du J1) de l'instant présent à Paris, ou null. */
function nowAbsHour(firstDateISO) {
  const first = parseISODateUTC(firstDateISO);
  const today = parseISODateUTC(getTodayParisISO());
  if (!first || !today) return null;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date());
  const hh = Number(parts.find(x => x.type === 'hour')?.value);
  const mm = Number(parts.find(x => x.type === 'minute')?.value);
  return ((today - first) / 86400000) * 24 + hh + mm / 60;
}

/** Coupe verticale des nuages du séjour -> dataURL PNG (null si pas de profils). */
function buildCloudImage(state, hours) {
  if (!state.cloudProfiles || !state.cloudPositions?.length) return null;
  const columns = hours.map(h => cloudColumnAt(state.cloudPositions, state.cloudProfiles, h.km, h.dateISO, h.hour + 0.5));
  if (!columns.some(Boolean)) return null;
  const W = Math.max(60, hours.length * 6);
  const H = 160;
  const rgba = renderCloudSection(columns, CLOUD_LEVELS.map(l => l.km), W, H);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(W, H);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function updateDateSelectorUI(startDateISO) {
  const stageDates = mapStageDates(startDateISO, currentDayCount());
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

  if (preview) {
    preview.innerHTML = stageDates
      .map(sd => `
        <span class="inline-flex items-center gap-1 bg-white border border-slate-200 px-1.5 py-0.5 rounded-md truncate">
          <span class="w-1.5 h-1.5 rounded-full shrink-0" style="background:${dayColor(sd.day)}"></span>
          <span>J${sd.day} ${formatShortDDMM(sd.dateISO)}</span>
        </span>
      `)
      .join('');
  }
  if (mobileLabel) {
    mobileLabel.textContent = `${formatShortDDMM(stageDates[0].dateISO)}→${formatShortDDMM(stageDates[stageDates.length - 1].dateISO)}`;
  }

  stageDates.forEach(sd => {
    const badge = document.querySelector(`[data-stage-date-day="${sd.day}"]`);
    if (badge) {
      const ddmm = formatShortDDMM(sd.dateISO);
      badge.textContent = sd.labelFr.includes(ddmm) ? sd.labelFr : `${sd.labelFr} (${ddmm})`;
    }
  });
}

/** Libellé d'état d'un jour sans prévision horaire (passé, hors fenêtre, erreur…). */
function dayWeatherNote(state, day) {
  if (!state) return '';
  if (state.loading) return 'Chargement météo…';
  if (state.windowInfo?.status === 'invalid') return 'Date invalide';
  if (state.resolved?.status === 'error') return 'Météo indisponible';
  const sd = state.stageDates?.find(x => x.day === day);
  if (state.windowInfo?.minDateISO && sd?.dateISO && sd.dateISO < state.windowInfo.minDateISO) return 'Date passée';
  return 'Hors fenêtre (16 j)';
}

function renderWeatherBand(state) {
  const band = document.getElementById('weather-band');
  const statusEl = document.getElementById('weather-status');
  if (!band || !statusEl || !state) return;

  band.classList.remove('hidden');
  band.dataset.weatherLoading = state.loading ? 'true' : 'false';
  // Observable per-day forecast availability ("1:ok 2:ok 3:out"), used by the E2E suite.
  band.dataset.weatherDays = (state.stageDates || [])
    .map(sd => `${sd.day}:${state.loading ? 'loading' : state.resolved?.days?.[sd.day] ? 'ok' : 'out'}`)
    .join(' ');

  if (state.loading) {
    statusEl.className = 'text-[11px] font-medium px-2.5 py-1 rounded-lg border flex flex-wrap items-center justify-between gap-2 bg-sky-50 text-sky-800 border-sky-200';
    statusEl.textContent = `Chargement météo Open-Meteo (${state.samples.length} points du tracé, à leur altitude)...`;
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

  renderWeatherTimeline();
  if (!state.loading && !isElevationCollapsed && lastHoverClientX !== null && typeof activeHoverUpdate === 'function') {
    activeHoverUpdate();
  }
}

// -------------------------------------------------------------------------
// Météo heure par heure le long du tracé (graphique + survol + carte)
// -------------------------------------------------------------------------
let currentTimeline = null; // { timeline, hours, nights, mg }

function computeTrackTimeline(state) {
  if (!state?.routed?.profile?.length) return null;
  const paceFactor = (PACE_PRESETS[settings.pace] || PACE_PRESETS.normal).factor;
  const timeline = computeTimeline(state.routed.profile, { startHour: settings.startHour, paceFactor });
  const series = state.seriesList && !state.loading ? state.seriesList : [];
  const datesUnknown = !state.stageDates?.length;
  // invalid start date: keep the hourly structure (passage times, notes) on a placeholder calendar
  const stageDates = datesUnknown
    ? mapStageDates(getTodayParisISO(), state.routed.stages.length)
    : state.stageDates;
  const { hours, nights } = buildTripHours(
    state.routed.profile, timeline, stageDates, state.samples || [], datesUnknown ? [] : series
  );
  return { timeline, hours, nights, mg: null, datesUnknown };
}

function renderWeatherTimeline() {
  const wrap = document.getElementById('weather-timeline-wrap');
  const container = document.getElementById('weather-timeline-container');
  const svg = document.getElementById('weather-timeline-svg');
  if (!wrap || !container || !svg) return;
  const state = currentWeatherState;
  if (!state || !state.routed) {
    wrap.classList.add('hidden');
    currentTimeline = null;
    return;
  }
  wrap.classList.remove('hidden');
  currentTimeline = computeTrackTimeline(state);
  updateStageDurations();
  const width = container.clientWidth;
  const height = container.clientHeight;
  if (!width || !height || !currentTimeline?.hours?.length) {
    svg.innerHTML = '';
    return;
  }
  const days = currentTimeline.timeline.days;
  const mg = buildMeteogramSvg({
    hours: currentTimeline.hours,
    nights: currentTimeline.nights,
    days,
    dayColors: Object.fromEntries(state.routed.stages.map(st => [st.day, st.color || dayColor(st.day)])),
    dayNotes: Object.fromEntries(days.map(d => [d.day, dayWeatherNote(state, d.day)])),
    hideDates: currentTimeline.datesUnknown,
    nowAbs: currentTimeline.datesUnknown ? null : nowAbsHour(state.stageDates[0].dateISO),
    cloudImage: currentTimeline.datesUnknown || state.loading ? null : buildCloudImage(state, currentTimeline.hours),
    width,
    height
  });
  currentTimeline.mg = mg;
  svg.innerHTML = mg.svg;
  const valid = currentTimeline.hours.filter(h => h.weather);
  if (valid.length && (!weatherMapTime || !valid.some(h => h.dateISO === weatherMapTime.dateISO && h.hour === weatherMapTime.hour))) {
    const firstWalk = valid.find(h => h.phase === 'walk') || valid[0];
    setWeatherMapTime(firstWalk.dateISO, firstWalk.hour);
  } else {
    updateWeatherMapLabel();
  }
}

function updateStageDurations() {
  if (!currentTimeline) return;
  for (const d of currentTimeline.timeline.days) {
    const el = document.querySelector(`[data-stage-duration-day="${d.day}"]`);
    if (el) {
      el.textContent = `${formatDuration(d.endHour - d.startHour)} (${formatClock(d.startHour)} → ${formatClock(d.endHour)})`;
    }
  }
}

function setWeatherMapTime(dateISO, hour) {
  if (!dateISO || !Number.isFinite(hour)) return;
  const h = Math.max(0, Math.min(23, Math.floor(hour)));
  if (weatherMapTime && weatherMapTime.dateISO === dateISO && weatherMapTime.hour === h) return;
  weatherMapTime = { dateISO, hour: h };
  updateWeatherMapLabel();
  if (map.hasLayer(forecastGridLayer)) forecastGridLayer.refresh();
}

/** Heures du séjour disponibles pour la prévision carte (celles qui ont des données). */
function mapTimeSteps() {
  return (currentTimeline?.hours || []).filter(h => h.weather);
}

function stepWeatherMapTime(delta) {
  const steps = mapTimeSteps();
  if (!steps.length) return false;
  let i = steps.findIndex(h => weatherMapTime && h.dateISO === weatherMapTime.dateISO && h.hour === weatherMapTime.hour);
  i = i < 0 ? 0 : Math.max(0, Math.min(steps.length - 1, i + delta));
  setWeatherMapTime(steps[i].dateISO, steps[i].hour);
  highlightMeteogramHour(steps[i]);
  return i > 0 && i < steps.length - 1;
}

let mapPlayTimer = null;
function toggleMapPlay() {
  if (mapPlayTimer) {
    clearInterval(mapPlayTimer);
    mapPlayTimer = null;
  } else {
    if (!map.hasLayer(forecastGridLayer)) forecastGridLayer.addTo(map);
    mapPlayTimer = setInterval(() => {
      if (!stepWeatherMapTime(1)) {
        clearInterval(mapPlayTimer);
        mapPlayTimer = null;
        updateWeatherMapLabel();
      }
    }, 1200);
  }
  updateWeatherMapLabel();
}

function updateWeatherMapLabel() {
  const el = document.getElementById('weather-map-time');
  const radarEl = document.getElementById('weather-radar-time');
  if (el) {
    const active = map.hasLayer(forecastGridLayer);
    el.textContent = weatherMapTime
      ? `${active ? 'Prévision précip.' : 'Prévision précip. (calque inactif)'} : ${formatDateLabelFr(weatherMapTime.dateISO)} ${String(weatherMapTime.hour).padStart(2, '0')}h`
      : 'Prévision précip. : —';
  }
  const playBtn = document.getElementById('map-time-play');
  if (playBtn) playBtn.textContent = mapPlayTimer ? '⏸' : '⏵';
  if (radarEl) {
    if (map.hasLayer(rainRadarLayer) && radarFrame) {
      const t = new Date(radarFrame.time * 1000);
      const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
      radarEl.textContent = `Radar ${hhmm}${radarFrame.live ? ' (dernière image)' : ''}`;
    } else {
      radarEl.textContent = '';
    }
  }
  const radarBtn = document.getElementById('radar-play');
  if (radarBtn) radarBtn.classList.toggle('hidden', !map.hasLayer(rainRadarLayer));
}

function pointWeatherAtKm(km, alt) {
  const state = currentWeatherState;
  if (!state || state.loading || !state.seriesList || !currentTimeline) return null;
  const t = timeAtKm(state.routed.profile, currentTimeline.timeline, km);
  if (!t) return null;
  const sd = state.stageDates.find(x => x.day === t.day);
  if (!sd) return null;
  const w = weatherAt(state.samples, state.seriesList, km, alt, sd.dateISO, t.hour);
  return { t, sd, w };
}

/** Curseur du météogramme à l'heure de passage au km `km` (null = masquer). */
function updateTimelineHover(km) {
  const line = document.getElementById('mg-hover-line');
  if (!line || !currentTimeline?.mg || !currentWeatherState?.routed) return;
  if (km === null) {
    line.setAttribute('opacity', '0');
    return;
  }
  const t = timeAtKm(currentWeatherState.routed.profile, currentTimeline.timeline, km);
  if (!t) return;
  const x = currentTimeline.mg.xOfAbs(absHourOf(t.day, t.hour));
  line.setAttribute('x1', x);
  line.setAttribute('x2', x);
  line.setAttribute('opacity', '0.6');
}

function meteogramHourAtClientX(clientX) {
  const container = document.getElementById('weather-timeline-container');
  if (!container || !currentTimeline?.mg) return null;
  const rect = container.getBoundingClientRect();
  const abs = Math.floor(currentTimeline.mg.absOfX(clientX - rect.left));
  return currentTimeline.hours.find(h => h.absHour === abs) || null;
}

function highlightMeteogramHour(h) {
  const col = document.getElementById('mg-hover-col');
  if (!col || !currentTimeline?.mg) return;
  if (!h) {
    col.setAttribute('opacity', '0');
    return;
  }
  col.setAttribute('x', currentTimeline.mg.xOfAbs(h.absHour));
  col.setAttribute('opacity', '0.08');
}

/** Survol du météogramme : météo de l'heure à la position du randonneur, marqueur sur la carte. */
function onMeteogramHover(clientX) {
  const h = meteogramHourAtClientX(clientX);
  const readout = document.getElementById('weather-readout');
  highlightMeteogramHour(h);
  if (!h || !readout) return;
  const where = h.phase === 'walk'
    ? `J${h.day} en marche, km ${h.km.toFixed(1)}`
    : h.phase === 'bivouac' ? `Bivouac ${h.bivouac}` : h.phase === 'before' ? 'Avant le départ' : 'Arrivée';
  const clock = `${formatDateLabelFr(h.dateISO)} ${String(h.hour).padStart(2, '0')}h`;
  readout.textContent = h.weather
    ? `${where} · ${formatPointWeather(h.weather, { clock, alt: h.alt })}`
    : `${where} · ${clock} · pas de prévision`;
  readout.classList.remove('hidden');
  hoverMarker.setLatLng([h.lat, h.lon]);
  if (!map.hasLayer(hoverMarker)) hoverMarker.addTo(map);
}

function onMeteogramLeave() {
  highlightMeteogramHour(null);
  const readout = document.getElementById('weather-readout');
  if (readout && lastHoverClientX === null) {
    readout.classList.add('hidden');
    readout.textContent = '';
  }
  if (lastHoverClientX === null && map.hasLayer(hoverMarker)) map.removeLayer(hoverMarker);
}

async function refreshWeatherForLoop(loop, routed, expectedViewSeq) {
  if (!loop || !routed || expectedViewSeq !== viewSeq || currentView !== loop.id) return;
  const reqSeq = ++weatherReqSeq;
  const todayISO = getTodayParisISO();
  const dayCount = routed.stages.length;
  const stageDates = mapStageDates(selectedStartDate, dayCount);
  const windowInfo = classifyForecastWindow(selectedStartDate, todayISO, 16, dayCount);
  const samples = pickTrackSamples(routed.profile);
  const cloudPositions = pickCloudPositions(samples);
  const base = { loopId: loop.id, routed, stageDates, windowInfo, samples, seriesList: null, cloudPositions, cloudProfiles: null };

  if (windowInfo.availableDays.length === 0) {
    const resolved = resolveStagesWeather(null, stageDates, windowInfo);
    currentWeatherState = { ...base, resolved, loading: false };
    renderWeatherBand(currentWeatherState);
    return;
  }

  currentWeatherState = { ...base, resolved: null, loading: true };
  renderWeatherBand(currentWeatherState);

  try {
    const cloudsPromise = fetchCloudProfilesCached(cloudPositions, stageDates, todayISO).catch(() => null);
    const { forecastByDate, seriesList } = await fetchTrackWeatherCached(samples, todayISO);
    if (reqSeq !== weatherReqSeq || expectedViewSeq !== viewSeq || currentView !== loop.id) return;
    const resolved = resolveStagesWeather(forecastByDate, stageDates, windowInfo);
    currentWeatherState = { ...base, seriesList, resolved, loading: false };
    renderWeatherBand(currentWeatherState);
    const cloudProfiles = await cloudsPromise;
    if (cloudProfiles && reqSeq === weatherReqSeq && currentView === loop.id && currentWeatherState?.loopId === loop.id) {
      currentWeatherState = { ...currentWeatherState, cloudProfiles };
      renderWeatherTimeline();
    }
  } catch (_err) {
    if (reqSeq !== weatherReqSeq || expectedViewSeq !== viewSeq || currentView !== loop.id) return;
    const resolved = resolveStagesWeather(null, stageDates, windowInfo);
    currentWeatherState = { ...base, resolved, loading: false };
    renderWeatherBand(currentWeatherState);
  }
}

appHooks.onGlobalRendered = () => {
  ++weatherReqSeq;
  currentWeatherState = null;
  currentTimeline = null;
  lastProfileLayout = null;
  lastHoverClientX = null;
  activeHoverUpdate = null;
  const band = document.getElementById('weather-band');
  const statusEl = document.getElementById('weather-status');
  const weatherReadout = document.getElementById('weather-readout');
  if (band) {
    band.classList.add('hidden');
    delete band.dataset.weatherLoading;
    delete band.dataset.weatherDays;
  }
  if (statusEl) {
    statusEl.classList.add('hidden');
    statusEl.textContent = '';
  }
  if (weatherReadout) {
    weatherReadout.classList.add('hidden');
    weatherReadout.textContent = '';
  }
  renderWeatherTimeline();
};

appHooks.onLoopRendered = (loop, routed, seq) => {
  refreshWeatherForLoop(loop, routed, seq ?? viewSeq);
};

appHooks.onProfileLayout = (_routed, layout) => {
  lastProfileLayout = layout;
  renderWeatherTimeline();
};

/** Bandeau de survol : météo exacte au point (heure de passage, altitude), sinon l'état du jour. */
appHooks.onProfileHover = ({ day, baseText, km, alt }) => {
  const weatherReadout = document.getElementById('weather-readout');
  const state = currentWeatherState;
  if (weatherReadout && state) {
    const sd = state.stageDates?.find(x => x.day === day);
    const dayLabel = sd?.labelFr ? `J${day} ${sd.labelFr}` : `J${day}`;
    const pw = !state.loading && Number.isFinite(km) ? pointWeatherAtKm(km, alt) : null;
    if (pw?.w) {
      weatherReadout.textContent = `${dayLabel} · ${formatPointWeather(pw.w, { clock: formatClock(pw.t.hour), alt })}`;
      setWeatherMapTime(pw.sd.dateISO, pw.t.hour);
    } else {
      const t = currentTimeline && Number.isFinite(km)
        ? timeAtKm(state.routed.profile, currentTimeline.timeline, km)
        : null;
      const clock = t ? ` · passage ${formatClock(t.hour)}` : '';
      weatherReadout.textContent = `${dayLabel}${clock} · ${dayWeatherNote(state, day)}`;
    }
    weatherReadout.classList.remove('hidden');
  }
  if (Number.isFinite(km)) updateTimelineHover(km);
  return baseText;
};

appHooks.onProfileHoverClear = () => {
  const weatherReadout = document.getElementById('weather-readout');
  if (weatherReadout) {
    weatherReadout.classList.add('hidden');
    weatherReadout.textContent = '';
  }
  updateTimelineHover(null);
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
  if (!confirmLeaveEdits(viewId)) return;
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
  const tabOf = id => (id === 'search' || id === 'mine' || id === 'all') ? id : (getLoopById(id)?.navOrigin || 'all');
  updateNavTabs(tabOf(viewId));
  if (viewId === 'all') {
    allBtn.className = 'w-full text-left px-3 py-2 rounded-xl text-xs font-semibold transition flex items-center justify-between border bg-emerald-600 text-white border-emerald-400 shadow-sm';
    renderGlobalView();
  } else {
    allBtn.className = 'w-full text-left px-3 py-2 rounded-xl text-xs font-semibold transition flex items-center justify-between border bg-white/10 text-slate-200 border-white/15 hover:bg-white/20';
    if (viewId === 'search') {
      renderSearchView();
      return;
    } else if (viewId === 'mine') {
      await renderMineView(seq);
      return;
    } else {
      let loop = getLoopById(viewId);
      if (loop?.pendingSavedId) {
        setLoader(true, 'Chargement de la randonnée…');
        try {
          const doc = await API.getHike(loop.pendingSavedId);
          loop = registerHike(viewId, hikeDocToLoop(doc, viewId), 'mine');
          loop.savedId = doc.id;
        } catch (err) {
          setLoader(false);
          showToast(`Randonnée indisponible : ${err.message}`);
          return;
        }
        if (seq !== viewSeq) return;
      }
      if (loop) await renderSingleLoop(loop, seq);
    }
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
        Les boucles du catalogue (3 jours) sont situées entre <strong>30 min et 1h30</strong> de route.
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
    <div class="text-[11px] text-slate-500 leading-relaxed">
      Catalogue d'exemples : 6 boucles de 3 jours autour de Pertuis. Utilisez
      <strong>Rechercher</strong> pour trouver des randonnées autour de n'importe quel lieu.
    </div>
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
        <div class="text-sm font-bold">${escHtml(loop.start.name)}</div>
      </div>
      <div class="p-3 text-xs text-slate-700 space-y-1.5">
        <div class="flex justify-between"><span class="text-slate-500">Altitude :</span><span class="font-semibold">${Math.round(startPt[2])} m</span></div>
        <div class="flex justify-between"><span class="text-slate-500">GPS :</span><span class="font-mono">${startPt[0].toFixed(4)}, ${startPt[1].toFixed(4)}</span></div>
        <p class="pt-1 text-slate-600 leading-relaxed">${escHtml(loop.start.desc)}</p>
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
        <div class="text-sm font-bold">${escHtml(sum.name)}</div>
      </div>
      <div class="p-3 text-xs text-slate-700 space-y-1.5">
        <div class="flex justify-between"><span class="text-slate-500">Altitude réelle :</span><span class="font-semibold">${sum.coords[2]} m</span></div>
        <div class="flex justify-between"><span class="text-slate-500">GPS :</span><span class="font-mono">${sum.coords[0].toFixed(4)}, ${sum.coords[1].toFixed(4)}</span></div>
        <p class="pt-1 text-slate-600 leading-relaxed">${escHtml(sum.desc)}</p>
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
          <div class="text-sm font-bold">${escHtml(biv.name)}</div>
        </div>
        <div class="p-3 text-xs text-slate-700 space-y-1.5">
          <div class="flex justify-between"><span class="text-slate-500">Altitude :</span><span class="font-semibold">${biv.coords[2]} m</span></div>
          <div class="flex justify-between"><span class="text-slate-500">GPS :</span><span class="font-mono">${gpsStr}</span></div>
          <p class="pt-1 text-slate-600 leading-relaxed">${escHtml(biv.desc)}</p>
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
      <button type="button" data-action="select-view" data-view-id="${loop.navOrigin || 'all'}" class="text-xs font-semibold text-emerald-700 hover:text-emerald-900 flex items-center gap-1">
        <span>←</span><span>${NAV_BACK_LABELS[loop.navOrigin || 'all']}</span>
      </button>
      <span class="text-[10px] px-2 py-0.5 rounded-full border font-semibold ${routed.sourceCls}">${escHtml(routed.sourceLabel)}</span>
    </div>

    <div>
      <h2 class="text-base font-bold text-slate-900 leading-snug">${escHtml(loop.title)}</h2>
      <p class="text-xs text-slate-500 mt-0.5">${escHtml(loop.driveTime)} • ${escHtml(loop.subtitle)}</p>
      <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] font-semibold">
        <span class="px-2 py-0.5 rounded-full border ${loop.kind === 'traverse' ? 'bg-amber-50 text-amber-800 border-amber-200' : 'bg-slate-100 text-slate-700 border-slate-200'}">${loop.kind === 'traverse' ? 'Traversée (retour à prévoir)' : 'Boucle'}</span>
        <span class="px-2 py-0.5 rounded-full border bg-slate-100 text-slate-700 border-slate-200">${routed.stages.length} jour${routed.stages.length > 1 ? 's' : ''} · ${routed.bivouacSnapped.length} bivouac${routed.bivouacSnapped.length > 1 ? 's' : ''}</span>
      </div>
    </div>

    <div id="hike-actions">${renderHikeActions(loop)}</div>
    ${renderSearchInsights(loop)}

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

    ${loop.tips ? `
    <div class="bg-amber-50/80 border border-amber-200 rounded-xl p-3 text-[11px] text-amber-950 leading-relaxed">
      <strong class="block mb-0.5">${loop.coldBadge ? 'Infos hiver & bivouac' : 'Infos terrain & bivouac'} :</strong>
      ${escHtml(loop.tips)}
    </div>` : ''}

    <div>
      <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">Étapes (J1 → J${routed.stages.length})</div>
      <div class="space-y-2">
        ${(() => {
          const stageDates = mapStageDates(selectedStartDate, routed.stages.length);
          return routed.stages.map(stage => {
            const sd = stageDates[stage.day - 1];
            const ddmm = sd ? formatShortDDMM(sd.dateISO) : '';
            const stageDateText = sd ? (sd.labelFr.includes(ddmm) ? sd.labelFr : `${sd.labelFr} (${ddmm})`) : '';
            return `
          <div data-action="zoom-stage" data-day="${stage.day}" class="cursor-pointer bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 rounded-xl p-2.5 transition shadow-sm">
            <div class="flex items-center justify-between gap-2">
              <span class="flex items-center gap-2 text-xs font-bold text-slate-800 min-w-0">
                <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${stage.color}"></span>
                <span class="truncate">${escHtml(stage.title)}</span>
              </span>
              <span data-stage-date-day="${stage.day}" class="text-[10px] font-semibold text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded-md shrink-0">${stageDateText}</span>
            </div>
            <div class="mt-1 flex items-center gap-3 text-[11px] font-semibold text-slate-500">
              <span>${stage.stats.distanceKm.toFixed(1)} km</span>
              <span>+${stage.stats.dPlus} m</span>
              <span>-${stage.stats.dMinus} m</span>
            </div>
            <div class="mt-1.5 pt-1.5 border-t border-slate-100 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]">
              <span class="text-slate-600" title="Durée de marche estimée (DIN 33466), heure de départ et rythme réglables sous le profil">🕑 Estimé : <strong data-stage-duration-day="${stage.day}">—</strong></span>
              ${stage.durationDry ? `
                <span class="text-slate-600">⏱ Sec : <strong>${stage.durationDry}</strong></span>
                <span class="text-sky-700">❄️ Hiver : <strong>${stage.durationWinter}</strong></span>
              ` : ''}
            </div>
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
                  <div class="text-xs font-bold text-slate-900 leading-snug">${escHtml(biv.name)}</div>
                  <div class="text-[11px] font-medium text-slate-500">km ${biv.km.toFixed(1)} • ${biv.coords[2]} m</div>
                  <p class="text-[11px] text-slate-600 mt-1 leading-relaxed">${escHtml(biv.desc)}</p>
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

  updateDateSelectorUI(selectedStartDate);
  if (typeof appHooks.onLoopRendered === 'function') {
    appHooks.onLoopRendered(loop, routed, seq);
  }
}

// =========================================================================
// 4b. COMPTE UTILISATEUR, « MES RANDOS » & RECHERCHE DE RANDONNÉES
// =========================================================================
const NAV_BACK_LABELS = { all: 'Catalogue', mine: 'Mes randos', search: 'Résultats de recherche' };
const accountState = { checked: false, apiAvailable: false, user: null, signup: false, ai: false, saved: [] };
// Critères cochables de la recherche (clés reconnues par le serveur : prefs.SELECTABLE_*).
const SEARCH_CRITERIA = [
  { group: 'Paysages', items: [
    ['f:summit', '⛰ Sommets / panoramas'], ['f:lake', '💧 Lacs'], ['f:water', '🚰 Sources / eau'],
    ['f:waterfall', '🌊 Cascades'], ['f:gorge', '🏞 Gorges / canyons'], ['f:forest', '🌲 Forêt / ombre']] },
  { group: 'Itinéraire', items: [
    ['g:loop', '🔁 Boucle de préférence'], ['g:traverse', '➡️ Traversée acceptée'], ['g:gr', '🥾 Sentiers GR'],
    ['g:quiet', '🌿 Sauvage / peu fréquenté']] },
  { group: 'Niveau & nuit', items: [
    ['g:easy', '🙂 Plutôt facile'], ['g:hard', '💪 Plutôt sportif'], ['g:bivouac', '⛺ Eau près des bivouacs']] }
];
const SEARCH_PREFS_KEY = 'hp_search_prefs_v1';
function loadSearchPrefs() {
  const out = { wanted: [], tolerance: 'normal', flexDays: false, limitDPlus: true };
  try {
    const saved = JSON.parse(localStorage.getItem(SEARCH_PREFS_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      const known = new Set(SEARCH_CRITERIA.flatMap(g => g.items.map(i => i[0])));
      if (Array.isArray(saved.wanted)) out.wanted = saved.wanted.filter(k => known.has(k));
      if (['strict', 'normal', 'flexible'].includes(saved.tolerance)) out.tolerance = saved.tolerance;
      out.flexDays = Boolean(saved.flexDays);
      out.limitDPlus = saved.limitDPlus !== false;
    }
  } catch (_) {}
  return out;
}
function saveSearchPrefs(st) {
  try {
    localStorage.setItem(SEARCH_PREFS_KEY, JSON.stringify({
      wanted: st.wanted, tolerance: st.tolerance, flexDays: st.flexDays, limitDPlus: st.limitDPlus
    }));
  } catch (_) {}
}
/** 'f:summit' / 'g:loop' -> { features: [...], flags: [...] } pour l'API. */
function wantedToParams(wanted) {
  // « Eau près des bivouacs » = bivouac + points d'eau
  const keys = new Set(wanted);
  if (keys.has('g:bivouac')) keys.add('f:water');
  return {
    features: [...keys].filter(k => k.startsWith('f:')).map(k => k.slice(2)),
    flags: [...keys].filter(k => k.startsWith('g:')).map(k => k.slice(2))
  };
}

const searchState = {
  origin: (() => {
    try {
      return JSON.parse(localStorage.getItem('hp_search_origin') || 'null') || { lat: 43.6945, lon: 5.503, name: 'Pertuis' };
    } catch (_) {
      return { lat: 43.6945, lon: 5.503, name: 'Pertuis' };
    }
  })(),
  maxDriveMin: 60,
  days: 3,
  maxKmDay: 16,
  maxDPlusDay: 1000,
  description: '',
  loopOnly: false,
  useAi: true,
  ...loadSearchPrefs(),
  running: false,
  progress: null,
  error: null,
  result: null,
  pickOnMap: false,
  seq: 0
};

function updateNavTabs(active) {
  document.querySelectorAll('[data-nav-tab]').forEach(btn => {
    const on = btn.dataset.navTab === active;
    btn.classList.toggle('bg-emerald-600', on);
    btn.classList.toggle('text-white', on);
    btn.classList.toggle('border-emerald-400', on);
    btn.classList.toggle('bg-white/10', !on);
    btn.classList.toggle('text-slate-200', !on);
    btn.classList.toggle('border-white/15', !on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function renderAccountBox() {
  const box = document.getElementById('account-box');
  if (!box) return;
  if (!accountState.apiAvailable) {
    box.innerHTML = '';
    return;
  }
  if (accountState.user) {
    box.innerHTML = `
      <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-200 bg-white/10 border border-white/15 px-2 py-1 rounded-lg max-w-[150px]">
        <span aria-hidden="true">👤</span><span class="truncate" id="account-name">${escHtml(accountState.user.display_name)}</span>
      </span>
      <button type="button" data-action="logout" class="text-[11px] font-semibold text-slate-300 hover:text-white underline underline-offset-2">Déconnexion</button>`;
  } else {
    box.innerHTML = `
      <button type="button" data-action="open-login" class="text-[11px] font-semibold text-emerald-200 bg-white/10 hover:bg-white/20 border border-white/15 px-2.5 py-1 rounded-lg">Se connecter</button>`;
  }
}

async function refreshAccount() {
  try {
    const me = await API.getMe();
    accountState.apiAvailable = true;
    accountState.user = me.user;
    accountState.signup = Boolean(me.signup);
    accountState.ai = Boolean(me.ai);
  } catch (_) {
    accountState.apiAvailable = false;
    accountState.user = null;
  }
  accountState.checked = true;
  document.querySelectorAll('[data-requires-api]').forEach(el => el.classList.toggle('hidden', !accountState.apiAvailable));
  renderAccountBox();
  if (accountState.user) await loadSavedHikes();
}

async function loadSavedHikes() {
  try {
    const { hikes } = await API.listHikes();
    accountState.saved = hikes;
    for (const h of hikes) {
      const id = `saved:${h.id}`;
      const existing = hikeRegistry.get(id);
      if (!existing || existing.pendingSavedId) {
        hikeRegistry.set(id, {
          id,
          navOrigin: 'mine',
          pendingSavedId: h.id,
          title: h.title,
          shortName: h.title,
          globalColor: h.color || '#0284c7',
          start: h.start
        });
      }
    }
  } catch (_) {
    accountState.saved = [];
  }
}

function findSavedIdForLoop(loop) {
  if (loop.savedId) return loop.savedId;
  const catalogueId = loop.navOrigin === 'all' ? loop.id : null;
  const match = accountState.saved.find(h =>
    (catalogueId && h.source?.catalogueId === catalogueId) || h.title === loop.title
  );
  return match?.id || null;
}

function renderHikeActions(loop) {
  return `${renderEditActions(loop)}${renderSaveActions(loop)}`;
}

function renderEditActions(loop) {
  const editBtn = `
    <button type="button" data-action="edit-track" data-view-id="${escHtml(loop.id)}"
      class="w-full bg-white hover:bg-slate-50 text-slate-800 font-semibold text-xs py-2 rounded-xl border border-slate-300 shadow-sm transition mb-2">
      ✏️ Modifier le tracé
    </button>`;
  if (!loop.editedUnsaved) return editBtn;
  const saveLine = !accountState.apiAvailable
    ? ''
    : !accountState.user
      ? `<button type="button" data-action="open-login" class="edit-save-btn bg-white text-emerald-800 border border-emerald-200">Connexion pour enregistrer</button>`
      : loop.savedId
        ? `<button type="button" data-action="save-hike" data-view-id="${escHtml(loop.id)}" class="edit-save-btn bg-amber-500 text-white">Enregistrer les modifications</button>
           <button type="button" data-action="save-hike-copy" data-view-id="${escHtml(loop.id)}" class="edit-save-btn bg-white text-slate-800 border border-slate-300">Enregistrer une copie</button>`
        : `<button type="button" data-action="save-hike" data-view-id="${escHtml(loop.id)}" class="edit-save-btn bg-amber-500 text-white">Enregistrer la rando modifiée</button>`;
  return `
    <div id="edit-unsaved" class="bg-amber-50 border border-amber-200 rounded-xl p-2.5 mb-2 text-[11px] text-amber-950 space-y-2">
      <div><strong>Tracé modifié</strong> — non enregistré.</div>
      <div class="flex flex-wrap gap-1.5">
        ${saveLine}
        <button type="button" data-action="discard-edits" data-view-id="${escHtml(loop.id)}" class="edit-save-btn bg-white text-rose-700 border border-rose-200">Annuler les modifications</button>
      </div>
    </div>
    ${editBtn}`;
}

function renderSaveActions(loop) {
  if (loop.editedUnsaved) return '';
  if (!accountState.apiAvailable) return '';
  if (!accountState.user) {
    return `
      <div class="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-[11px] text-slate-600">
        <span>Connectez-vous pour enregistrer cette randonnée dans votre profil.</span>
        <button type="button" data-action="open-login" class="shrink-0 font-semibold text-emerald-800 bg-white border border-emerald-200 px-2.5 py-1 rounded-lg hover:bg-emerald-50">Connexion</button>
      </div>`;
  }
  const savedId = findSavedIdForLoop(loop);
  if (savedId) {
    return `
      <div class="flex items-center justify-between gap-2 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 text-[11px] text-emerald-900">
        <span>★ Enregistrée dans le profil de <strong>${escHtml(accountState.user.display_name)}</strong></span>
        <button type="button" data-action="delete-hike" data-saved-id="${escHtml(savedId)}" class="shrink-0 font-semibold text-rose-700 bg-white border border-rose-200 px-2.5 py-1 rounded-lg hover:bg-rose-50">Retirer</button>
      </div>`;
  }
  return `
    <button type="button" data-action="save-hike" data-view-id="${escHtml(loop.id)}"
      class="w-full bg-amber-500 hover:bg-amber-600 text-white font-semibold text-xs py-2 rounded-xl shadow-sm transition">
      ☆ Enregistrer dans mon profil (${escHtml(accountState.user.display_name)})
    </button>`;
}

function renderSearchInsights(loop) {
  const info = loop.doc?.search;
  if (!info) return '';
  const ai = info.ai;
  const aiHtml = ai ? `
    <div class="bg-white border border-violet-200 rounded-lg p-2 space-y-1">
      <div class="flex items-center justify-between"><strong>🤖 Avis de l'IA</strong><span class="font-mono">${escHtml(ai.score)}/100</span></div>
      ${ai.verdict ? `<p class="leading-snug">${escHtml(ai.verdict)}</p>` : ''}
      ${(ai.pros || []).length ? `<ul class="space-y-0.5">${ai.pros.map(p => `<li>✅ ${escHtml(p)}</li>`).join('')}</ul>` : ''}
      ${(ai.cons || []).length ? `<ul class="space-y-0.5">${ai.cons.map(p => `<li>⚠️ ${escHtml(p)}</li>`).join('')}</ul>` : ''}
    </div>` : '';
  const m = info.matches || {};
  const chips = [
    ...(m.summits || []).slice(0, 5).map(n => `⛰ ${n}`),
    ...(m.lakes || []).slice(0, 3).map(n => `💧 ${n}`),
    m.waterPoints ? `🚰 ${m.waterPoints} point(s) d'eau` : null
  ].filter(Boolean);
  return `
    <div class="bg-violet-50/70 border border-violet-200 rounded-xl p-3 text-[11px] text-violet-950 space-y-1.5">
      <div class="flex items-center justify-between"><strong>Pourquoi cette proposition</strong><span class="font-mono">score ${escHtml(info.score)}</span></div>
      ${aiHtml}
      ${(info.reasons || []).length ? `<ul class="list-disc pl-4 space-y-0.5">${info.reasons.map(r => `<li>${escHtml(r)}</li>`).join('')}</ul>` : ''}
      ${chips.length ? `<div class="flex flex-wrap gap-1">${chips.map(c => `<span class="px-1.5 py-0.5 rounded bg-white border border-violet-200">${escHtml(c)}</span>`).join('')}</div>` : ''}
    </div>`;
}

async function saveCurrentHike(viewId, { copy = false } = {}) {
  const loop = getLoopById(viewId);
  if (!loop || !currentRoutedData || currentView !== viewId || editSession) return;
  if (loop.editedUnsaved) return saveEditedHike(loop, { copy });
  const doc = loop.doc
    ? { ...loop.doc, title: loop.title }
    : loopToHikeDoc(loop, currentRoutedData);
  try {
    const saved = await API.saveHike(doc);
    loop.savedId = saved.id;
    await loadSavedHikes();
    showToast(`« ${loop.shortName || loop.title} » enregistrée dans votre profil`);
    rerenderDetailActions(loop);
  } catch (err) {
    showToast(`Enregistrement impossible : ${err.message}`);
  }
}

async function deleteSavedHike(savedId) {
  if (!window.confirm('Retirer cette randonnée de votre profil ?')) return;
  try {
    await API.deleteHike(savedId);
    hikeRegistry.delete(`saved:${savedId}`);
    for (const l of hikeRegistry.values()) if (l.savedId === savedId) delete l.savedId;
    await loadSavedHikes();
    showToast('Randonnée retirée du profil');
    if (currentView === `saved:${savedId}`) {
      selectView('mine');
    } else {
      const loop = getLoopById(currentView);
      if (loop) rerenderDetailActions(loop);
    }
  } catch (err) {
    showToast(`Suppression impossible : ${err.message}`);
  }
}

function rerenderDetailActions(loop) {
  const holder = document.getElementById('hike-actions');
  if (holder) holder.innerHTML = renderHikeActions(loop);
}

// ---- Édition du tracé au doigt -------------------------------------------------
// Les points de contrôle se glissent, le tracé se touche pour ajouter un point ; les
// tronçons modifiés sont re-routés sur les sentiers (routeBetween). « Terminer » garde le
// tracé modifié (non enregistré) ; la sauvegarde met à jour la rando du profil ou en crée une.
let editSession = null; // { loop, editor, titles, routed }
const EDIT_SOURCE_CLS = 'bg-amber-100 text-amber-800 border-amber-200';
const editToolbar = document.getElementById('edit-toolbar');
const isSmallScreen = () => window.matchMedia('(max-width: 767px), (max-height: 560px)').matches;

function round5(v) {
  return Math.round(v * 1e5) / 1e5;
}

function routedFromEditState(loop, state, titles) {
  const useTitles = editDayCount(state) === titles.length ? titles : [];
  return finalizeRoutedLoop({ ...loop, bivouacs: [] }, toStages(state, useTitles), 'Tracé modifié', EDIT_SOURCE_CLS);
}

function enterEditMode(viewId) {
  if (editSession) return;
  const loop = getLoopById(viewId);
  if (!loop || currentView !== viewId || !currentRoutedData) return;
  if (!loop.editedUnsaved) {
    // référence pour « Annuler les modifications » : le tracé tel qu'enregistré / calculé
    loop.originalRouted = currentRoutedData;
    loop.savedControlPoints = loop.controlPoints || loop.doc?.controlPoints || null;
  }
  const state = initFromRouted(currentRoutedData, loop.controlPoints || loop.doc?.controlPoints || null);
  activeLayerGroup.clearLayers();
  activeBivouacMarkers = {};
  map.closePopup();
  if (map.hasLayer(hoverMarker)) map.removeLayer(hoverMarker);
  closeMobileSidebar();
  if (isSmallScreen() && !isElevationCollapsed) toggleElevationPanel();
  document.body.classList.add('editing-track');
  editToolbar.classList.remove('hidden');
  editSession = { loop, titles: currentRoutedData.stages.map(s => s.title), routed: currentRoutedData, editor: null };
  editSession.editor = createTrackEditor({
    L,
    map,
    parentLayer: activeLayerGroup,
    initialState: state,
    routeFn: routeBetween,
    onChange: onEditChange,
    onBusy: busy => document.getElementById('edit-busy').classList.toggle('hidden', !busy),
    toast: showToast
  });
  updateEditToolbar(state, false);
  showToast('Glissez un point · touchez le tracé pour en ajouter un');
}

function onEditChange(state, { pending }) {
  if (!editSession) return;
  if (!pending) {
    const routed = routedFromEditState(editSession.loop, state, editSession.titles);
    editSession.routed = routed;
    currentRoutedData = routed;
    lastProfileLayout = null;
    if (!isElevationCollapsed) renderElevationProfile(routed);
  }
  updateEditToolbar(state, pending);
}

function updateEditToolbar(state, pending) {
  if (!editSession) return;
  const st = editSession.routed.stats;
  const days = editDayCount(state);
  document.getElementById('edit-stats').textContent = pending
    ? `Calcul du tracé… · ${days} j`
    : `${st.distanceKm.toFixed(1).replace('.', ',')} km · +${Math.round(st.dPlus).toLocaleString('fr-FR')} m · ${days} j`;
  const ed = editSession.editor;
  document.getElementById('edit-undo').disabled = !ed?.canUndo();
  document.getElementById('edit-redo').disabled = !ed?.canRedo();
}

function exitEditUI() {
  if (!editSession) return;
  editSession.editor?.destroy();
  editSession = null;
  document.body.classList.remove('editing-track');
  editToolbar.classList.add('hidden');
  document.getElementById('edit-busy').classList.add('hidden');
}

async function finishEdit() {
  const s = editSession;
  if (!s) return;
  if (s.editor.isBusy()) {
    showToast('Calcul du tracé en cours…');
    await s.editor.whenIdle();
    if (editSession !== s) return;
  }
  const state = s.editor.state();
  const loop = s.loop;
  if (s.editor.canUndo() && !state.segments.some(seg => seg.source === 'pending')) {
    const routed = routedFromEditState(loop, state, s.titles);
    loop.controlPoints = state.controlPoints.map(c => ({ lat: round5(c.lat), lon: round5(c.lon), kind: c.kind }));
    loop.editedUnsaved = true;
    routeCache.set(loop.id, routed);
  }
  exitEditUI();
  await renderSingleLoop(loop, ++viewSeq);
  if (loop.editedUnsaved) showToast('Tracé modifié — pensez à l’enregistrer');
}

async function abandonEdit() {
  const s = editSession;
  if (!s) return;
  if (s.editor.canUndo() && !window.confirm('Abandonner les modifications en cours ?')) return;
  exitEditUI();
  await renderSingleLoop(s.loop, ++viewSeq);
}

/** Revient au tracé enregistré / d'origine (oublie les modifications non enregistrées). */
function discardEdits(loop) {
  if (!loop.editedUnsaved) return;
  if (loop.originalRouted) routeCache.set(loop.id, loop.originalRouted);
  else routeCache.delete(loop.id);
  loop.controlPoints = loop.savedControlPoints || null;
  loop.editedUnsaved = false;
}

/** Confirmation avant de quitter une rando dont le tracé modifié n'est pas enregistré. */
function confirmLeaveEdits(viewId) {
  const cur = getLoopById(currentView);
  const unsaved = !!editSession || !!cur?.editedUnsaved;
  if (!unsaved || (viewId === currentView && !editSession)) return true;
  if (!window.confirm('Le tracé modifié n’est pas enregistré. Abandonner les modifications ?')) return false;
  exitEditUI();
  if (cur) discardEdits(cur);
  return true;
}

window.addEventListener('beforeunload', e => {
  const cur = getLoopById(currentView);
  if (editSession || cur?.editedUnsaved) {
    e.preventDefault();
    e.returnValue = '';
  }
});

async function saveEditedHike(loop, { copy = false } = {}) {
  if (!accountState.user) return openAuthModal();
  const routed = currentRoutedData;
  const fresh = loopToHikeDoc(loop, routed);
  const base = loop.doc ? { ...loop.doc } : fresh;
  delete base.id;
  const doc = {
    ...base,
    stages: fresh.stages,
    stats: fresh.stats,
    summit: fresh.summit,
    bivouacs: fresh.bivouacs,
    controlPoints: loop.controlPoints,
    source: {
      type: 'edited',
      label: 'Tracé modifié',
      cls: EDIT_SOURCE_CLS,
      ...(base.source?.catalogueId ? { catalogueId: base.source.catalogueId } : {})
    }
  };
  try {
    if (loop.savedId && !copy) {
      await API.updateHike(loop.savedId, doc);
      loop.doc = { ...doc, id: loop.savedId };
      loop.editedUnsaved = false;
      loop.originalRouted = routed;
      loop.savedControlPoints = loop.controlPoints;
      await loadSavedHikes();
      showToast(`« ${loop.title} » mise à jour dans votre profil`);
      return renderSingleLoop(loop, ++viewSeq);
    }
    const title = `${loop.title} (${copy ? 'copie' : 'modifiée'})`.slice(0, 160);
    const saved = await API.saveHike({ ...doc, title, shortName: title });
    discardEdits(loop); // la rando d'origine reste intacte ; la version modifiée est la nouvelle
    await loadSavedHikes();
    showToast(`« ${title} » enregistrée dans votre profil`);
    await selectView(`saved:${saved.id}`);
  } catch (err) {
    showToast(`Enregistrement impossible : ${err.message}`);
  }
}

document.getElementById('edit-undo').addEventListener('click', () => editSession?.editor.undo());
document.getElementById('edit-redo').addEventListener('click', () => editSession?.editor.redo());
document.getElementById('edit-done').addEventListener('click', finishEdit);
document.getElementById('edit-cancel').addEventListener('click', abandonEdit);

// ---- Vue « Mes randos » ----------------------------------------------------
async function renderMineView(seq) {
  setLoader(false);
  document.getElementById('download-gpx-btn').classList.add('hidden');
  document.getElementById('elevation-empty').classList.remove('hidden');
  document.getElementById('elevation-container').classList.add('hidden');
  document.getElementById('elev-readout').textContent = 'Sélectionnez une randonnée';
  if (typeof appHooks.onGlobalRendered === 'function') appHooks.onGlobalRendered();
  const content = document.getElementById('sidebar-content');

  if (!accountState.checked) await refreshAccount();
  if (seq !== viewSeq) return;
  if (!accountState.apiAvailable) {
    content.innerHTML = `<div class="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">Serveur de profils indisponible : seules les randonnées du catalogue sont accessibles.</div>`;
    return;
  }
  if (!accountState.user) {
    content.innerHTML = renderLoginForm('mine');
    return;
  }
  await loadSavedHikes();
  if (seq !== viewSeq) return;
  const hikes = accountState.saved;
  const allPts = [];
  hikes.forEach((h, idx) => {
    const c = h.start?.coords;
    if (!Array.isArray(c)) return;
    allPts.push([c[0], c[1]]);
    const marker = L.marker([c[0], c[1]], { icon: createBadgeIcon(h.color || '#0284c7', SVG_FLAG, 30) })
      .addTo(activeLayerGroup)
      .bindTooltip(`${idx + 1}. ${escHtml(h.title)}`, { direction: 'top' });
    marker.on('click', () => selectView(`saved:${h.id}`));
  });
  if (allPts.length) {
    currentBounds = L.latLngBounds(allPts);
    map.flyToBounds(currentBounds, { padding: [50, 50], duration: 0.6, maxZoom: 11 });
  }
  content.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <h2 class="text-sm font-bold text-slate-900">Mes randonnées (${hikes.length})</h2>
      <span class="text-[11px] text-slate-500">${escHtml(accountState.user.display_name)}</span>
    </div>
    ${hikes.length === 0 ? `<div class="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">Aucune randonnée enregistrée. Lancez une <button type="button" data-action="select-view" data-view-id="search" class="font-semibold text-emerald-800 underline">recherche</button> ou ouvrez le catalogue, puis « Enregistrer dans mon profil ».</div>` : ''}
    <div class="space-y-2.5" id="saved-hikes-list">
      ${hikes.map(h => `
        <div data-action="select-view" data-view-id="saved:${escHtml(h.id)}" class="saved-hike-card cursor-pointer group bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 rounded-xl p-3 transition shadow-sm">
          <div class="flex items-start gap-2.5">
            <span class="w-3 h-3 rounded-full mt-1 shrink-0" style="background:${escHtml(h.color || '#0284c7')}"></span>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-bold text-slate-900 leading-snug">${escHtml(h.title)}</div>
              <div class="text-[11px] text-slate-500 mt-0.5">${escHtml(h.subtitle || '')}</div>
            </div>
          </div>
          <div class="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px]">
            <span class="font-semibold text-emerald-700">${escHtml(formatHikeSummary(h.stats, h.days))}</span>
            <span class="text-slate-500 truncate">${escHtml(h.driveTime || '')}</span>
          </div>
        </div>`).join('')}
    </div>`;
}

function renderLoginForm(context) {
  return `
    <form id="login-form" data-context="${context}" class="space-y-3 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
      <div>
        <h2 class="text-sm font-bold text-slate-900">Connexion</h2>
        <p class="text-[11px] text-slate-500 mt-0.5">Vos randonnées enregistrées sont liées à votre profil.</p>
      </div>
      <label class="block text-[11px] font-semibold text-slate-700">Identifiant
        <input name="username" autocomplete="username" required class="mt-1 w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" /></label>
      <label class="block text-[11px] font-semibold text-slate-700">Mot de passe
        <input name="password" type="password" autocomplete="current-password" required minlength="8" class="mt-1 w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" /></label>
      <label class="register-only hidden block text-[11px] font-semibold text-slate-700">Nom affiché
        <input name="display_name" autocomplete="nickname" class="mt-1 w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" /></label>
      <div id="login-error" class="hidden text-[11px] font-medium text-rose-700"></div>
      <div class="flex items-center justify-between gap-2">
        ${accountState.signup ? `<button type="button" data-action="toggle-register" class="text-[11px] font-semibold text-emerald-800 underline">Créer un compte</button>` : '<span></span>'}
        <button type="submit" class="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold">Se connecter</button>
      </div>
    </form>`;
}

async function submitLoginForm(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  const registering = form.dataset.mode === 'register';
  const errEl = form.querySelector('#login-error');
  try {
    const res = registering
      ? await API.register(data.username, data.password, data.display_name || data.username)
      : await API.login(data.username, data.password);
    accountState.user = res.user;
    renderAccountBox();
    await loadSavedHikes();
    showToast(`Bienvenue ${res.user.display_name} !`);
    const ctx = form.dataset.context;
    if (ctx === 'mine') selectView('mine');
    else {
      const loop = getLoopById(currentView);
      if (loop) rerenderDetailActions(loop);
      else selectView(currentView);
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

async function doLogout() {
  try {
    await API.logout();
  } catch (_) {}
  accountState.user = null;
  accountState.saved = [];
  for (const id of [...hikeRegistry.keys()]) if (id.startsWith('saved:')) hikeRegistry.delete(id);
  for (const l of hikeRegistry.values()) delete l.savedId;
  renderAccountBox();
  showToast('Déconnecté');
  if (currentView === 'mine' || currentView.startsWith('saved:')) selectView('mine');
  else {
    const loop = getLoopById(currentView);
    if (loop) rerenderDetailActions(loop);
  }
}

// ---- Vue « Rechercher » ----------------------------------------------------
let originMarker = null;

function renderSearchView() {
  setLoader(false);
  document.getElementById('download-gpx-btn').classList.add('hidden');
  document.getElementById('elevation-empty').classList.remove('hidden');
  document.getElementById('elevation-container').classList.add('hidden');
  document.getElementById('elev-readout').textContent = 'Sélectionnez une randonnée';
  if (typeof appHooks.onGlobalRendered === 'function') appHooks.onGlobalRendered();

  const st = searchState;
  const content = document.getElementById('sidebar-content');
  content.innerHTML = `
    <form id="search-form" class="space-y-3">
      <div>
        <label for="search-place" class="block text-[11px] font-bold uppercase tracking-wider text-slate-600">Lieu de départ (voiture)</label>
        <div class="mt-1 flex gap-1.5">
          <input id="search-place" list="search-place-list" autocomplete="off" value="${escHtml(st.origin?.name || '')}"
            placeholder="Ville, adresse…" class="min-w-0 flex-1 px-3 py-2 rounded-lg border border-slate-300 text-sm" />
          <button type="button" data-action="geolocate" title="Ma position" class="px-2.5 rounded-lg border border-slate-300 hover:bg-slate-50 text-sm">📍</button>
          <button type="button" data-action="pick-on-map" title="Choisir sur la carte" class="px-2.5 rounded-lg border ${st.pickOnMap ? 'bg-emerald-600 text-white border-emerald-500' : 'border-slate-300 hover:bg-slate-50'} text-sm">🗺</button>
        </div>
        <datalist id="search-place-list"></datalist>
        <div id="search-origin-coords" class="mt-1 text-[10px] text-slate-500 font-mono">${st.origin ? `${st.origin.lat.toFixed(4)}, ${st.origin.lon.toFixed(4)}` : 'Aucun lieu choisi'}</div>
      </div>
      <div class="grid grid-cols-2 gap-2">
        <label class="block text-[11px] font-semibold text-slate-700">Temps de route max
          <select name="maxDriveMin" class="mt-1 w-full px-2 py-1.5 rounded-lg border border-slate-300 text-sm">
            ${[20, 30, 45, 60, 75, 90, 120, 150, 180].map(v => `<option value="${v}" ${v === st.maxDriveMin ? 'selected' : ''}>${v >= 60 ? `${Math.floor(v / 60)}h${String(v % 60).padStart(2, '0')}` : `${v} min`}</option>`).join('')}
          </select></label>
        <label class="block text-[11px] font-semibold text-slate-700">Nombre de jours
          <input name="days" type="number" min="1" max="10" value="${st.days}" class="mt-1 w-full px-2 py-1.5 rounded-lg border border-slate-300 text-sm" /></label>
        <label class="block text-[11px] font-semibold text-slate-700">Km max / jour
          <input name="maxKmDay" type="number" min="4" max="60" step="1" value="${st.maxKmDay}" class="mt-1 w-full px-2 py-1.5 rounded-lg border border-slate-300 text-sm" /></label>
        <div class="block text-[11px] font-semibold text-slate-700">
          <label class="flex items-center gap-1"><input name="limitDPlus" type="checkbox" ${st.limitDPlus ? 'checked' : ''} /> D+ max / jour (m)</label>
          <input name="maxDPlusDay" type="number" min="150" max="3500" step="50" value="${st.maxDPlusDay}" ${st.limitDPlus ? '' : 'disabled'}
            class="mt-1 w-full px-2 py-1.5 rounded-lg border border-slate-300 text-sm disabled:bg-slate-100 disabled:text-slate-400" /></div>
      </div>
      <div class="grid grid-cols-2 gap-2">
        <label class="block text-[11px] font-semibold text-slate-700">Souplesse des limites
          <select name="tolerance" class="mt-1 w-full px-2 py-1.5 rounded-lg border border-slate-300 text-sm">
            <option value="strict" ${st.tolerance === 'strict' ? 'selected' : ''}>Stricte</option>
            <option value="normal" ${st.tolerance === 'normal' ? 'selected' : ''}>Normale (±15 %)</option>
            <option value="flexible" ${st.tolerance === 'flexible' ? 'selected' : ''}>Large (±35 %)</option>
          </select></label>
        <label class="flex items-end gap-1.5 pb-2 text-[11px] font-semibold text-slate-700">
          <input name="flexDays" type="checkbox" ${st.flexDays ? 'checked' : ''} /> Jours flexibles (±1 j)</label>
      </div>
      <fieldset id="search-criteria" class="rounded-lg border border-slate-200 px-2.5 pt-1.5 pb-2">
        <legend class="px-1 text-[11px] font-bold uppercase tracking-wider text-slate-600">Critères souhaités
          <span class="normal-case font-normal tracking-normal text-slate-400">(facultatif)</span></legend>
        ${SEARCH_CRITERIA.map(g => `
          <div class="mt-1 text-[10px] font-semibold text-slate-500">${g.group}</div>
          <div class="mt-0.5 flex flex-wrap gap-1">
            ${g.items.map(([key, label]) => `
              <label class="crit-chip cursor-pointer select-none">
                <input type="checkbox" name="want" value="${key}" class="sr-only" ${st.wanted.includes(key) ? 'checked' : ''} />
                <span>${label}</span>
              </label>`).join('')}
          </div>`).join('')}
        <div class="mt-1.5 text-[10px] text-slate-500">Les critères cochés s'ajoutent à la description et favorisent les itinéraires qui y répondent, sans en exclure aucun.</div>
      </fieldset>
      <label class="block text-[11px] font-semibold text-slate-700">Ce que vous cherchez
        <textarea name="description" rows="3" maxlength="500" placeholder="Ex : boucle sauvage avec des sommets et un lac, bivouac près d'une source…"
          class="mt-1 w-full px-3 py-2 rounded-lg border border-slate-300 text-sm">${escHtml(st.description)}</textarea></label>
      <label class="flex items-center gap-2 text-[11px] font-semibold text-slate-700">
        <input name="loopOnly" type="checkbox" ${st.loopOnly ? 'checked' : ''} /> Boucles uniquement (retour au point de départ)</label>
      ${accountState.ai ? `
      <div class="rounded-lg border border-violet-200 bg-violet-50/70 px-2.5 py-2 text-[11px] text-violet-950">
        <label class="flex items-center gap-2 font-semibold">
          <input name="useAi" type="checkbox" ${st.useAi && accountState.user ? 'checked' : ''} ${accountState.user ? '' : 'disabled'} />
          🤖 Affiner avec l'IA (Gemini)</label>
        <div class="mt-0.5 text-violet-800">${accountState.user
          ? 'Comprend votre description, puis compare les itinéraires réels trouvés (+10 à 30 s).'
          : '<button type="button" data-action="open-login" class="underline font-semibold">Connectez-vous</button> pour en profiter.'}</div>
      </div>` : ''}
      <button type="submit" ${st.running ? 'disabled' : ''}
        class="w-full bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white font-semibold text-sm py-2.5 rounded-xl shadow-sm transition">
        ${st.running ? 'Recherche en cours…' : '🔎 Chercher des randonnées'}</button>
    </form>
    <div id="search-results">${renderSearchResults()}</div>`;
  drawSearchMap();
}

function renderSearchResults() {
  const st = searchState;
  if (st.running) {
    const pct = Math.round((st.progress?.progress || 0) * 100);
    return `
      <div class="bg-sky-50 border border-sky-200 rounded-xl p-3 text-[11px] text-sky-900 space-y-1.5" id="search-progress">
        <div class="flex justify-between"><span>${escHtml(st.progress?.message || 'Démarrage…')}</span><span class="font-mono">${pct}%</span></div>
        <div class="h-1.5 bg-sky-100 rounded-full overflow-hidden"><div class="h-full bg-sky-600 transition-all" style="width:${pct}%"></div></div>
        <div class="text-sky-700">Isochrone IGN, itinéraires OSM, altitude, étapes et accès routier${st.withAi ? ', analyse IA' : ''} : ${st.withAi ? '1 à 3 min' : '20 à 90 s'}.</div>
      </div>`;
  }
  if (st.error) {
    return `<div class="bg-rose-50 border border-rose-200 rounded-xl p-3 text-[11px] text-rose-900">${escHtml(st.error)}</div>`;
  }
  const res = st.result;
  if (!res) return '';
  const labels = res.criteria?.prefs?.labels || [];
  const ai = res.criteria?.ai || {};
  const aiBox = ai.summary || ai.overall ? `
      <div id="search-ai-summary" class="bg-violet-50 border border-violet-200 rounded-xl p-2.5 text-[11px] text-violet-950 space-y-1">
        ${ai.summary ? `<div><strong>🤖 Compris :</strong> ${escHtml(ai.summary)}</div>` : ''}
        ${ai.overall ? `<div><strong>Conseil :</strong> ${escHtml(ai.overall)}</div>` : ''}
      </div>` : '';
  return `
    <div class="space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-bold text-slate-900">${res.results.length} proposition${res.results.length > 1 ? 's' : ''}</h2>
        <span class="text-[10px] text-slate-500">${escHtml(res.isochroneSource || '')}</span>
      </div>
      ${labels.length ? `<div class="flex flex-wrap gap-1 text-[10px]">${labels.map(l => `<span class="px-1.5 py-0.5 rounded bg-violet-50 text-violet-800 border border-violet-200">${escHtml(l)}</span>`).join('')}</div>` : ''}
      ${aiBox}
      ${ai.error ? `<div class="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5">${escHtml(ai.error)}</div>` : ''}
      ${res.message ? `<div class="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">${escHtml(res.message)}</div>` : ''}
      ${res.results.map((h, i) => `
        <div data-action="select-view" data-view-id="result:${st.seq}:${i}" class="search-result-card cursor-pointer bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 rounded-xl p-3 transition shadow-sm">
          <div class="flex items-start gap-2.5">
            <span class="w-5 h-5 rounded-full text-white text-[10px] font-bold flex items-center justify-center shrink-0" style="background:${escHtml(h.color)}">${i + 1}</span>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-bold text-slate-900 leading-snug">${escHtml(h.title)}</div>
              <div class="text-[11px] text-slate-500 mt-0.5">${escHtml(h.subtitle)}</div>
            </div>
            ${h.search?.ai ? `<span class="search-ai-score shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-violet-100 text-violet-800 border border-violet-200" title="Adéquation estimée par l'IA">🤖 ${escHtml(h.search.ai.score)}</span>` : ''}
          </div>
          ${h.search?.ai?.verdict ? `<div class="mt-1.5 text-[11px] text-slate-700 leading-snug">${escHtml(h.search.ai.verdict)}</div>` : ''}
          <div class="mt-2 pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px]">
            <span class="font-semibold text-emerald-700">${escHtml(formatHikeSummary(h.stats, h.stages.length))}</span>
            <span class="text-slate-500">🚗 ${escHtml(h.driveTime)}</span>
          </div>
          ${(h.search?.violations || []).length ? `<div class="mt-1 text-[10px] text-amber-800">⚠ ${escHtml(h.search.violations.join(' · '))}</div>` : ''}
        </div>`).join('')}
    </div>`;
}

function updateSearchResultsPanel() {
  const el = document.getElementById('search-results');
  if (el && currentView === 'search') el.innerHTML = renderSearchResults();
  const btn = document.querySelector('#search-form button[type="submit"]');
  if (btn && currentView === 'search') {
    btn.disabled = searchState.running;
    btn.textContent = searchState.running ? 'Recherche en cours…' : '🔎 Chercher des randonnées';
  }
}

function drawSearchMap() {
  if (currentView !== 'search') return;
  activeLayerGroup.clearLayers();
  const st = searchState;
  const pts = [];
  if (st.result?.isochrone?.length) {
    const ring = st.result.isochrone.map(p => [p[1], p[0]]);
    L.polygon(ring, { color: '#0f766e', weight: 1.5, fillColor: '#14b8a6', fillOpacity: 0.08, dashArray: '4,4', interactive: false }).addTo(activeLayerGroup);
    pts.push(...ring);
  }
  if (st.origin) {
    originMarker = L.marker([st.origin.lat, st.origin.lon], { icon: createBadgeIcon('#0f172a', SVG_HOME, 34), draggable: true })
      .addTo(activeLayerGroup)
      .bindTooltip(escHtml(st.origin.name || 'Départ'), { direction: 'top' });
    originMarker.on('dragend', e => setSearchOrigin(e.target.getLatLng().lat, e.target.getLatLng().lng));
    pts.push([st.origin.lat, st.origin.lon]);
  }
  (st.result?.results || []).forEach((h, i) => {
    const coords = h.stages.flatMap(s => s.points.map(p => [p[0], p[1]]));
    L.polyline(coords, { color: '#ffffff', weight: 5, opacity: 0.7 }).addTo(activeLayerGroup);
    const line = L.polyline(coords, { color: h.color, weight: 3, opacity: 0.95 }).addTo(activeLayerGroup);
    line.on('click', () => selectView(`result:${st.seq}:${i}`));
    line.bindTooltip(`${i + 1}. ${escHtml(h.title)}`, { sticky: true });
    const start = coords[0];
    L.marker(start, { icon: createBadgeIcon(h.color, SVG_FLAG, 28) })
      .addTo(activeLayerGroup)
      .on('click', () => selectView(`result:${st.seq}:${i}`));
    pts.push(...coords.filter((_, k) => k % 20 === 0));
  });
  if (pts.length > 1) {
    currentBounds = L.latLngBounds(pts);
    map.flyToBounds(currentBounds, { padding: [40, 40], duration: 0.6 });
  } else if (pts.length === 1) {
    currentBounds = L.latLngBounds(pts);
    map.flyTo(pts[0], 10, { duration: 0.6 });
  }
}

async function setSearchOrigin(lat, lon, name) {
  searchState.origin = { lat, lon, name: name || `${lat.toFixed(3)}, ${lon.toFixed(3)}` };
  try {
    localStorage.setItem('hp_search_origin', JSON.stringify(searchState.origin));
  } catch (_) {}
  if (!name) {
    const city = await API.reverseGeocode(lat, lon);
    if (city) {
      searchState.origin.name = city;
      try {
        localStorage.setItem('hp_search_origin', JSON.stringify(searchState.origin));
      } catch (_) {}
    }
  }
  if (currentView === 'search') {
    const input = document.getElementById('search-place');
    if (input) input.value = searchState.origin.name;
    const coords = document.getElementById('search-origin-coords');
    if (coords) coords.textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    drawSearchMap();
  }
}

let geocodeTimer = null;
let geocodeSuggestions = [];
function onPlaceInput(input) {
  clearTimeout(geocodeTimer);
  const q = input.value;
  const match = geocodeSuggestions.find(s => s.name === q);
  if (match) {
    setSearchOrigin(match.lat, match.lon, match.city || match.name);
    return;
  }
  geocodeTimer = setTimeout(async () => {
    try {
      geocodeSuggestions = await API.geocode(q);
    } catch (_) {
      geocodeSuggestions = [];
    }
    const list = document.getElementById('search-place-list');
    if (list) list.innerHTML = geocodeSuggestions.map(s => `<option value="${escHtml(s.name)}"></option>`).join('');
  }, 300);
}

async function submitSearch(form) {
  const fd = new FormData(form);
  const st = searchState;
  st.maxDriveMin = Number(fd.get('maxDriveMin')) || 60;
  st.days = Math.max(1, Math.min(10, Number(fd.get('days')) || 3));
  st.maxKmDay = Math.max(4, Math.min(60, Number(fd.get('maxKmDay')) || 16));
  st.description = String(fd.get('description') || '').slice(0, 500);
  st.loopOnly = fd.get('loopOnly') === 'on';
  st.limitDPlus = fd.get('limitDPlus') === 'on';
  if (st.limitDPlus) st.maxDPlusDay = Math.max(150, Math.min(3500, Number(fd.get('maxDPlusDay')) || 1000));
  st.tolerance = ['strict', 'normal', 'flexible'].includes(fd.get('tolerance')) ? fd.get('tolerance') : 'normal';
  st.flexDays = fd.get('flexDays') === 'on';
  st.wanted = fd.getAll('want').map(String);
  saveSearchPrefs(st);
  if (form.elements.useAi && !form.elements.useAi.disabled) st.useAi = fd.get('useAi') === 'on';
  const withAi = Boolean(accountState.ai && accountState.user && st.useAi);
  if (!st.origin) {
    showToast('Choisissez un lieu de départ');
    return;
  }
  const mySeq = ++st.seq;
  st.withAi = withAi;
  st.running = true;
  st.error = null;
  st.result = null;
  st.progress = null;
  updateSearchResultsPanel();
  drawSearchMap();
  try {
    const result = await API.runSearch(
      {
        origin: st.origin,
        maxDriveMin: st.maxDriveMin,
        days: st.days,
        maxKmDay: st.maxKmDay,
        maxDPlusDay: st.maxDPlusDay,
        description: st.description,
        loopOnly: st.loopOnly,
        tolerance: st.tolerance,
        flexDays: st.flexDays,
        limitDPlus: st.limitDPlus,
        wanted: wantedToParams(st.wanted),
        ai: withAi
      },
      job => {
        if (mySeq !== st.seq) return;
        st.progress = job;
        updateSearchResultsPanel();
      },
      { isCancelled: () => mySeq !== st.seq }
    );
    if (mySeq !== st.seq) return;
    st.result = result;
    for (const id of [...hikeRegistry.keys()]) if (id.startsWith('result:')) hikeRegistry.delete(id);
    result.results.forEach((doc, i) => {
      const id = `result:${mySeq}:${i}`;
      registerHike(id, hikeDocToLoop(doc, id), 'search');
    });
  } catch (err) {
    if (mySeq !== st.seq) return;
    st.error = err.message || 'Recherche impossible';
  } finally {
    if (mySeq === st.seq) {
      st.running = false;
      updateSearchResultsPanel();
      drawSearchMap();
    }
  }
}

map.on('click', e => {
  if (currentView === 'search' && searchState.pickOnMap) {
    searchState.pickOnMap = false;
    setSearchOrigin(e.latlng.lat, e.latlng.lng);
    renderSearchView();
  }
});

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
    ...routed.bivouacSnapped.map(b => ({ km: b.km, alt: b.coords[2], label: `Biv. ${b.num}`, color: b.color })),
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

function togglePanelExpanded() {
  const expanded = document.body.classList.toggle('panel-expanded');
  const btn = document.getElementById('expand-panel-btn');
  btn.setAttribute('aria-pressed', expanded ? 'true' : 'false');
  document.getElementById('expand-panel-label').textContent = expanded ? '⤡ Réduire' : '⤢ Agrandir';
  if (expanded && isElevationCollapsed) toggleElevationPanel();
  setTimeout(() => {
    map.invalidateSize();
    if (currentRoutedData && !isElevationCollapsed) renderElevationProfile(currentRoutedData);
  }, 60);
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
  else renderWeatherTimeline();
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
  a.download = getGpxFilename(String(loop.id).replace(/[^a-z0-9_-]+/gi, '_'));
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
document.getElementById('expand-panel-btn').addEventListener('click', togglePanelExpanded);
// La hauteur visible change (barres du navigateur mobile, rotation) : la carte doit se recalculer.
(window.visualViewport || window).addEventListener('resize', () => setTimeout(() => map.invalidateSize(), 50));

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

  handleAction(actionEl);
});

function handleAction(actionEl) {
  const { action } = actionEl.dataset;
  if (action === 'select-view') selectView(actionEl.dataset.viewId);
  else if (action === 'zoom-stage') zoomToStage(Number(actionEl.dataset.day));
  else if (action === 'focus-bivouac') focusBivouac(Number(actionEl.dataset.bivouac));
  else if (action === 'save-hike') saveCurrentHike(actionEl.dataset.viewId);
  else if (action === 'save-hike-copy') saveCurrentHike(actionEl.dataset.viewId, { copy: true });
  else if (action === 'edit-track') enterEditMode(actionEl.dataset.viewId);
  else if (action === 'discard-edits') {
    const loop = getLoopById(actionEl.dataset.viewId);
    if (loop && window.confirm('Revenir au tracé enregistré ?')) {
      discardEdits(loop);
      renderSingleLoop(loop, ++viewSeq);
    }
  }
  else if (action === 'delete-hike') deleteSavedHike(actionEl.dataset.savedId);
  else if (action === 'open-login') openAuthModal();
  else if (action === 'logout') doLogout();
  else if (action === 'toggle-register') {
    const form = actionEl.closest('form');
    const reg = form.dataset.mode !== 'register';
    form.dataset.mode = reg ? 'register' : 'login';
    form.querySelectorAll('.register-only').forEach(el => el.classList.toggle('hidden', !reg));
    form.querySelector('h2').textContent = reg ? 'Créer un compte' : 'Connexion';
    form.querySelector('button[type="submit"]').textContent = reg ? 'Créer le compte' : 'Se connecter';
    actionEl.textContent = reg ? "J'ai déjà un compte" : 'Créer un compte';
    form.querySelector('input[name="password"]').autocomplete = reg ? 'new-password' : 'current-password';
  } else if (action === 'geolocate') {
    if (!navigator.geolocation) return showToast('Géolocalisation indisponible');
    navigator.geolocation.getCurrentPosition(
      pos => setSearchOrigin(pos.coords.latitude, pos.coords.longitude),
      () => showToast('Position refusée ou indisponible'),
      { timeout: 10000 }
    );
  } else if (action === 'pick-on-map') {
    searchState.pickOnMap = !searchState.pickOnMap;
    actionEl.classList.toggle('bg-emerald-600', searchState.pickOnMap);
    actionEl.classList.toggle('text-white', searchState.pickOnMap);
    if (searchState.pickOnMap) {
      showToast('Cliquez sur la carte pour choisir le lieu de départ');
      closeMobileSidebar();
    }
  }
}

document.getElementById('sidebar-content').addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'search-form') submitSearch(e.target);
  else if (e.target.id === 'login-form') submitLoginForm(e.target);
});

document.getElementById('sidebar-content').addEventListener('input', e => {
  if (e.target.id === 'search-place') onPlaceInput(e.target);
});

document.getElementById('sidebar-content').addEventListener('change', e => {
  if (e.target.name === 'limitDPlus' && e.target.form?.id === 'search-form') {
    e.target.form.maxDPlusDay.disabled = !e.target.checked;
  }
});

document.getElementById('sidebar-header-actions').addEventListener('click', e => {
  const el = e.target.closest('[data-action], [data-nav-tab]');
  if (!el) return;
  if (el.dataset.navTab) selectView(el.dataset.navTab);
  else handleAction(el);
});

// ---- Modale de connexion -------------------------------------------------------
const authModal = document.getElementById('auth-modal');
function openAuthModal() {
  document.getElementById('auth-modal-body').innerHTML = renderLoginForm('modal');
  authModal.classList.remove('hidden');
  authModal.classList.add('flex');
  setTimeout(() => authModal.querySelector('input[name="username"]')?.focus(), 50);
}
function closeAuthModal() {
  authModal.classList.add('hidden');
  authModal.classList.remove('flex');
}
document.getElementById('auth-modal-close').addEventListener('click', closeAuthModal);
authModal.addEventListener('click', e => {
  if (e.target === authModal) return closeAuthModal();
  const actionEl = e.target.closest('[data-action]');
  if (actionEl) handleAction(actionEl);
});
authModal.addEventListener('submit', async e => {
  e.preventDefault();
  await submitLoginForm(e.target);
  if (accountState.user) closeAuthModal();
});

// ---- Réglages horaires (heure de départ, rythme) -------------------------------
const startHourInput = document.getElementById('start-hour-input');
const paceSelect = document.getElementById('pace-select');
startHourInput.value = `${String(Math.floor(settings.startHour)).padStart(2, '0')}:${String(Math.round((settings.startHour % 1) * 60)).padStart(2, '0')}`;
paceSelect.value = settings.pace in PACE_PRESETS ? settings.pace : 'normal';
startHourInput.addEventListener('change', () => {
  const [hh, mm] = startHourInput.value.split(':').map(Number);
  if (Number.isFinite(hh)) {
    saveSettings({ startHour: hh + (Number.isFinite(mm) ? mm / 60 : 0) });
    renderWeatherTimeline();
  }
});
paceSelect.addEventListener('change', () => {
  saveSettings({ pace: paceSelect.value });
  renderWeatherTimeline();
});
const meteogramEl = document.getElementById('weather-timeline-container');
meteogramEl.addEventListener('mousemove', e => onMeteogramHover(e.clientX));
meteogramEl.addEventListener('mouseleave', onMeteogramLeave);
meteogramEl.addEventListener('touchmove', e => {
  if (e.touches?.length) onMeteogramHover(e.touches[0].clientX);
}, { passive: true });
meteogramEl.addEventListener('click', e => {
  const h = meteogramHourAtClientX(e.clientX);
  if (!h?.weather) return;
  setWeatherMapTime(h.dateISO, h.hour);
  if (!map.hasLayer(forecastGridLayer)) {
    forecastGridLayer.addTo(map);
    showToast('Calque « Prévision des précipitations » activé à cette heure');
  }
});
document.getElementById('map-time-prev').addEventListener('click', () => {
  if (!map.hasLayer(forecastGridLayer)) forecastGridLayer.addTo(map);
  stepWeatherMapTime(-1);
});
document.getElementById('map-time-next').addEventListener('click', () => {
  if (!map.hasLayer(forecastGridLayer)) forecastGridLayer.addTo(map);
  stepWeatherMapTime(1);
});
document.getElementById('map-time-play').addEventListener('click', toggleMapPlay);
document.getElementById('radar-play').addEventListener('click', () => {
  if (rainRadarLayer.isPlaying()) rainRadarLayer.stop();
  else rainRadarLayer.play();
});

// Compatibilité globale optionnelle pour inspection / débogage
Object.assign(window, {
  selectView,
  __trackEditor: () => editSession?.editor || null,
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

// Démarrage direct sur la boucle Montagne de Lure ; le compte se charge en parallèle
selectView('lure');
refreshAccount().then(() => {
  const loop = getLoopById(currentView);
  if (loop && currentRoutedData) rerenderDetailActions(loop);
});
