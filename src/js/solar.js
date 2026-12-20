// =========================================================================
// POSITION DU SOLEIL (jour / nuit pour le météogramme) — formules NOAA simplifiées
// =========================================================================

const RAD = Math.PI / 180;

/** Hauteur du soleil (degrés) au-dessus de l'horizon, à l'instant `utcMs`. */
export function sunElevationDeg(lat, lon, utcMs) {
  const d = utcMs / 86400000 + 2440587.5 - 2451545.0; // jours depuis J2000
  const g = (357.529 + 0.98560028 * d) % 360; // anomalie moyenne
  const q = (280.459 + 0.98564736 * d) % 360; // longitude moyenne
  const L = q + 1.915 * Math.sin(g * RAD) + 0.02 * Math.sin(2 * g * RAD); // longitude écliptique
  const e = 23.439 - 0.00000036 * d; // obliquité
  const decl = Math.asin(Math.sin(e * RAD) * Math.sin(L * RAD));
  const ra = Math.atan2(Math.cos(e * RAD) * Math.sin(L * RAD), Math.cos(L * RAD)) / RAD;
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const lst = gmst * 15 + lon; // temps sidéral local (degrés)
  const ha = ((lst - ra + 540) % 360) - 180; // angle horaire
  const sinAlt =
    Math.sin(lat * RAD) * Math.sin(decl) + Math.cos(lat * RAD) * Math.cos(decl) * Math.cos(ha * RAD);
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) / RAD;
}

/** Instant UTC (ms) d'une heure locale décimale `hour` le jour `dateISO`, décalage `utcOffsetSec`. */
export function localToUtcMs(dateISO, hour, utcOffsetSec = 0) {
  const [y, m, d] = dateISO.split('-').map(Number);
  return Date.UTC(y, m - 1, d) + hour * 3600000 - utcOffsetSec * 1000;
}

/** Nuit si le soleil est sous l'horizon (−0,833° : réfraction + rayon du disque). */
export function isNightAt(lat, lon, dateISO, hour, utcOffsetSec = 0) {
  return sunElevationDeg(lat, lon, localToUtcMs(dateISO, hour, utcOffsetSec)) < -0.833;
}
