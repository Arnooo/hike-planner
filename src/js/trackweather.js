// =========================================================================
// MÉTÉO LE LONG DU TRACÉ : échantillons, requête Open-Meteo combinée,
// interpolation au bon endroit, à la bonne heure et à la bonne altitude
// =========================================================================

import { OPEN_METEO_ENDPOINT, OPEN_METEO_DAILY_VARS, OPEN_METEO_HOURLY_VARS } from './weather.js';
import { addDaysISO } from './dates.js';

export const TRACK_HOURLY_VARS = Object.freeze([
  ...OPEN_METEO_HOURLY_VARS,
  'apparent_temperature',
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m'
]);

/** Gradient thermique standard (°C par mètre) pour corriger l'altitude exacte du point. */
export const LAPSE_RATE_C_PER_M = 0.0065;
// Open-Meteo compte chaque position (et pondère > 10 variables / > 2 semaines) : 16 échantillons
// (~3 km d'écart sur 45 km, proche de la maille AROME 1,3–2 km) + 10 variables horaires.
export const MAX_TRACK_SAMPLES = 16;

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
  const chosen = new Set(mustIdx);
  let nextKm = profile[0].km + step;
  for (let i = 0; i < profile.length; i++) {
    if (profile[i].km >= nextKm) {
      chosen.add(i);
      nextKm = profile[i].km + step;
    }
  }
  while (chosen.size > max) {
    step *= 1.3;
    chosen.clear();
    mustIdx.forEach(i => chosen.add(i));
    nextKm = profile[0].km + step;
    for (let i = 0; i < profile.length; i++) {
      if (profile[i].km >= nextKm) {
        chosen.add(i);
        nextKm = profile[i].km + step;
      }
    }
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

/**
 * URL Open-Meteo unique : 1re position = point de référence (cartes journalières),
 * puis les échantillons du tracé (météo horaire à leur altitude réelle).
 */
export function buildCombinedWeatherUrl(ref, samples, forecastDays = 16) {
  const locs = [ref, ...(samples || [])];
  const params = new URLSearchParams();
  params.set('latitude', locs.map(l => String(Number(l.lat.toFixed(4)))).join(','));
  params.set('longitude', locs.map(l => String(Number(l.lon.toFixed(4)))).join(','));
  params.set('elevation', locs.map(l => String(Math.round(l.elevation ?? l.alt ?? 0))).join(','));
  params.set('timezone', 'auto');
  params.set('forecast_days', String(forecastDays));
  params.set('daily', OPEN_METEO_DAILY_VARS.join(','));
  params.set('hourly', TRACK_HOURLY_VARS.join(','));
  params.set('wind_speed_unit', 'kmh');
  return `${OPEN_METEO_ENDPOINT}?${params.toString().replace(/%2C/g, ',')}`;
}

/** Sépare la réponse (tableau multi-positions, ou objet unique) en référence + échantillons. */
export function splitCombinedPayload(payload, sampleCount) {
  if (Array.isArray(payload)) {
    const ref = payload[0];
    const samples = payload.slice(1);
    while (samples.length < sampleCount) samples.push(samples[samples.length - 1] || ref);
    return { ref, samples: samples.slice(0, sampleCount) };
  }
  return { ref: payload, samples: Array.from({ length: sampleCount }, () => payload) };
}

/** Index horaire : { times, idx: Map('YYYY-MM-DDTHH:00' -> i), v: { variable: number[] } }. */
export function indexHourly(payload) {
  const h = payload?.hourly;
  if (!h || !Array.isArray(h.time)) return null;
  const idx = new Map();
  h.time.forEach((t, i) => idx.set(String(t).slice(0, 13), i));
  const v = {};
  for (const name of TRACK_HOURLY_VARS) {
    if (Array.isArray(h[name])) v[name] = h[name];
  }
  return { times: h.time, idx, v };
}

function val(series, name, i) {
  const arr = series?.v?.[name];
  const x = arr?.[i];
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

function hourKey(dateISO, hourInt) {
  const shifted = hourInt >= 24 ? addDaysISO(dateISO, Math.floor(hourInt / 24)) : dateISO;
  const hh = String(((hourInt % 24) + 24) % 24).padStart(2, '0');
  return `${shifted}T${hh}`;
}

function lerp(a, b, t) {
  if (a === null) return b;
  if (b === null) return a;
  return a + (b - a) * t;
}

/** Valeur d'un échantillon à une heure décimale (interpolation linéaire entre deux heures). */
function sampleAt(series, name, dateISO, hour, mode = 'linear') {
  if (!series) return null;
  const h0 = Math.floor(hour);
  const i0 = series.idx.get(hourKey(dateISO, h0));
  if (i0 === undefined) return null;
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

/**
 * Météo exacte au km `km` (altitude `alt`), à l'heure décimale `hour` du jour `dateISO`.
 * Interpolation spatiale entre les 2 échantillons encadrants + correction d'altitude
 * (gradient 0,65 °C / 100 m) ; vent interpolé en composantes vectorielles.
 */
export function weatherAt(samples, seriesList, km, alt, dateISO, hour) {
  if (!samples?.length || !seriesList?.length) return null;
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
  const altCorr = Number.isFinite(alt) ? (sampleAlt - alt) * LAPSE_RATE_C_PER_M : 0;
  const apparent = pick('apparent_temperature');

  // wind: interpolate u/v components (in time, then space) to respect circular directions
  const wa = windVector(sa, dateISO, hour);
  const wb = windVector(sb, dateISO, hour);
  const u = lerp(wa?.u ?? null, wb?.u ?? null, t);
  const v = lerp(wa?.v ?? null, wb?.v ?? null, t);
  const windKmh = u === null || v === null ? null : Math.hypot(u, v);
  const windDirDeg = u === null || v === null ? null : (Math.atan2(u, v) * 180 / Math.PI + 360) % 360;
  const near = t < 0.5 ? sa : sb;

  return {
    tempC: tempBase + altCorr,
    apparentC: apparent === null ? null : apparent + altCorr,
    precipMm: sampleAt(near, 'precipitation', dateISO, hour, 'bucket') ?? 0,
    rainMm: (sampleAt(near, 'rain', dateISO, hour, 'bucket') ?? 0) + (sampleAt(near, 'showers', dateISO, hour, 'bucket') ?? 0),
    snowCm: sampleAt(near, 'snowfall', dateISO, hour, 'bucket') ?? 0,
    cloudPct: pick('cloud_cover'),
    windKmh,
    gustKmh: pick('wind_gusts_10m'),
    windDirDeg
  };
}

/**
 * Tranches horaires de marche (une par heure entamée, chaque jour) avec la météo au
 * point milieu de la tranche, et le résumé des nuits au bivouac.
 */
export function buildHourlyBuckets(profile, timeline, stageDates, samples, seriesList) {
  const buckets = [];
  const nights = [];
  if (!profile?.length || !timeline?.days?.length) return { buckets, nights };
  // Per-day (km, hour) series: starts at the previous bivouac at the day's start hour.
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
  const kmAtHour = (dayInfo, h) => {
    const series = daySeries.get(dayInfo.day);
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
  };
  const altAtKm = km => {
    let k = 0;
    while (k < profile.length - 1 && profile[k + 1].km < km) k++;
    return profile[k].alt;
  };

  for (const d of timeline.days) {
    const dateISO = stageDates?.find(s => s.day === d.day)?.dateISO;
    for (let h = Math.floor(d.startHour); h < d.endHour - 1 / 60; h++) {
      const hs = Math.max(h, d.startHour);
      const he = Math.min(h + 1, d.endHour);
      if (he - hs < 1 / 60) continue;
      const kmStart = kmAtHour(d, hs);
      const kmEnd = kmAtHour(d, he);
      const kmMid = (kmStart + kmEnd) / 2;
      const alt = altAtKm(kmMid);
      const w = dateISO ? weatherAt(samples, seriesList, kmMid, alt, dateISO, (hs + he) / 2) : null;
      buckets.push({ day: d.day, dateISO, hour: h, kmStart, kmEnd, kmMid, alt, weather: w });
    }
  }

  // Nights: bivouac at the end of every day but the last, from arrival to next departure.
  for (let n = 0; n < timeline.days.length - 1; n++) {
    const d = timeline.days[n];
    const next = timeline.days[n + 1];
    const dateISO = stageDates?.find(s => s.day === d.day)?.dateISO;
    if (!dateISO) continue;
    const bivKm = d.endKm;
    const bivAlt = altAtKm(bivKm);
    let minT = null;
    let maxGust = null;
    let precip = 0;
    let snow = 0;
    let any = false;
    for (let h = Math.ceil(d.endHour); h <= 24 + Math.floor(next.startHour); h++) {
      const w = weatherAt(samples, seriesList, bivKm, bivAlt, dateISO, h);
      if (!w) continue;
      any = true;
      minT = minT === null ? w.tempC : Math.min(minT, w.tempC);
      if (w.gustKmh !== null) maxGust = maxGust === null ? w.gustKmh : Math.max(maxGust, w.gustKmh);
      precip += w.rainMm || 0;
      snow += w.snowCm || 0;
    }
    if (any) nights.push({ night: n + 1, km: bivKm, alt: bivAlt, minTempC: minT, maxGustKmh: maxGust, rainMm: precip, snowCm: snow });
  }
  return { buckets, nights };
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

/** Texte compact pour le survol : « 14:20 · 1 650 m · −3,2 °C (ress. −9) · vent NO 35 km/h (raf. 60) · … ». */
export function formatPointWeather(w, { clock = '', alt = null } = {}) {
  if (!w) return '';
  const parts = [];
  if (clock) parts.push(clock);
  if (Number.isFinite(alt)) parts.push(`${Math.round(alt).toLocaleString('fr-FR')} m`);
  let t = `${fr1(w.tempC)} °C`;
  if (Number.isFinite(w.apparentC) && Math.abs(w.apparentC - w.tempC) >= 2) t += ` (ress. ${Math.round(w.apparentC)})`;
  parts.push(t);
  if (Number.isFinite(w.windKmh)) {
    let wind = `vent ${windDirLabel(w.windDirDeg)} ${Math.round(w.windKmh)} km/h`;
    if (Number.isFinite(w.gustKmh) && w.gustKmh > w.windKmh + 8) wind += ` (raf. ${Math.round(w.gustKmh)})`;
    parts.push(wind);
  }
  if (w.rainMm > 0.05) parts.push(`pluie ${fr1(w.rainMm)} mm/h`);
  if (w.snowCm > 0.05) parts.push(`neige ${fr1(w.snowCm)} cm/h`);
  if (!(w.rainMm > 0.05) && !(w.snowCm > 0.05)) parts.push('sec');
  return parts.join(' · ');
}
