// =========================================================================
// MÉTÉOGRAMME DE LA RANDONNÉE (SVG) — axe du temps continu, nuits comprises
// =========================================================================
// De haut en bas : jours, créneaux de marche (J1, J2…), pictos (code temps WMO), barbules
// de vent, puis le graphe : colonnes jour / nuit, coupe verticale des nuages (image, axe
// d'altitude non linéaire), relief sous le randonneur, isotherme 0 °C, précipitations
// (pluie / averses / neige, 0-5 mm/h), température lissée + ressenti, nuits au bivouac ;
// bande de symboles (✱ neige, × neige roulée, ⚡ orage) et axe horaire.

import { windDirLabel } from './trackweather.js';
import { altFrac, ALT_TICKS_KM } from './clouds.js';

export const MG_LAYOUT = Object.freeze({
  dateRow: 14, walkRow: 10, iconRow: 24, windRow: 22, markRow: 10, axisRow: 13, padLeft: 46, padRight: 40
});
export const PRECIP_MAX_MMH = 5;
const RAIN_COLOR = '#2563eb';
const SHOWER_COLOR = '#14b8a6';
const SNOW_COLOR = '#818cf8';
const TEMP_COLOR = '#dc2626';
const NIGHT_FILL = '#cbd5e1';

const DAY_FMT = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', timeZone: 'UTC' });
const DAY_SHORT_FMT = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', timeZone: 'UTC' });

function esc(s) {
  return String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
}

function f1(x) {
  return Number(x).toFixed(1);
}

/** Couleur des barbules : neutre, rouge au-delà de 50 km/h (rafales comprises). */
export function windColor(kmh) {
  if (!Number.isFinite(kmh)) return '#94a3b8';
  return kmh >= 50 ? '#b91c1c' : '#334155';
}

/**
 * Catégorie de picto depuis le code temps WMO (repli sur la nébulosité si absent) :
 * { sky: clear|mainly|partly|overcast|fog, precip: none|drizzle|rain|freezing|snow|showers|snowshowers|thunder }.
 */
export function skyKind(w) {
  if (!w) return null;
  const code = Number.isFinite(w.code) ? Math.round(w.code) : null;
  if (code === null) {
    const cloud = Number.isFinite(w.cloudPct) ? w.cloudPct : 0;
    const sky = cloud < 20 ? 'clear' : cloud < 50 ? 'mainly' : cloud < 85 ? 'partly' : 'overcast';
    const precip = (w.snowCm || 0) > 0.1 ? 'snow' : (w.rainMm || 0) + (w.showersMm || 0) > 0.2 ? 'rain' : 'none';
    return { sky: precip === 'none' ? sky : 'overcast', precip };
  }
  if (code === 0) return { sky: 'clear', precip: 'none' };
  if (code === 1) return { sky: 'mainly', precip: 'none' };
  if (code === 2) return { sky: 'partly', precip: 'none' };
  if (code === 3) return { sky: 'overcast', precip: 'none' };
  if (code === 45 || code === 48) return { sky: 'fog', precip: 'none' };
  if (code >= 51 && code <= 55) return { sky: 'overcast', precip: 'drizzle' };
  if (code === 56 || code === 57 || code === 66 || code === 67) return { sky: 'overcast', precip: 'freezing' };
  if (code >= 61 && code <= 65) return { sky: 'overcast', precip: 'rain' };
  if (code >= 71 && code <= 77) return { sky: 'overcast', precip: 'snow' };
  if (code >= 80 && code <= 82) return { sky: 'partly', precip: 'showers' };
  if (code === 85 || code === 86) return { sky: 'partly', precip: 'snowshowers' };
  if (code >= 95) return { sky: 'overcast', precip: 'thunder' };
  return { sky: 'partly', precip: 'none' };
}

function cloudShape(x, y, s, fill, stroke) {
  return `<path d="M${f1(x - 7 * s)},${f1(y + 3 * s)} a${f1(3 * s)},${f1(3 * s)} 0 0 1 ${f1(1.5 * s)},${f1(-5.6 * s)} a${f1(4.2 * s)},${f1(4.2 * s)} 0 0 1 ${f1(7.6 * s)},${f1(-1.2 * s)} a${f1(3.2 * s)},${f1(3.2 * s)} 0 0 1 ${f1(3.9 * s)},${f1(6.8 * s)} z" fill="${fill}" stroke="${stroke}" stroke-width="0.8"/>`;
}

function celestial(cx, cy, r, isNight) {
  if (isNight) {
    return `<path d="M${f1(cx + r * 0.3)},${f1(cy - r)} a${f1(r)},${f1(r)} 0 1 0 ${f1(r * 0.7)},${f1(r * 1.7)} a${f1(r * 0.8)},${f1(r * 0.8)} 0 1 1 ${f1(-r * 0.7)},${f1(-r * 1.7)} z" fill="#94a3b8"/>`;
  }
  return `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * 0.62)}" fill="#facc15"/>` +
    [0, 45, 90, 135, 180, 225, 270, 315]
      .map(a => {
        const rad = (a * Math.PI) / 180;
        return `<line x1="${f1(cx + Math.cos(rad) * r * 0.85)}" y1="${f1(cy + Math.sin(rad) * r * 0.85)}" x2="${f1(cx + Math.cos(rad) * r * 1.22)}" y2="${f1(cy + Math.sin(rad) * r * 1.22)}" stroke="#f59e0b" stroke-width="1"/>`;
      })
      .join('');
}

/** Picto SVG centré en (x, y), d'après le code temps. */
export function skyIcon(x, y, w, isNight) {
  const k = skyKind(w);
  if (!k) return '';
  const p = [];
  if (k.sky === 'clear') p.push(celestial(x, y - 1, 6.5, isNight));
  if (k.sky === 'mainly') {
    p.push(celestial(x - 2, y - 2, 6, isNight));
    p.push(cloudShape(x + 4, y + 3, 0.55, '#f1f5f9', '#94a3b8'));
  }
  if (k.sky === 'partly') {
    p.push(celestial(x - 3, y - 4, 5, isNight));
    p.push(cloudShape(x + 2, y + 1, 0.85, '#e2e8f0', '#94a3b8'));
  }
  if (k.sky === 'overcast') p.push(cloudShape(x, y, 1, k.precip === 'thunder' ? '#64748b' : '#94a3b8', '#475569'));
  if (k.sky === 'fog') {
    p.push([-3, 0, 3].map(dy => `<line x1="${f1(x - 7)}" y1="${f1(y + dy)}" x2="${f1(x + 7)}" y2="${f1(y + dy)}" stroke="#94a3b8" stroke-width="1.6" stroke-linecap="round"/>`).join(''));
  }
  const drops = (color, len) =>
    [-3.5, 0, 3.5].map(dx => `<line x1="${f1(x + dx)}" y1="${f1(y + 5)}" x2="${f1(x + dx - 1.2)}" y2="${f1(y + 5 + len)}" stroke="${color}" stroke-width="1.1"/>`).join('');
  if (k.precip === 'drizzle') p.push([-3, 0, 3].map(dx => `<circle cx="${f1(x + dx)}" cy="${f1(y + 7)}" r="0.9" fill="${RAIN_COLOR}"/>`).join(''));
  if (k.precip === 'rain' || k.precip === 'showers') p.push(drops(k.precip === 'showers' ? SHOWER_COLOR : RAIN_COLOR, 3.5));
  if (k.precip === 'freezing') p.push(drops('#0ea5e9', 3.5) + `<text x="${f1(x + 7)}" y="${f1(y + 10)}" font-size="6" fill="#0ea5e9">❄</text>`);
  if (k.precip === 'snow' || k.precip === 'snowshowers') p.push(`<text x="${f1(x)}" y="${f1(y + 10.5)}" text-anchor="middle" font-size="7" fill="#6d28d9">✱ ✱</text>`);
  if (k.precip === 'thunder') p.push(`<path d="M${f1(x + 1)},${f1(y + 3)} l-3,5 h2.5 l-2,5 l5,-6.5 h-2.6 l1.8,-3.5 z" fill="#facc15" stroke="#b45309" stroke-width="0.5"/>`);
  return `<g class="mg-icon" data-sky="${k.sky}" data-precip="${k.precip}">${p.join('')}</g>`;
}

/** Barbule de vent météo (nœuds) en (x, y) : la hampe pointe d'où vient le vent. */
export function windBarb(x, y, dirDeg, kmh, gustKmh = null) {
  if (!Number.isFinite(kmh) || !Number.isFinite(dirDeg)) return '';
  const kt = kmh / 1.852;
  const color = windColor(Number.isFinite(gustKmh) ? Math.max(kmh, gustKmh * 0.75) : kmh);
  const title = `<title>Vent ${windDirLabel(dirDeg)} ${Math.round(kmh)} km/h${Number.isFinite(gustKmh) ? `, rafales ${Math.round(gustKmh)} km/h` : ''}</title>`;
  if (kt < 2.5) {
    return `<g class="mg-barb" data-kt="0"><circle cx="${f1(x)}" cy="${f1(y)}" r="2.6" fill="none" stroke="${color}" stroke-width="1.1"/>${title}</g>`;
  }
  let rest = Math.round(kt / 5) * 5;
  const L = 10;
  const parts = [`<line x1="0" y1="0" x2="0" y2="${-L}" stroke="${color}" stroke-width="1.2"/>`];
  let pos = -L;
  while (rest >= 50) {
    parts.push(`<path d="M0,${pos} L6,${pos + 1.5} L0,${pos + 3.5} Z" fill="${color}"/>`);
    pos += 4;
    rest -= 50;
  }
  while (rest >= 10) {
    parts.push(`<line x1="0" y1="${pos}" x2="6" y2="${pos - 2.5}" stroke="${color}" stroke-width="1.1"/>`);
    pos += 2.6;
    rest -= 10;
  }
  if (rest >= 5) {
    if (pos === -L) pos += 2.6;
    parts.push(`<line x1="0" y1="${pos}" x2="3.2" y2="${pos - 1.3}" stroke="${color}" stroke-width="1.1"/>`);
  }
  return `<g class="mg-barb" data-kt="${Math.round(kt / 5) * 5}" transform="translate(${f1(x)},${f1(y)}) rotate(${Math.round(dirDeg)})">${parts.join('')}${title}</g>`;
}

/** Échelles : température (auto, ≥ 8 °C d'amplitude), précipitations fixes 0-5 mm/h, altitude non linéaire. */
export function meteogramScales(hours, plotTop, plotBottom) {
  const temps = hours.flatMap(h => [h.weather?.tempC, h.weather?.feelsC]).filter(Number.isFinite);
  let tMin = temps.length ? Math.floor(Math.min(...temps) - 1) : -5;
  let tMax = temps.length ? Math.ceil(Math.max(...temps) + 1) : 15;
  if (tMax - tMin < 8) {
    const mid = (tMax + tMin) / 2;
    tMin = Math.floor(mid - 4);
    tMax = Math.ceil(mid + 4);
  }
  const H = plotBottom - plotTop;
  return {
    tMin,
    tMax,
    pMax: PRECIP_MAX_MMH,
    yTemp: t => plotBottom - ((t - tMin) / (tMax - tMin)) * H,
    yPrecip: p => plotBottom - (Math.min(Math.max(p, 0), PRECIP_MAX_MMH) / PRECIP_MAX_MMH) * H,
    yAlt: km => plotBottom - altFrac(km) * H
  };
}

/** Chemin SVG lissé (Catmull-Rom -> Bézier) passant par les points [[x, y], …]. */
export function smoothPath(pts) {
  if (pts.length < 2) return '';
  let d = `M${f1(pts[0][0])},${f1(pts[0][1])}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${f1(c1[0])},${f1(c1[1])} ${f1(c2[0])},${f1(c2[1])} ${f1(p2[0])},${f1(p2[1])}`;
  }
  return d;
}

/**
 * Construit le contenu SVG du météogramme.
 * @param {object} o { hours, nights, days, dayColors, dayNotes, hideDates, nowAbs, cloudImage, width, height }
 *   cloudImage = dataURL PNG de la coupe nuageuse (largeur = heures, hauteur = axe d'altitude).
 * @returns {{ svg, xOfAbs, absOfX, cw, startAbs, plot: {x, y, w, h} }}
 */
export function buildMeteogramSvg({
  hours, nights = [], days = [], dayColors = {}, dayNotes = {}, hideDates = false,
  nowAbs = null, cloudImage = null, width, height
}) {
  const L = MG_LAYOUT;
  if (!hours?.length || !width || !height) return { svg: '', xOfAbs: () => 0, absOfX: () => 0, plot: null };
  const startAbs = hours[0].absHour;
  const n = hours.length;
  const plotW = width - L.padLeft - L.padRight;
  const cw = plotW / n;
  const xOfAbs = abs => L.padLeft + (abs - startAbs) * cw;
  const absOfX = x => startAbs + (x - L.padLeft) / cw;
  const yWalk = L.dateRow;
  const yIcon = yWalk + L.walkRow;
  const yWind = yIcon + L.iconRow;
  const plotTop = yWind + L.windRow;
  const plotBottom = height - L.axisRow - L.markRow;
  const s = meteogramScales(hours, plotTop, plotBottom);
  const xEnd = xOfAbs(startAbs + n);
  const p = [];

  // --- day / night columns -------------------------------------------------------------------------
  p.push(`<rect x="${L.padLeft}" y="${plotTop}" width="${f1(plotW)}" height="${f1(plotBottom - plotTop)}" fill="#ffffff"/>`);
  for (const h of hours) {
    if (!h.isNight) continue;
    p.push(`<rect class="mg-night" x="${f1(xOfAbs(h.absHour))}" y="${yIcon}" width="${f1(cw + 0.3)}" height="${f1(plotBottom - yIcon)}" fill="${NIGHT_FILL}" opacity="0.55"/>`);
  }

  // --- clouds (vertical section image) -------------------------------------------------------------
  if (cloudImage) {
    p.push(`<image class="mg-clouds" href="${cloudImage}" x="${L.padLeft}" y="${plotTop}" width="${f1(plotW)}" height="${f1(plotBottom - plotTop)}" preserveAspectRatio="none"/>`);
  }

  // --- terrain under the hiker + freezing level -----------------------------------------------------
  const terrainTop = hours.map(h => [xOfAbs(h.absHour) + cw / 2, s.yAlt(h.alt / 1000)]);
  p.push(`<path class="mg-terrain" d="M${f1(L.padLeft)},${f1(plotBottom)} L${f1(L.padLeft)},${f1(terrainTop[0][1])} ${terrainTop.map(([x, y]) => `L${f1(x)},${f1(y)}`).join(' ')} L${f1(xEnd)},${f1(terrainTop[terrainTop.length - 1][1])} L${f1(xEnd)},${f1(plotBottom)} Z" fill="#c4a484" opacity="0.65"><title>Relief : altitude du randonneur</title></path>`);
  let iso = [];
  const isoPaths = [];
  for (const h of hours) {
    if (Number.isFinite(h.weather?.freezingM)) iso.push([xOfAbs(h.absHour) + cw / 2, s.yAlt(h.weather.freezingM / 1000)]);
    else if (iso.length) {
      isoPaths.push(iso);
      iso = [];
    }
  }
  if (iso.length) isoPaths.push(iso);
  for (const seg of isoPaths) {
    if (seg.length < 2) continue;
    p.push(`<path class="mg-iso0" d="${smoothPath(seg)}" fill="none" stroke="#0891b2" stroke-width="1.2" stroke-dasharray="4,3"><title>Isotherme 0 °C</title></path>`);
  }
  if (isoPaths.length && isoPaths[isoPaths.length - 1].length >= 2) {
    const lastIso = isoPaths[isoPaths.length - 1].at(-1);
    p.push(`<text x="${f1(xEnd + 2)}" y="${f1(lastIso[1] + 3)}" font-size="8" font-weight="700" fill="#0891b2">0°C</text>`);
  }

  // --- midnight lines -------------------------------------------------------------------------------
  for (const h of hours) {
    if (h.hour === 0 && h.absHour !== startAbs) {
      const x = f1(xOfAbs(h.absHour));
      p.push(`<line class="mg-midnight" x1="${x}" x2="${x}" y1="0" y2="${height - L.axisRow + 3}" stroke="#64748b" stroke-width="0.8"/>`);
    }
  }

  // --- axes: temperature (outer left), precipitation (inner left), altitude (right) -----------
  const tStep = s.tMax - s.tMin > 24 ? 10 : s.tMax - s.tMin > 12 ? 5 : 2;
  for (let t = Math.ceil(s.tMin / tStep) * tStep; t <= s.tMax; t += tStep) {
    const y = s.yTemp(t);
    p.push(`<text x="4" y="${f1(y + 3)}" font-size="9" fill="${TEMP_COLOR}">${t}°</text>`);
    if (t === 0) p.push(`<line x1="${L.padLeft}" x2="${f1(xEnd)}" y1="${f1(y)}" y2="${f1(y)}" stroke="${TEMP_COLOR}" stroke-width="0.6" stroke-dasharray="2,3" opacity="0.5"/>`);
  }
  for (let mm = 0; mm <= PRECIP_MAX_MMH; mm++) {
    p.push(`<text x="${L.padLeft - 3}" y="${f1(s.yPrecip(mm) + 3)}" text-anchor="end" font-size="8" fill="${RAIN_COLOR}">${mm}</text>`);
  }
  for (const km of ALT_TICKS_KM) {
    const y = s.yAlt(km);
    p.push(
      `<line x1="${f1(xEnd)}" x2="${f1(xEnd + 3)}" y1="${f1(y)}" y2="${f1(y)}" stroke="#94a3b8"/>`,
      `<text x="${f1(xEnd + 4)}" y="${f1(y + 3)}" font-size="8" fill="#64748b">${km < 1 ? km : Math.round(km * 10) / 10} km</text>`
    );
  }

  // --- walking windows, day names ---------------------------------------------------------------
  for (const h of hours) {
    if (h.phase !== 'walk') continue;
    p.push(`<rect class="mg-walk" data-day="${h.day}" x="${f1(xOfAbs(h.absHour))}" y="${yWalk + 1}" width="${f1(cw + 0.3)}" height="${L.walkRow - 3}" fill="${dayColors[h.day] || '#0f766e'}" opacity="0.9"/>`);
  }
  for (const d of days) {
    const first = hours.find(h => h.phase === 'walk' && h.day === d.day);
    const lastH = [...hours].reverse().find(h => h.phase === 'walk' && h.day === d.day);
    if (!first) continue;
    const x0 = xOfAbs(first.absHour);
    const x1 = xOfAbs(lastH.absHour + 1);
    p.push(`<text x="${f1((x0 + x1) / 2)}" y="${yWalk + 7}" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">J${d.day}</text>`);
    const hasWeather = hours.some(h => h.phase === 'walk' && h.day === d.day && h.weather);
    if (!hasWeather && dayNotes[d.day]) {
      p.push(`<text class="mg-note" data-day="${d.day}" x="${f1((x0 + x1) / 2)}" y="${f1((plotTop + plotBottom) / 2)}" text-anchor="middle" font-size="10" font-weight="600" fill="#b45309">J${d.day} · ${esc(dayNotes[d.day])}</text>`);
    }
  }
  if (!hideDates) {
    const byDate = new Map();
    for (const h of hours) {
      const e = byDate.get(h.dateISO) || { from: h.absHour, to: h.absHour + 1 };
      e.to = h.absHour + 1;
      byDate.set(h.dateISO, e);
    }
    for (const [dateISO, span] of byDate) {
      const x0 = xOfAbs(span.from);
      const x1 = xOfAbs(span.to);
      const dt = new Date(`${dateISO}T00:00:00Z`);
      const long = `${DAY_FMT.format(dt)} ${dateISO.slice(8, 10)}.${dateISO.slice(5, 7)}`;
      const short = `${DAY_SHORT_FMT.format(dt).replace('.', '')} ${dateISO.slice(8, 10)}`;
      const label = x1 - x0 >= long.length * 5.2 ? long : x1 - x0 >= short.length * 5.2 ? short : '';
      if (label) p.push(`<text class="mg-date" x="${f1((x0 + x1) / 2)}" y="10" text-anchor="middle" font-size="9.5" font-weight="700" fill="#334155">${esc(label)}</text>`);
    }
  }

  // --- icons and wind barbs ------------------------------------------------------------------------
  const iconStep = Math.max(1, Math.ceil(20 / cw));
  const barbStep = Math.max(1, Math.ceil(13 / cw));
  hours.forEach((h, i) => {
    const cx = xOfAbs(h.absHour) + cw / 2;
    if (h.weather && i % iconStep === Math.floor(iconStep / 2) % iconStep) p.push(skyIcon(cx, yIcon + 12, h.weather, h.isNight));
    if (h.weather && i % barbStep === 0) p.push(windBarb(cx, yWind + 11, h.weather.windDirDeg, h.weather.windKmh, h.weather.gustKmh));
  });

  // --- precipitation bars (0-5 mm/h) and symbol strip ------------------------------------------
  const yMark = plotBottom + L.markRow / 2 + 3;
  p.push(`<rect x="${L.padLeft}" y="${f1(plotBottom)}" width="${f1(plotW)}" height="${L.markRow}" fill="#e7dccd"/>`);
  for (const h of hours) {
    const w = h.weather;
    if (!w) continue;
    const bw = Math.max(1, cw * 0.55);
    const x = xOfAbs(h.absHour) + (cw - bw) / 2;
    const rain = Math.max(0, w.rainMm || 0);
    const showers = Math.max(0, w.showersMm || 0);
    const snowWater = Math.max(0, (w.precipMm || 0) - rain - showers);
    let base = 0;
    const bar = (cls, amount, color, label) => {
      if (amount <= 0.02) return;
      const y0 = s.yPrecip(base);
      const y1 = s.yPrecip(base + amount);
      base += amount;
      p.push(`<rect class="${cls}" data-abs="${h.absHour}" x="${f1(x)}" y="${f1(y1)}" width="${f1(bw)}" height="${f1(Math.max(0.8, y0 - y1))}" fill="${color}" opacity="0.9"><title>${label}</title></rect>`);
    };
    bar('mg-rain', rain, RAIN_COLOR, `Pluie ${f1(rain)} mm/h`);
    bar('mg-showers', showers, SHOWER_COLOR, `Averses ${f1(showers)} mm/h`);
    if (snowWater > 0.02 || (w.snowCm || 0) > 0.05) bar('mg-snow', Math.max(snowWater, 0.1), SNOW_COLOR, `Neige ${f1(w.snowCm)} cm/h`);
    if ((w.precipMm || 0) > PRECIP_MAX_MMH) {
      p.push(`<text x="${f1(x + bw / 2)}" y="${f1(plotTop + 7)}" text-anchor="middle" font-size="7" fill="${RAIN_COLOR}">▲${Math.round(w.precipMm)}</text>`);
    }
    const code = Number.isFinite(w.code) ? Math.round(w.code) : null;
    let mark = '';
    if (code !== null && code >= 95) mark = '<tspan fill="#ca8a04">⚡</tspan>';
    else if (code === 77) mark = '<tspan fill="#ea580c">×</tspan>';
    else if ((w.snowCm || 0) > 0.05) mark = '<tspan fill="#4f46e5">✱</tspan>';
    if (mark) p.push(`<text class="mg-mark" data-abs="${h.absHour}" x="${f1(xOfAbs(h.absHour) + cw / 2)}" y="${f1(yMark)}" text-anchor="middle" font-size="7.5">${mark}</text>`);
  }

  // --- temperature (smooth) + feels-like --------------------------------------------------------
  const segments = (key) => {
    const out = [];
    let seg = [];
    for (const h of hours) {
      const v = h.weather?.[key];
      if (Number.isFinite(v)) seg.push([xOfAbs(h.absHour) + cw / 2, s.yTemp(v)]);
      else if (seg.length) {
        out.push(seg);
        seg = [];
      }
    }
    if (seg.length) out.push(seg);
    return out.filter(sg => sg.length >= 2);
  };
  for (const seg of segments('feelsC')) {
    p.push(`<path class="mg-feels" d="${smoothPath(seg)}" fill="none" stroke="${TEMP_COLOR}" stroke-width="0.9" stroke-dasharray="2,2" opacity="0.6"><title>Température ressentie</title></path>`);
  }
  for (const seg of segments('tempC')) {
    p.push(`<path class="mg-temp" d="${smoothPath(seg)}" fill="none" stroke="${TEMP_COLOR}" stroke-width="2.2" stroke-linecap="round"/>`);
  }
  const byDateT = new Map();
  for (const h of hours) {
    if (!Number.isFinite(h.weather?.tempC)) continue;
    const e = byDateT.get(h.dateISO) || { min: h, max: h };
    if (h.weather.tempC < e.min.weather.tempC) e.min = h;
    if (h.weather.tempC > e.max.weather.tempC) e.max = h;
    byDateT.set(h.dateISO, e);
  }
  for (const { min, max } of byDateT.values()) {
    for (const [h, dy] of [[max, -6], [min, 12]]) {
      if (h === min && min === max) continue;
      p.push(`<text class="mg-tlabel" x="${f1(xOfAbs(h.absHour) + cw / 2)}" y="${f1(s.yTemp(h.weather.tempC) + dy)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="${TEMP_COLOR}" stroke="#ffffff" stroke-width="2.5" paint-order="stroke">${Math.round(h.weather.tempC)}</text>`);
    }
  }

  // --- bivouac nights ---------------------------------------------------------------------------------
  for (const nt of nights) {
    if (!Number.isFinite(nt.minTempC)) continue;
    const x = (xOfAbs(nt.fromAbs) + xOfAbs(nt.toAbs)) / 2;
    p.push(`<g class="mg-bivouac" data-night="${nt.night}"><rect x="${f1(x - 26)}" y="${plotTop + 2}" width="52" height="13" rx="3" fill="#1e293b" opacity="0.85"/><text x="${f1(x)}" y="${plotTop + 11.5}" text-anchor="middle" font-size="8.5" font-weight="700" fill="#f8fafc">Biv.${nt.night} ${Math.round(nt.minTempC)}°</text><title>Nuit ${nt.night} au bivouac (${Math.round(nt.alt)} m) : min ${f1(nt.minTempC)} °C, rafales ${Math.round(nt.maxGustKmh)} km/h, pluie ${f1(nt.rainMm)} mm, neige ${f1(nt.snowCm)} cm</title></g>`);
  }

  // --- time axis (hours, weekday at midnight) and "now" ---------------------------------------
  const tickStep = [1, 2, 3, 6, 12].find(k => k * cw >= 22) || 24;
  for (const h of hours) {
    if (h.hour % tickStep !== 0) continue;
    const x = xOfAbs(h.absHour);
    const label = h.hour === 0 && !hideDates
      ? DAY_SHORT_FMT.format(new Date(`${h.dateISO}T00:00:00Z`))
      : String(h.hour).padStart(2, '0');
    p.push(`<text class="mg-hour" x="${f1(x)}" y="${height - 2}" text-anchor="middle" font-size="9" fill="#64748b">${esc(label)}</text>`);
  }
  if (Number.isFinite(nowAbs) && nowAbs >= startAbs && nowAbs <= startAbs + n) {
    const x = f1(xOfAbs(nowAbs));
    p.push(`<line class="mg-now" x1="${x}" x2="${x}" y1="${yWalk}" y2="${f1(plotBottom + L.markRow)}" stroke="#e11d48" stroke-width="1.2" stroke-dasharray="3,2"><title>Maintenant</title></line>`);
  }

  p.push(`<rect id="mg-hover-col" x="0" y="${plotTop}" width="${f1(cw)}" height="${f1(plotBottom - plotTop)}" fill="#0f172a" opacity="0"/>`);
  p.push(`<line id="mg-hover-line" x1="0" x2="0" y1="${yWalk}" y2="${plotBottom}" stroke="#0f172a" stroke-width="1.2" opacity="0"/>`);
  return {
    svg: p.join(''),
    xOfAbs,
    absOfX,
    cw,
    startAbs,
    plot: { x: L.padLeft, y: plotTop, w: plotW, h: plotBottom - plotTop }
  };
}
