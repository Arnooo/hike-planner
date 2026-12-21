// =========================================================================
// MÉTÉO LE LONG DU TRACÉ : échantillons, requête Open-Meteo, interpolation au bon
// endroit / à la bonne heure / à la bonne altitude, et série horaire du séjour
// (marche + bivouacs) pour le météogramme.
// =========================================================================

import { OPEN_METEO_ENDPOINT } from './weather.js';
import { addDaysISO } from './dates.js';
import { isNightAt } from './solar.js';

// 10 variables horaires (au-delà, Open-Meteo pondère chaque appel).
export const TRACK_HOURLY_VARS = Object.freeze([
  'temperature_2m',
  'precipitation',
  'showers',
  'snowfall',
  'cloud_cover',
  'weather_code',
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m',
  'freezing_level_height'
]);

/**
 * Niveaux de pression pour la coupe verticale des nuages, avec l'altitude de l'atmosphère
 * standard (OACI) : évite de demander 14 hauteurs géopotentielles en plus.
 */
export const CLOUD_LEVELS = Object.freeze([
  { hPa: 1000, km: 0.11 }, { hPa: 975, km: 0.32 }, { hPa: 950, km: 0.54 }, { hPa: 925, km: 0.76 },
  { hPa: 900, km: 0.99 }, { hPa: 850, km: 1.46 }, { hPa: 800, km: 1.95 }, { hPa: 700, km: 3.01 },
  { hPa: 600, km: 4.21 }, { hPa: 500, km: 5.57 }, { hPa: 400, km: 7.18 }, { hPa: 300, km: 9.16 },
  { hPa: 250, km: 10.36 }, { hPa: 200, km: 11.78 }
]);
export const CLOUD_LEVEL_VARS = Object.freeze(CLOUD_LEVELS.map(l => `cloud_cover_${l.hPa}hPa`));
export const MAX_CLOUD_POSITIONS = 6;

/** Gradient thermique standard (°C par mètre) pour corriger l'altitude exacte du point. */
export const LAPSE_RATE_C_PER_M = 0.0065;
// Open-Meteo compte chaque position (et pondère > 10 variables / > 2 semaines) : 16 échantillons
// (~3 km d'écart sur 45 km, proche de la maille AROME 1,3–2 km).
export const MAX_TRACK_SAMPLES = 16;
/** Open-Meteo : 7 cm de neige ≈ 10 mm d'eau. */
export const SNOW_CM_PER_MM = 0.7;

function round4(v) {
  return Number(v.toFixed(4));
}

/**
 * Échantillons le long du profil : départ, fin de chaque jour (bivouacs), arrivée et un point
 * tous les `stepKm` (espacement élargi si nécessaire pour rester sous `max`).
 */
export function pickTrackSamples(profile, { stepKm = 2, max = MAX_TRACK_SAMPLES } = {}) {
  if (!Array.isArray(profile) || profile.length === 0) return [];
  const totalKm = profile[profile.length - 1].km - profile[0].km;
  let step = Math.max(stepKm, totalKm / Math.max(1, max - 8));
  const mustIdx = new Set([0, profile.length - 1]);
  for (let i = 1; i < profile.length; i++) {
    if (profile[i].day !== profile[i - 1].day) mustIdx.add(i - 1);
  }
  const pick = () => {
    const chosen = new Set(mustIdx);
    let nextKm = profile[0].km + step;
    for (let i = 0; i < profile.length; i++) {
      if (profile[i].km >= nextKm) {
        chosen.add(i);
        nextKm = profile[i].km + step;
      }
    }
    return chosen;
  };
  let chosen = pick();
  while (chosen.size > max) {
    step *= 1.3;
    chosen = pick();
  }
  return [...chosen]
    .sort((a, b) => a - b)
    .map(i => ({
      km: profile[i].km,
      lat: round4(profile[i].lat),
      lon: round4(profile[i].lon),
      alt: Math.round(profile[i].alt),
      day: profile[i].day
    }));
}

/** Une requête Open-Meteo pour tous les échantillons (chacun à son altitude réelle). */
export function buildTrackWeatherUrl(samples, forecastDays = 16) {
  const params = new URLSearchParams();
  params.set('latitude', samples.map(l => String(Number(l.lat.toFixed(4)))).join(','));
  params.set('longitude', samples.map(l => String(Number(l.lon.toFixed(4)))).join(','));
  params.set('elevation', samples.map(l => String(Math.round(l.alt ?? 0))).join(','));
  params.set('timezone', 'auto');
  params.set('forecast_days', String(forecastDays));
  params.set('hourly', TRACK_HOURLY_VARS.join(','));
  params.set('wind_speed_unit', 'kmh');
  return `${OPEN_METEO_ENDPOINT}?${params.toString().replace(/%2C/g, ',')}`;
}

/** Réponse multi-positions (tableau) ou objet unique -> un payload par échantillon. */
export function splitTrackPayload(payload, sampleCount) {
  const list = Array.isArray(payload) ? payload.slice(0, sampleCount) : [payload];
  while (list.length < sampleCount) list.push(list[list.length - 1]);
  return list;
}

/** Index horaire : { times, idx: Map('YYYY-MM-DDTHH' -> i), v: { variable: number[] }, utcOffsetSec }. */
export function indexHourly(payload) {
  const h = payload?.hourly;
  if (!h || !Array.isArray(h.time)) return null;
  const idx = new Map();
  h.time.forEach((t, i) => idx.set(String(t).slice(0, 13), i));
  const v = {};
  for (const name of TRACK_HOURLY_VARS) {
    if (Array.isArray(h[name])) v[name] = h[name];
  }
  return { times: h.time, idx, v, utcOffsetSec: Number(payload.utc_offset_seconds) || 0 };
}

/**
 * Prévisions disponibles par date (pour les notices de fenêtre 16 jours) à partir des séries
 * horaires : Map<dateISO, { tempMinC, tempMaxC, precipitationMm, snowfallCm }>.
 */
export function buildDayForecastMap(seriesList) {
  const map = new Map();
  const s = seriesList.find(Boolean);
  if (!s) return map;
  s.times.forEach((t, i) => {
    const temp = s.v.temperature_2m?.[i];
    if (typeof temp !== 'number' || !Number.isFinite(temp)) return;
    const date = String(t).slice(0, 10);
    const e = map.get(date) || { dateISO: date, tempMinC: temp, tempMaxC: temp, precipitationMm: 0, snowfallCm: 0, hourly: [] };
    e.tempMinC = Math.min(e.tempMinC, temp);
    e.tempMaxC = Math.max(e.tempMaxC, temp);
    e.precipitationMm += s.v.precipitation?.[i] || 0;
    e.snowfallCm += s.v.snowfall?.[i] || 0;
    map.set(date, e);
  });
  for (const e of map.values()) {
    e.rainMm = Math.max(0, e.precipitationMm - e.snowfallCm / SNOW_CM_PER_MM);
    e.cloudPct = 0;
  }
  return map;
}

function val(series, name, i) {
  const arr = series?.v?.[name];
  const x = arr?.[i];
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

function hourKey(dateISO, hourInt) {
  const dayShift = Math.floor(hourInt / 24);
  const shifted = dayShift !== 0 ? addDaysISO(dateISO, dayShift) : dateISO;
  const hh = String(((hourInt % 24) + 24) % 24).padStart(2, '0');
  return `${shifted}T${hh}`;
}

function lerp(a, b, t) {
  if (a === null) return b;
  if (b === null) return a;
  return a + (b - a) * t;
}

/** Valeur à une heure décimale : 'linear' entre deux heures, 'bucket' = cumul de l'heure entamée. */
function sampleAt(series, name, dateISO, hour, mode = 'linear') {
  if (!series) return null;
  const h0 = Math.floor(hour);
  const i0 = series.idx.get(hourKey(dateISO, h0));
  if (i0 === undefined) return null;
  // Open-Meteo horodate les cumuls à la fin de l'heure (valeur de 15:00 = 14:00 → 15:00).
  if (mode === 'bucket') return val(series, name, i0 + 1) ?? val(series, name, i0);
  const i1 = series.idx.get(hourKey(dateISO, h0 + 1));
  const a = val(series, name, i0);
  const b = i1 === undefined ? a : val(series, name, i1);
  return lerp(a, b, hour - h0);
}

function windAtIndex(series, i) {
  const sp = val(series, 'wind_speed_10m', i);
  const dir = val(series, 'wind_direction_10m', i);
  if (sp === null || dir === null) return null;
  const rad = (dir * Math.PI) / 180;
  return { u: sp * Math.sin(rad), v: sp * Math.cos(rad) };
}

function windVector(series, dateISO, hour) {
  if (!series) return null;
  const h0 = Math.floor(hour);
  const i0 = series.idx.get(hourKey(dateISO, h0));
  if (i0 === undefined) return null;
  const i1 = series.idx.get(hourKey(dateISO, h0 + 1));
  const a = windAtIndex(series, i0);
  const b = i1 === undefined ? a : windAtIndex(series, i1);
  if (!a || !b) return a || b;
  const f = hour - h0;
  return { u: a.u + (b.u - a.u) * f, v: a.v + (b.v - a.v) * f };
}

/** Température ressentie (indice de refroidissement éolien, Environnement Canada). */
export function windChillC(tempC, windKmh) {
  if (!Number.isFinite(tempC) || !Number.isFinite(windKmh) || tempC > 10 || windKmh <= 4.8) return tempC;
  const v = windKmh ** 0.16;
  return 13.12 + 0.6215 * tempC - 11.37 * v + 0.3965 * tempC * v;
}

/**
 * Météo exacte au km `km` (altitude `alt`), à l'heure décimale `hour` du jour `dateISO`.
 * Interpolation spatiale entre les 2 échantillons encadrants + correction d'altitude
 * (gradient 0,65 °C / 100 m) ; vent interpolé en composantes vectorielles.
 */
export function weatherAt(samples, seriesList, km, alt, dateISO, hour) {
  if (!samples?.length || !seriesList?.length || !dateISO) return null;
  let i = 0;
  while (i < samples.length - 1 && samples[i + 1].km < km) i++;
  const j = Math.min(i + 1, samples.length - 1);
  const a = samples[i];
  const b = samples[j];
  const t = b.km > a.km ? Math.max(0, Math.min(1, (km - a.km) / (b.km - a.km))) : 0;
  const sa = seriesList[i];
  const sb = seriesList[j];
  const pick = (name, mode) => lerp(sampleAt(sa, name, dateISO, hour, mode), sampleAt(sb, name, dateISO, hour, mode), t);

  const tempBase = pick('temperature_2m');
  if (tempBase === null) return null;
  const sampleAlt = a.alt + (b.alt - a.alt) * t;
  const tempC = tempBase + (Number.isFinite(alt) ? (sampleAlt - alt) * LAPSE_RATE_C_PER_M : 0);

  const wa = windVector(sa, dateISO, hour);
  const wb = windVector(sb, dateISO, hour);
  const u = lerp(wa?.u ?? null, wb?.u ?? null, t);
  const v = lerp(wa?.v ?? null, wb?.v ?? null, t);
  const windKmh = u === null || v === null ? null : Math.hypot(u, v);
  const windDirDeg = u === null || v === null ? null : ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
  const near = t < 0.5 ? sa : sb;
  const precipMm = sampleAt(near, 'precipitation', dateISO, hour, 'bucket') ?? 0;
  const snowCm = sampleAt(near, 'snowfall', dateISO, hour, 'bucket') ?? 0;
  const showersMm = Math.min(precipMm, sampleAt(near, 'showers', dateISO, hour, 'bucket') ?? 0);
  const freezing = pick('freezing_level_height');

  return {
    tempC,
    feelsC: windKmh === null ? tempC : windChillC(tempC, windKmh),
    precipMm,
    snowCm,
    showersMm,
    // continuous rain = total - showers - water of the snow
    rainMm: Math.max(0, precipMm - showersMm - snowCm / SNOW_CM_PER_MM),
    cloudPct: pick('cloud_cover'),
    code: sampleAt(near, 'weather_code', dateISO, hour, 'bucket'),
    freezingM: freezing,
    windKmh,
    gustKmh: pick('wind_gusts_10m'),
    windDirDeg
  };
}

/** Série (km, heure) d'une journée : départ du bivouac de la veille à l'heure de départ. */
function buildDaySeries(profile, timeline) {
  const daySeries = new Map();
  for (const d of timeline.days) {
    const series = [{ km: d.startKm, hour: d.startHour }];
    for (let k = 0; k < profile.length; k++) {
      if (profile[k].day === d.day && profile[k].km > d.startKm) {
        series.push({ km: profile[k].km, hour: timeline.hours[k] });
      }
    }
    daySeries.set(d.day, series);
  }
  return daySeries;
}

function kmAtHourOfDay(series, dayInfo, h) {
  if (!series || series.length === 0) return dayInfo.startKm;
  if (h <= series[0].hour) return series[0].km;
  for (let k = 1; k < series.length; k++) {
    if (series[k].hour >= h) {
      const h0 = series[k - 1].hour;
      const h1 = series[k].hour;
      const f = h1 > h0 ? (h - h0) / (h1 - h0) : 0;
      return series[k - 1].km + (series[k].km - series[k - 1].km) * f;
    }
  }
  return series[series.length - 1].km;
}

function pointAtKm(profile, km) {
  let k = 0;
  while (k < profile.length - 1 && profile[k + 1].km < km) k++;
  const a = profile[k];
  const b = profile[Math.min(k + 1, profile.length - 1)];
  const span = b.km - a.km;
  const f = span > 0 ? Math.max(0, Math.min(1, (km - a.km) / span)) : 0;
  return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, alt: a.alt + (b.alt - a.alt) * f };
}

/**
 * Série horaire continue du séjour pour le météogramme : de `padHours` avant le départ du J1
 * à `padHours` après l'arrivée du dernier jour, nuits comprises. À chaque heure, le randonneur
 * est en marche (position interpolée), au bivouac, ou au départ / à l'arrivée.
 * `absHour` = heures depuis minuit du J1.
 */
export function buildTripHours(profile, timeline, stageDates, samples, seriesList, { padHours = 2 } = {}) {
  const hours = [];
  const nights = [];
  if (!profile?.length || !timeline?.days?.length || !stageDates?.length) return { hours, nights };
  const days = timeline.days;
  const daySeries = buildDaySeries(profile, timeline);
  const offsetOf = day => (day - 1) * 24;
  const startAbs = Math.max(0, Math.floor(days[0].startHour) - padHours);
  const last = days[days.length - 1];
  const endAbs = offsetOf(last.day) + Math.ceil(last.endHour) + padHours;
  const firstDate = stageDates[0].dateISO;
  const utcOffsetSec = seriesList?.find(Boolean)?.utcOffsetSec ?? 3600;

  for (let abs = startAbs; abs < endAbs; abs++) {
    const mid = abs + 0.5;
    let phase;
    let km;
    let day = null;
    let bivouac = null;
    // where is the hiker at mid-hour?
    // an hour is a walking hour as soon as it overlaps the day's walk by >= 1 minute
    const overlap = d => Math.min(abs + 1, offsetOf(d.day) + d.endHour) - Math.max(abs, offsetOf(d.day) + d.startHour);
    const walking = days.find(d => overlap(d) >= 1 / 60);
    if (walking) {
      phase = 'walk';
      day = walking.day;
      const from = Math.max(abs, offsetOf(walking.day) + walking.startHour);
      const to = Math.min(abs + 1, offsetOf(walking.day) + walking.endHour);
      km = kmAtHourOfDay(daySeries.get(walking.day), walking, (from + to) / 2 - offsetOf(walking.day));
    } else if (mid < offsetOf(days[0].day) + days[0].startHour) {
      phase = 'before';
      km = days[0].startKm;
    } else if (mid > offsetOf(last.day) + last.endHour) {
      phase = 'after';
      km = last.endKm;
    } else {
      phase = 'bivouac';
      const prev = [...days].reverse().find(d => mid > offsetOf(d.day) + d.endHour);
      bivouac = prev ? prev.day : 1;
      km = prev ? prev.endKm : days[0].startKm;
    }
    const p = pointAtKm(profile, km);
    const dateISO = addDaysISO(firstDate, Math.floor(abs / 24));
    const hourOfDay = ((abs % 24) + 24) % 24;
    const weather = seriesList?.length
      ? weatherAt(samples, seriesList, km, p.alt, dateISO, hourOfDay + 0.5)
      : null;
    hours.push({
      absHour: abs,
      dateISO,
      hour: hourOfDay,
      phase,
      day,
      bivouac,
      km,
      lat: p.lat,
      lon: p.lon,
      alt: p.alt,
      isNight: isNightAt(p.lat, p.lon, dateISO, hourOfDay + 0.5, utcOffsetSec),
      weather
    });
  }

  for (let n = 1; n < days.length; n++) {
    const night = hours.filter(h => h.phase === 'bivouac' && h.bivouac === n && h.weather);
    if (!night.length) continue;
    nights.push({
      night: n,
      km: night[0].km,
      alt: night[0].alt,
      fromAbs: night[0].absHour,
      toAbs: night[night.length - 1].absHour + 1,
      minTempC: Math.min(...night.map(h => h.weather.tempC)),
      maxGustKmh: Math.max(...night.map(h => h.weather.gustKmh ?? 0)),
      rainMm: night.reduce((s, h) => s + h.weather.rainMm + h.weather.showersMm, 0),
      snowCm: night.reduce((s, h) => s + h.weather.snowCm, 0)
    });
  }
  return { hours, nights };
}

// -----------------------------------------------------------------------------------------
// Coupe verticale des nuages : quelques positions (départ, bivouacs, arrivée), dates du séjour
// -----------------------------------------------------------------------------------------

/** Positions du profil nuageux : départ, fins d'étape (bivouacs) et arrivée (≤ MAX_CLOUD_POSITIONS). */
export function pickCloudPositions(samples, max = MAX_CLOUD_POSITIONS) {
  if (!samples?.length) return [];
  const keep = [samples[0]];
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].day !== samples[i - 1].day) keep.push(samples[i - 1]);
  }
  keep.push(samples[samples.length - 1]);
  const uniq = keep.filter((s, i) => i === 0 || s.km !== keep[i - 1].km);
  if (uniq.length <= max) return uniq;
  const step = (uniq.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => uniq[Math.round(i * step)]);
}

/** Requête des niveaux de pression, limitée aux dates du séjour (coût Open-Meteo réduit). */
export function buildCloudProfileUrl(positions, startDateISO, endDateISO) {
  const p = new URLSearchParams();
  p.set('latitude', positions.map(x => String(Number(x.lat.toFixed(4)))).join(','));
  p.set('longitude', positions.map(x => String(Number(x.lon.toFixed(4)))).join(','));
  p.set('hourly', CLOUD_LEVEL_VARS.join(','));
  p.set('timezone', 'auto');
  p.set('start_date', startDateISO);
  p.set('end_date', endDateISO);
  return `${OPEN_METEO_ENDPOINT}?${p.toString().replace(/%2C/g, ',')}`;
}

/** Index d'un profil nuageux : { idx: Map('YYYY-MM-DDTHH' -> i), levels: number[][] (niveau -> série) }. */
export function indexCloudProfile(payload) {
  const h = payload?.hourly;
  if (!h || !Array.isArray(h.time)) return null;
  const levels = CLOUD_LEVEL_VARS.map(v => (Array.isArray(h[v]) ? h[v] : null));
  if (levels.every(l => l === null)) return null;
  const idx = new Map();
  h.time.forEach((t, i) => idx.set(String(t).slice(0, 13), i));
  return { idx, levels };
}

/**
 * Nébulosité (%) de chaque niveau au km `km` et à l'heure `hour` du jour `dateISO` :
 * interpolée entre les deux positions encadrantes et entre deux heures. null = pas de données.
 */
export function cloudColumnAt(positions, profiles, km, dateISO, hour) {
  if (!positions?.length || !profiles?.length) return null;
  let i = 0;
  while (i < positions.length - 1 && positions[i + 1].km < km) i++;
  const j = Math.min(i + 1, positions.length - 1);
  const a = positions[i];
  const b = positions[j];
  const t = b.km > a.km ? Math.max(0, Math.min(1, (km - a.km) / (b.km - a.km))) : 0;
  const at = (prof, lvl) => {
    if (!prof?.levels[lvl]) return null;
    const h0 = Math.floor(hour);
    const i0 = prof.idx.get(hourKey(dateISO, h0));
    if (i0 === undefined) return null;
    const i1 = prof.idx.get(hourKey(dateISO, h0 + 1));
    const v0 = prof.levels[lvl][i0];
    const v1 = i1 === undefined ? v0 : prof.levels[lvl][i1];
    if (!Number.isFinite(v0)) return null;
    return Number.isFinite(v1) ? v0 + (v1 - v0) * (hour - h0) : v0;
  };
  const col = CLOUD_LEVELS.map((_, lvl) => lerp(at(profiles[i], lvl), at(profiles[j], lvl), t));
  return col.some(v => v !== null) ? col.map(v => v ?? 0) : null;
}

const WMO_LABELS = [
  [0, 'ciel clair'], [1, 'peu nuageux'], [2, 'partiellement nuageux'], [3, 'couvert'],
  [45, 'brouillard'], [48, 'brouillard givrant'], [51, 'bruine faible'], [53, 'bruine'],
  [55, 'bruine forte'], [56, 'bruine verglaçante'], [57, 'bruine verglaçante'], [61, 'pluie faible'],
  [63, 'pluie'], [65, 'pluie forte'], [66, 'pluie verglaçante'], [67, 'pluie verglaçante'],
  [71, 'neige faible'], [73, 'neige'], [75, 'neige forte'], [77, 'neige roulée'],
  [80, 'averses faibles'], [81, 'averses'], [82, 'averses violentes'], [85, 'averses de neige'],
  [86, 'fortes averses de neige'], [95, 'orage'], [96, 'orage avec grêle'], [99, 'orage avec grêle']
];

/** Libellé français d'un code temps WMO (Open-Meteo `weather_code`). */
export function weatherCodeLabel(code) {
  if (!Number.isFinite(code)) return '';
  const hit = WMO_LABELS.find(([c]) => c === Math.round(code));
  return hit ? hit[1] : '';
}

/** Heure absolue (heures depuis minuit du J1) d'un instant (jour d'étape, heure du jour). */
export function absHourOf(day, hour) {
  return (day - 1) * 24 + hour;
}

const DIRS_FR = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];

/** Direction d'où vient le vent (convention météo) en lettres françaises. */
export function windDirLabel(deg) {
  if (!Number.isFinite(deg)) return '';
  return DIRS_FR[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

function fr1(x) {
  return Number(x).toFixed(1).replace('.', ',');
}

/** Texte compact : « 14:20 · 1 650 m · -3,2 °C (ress. -9) · nuages 80 % · vent NO 35 km/h (raf. 60) · neige 0,5 cm/h ». */
export function formatPointWeather(w, { clock = '', alt = null } = {}) {
  if (!w) return '';
  const parts = [];
  if (clock) parts.push(clock);
  if (Number.isFinite(alt)) parts.push(`${Math.round(alt).toLocaleString('fr-FR')} m`);
  let t = `${fr1(w.tempC)} °C`;
  if (Number.isFinite(w.feelsC) && w.tempC - w.feelsC >= 2) t += ` (ress. ${Math.round(w.feelsC)})`;
  parts.push(t);
  const label = weatherCodeLabel(w.code);
  if (label) parts.push(label);
  if (Number.isFinite(w.cloudPct)) parts.push(`nuages ${Math.round(w.cloudPct)} %`);
  if (Number.isFinite(w.windKmh)) {
    let wind = `vent ${windDirLabel(w.windDirDeg)} ${Math.round(w.windKmh)} km/h`;
    if (Number.isFinite(w.gustKmh) && w.gustKmh > w.windKmh + 8) wind += ` (raf. ${Math.round(w.gustKmh)})`;
    parts.push(wind);
  }
  if (w.rainMm > 0.05) parts.push(`pluie ${fr1(w.rainMm)} mm/h`);
  if (w.showersMm > 0.05) parts.push(`averses ${fr1(w.showersMm)} mm/h`);
  if (w.snowCm > 0.05) parts.push(`neige ${fr1(w.snowCm)} cm/h`);
  if (!(w.rainMm > 0.05) && !(w.snowCm > 0.05) && !(w.showersMm > 0.05)) parts.push('sec');
  if (Number.isFinite(w.freezingM)) parts.push(`iso 0° ${Math.round(w.freezingM / 10) * 10} m`);
  return parts.join(' · ');
}
