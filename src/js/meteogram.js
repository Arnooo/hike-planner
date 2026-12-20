// =========================================================================
// MÉTÉOGRAMME DE LA RANDONNÉE (SVG) — axe du temps continu, nuits comprises
// =========================================================================
// De haut en bas : dates, créneaux de marche (J1, J2…), pictos ciel, barbules de vent,
// puis le graphe : nuits ombrées, nébulosité basse / moyenne / haute (axe altitude) avec
// l'altitude du randonneur, précipitations (pluie / neige, mm/h), température (°C) et
// minimum nocturne au bivouac. Valeurs = position du randonneur à chaque heure.

import { windDirLabel } from './trackweather.js';

export const MG_LAYOUT = Object.freeze({ dateRow: 13, walkRow: 10, iconRow: 22, windRow: 22, axisRow: 13, padLeft: 40, padRight: 40 });
export const CLOUD_BANDS = Object.freeze([
  { key: 'cloudLow', fromKm: 0, toKm: 2, label: 'bas' },
  { key: 'cloudMid', fromKm: 2, toKm: 6, label: 'moyen' },
  { key: 'cloudHigh', fromKm: 6, toKm: 12, label: 'haut' }
]);
const MAX_ALT_KM = 12;
const RAIN_COLOR = '#2563eb';
const SNOW_COLOR = '#a78bfa';
const TEMP_COLOR = '#dc2626';

const DATE_FMT = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'UTC' });

function esc(s) {
  return String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
}

function f1(x) {
  return Number(x).toFixed(1);
}

/** Couleur du vent selon sa force (km/h). */
export function windColor(kmh) {
  if (!Number.isFinite(kmh)) return '#94a3b8';
  if (kmh < 20) return '#16a34a';
  if (kmh < 40) return '#ca8a04';
  if (kmh < 60) return '#ea580c';
  return '#b91c1c';
}

/** Catégorie de picto : clear | partly | cloudy | overcast, + rain / snow. */
export function skyKind(w) {
  if (!w) return null;
  const cloud = Number.isFinite(w.cloudPct) ? w.cloudPct : 0;
  return {
    sky: cloud < 25 ? 'clear' : cloud < 70 ? 'partly' : cloud < 90 ? 'cloudy' : 'overcast',
    rain: (w.rainMm || 0) > 0.2,
    snow: (w.snowCm || 0) > 0.1
  };
}

function cloudShape(x, y, s, fill, stroke) {
  return `<path d="M${f1(x - 7 * s)},${f1(y + 3 * s)} a${f1(3 * s)},${f1(3 * s)} 0 0 1 ${f1(1.5 * s)},${f1(-5.6 * s)} a${f1(4.2 * s)},${f1(4.2 * s)} 0 0 1 ${f1(7.6 * s)},${f1(-1.2 * s)} a${f1(3.2 * s)},${f1(3.2 * s)} 0 0 1 ${f1(3.9 * s)},${f1(6.8 * s)} z" fill="${fill}" stroke="${stroke}" stroke-width="0.8"/>`;
}

/** Picto ciel SVG centré en (x, y). */
export function skyIcon(x, y, w, isNight) {
  const k = skyKind(w);
  if (!k) return '';
  const parts = [];
  const celestial = (cx, cy, r) =>
    isNight
      ? `<path d="M${f1(cx + r * 0.3)},${f1(cy - r)} a${f1(r)},${f1(r)} 0 1 0 ${f1(r * 0.7)},${f1(r * 1.7)} a${f1(r * 0.8)},${f1(r * 0.8)} 0 1 1 ${f1(-r * 0.7)},${f1(-r * 1.7)} z" fill="#94a3b8"/>`
      : `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * 0.62)}" fill="#facc15"/>` +
        [0, 45, 90, 135, 180, 225, 270, 315]
          .map(a => {
            const rad = (a * Math.PI) / 180;
            return `<line x1="${f1(cx + Math.cos(rad) * r * 0.85)}" y1="${f1(cy + Math.sin(rad) * r * 0.85)}" x2="${f1(cx + Math.cos(rad) * r * 1.2)}" y2="${f1(cy + Math.sin(rad) * r * 1.2)}" stroke="#f59e0b" stroke-width="1"/>`;
          })
          .join('');
  if (k.sky === 'clear') parts.push(celestial(x, y - 1, 6));
  if (k.sky === 'partly') {
    parts.push(celestial(x - 3, y - 4, 5));
    parts.push(cloudShape(x + 2, y + 1, 0.85, '#e2e8f0', '#94a3b8'));
  }
  if (k.sky === 'cloudy') parts.push(cloudShape(x, y, 1, '#cbd5e1', '#64748b'));
  if (k.sky === 'overcast') parts.push(cloudShape(x, y, 1, '#94a3b8', '#475569'));
  if (k.rain) {
    parts.push(
      [-3, 0, 3]
        .map(dx => `<line x1="${f1(x + dx)}" y1="${f1(y + 5)}" x2="${f1(x + dx - 1.2)}" y2="${f1(y + 8.5)}" stroke="${RAIN_COLOR}" stroke-width="1.1"/>`)
        .join('')
    );
  }
  if (k.snow) {
    parts.push(`<text x="${f1(x)}" y="${f1(y + 10)}" text-anchor="middle" font-size="7" fill="#7c3aed">✱ ✱</text>`);
  }
  return `<g class="mg-icon" data-sky="${k.sky}${k.rain ? '+rain' : ''}${k.snow ? '+snow' : ''}">${parts.join('')}</g>`;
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
    if (pos === -L) pos += 2.6; // a lone half barb sits slightly below the tip
    parts.push(`<line x1="0" y1="${pos}" x2="3.2" y2="${pos - 1.3}" stroke="${color}" stroke-width="1.1"/>`);
  }
  return `<g class="mg-barb" data-kt="${Math.round(kt / 5) * 5}" transform="translate(${f1(x)},${f1(y)}) rotate(${Math.round(dirDeg)})">${parts.join('')}${title}</g>`;
}

/** Échelles du graphe. */
export function meteogramScales(hours, plotTop, plotBottom) {
  const temps = hours.map(h => h.weather?.tempC).filter(Number.isFinite);
  let tMin = temps.length ? Math.floor(Math.min(...temps) - 1) : -5;
  let tMax = temps.length ? Math.ceil(Math.max(...temps) + 1) : 15;
  if (tMax - tMin < 8) {
    const mid = (tMax + tMin) / 2;
    tMin = Math.floor(mid - 4);
    tMax = Math.ceil(mid + 4);
  }
  const precips = hours.map(h => (h.weather?.precipMm || 0));
  const pMax = Math.max(2, Math.ceil(Math.max(0, ...precips)));
  const H = plotBottom - plotTop;
  return {
    tMin,
    tMax,
    pMax,
    yTemp: t => plotBottom - ((t - tMin) / (tMax - tMin)) * H,
    yPrecip: p => plotBottom - (Math.min(p, pMax) / pMax) * H * 0.55,
    yAlt: km => plotBottom - (Math.min(km, MAX_ALT_KM) / MAX_ALT_KM) * H
  };
}

/**
 * Construit le contenu SVG du météogramme.
 * @param {object} o { hours, nights, days, dayColors: {day: color}, dayNotes: {day: text}, width, height }
 * @returns {{ svg: string, xOfAbs: (abs:number)=>number, absOfX: (x:number)=>number }}
 */
export function buildMeteogramSvg({ hours, nights = [], days = [], dayColors = {}, dayNotes = {}, hideDates = false, width, height }) {
  const L = MG_LAYOUT;
  if (!hours?.length || !width || !height) return { svg: '', xOfAbs: () => 0, absOfX: () => 0 };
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
  const plotBottom = height - L.axisRow;
  const s = meteogramScales(hours, plotTop, plotBottom);
  const p = [];

  // --- background: nights, clouds by altitude, midnight lines -----------------------------
  for (const h of hours) {
    const x = xOfAbs(h.absHour);
    if (h.isNight) {
      p.push(`<rect class="mg-night" x="${f1(x)}" y="${plotTop}" width="${f1(cw + 0.3)}" height="${f1(plotBottom - plotTop)}" fill="#e2e8f0" opacity="0.75"/>`);
    }
    const w = h.weather;
    if (!w) continue;
    for (const band of CLOUD_BANDS) {
      const cover = w[band.key];
      if (!Number.isFinite(cover) || cover < 8) continue;
      const y1 = s.yAlt(band.toKm);
      const y2 = s.yAlt(band.fromKm);
      p.push(`<rect class="mg-cloud" data-band="${band.label}" x="${f1(x)}" y="${f1(y1)}" width="${f1(cw + 0.3)}" height="${f1(y2 - y1)}" fill="#475569" opacity="${(Math.min(cover, 100) / 100 * 0.45).toFixed(2)}"/>`);
    }
  }
  for (const h of hours) {
    if (h.hour === 0 && h.absHour !== startAbs) {
      const x = f1(xOfAbs(h.absHour));
      p.push(`<line class="mg-midnight" x1="${x}" x2="${x}" y1="0" y2="${height - L.axisRow + 3}" stroke="#94a3b8" stroke-width="1"/>`);
    }
  }

  // --- axes ---------------------------------------------------------------------------------
  const tStep = s.tMax - s.tMin > 24 ? 10 : 5;
  for (let t = Math.ceil(s.tMin / tStep) * tStep; t <= s.tMax; t += tStep) {
    const y = s.yTemp(t);
    p.push(
      `<line x1="${L.padLeft}" x2="${width - L.padRight}" y1="${f1(y)}" y2="${f1(y)}" stroke="${t === 0 ? '#60a5fa' : '#cbd5e1'}" stroke-width="0.8" stroke-dasharray="${t === 0 ? '4,3' : '2,3'}"/>`,
      `<text x="${L.padLeft - 4}" y="${f1(y + 3)}" text-anchor="end" font-size="9" fill="${TEMP_COLOR}">${t}°</text>`
    );
  }
  p.push(
    `<text x="${L.padLeft - 4}" y="${f1(plotBottom)}" text-anchor="end" font-size="8" fill="${RAIN_COLOR}">0</text>`,
    `<text x="${L.padLeft - 4}" y="${f1(s.yPrecip(s.pMax) + 3)}" text-anchor="end" font-size="8" fill="${RAIN_COLOR}">${s.pMax}mm</text>`
  );
  for (const km of [2, 6, 12]) {
    p.push(`<text x="${width - L.padRight + 3}" y="${f1(s.yAlt(km) + 3)}" font-size="8" fill="#64748b">${km} km</text>`);
  }

  // --- walking windows + dates ------------------------------------------------------------------
  for (const h of hours) {
    if (h.phase !== 'walk') continue;
    const x = xOfAbs(h.absHour);
    p.push(`<rect class="mg-walk" data-day="${h.day}" x="${f1(x)}" y="${yWalk + 1}" width="${f1(cw + 0.3)}" height="${L.walkRow - 3}" fill="${dayColors[h.day] || '#0f766e'}" opacity="0.85"/>`);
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
  let lastDateX = -Infinity;
  for (const h of hours) {
    if (hideDates) break;
    if (h.absHour !== startAbs && h.hour !== 0) continue;
    const x = h.absHour === startAbs ? L.padLeft : xOfAbs(h.absHour) + 2;
    if (x - lastDateX < 52) continue;
    const label = DATE_FMT.format(new Date(`${h.dateISO}T00:00:00Z`)).replace(/\./g, '');
    p.push(`<text class="mg-date" x="${f1(x)}" y="10" font-size="9" font-weight="700" fill="#334155">${esc(label)}</text>`);
    lastDateX = x;
  }

  // --- icons and wind barbs (thinned when columns are narrow) ------------------------------
  const iconStep = Math.max(1, Math.ceil(20 / cw));
  const barbStep = Math.max(1, Math.ceil(16 / cw));
  hours.forEach((h, i) => {
    const cx = xOfAbs(h.absHour) + cw / 2;
    if (h.weather && i % iconStep === 0) p.push(skyIcon(cx, yIcon + 11, h.weather, h.isNight));
    if (h.weather && i % barbStep === 0) p.push(windBarb(cx, yWind + 11, h.weather.windDirDeg, h.weather.windKmh, h.weather.gustKmh));
  });

  // --- precipitation bars ------------------------------------------------------------------------
  for (const h of hours) {
    const w = h.weather;
    if (!w) continue;
    const x = xOfAbs(h.absHour) + Math.max(0.4, cw * 0.12);
    const bw = Math.max(1, cw * 0.76);
    const rain = Math.max(0, w.rainMm || 0);
    const snowWater = Math.max(0, (w.precipMm || 0) - rain);
    const yR = s.yPrecip(rain);
    if (rain > 0.02) {
      p.push(`<rect class="mg-rain" data-abs="${h.absHour}" x="${f1(x)}" y="${f1(yR)}" width="${f1(bw)}" height="${f1(plotBottom - yR)}" fill="${RAIN_COLOR}" opacity="0.8"><title>Pluie ${f1(rain)} mm/h</title></rect>`);
    }
    if (snowWater > 0.02 || (w.snowCm || 0) > 0.05) {
      const yS = s.yPrecip(rain + Math.max(snowWater, 0.1));
      p.push(`<rect class="mg-snow" data-abs="${h.absHour}" x="${f1(x)}" y="${f1(yS)}" width="${f1(bw)}" height="${f1(yR - yS)}" fill="${SNOW_COLOR}" opacity="0.9"><title>Neige ${f1(w.snowCm)} cm/h</title></rect>`);
      p.push(`<text class="mg-snowmark" x="${f1(x + bw / 2)}" y="${f1(plotBottom - 1.5)}" text-anchor="middle" font-size="6.5" fill="#6d28d9">✱</text>`);
    }
  }

  // --- hiker altitude (dashed) and temperature curve --------------------------------------
  const altPts = hours.map(h => `${f1(xOfAbs(h.absHour) + cw / 2)},${f1(s.yAlt(h.alt / 1000))}`);
  p.push(`<polyline class="mg-alt" points="${altPts.join(' ')}" fill="none" stroke="#92400e" stroke-width="1" stroke-dasharray="3,2" opacity="0.7"><title>Altitude du randonneur</title></polyline>`);
  let seg = [];
  const flush = () => {
    if (seg.length >= 2) p.push(`<polyline class="mg-temp" points="${seg.join(' ')}" fill="none" stroke="${TEMP_COLOR}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    seg = [];
  };
  for (const h of hours) {
    if (Number.isFinite(h.weather?.tempC)) seg.push(`${f1(xOfAbs(h.absHour) + cw / 2)},${f1(s.yTemp(h.weather.tempC))}`);
    else flush();
  }
  flush();
  // daily min / max labels
  const byDate = new Map();
  for (const h of hours) {
    if (!Number.isFinite(h.weather?.tempC)) continue;
    const e = byDate.get(h.dateISO) || { min: h, max: h };
    if (h.weather.tempC < e.min.weather.tempC) e.min = h;
    if (h.weather.tempC > e.max.weather.tempC) e.max = h;
    byDate.set(h.dateISO, e);
  }
  for (const { min, max } of byDate.values()) {
    for (const [h, dy] of [[max, -5], [min, 11]]) {
      if (h === min && min === max) continue;
      p.push(`<text class="mg-tlabel" x="${f1(xOfAbs(h.absHour) + cw / 2)}" y="${f1(s.yTemp(h.weather.tempC) + dy)}" text-anchor="middle" font-size="9" font-weight="700" fill="${TEMP_COLOR}">${Math.round(h.weather.tempC)}</text>`);
    }
  }

  // --- bivouac nights ------------------------------------------------------------------------------
  for (const nt of nights) {
    if (!Number.isFinite(nt.minTempC)) continue;
    const x = (xOfAbs(nt.fromAbs) + xOfAbs(nt.toAbs)) / 2;
    p.push(`<g class="mg-bivouac" data-night="${nt.night}"><rect x="${f1(x - 26)}" y="${plotTop + 2}" width="52" height="13" rx="3" fill="#1e293b" opacity="0.85"/><text x="${f1(x)}" y="${plotTop + 11.5}" text-anchor="middle" font-size="8.5" font-weight="700" fill="#f8fafc">⛺ Biv.${nt.night} ${Math.round(nt.minTempC)}°</text><title>Nuit ${nt.night} au bivouac (${Math.round(nt.alt)} m) : min ${f1(nt.minTempC)} °C, rafales ${Math.round(nt.maxGustKmh)} km/h, pluie ${f1(nt.rainMm)} mm, neige ${f1(nt.snowCm)} cm</title></g>`);
  }

  // --- time axis --------------------------------------------------------------------------------------
  const tickStep = [1, 2, 3, 6, 12].find(k => k * cw >= 24) || 24;
  for (const h of hours) {
    if (h.hour % tickStep !== 0) continue;
    const x = xOfAbs(h.absHour);
    p.push(`<text class="mg-hour" x="${f1(x)}" y="${height - 2}" text-anchor="middle" font-size="9" fill="#64748b">${String(h.hour).padStart(2, '0')}</text>`);
  }

  p.push(`<rect id="mg-hover-col" x="0" y="${plotTop}" width="${f1(cw)}" height="${f1(plotBottom - plotTop)}" fill="#0f172a" opacity="0"/>`);
  p.push(`<line id="mg-hover-line" x1="0" x2="0" y1="${yWalk}" y2="${plotBottom}" stroke="#0f172a" stroke-width="1.2" opacity="0"/>`);
  return { svg: p.join(''), xOfAbs, absOfX, cw, startAbs };
}
