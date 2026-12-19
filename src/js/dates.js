// =========================================================================
// UTILITAIRES CALENDAIRES (EUROPE/PARIS, UTC STRICT & HORIZON 16 JOURS)
// =========================================================================

export const PARIS_TIMEZONE = 'Europe/Paris';
export const DEFAULT_FORECAST_HORIZON_DAYS = 16;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const PARIS_ISO_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: PARIS_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const FR_STAGE_LABEL_FORMATTER = new Intl.DateTimeFormat('fr-FR', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC'
});

const FR_SHORT_DATE_FORMATTER = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC'
});

/**
 * Retourne la date locale actuelle à Europe/Paris au format strict 'YYYY-MM-DD'.
 * Utilise formatToParts avec en-CA / Europe/Paris pour éviter tout décalage autour de minuit UTC.
 */
export function getTodayParisISO(now = new Date()) {
  const dateObj = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(dateObj.getTime())) {
    throw new RangeError('Date invalide passée à getTodayParisISO');
  }
  const parts = PARIS_ISO_FORMATTER.formatToParts(dateObj);
  const year = parts.find(p => p.type === 'year')?.value;
  const month = parts.find(p => p.type === 'month')?.value;
  const day = parts.find(p => p.type === 'day')?.value;
  if (!year || !month || !day) {
    return PARIS_ISO_FORMATTER.format(dateObj);
  }
  return `${year}-${month}-${day}`;
}

/**
 * Valide strictement une chaîne 'YYYY-MM-DD' et retourne un objet Date UTC à 00:00:00Z,
 * ou null si le format ou le jour calendaire est invalide (ex. '2026-02-30').
 */
export function parseISODateUTC(iso) {
  if (typeof iso !== 'string') return null;
  const match = ISO_DATE_RE.exec(iso);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

/**
 * Ajoute un nombre entier de jours calendaires en arithmétique UTC pure.
 */
export function addDaysISO(iso, days) {
  const dt = parseISODateUTC(iso);
  if (!dt) {
    throw new RangeError(`Date ISO invalide : ${String(iso)}`);
  }
  if (!Number.isInteger(days)) {
    throw new RangeError(`Le décalage en jours doit être un entier : ${String(days)}`);
  }
  dt.setUTCDate(dt.getUTCDate() + days);
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Formate une date ISO 'YYYY-MM-DD' en libellé court français (ex. 'sam. 19 déc.').
 */
export function formatDateLabelFr(iso) {
  const dt = parseISODateUTC(iso);
  if (!dt) return '';
  return FR_STAGE_LABEL_FORMATTER.format(dt);
}

/**
 * Formate une date ISO 'YYYY-MM-DD' en date courte française sans jour de semaine (ex. '19 déc.').
 */
export function formatDateShortFr(iso) {
  const dt = parseISODateUTC(iso);
  if (!dt) return '';
  return FR_SHORT_DATE_FORMATTER.format(dt);
}

/**
 * Associe la date de départ J1 aux 3 étapes consécutives J1, J2, J3.
 * Retourne [] si startDateISO est invalide.
 */
export function mapStageDates(startDateISO, dayCount = 3) {
  if (!parseISODateUTC(startDateISO)) return [];
  const n = Number.isInteger(dayCount) && dayCount >= 1 ? Math.min(dayCount, 14) : 3;
  return Array.from({ length: n }, (_, i) => i + 1).map(day => {
    const dateISO = addDaysISO(startDateISO, day - 1);
    return {
      day,
      dateISO,
      labelFr: formatDateLabelFr(dateISO)
    };
  });
}

/**
 * Classifie la fenêtre [J1, J2, J3] par rapport à la fenêtre Open-Meteo
 * [todayISO .. addDaysISO(todayISO, horizonDays - 1)] (16 jours inclusifs par défaut).
 */
export function classifyForecastWindow(
  startDateISO,
  todayISO,
  horizonDays = DEFAULT_FORECAST_HORIZON_DAYS,
  dayCount = 3
) {
  const n = Number.isInteger(dayCount) && dayCount >= 1 ? Math.min(dayCount, 14) : 3;
  const allDays = Array.from({ length: n }, (_, i) => i + 1);
  const validToday = Boolean(parseISODateUTC(todayISO));
  const validHorizon = Number.isInteger(horizonDays) && horizonDays >= 1;
  const minDateISO = validToday ? todayISO : '';
  const maxDateISO = validToday && validHorizon ? addDaysISO(todayISO, horizonDays - 1) : '';

  if (!parseISODateUTC(startDateISO) || !validToday || !validHorizon) {
    return {
      status: 'invalid',
      availableDays: [],
      outOfRangeDays: allDays,
      minDateISO,
      maxDateISO
    };
  }

  const stageDates = allDays.map(day => ({
    day,
    dateISO: addDaysISO(startDateISO, day - 1)
  }));

  const availableDays = [];
  const outOfRangeDays = [];
  for (const { day, dateISO } of stageDates) {
    if (dateISO >= minDateISO && dateISO <= maxDateISO) {
      availableDays.push(day);
    } else {
      outOfRangeDays.push(day);
    }
  }

  let status;
  if (availableDays.length === n) {
    status = 'in-range';
  } else if (availableDays.length > 0) {
    status = 'partial';
  } else if (stageDates[n - 1].dateISO < minDateISO) {
    status = 'past';
  } else if (stageDates[0].dateISO > maxDateISO) {
    status = 'beyond-horizon';
  } else {
    status = stageDates[0].dateISO < minDateISO ? 'past' : 'beyond-horizon';
  }

  return {
    status,
    availableDays,
    outOfRangeDays,
    minDateISO,
    maxDateISO
  };
}
