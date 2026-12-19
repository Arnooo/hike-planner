// =========================================================================
// CLIENT OPEN-METEO, CACHE PAR COORDONNÉES/ALTITUDE & SYNCHRO PROFIL
// =========================================================================

import { formatDateShortFr, parseISODateUTC } from './dates.js';

export const OPEN_METEO_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
export const OPEN_METEO_DAILY_VARS = Object.freeze([
  'temperature_2m_min',
  'temperature_2m_max',
  'cloud_cover_mean',
  'rain_sum',
  'showers_sum',
  'precipitation_sum',
  'snowfall_sum'
]);
export const OPEN_METEO_HOURLY_VARS = Object.freeze([
  'temperature_2m',
  'cloud_cover',
  'rain',
  'showers',
  'precipitation',
  'snowfall'
]);

function round1(value) {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function toFiniteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toFiniteOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Construit l'URL Open-Meteo /v1/forecast avec les variables journalières et horaires requises.
 */
export function buildOpenMeteoUrl({ lat, lon, elevation, forecastDays = 16 }) {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new RangeError(`Latitude invalide : ${String(lat)}`);
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RangeError(`Longitude invalide : ${String(lon)}`);
  }
  const days = Number.isFinite(forecastDays)
    ? Math.max(1, Math.min(16, Math.trunc(forecastDays)))
    : 16;

  const params = new URLSearchParams({
    latitude: String(Number(lat.toFixed(4))),
    longitude: String(Number(lon.toFixed(4)))
  });

  if (Number.isFinite(elevation)) {
    params.set('elevation', String(normalizeZero(Math.round(elevation))));
  }

  params.set('timezone', 'auto');
  params.set('forecast_days', String(days));
  params.set('daily', OPEN_METEO_DAILY_VARS.join(','));
  params.set('hourly', OPEN_METEO_HOURLY_VARS.join(','));

  return `${OPEN_METEO_ENDPOINT}?${params.toString().replace(/%2C/g, ',')}`;
}

/**
 * Génère une clé de cache session déterministe à partir des coordonnées arrondies (3 décimales)
 * et de l'altitude arrondie à l'entier.
 */
export function getWeatherCacheKey(lat, lon, elevation = 0) {
  const latStr = Number.isFinite(lat) ? normalizeZero(Number(lat.toFixed(3))).toFixed(3) : '0.000';
  const lonStr = Number.isFinite(lon) ? normalizeZero(Number(lon.toFixed(3))).toFixed(3) : '0.000';
  const elevNum = Number.isFinite(elevation) ? normalizeZero(Math.round(elevation)) : 0;
  return `${latStr},${lonStr},${elevNum}`;
}

/**
 * Valide et transforme la réponse JSON Open-Meteo en Map<dateISO, DayForecast>.
 * Regroupe les créneaux horaires par dateISO (préfixe YYYY-MM-DD) pour rester exact lors des passages DST.
 */
export function parseOpenMeteoForecast(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Réponse Open-Meteo invalide : objet attendu');
  }
  if (payload.error === true) {
    throw new Error(String(payload.reason || 'Erreur API Open-Meteo'));
  }

  const daily = payload.daily;
  if (!daily || typeof daily !== 'object' || !Array.isArray(daily.time) || daily.time.length === 0) {
    throw new Error('Réponse Open-Meteo invalide : section daily.time manquante ou vide');
  }

  const count = daily.time.length;
  if (
    !Array.isArray(daily.temperature_2m_min) ||
    !Array.isArray(daily.temperature_2m_max) ||
    daily.temperature_2m_min.length < count ||
    daily.temperature_2m_max.length < count
  ) {
    throw new Error('Réponse Open-Meteo invalide : séries de températures manquantes ou incomplètes');
  }

  const hourlyByDate = new Map();
  if (payload.hourly && typeof payload.hourly === 'object') {
    if (!Array.isArray(payload.hourly.time)) {
      throw new Error('Réponse Open-Meteo invalide : hourly.time doit être un tableau');
    }
    const h = payload.hourly;
    for (let i = 0; i < h.time.length; i++) {
      const timeStr = h.time[i];
      if (typeof timeStr !== 'string' || timeStr.length < 13) continue;
      const dateISO = timeStr.slice(0, 10);
      if (!parseISODateUTC(dateISO)) continue;

      const rain = toFiniteOrZero(h.rain?.[i]);
      const showers = toFiniteOrZero(h.showers?.[i]);
      const precip = toFiniteOrNull(h.precipitation?.[i]);
      const tempVal = toFiniteOrNull(h.temperature_2m?.[i]);

      const entry = {
        time: timeStr,
        hour: Number(timeStr.slice(11, 13)),
        tempC: tempVal === null ? null : round1(tempVal),
        cloudPct: normalizeZero(Math.round(toFiniteOrZero(h.cloud_cover?.[i]))),
        rainMm: round1(rain + showers),
        precipitationMm: round1(precip ?? (rain + showers)),
        snowfallCm: round1(toFiniteOrZero(h.snowfall?.[i]))
      };

      let list = hourlyByDate.get(dateISO);
      if (!list) {
        list = [];
        hourlyByDate.set(dateISO, list);
      }
      list.push(entry);
    }
  }

  const byDate = new Map();
  for (let i = 0; i < count; i++) {
    const dateISO = daily.time[i];
    if (!parseISODateUTC(dateISO)) {
      throw new Error(`Date journalière Open-Meteo invalide à l'index ${i}`);
    }

    const tMin = toFiniteOrNull(daily.temperature_2m_min[i]);
    const tMax = toFiniteOrNull(daily.temperature_2m_max[i]);
    if (tMin === null || tMax === null) {
      throw new Error(`Températures invalides pour la date ${dateISO}`);
    }

    const rainSum = toFiniteOrZero(daily.rain_sum?.[i]);
    const showersSum = toFiniteOrZero(daily.showers_sum?.[i]);
    const precipSum = toFiniteOrNull(daily.precipitation_sum?.[i]);

    byDate.set(dateISO, {
      dateISO,
      tempMinC: round1(tMin),
      tempMaxC: round1(tMax),
      cloudPct: normalizeZero(Math.round(toFiniteOrZero(daily.cloud_cover_mean?.[i]))),
      rainMm: round1(rainSum + showersSum),
      precipitationMm: round1(precipSum ?? (rainSum + showersSum)),
      snowfallCm: round1(toFiniteOrZero(daily.snowfall_sum?.[i])),
      hourly: hourlyByDate.get(dateISO) || []
    });
  }

  return byDate;
}

/**
 * Résout la météo des 3 étapes J1/J2/J3 à partir de la Map Open-Meteo et de classifyForecastWindow().
 */
export function resolveStagesWeather(forecastByDate, stageDates, windowInfo) {
  const dayNums = Array.isArray(stageDates) && stageDates.length > 0
    ? stageDates.map(s => s.day)
    : [1, 2, 3];
  const emptyDays = Object.fromEntries(dayNums.map(d => [d, null]));
  const statusWin = windowInfo?.status ?? 'invalid';
  const minLabel = windowInfo?.minDateISO ? formatDateShortFr(windowInfo.minDateISO) : '';
  const maxLabel = windowInfo?.maxDateISO ? formatDateShortFr(windowInfo.maxDateISO) : '';

  if (statusWin === 'invalid') {
    return {
      status: 'out-of-range',
      days: emptyDays,
      noticeFr: 'Date de départ invalide : veuillez sélectionner une date valide.'
    };
  }

  if (statusWin === 'past') {
    const rangeHint = minLabel && maxLabel ? ` (du ${minLabel} au ${maxLabel})` : '';
    return {
      status: 'out-of-range',
      days: emptyDays,
      noticeFr: `Dates passées : les prévisions Open-Meteo couvrent uniquement les 16 prochains jours${rangeHint}.`
    };
  }

  if (statusWin === 'beyond-horizon') {
    const limitHint = maxLabel ? ` (jusqu'au ${maxLabel})` : '';
    return {
      status: 'out-of-range',
      days: emptyDays,
      noticeFr: `Hors fenêtre météo : l'horizon Open-Meteo est limité à 16 jours${limitHint}.`
    };
  }

  if (!(forecastByDate instanceof Map) || forecastByDate.size === 0) {
    return {
      status: 'error',
      days: emptyDays,
      noticeFr: 'Météo indisponible (service Open-Meteo injoignable). Le tracé, le profil et le GPX restent actifs.'
    };
  }

  const availableSet = new Set(windowInfo?.availableDays || dayNums);
  const days = { ...emptyDays };
  const missingPast = [];
  const missingFuture = [];
  const missingData = [];
  let resolvedCount = 0;

  for (const stage of stageDates || []) {
    const { day, dateISO, labelFr } = stage;
    const inWindow = availableSet.has(day);
    const fc = inWindow ? forecastByDate.get(dateISO) : null;

    if (inWindow && fc) {
      days[day] = {
        day,
        dateISO,
        labelFr,
        tempMinC: fc.tempMinC,
        tempMaxC: fc.tempMaxC,
        cloudPct: fc.cloudPct,
        rainMm: fc.rainMm,
        precipitationMm: fc.precipitationMm,
        snowfallCm: fc.snowfallCm,
        hourly: fc.hourly
      };
      resolvedCount++;
    } else if (!inWindow) {
      if (windowInfo?.minDateISO && dateISO < windowInfo.minDateISO) {
        missingPast.push(`J${day}`);
      } else {
        missingFuture.push(`J${day}`);
      }
    } else {
      missingData.push(`J${day}`);
    }
  }

  if (resolvedCount === dayNums.length) {
    return { status: 'ok', days, noticeFr: null };
  }

  if (resolvedCount === 0) {
    return {
      status: 'error',
      days,
      noticeFr: 'Données météo manquantes pour les dates sélectionnées.'
    };
  }

  const reasons = [];
  if (missingPast.length > 0) {
    reasons.push(`${missingPast.join(', ')} dans le passé`);
  }
  if (missingFuture.length > 0) {
    const until = maxLabel ? ` au-delà du ${maxLabel}` : '';
    reasons.push(`${missingFuture.join(', ')} hors horizon 16 jours${until}`);
  }
  if (missingData.length > 0) {
    reasons.push(`${missingData.join(', ')} non fourni(s) par Open-Meteo`);
  }

  return {
    status: 'partial',
    days,
    noticeFr: `Prévisions partielles : ${reasons.join(' ; ')}.`
  };
}

/**
 * Formate le texte météo concis pour le bandeau de survol du profil altimétrique.
 */
export function formatHoverWeatherText(stageWeather, stageDateLabel, options = {}) {
  const prefix = stageDateLabel ? `${stageDateLabel} • ` : '';
  if (!stageWeather) {
    if (options.status === 'error') {
      return `${prefix}Météo indisponible`;
    }
    if (options.status === 'past') {
      return `${prefix}Date passée (hors prévision)`;
    }
    if (options.status === 'invalid') {
      return `${prefix}Date invalide`;
    }
    return `${prefix}Météo hors fenêtre (16 j)`;
  }

  const tMinVal = toFiniteOrNull(stageWeather.tempMinC);
  const tMaxVal = toFiniteOrNull(stageWeather.tempMaxC);
  const tMin = tMinVal === null ? '--' : normalizeZero(tMinVal).toFixed(1);
  const tMax = tMaxVal === null ? '--' : normalizeZero(tMaxVal).toFixed(1);
  const cloud = Math.round(toFiniteOrZero(stageWeather.cloudPct));
  const rain = Number(toFiniteOrZero(stageWeather.rainMm)).toFixed(1);
  const snow = Number(toFiniteOrZero(stageWeather.snowfallCm)).toFixed(1);

  return `${prefix}${tMin}/${tMax}°C • ${cloud}% • ${rain} mm • ${snow} cm`;
}
