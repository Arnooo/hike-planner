// =========================================================================
// HORAIRES DE MARCHE LE LONG DU TRACÉ (règle DIN 33466)
// =========================================================================
// Temps d'un tronçon : th = distance / 4 km/h ; tv = D+ / 300 m/h + D- / 500 m/h
// t = max(th, tv) + min(th, tv) / 2, multiplié par le facteur de rythme.

export const PACE_PRESETS = Object.freeze({
  slow: { label: 'Tranquille', factor: 1.25 },
  normal: { label: 'Normal', factor: 1.0 },
  fast: { label: 'Rapide', factor: 0.85 }
});

export function segmentHours(distKm, upM, downM, factor = 1) {
  const th = Math.max(0, distKm) / 4;
  const tv = Math.max(0, upM) / 300 + Math.max(0, downM) / 500;
  return (Math.max(th, tv) + Math.min(th, tv) / 2) * factor;
}

/**
 * Calcule l'heure locale (heures décimales depuis minuit du jour de l'étape) de chaque point
 * du profil. Chaque jour démarre à `startHour` depuis le bivouac de la veille.
 * @returns {{ hours: number[], days: Array<{day:number,startKm:number,endKm:number,startHour:number,endHour:number}> }}
 */
export function computeTimeline(profile, { startHour = 8, paceFactor = 1 } = {}) {
  const hours = [];
  const days = [];
  if (!Array.isArray(profile) || profile.length === 0) return { hours, days };

  let clock = startHour;
  let cur = { day: profile[0].day, startKm: profile[0].km, startHour, endKm: profile[0].km, endHour: startHour };
  hours.push(clock);

  for (let i = 1; i < profile.length; i++) {
    const a = profile[i - 1];
    const b = profile[i];
    if (b.day !== cur.day) {
      // new day: the previous point is the bivouac, the clock restarts at startHour
      days.push(cur);
      clock = startHour;
      cur = { day: b.day, startKm: a.km, startHour, endKm: a.km, endHour: startHour };
    }
    const dist = Math.max(0, b.km - a.km);
    const diff = (b.alt ?? 0) - (a.alt ?? 0);
    clock += segmentHours(dist, diff > 0 ? diff : 0, diff < 0 ? -diff : 0, paceFactor);
    hours.push(clock);
    cur.endKm = b.km;
    cur.endHour = clock;
  }
  days.push(cur);
  return { hours, days };
}

/** Heure (décimale) et jour au kilomètre `km` par interpolation linéaire. */
export function timeAtKm(profile, timeline, km) {
  if (!profile?.length || !timeline?.hours?.length) return null;
  const n = profile.length;
  if (km <= profile[0].km) return { day: profile[0].day, hour: timeline.hours[0] };
  if (km >= profile[n - 1].km) return { day: profile[n - 1].day, hour: timeline.hours[n - 1] };
  let lo = 0;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (profile[mid].km < km) lo = mid;
    else hi = mid;
  }
  const a = profile[lo];
  const b = profile[hi];
  if (b.day !== a.day) {
    // segment leaving the bivouac: time counts from the next day's start
    const dayInfo = timeline.days.find(d => d.day === b.day);
    const span = b.km - a.km || 1;
    const t = (km - a.km) / span;
    return { day: b.day, hour: dayInfo.startHour + (timeline.hours[hi] - dayInfo.startHour) * t };
  }
  const span = b.km - a.km || 1;
  const t = (km - a.km) / span;
  return { day: a.day, hour: timeline.hours[lo] + (timeline.hours[hi] - timeline.hours[lo]) * t };
}

/** "14:05" depuis une heure décimale (au-delà de 24 h : jour suivant, "+1j"). */
export function formatClock(hour) {
  if (!Number.isFinite(hour)) return '--:--';
  const total = Math.round(hour * 60);
  const dayShift = Math.floor(total / (24 * 60));
  const mins = ((total % (24 * 60)) + 24 * 60) % (24 * 60);
  const hh = String(Math.floor(mins / 60)).padStart(2, '0');
  const mm = String(mins % 60).padStart(2, '0');
  return `${hh}:${mm}${dayShift > 0 ? ` (+${dayShift}j)` : ''}`;
}

/** "5h40" depuis une durée en heures. */
export function formatDuration(hours) {
  if (!Number.isFinite(hours) || hours < 0) return '--';
  const total = Math.round(hours * 60);
  return `${Math.floor(total / 60)}h${String(total % 60).padStart(2, '0')}`;
}
