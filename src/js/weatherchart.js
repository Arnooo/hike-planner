// =========================================================================
// GRAPHIQUE MÉTÉO HEURE PAR HEURE (SVG) ALIGNÉ SUR L'AXE KM DU PROFIL
// =========================================================================
// - barres de précipitations par heure de marche (pluie bleue, neige violette, empilées)
// - courbe de température (au point et à l'altitude atteints à cette heure), ligne 0 °C
// - flèches de vent (direction vers laquelle il souffle) + force en km/h
// - repères horaires et nuits au bivouac (min. de température)

import { windDirLabel } from './trackweather.js';

export const CHART_LAYOUT = Object.freeze({ windRow: 22, hourRow: 14, gap: 4 });

const RAIN_COLOR = '#2563eb';
const SNOW_COLOR = '#a855f7';
const TEMP_COLOR = '#dc2626';

function esc(s) {
  return String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
}

/** Couleur du vent selon sa force (km/h). */
export function windColor(kmh) {
  if (!Number.isFinite(kmh)) return '#94a3b8';
  if (kmh < 20) return '#16a34a';
  if (kmh < 40) return '#ca8a04';
  if (kmh < 60) return '#ea580c';
  return '#b91c1c';
}

/** Échelles verticales température / précipitations. */
export function chartScales(buckets, plotTop, plotBottom) {
  const temps = buckets.map(b => b.weather?.tempC).filter(Number.isFinite);
  let tMin = temps.length ? Math.floor(Math.min(...temps) - 1) : -5;
  let tMax = temps.length ? Math.ceil(Math.max(...temps) + 1) : 15;
  if (tMax - tMin < 6) {
    const mid = (tMax + tMin) / 2;
    tMin = Math.floor(mid - 3);
    tMax = Math.ceil(mid + 3);
  }
  const precips = buckets.map(b => (b.weather?.rainMm || 0) + (b.weather?.snowCm || 0));
  const pMax = Math.max(2, Math.ceil(Math.max(0, ...precips)));
  const h = plotBottom - plotTop;
  return {
    tMin,
    tMax,
    pMax,
    yTemp: t => plotBottom - ((t - tMin) / (tMax - tMin)) * h,
    yPrecip: p => plotBottom - (p / pMax) * h
  };
}

/**
 * Construit le contenu SVG. `xScale(km)` est celle du profil altimétrique (mêmes marges).
 * @returns {string} innerHTML du <svg>
 */
export function buildWeatherTimelineSvg({ buckets, nights = [], days = [], dayNotes = {}, width, height, xScale, padLeft, padRight }) {
  if (!buckets?.length || !width || !height) return '';
  const { windRow, hourRow, gap } = CHART_LAYOUT;
  const plotTop = windRow + gap;
  const plotBottom = height - hourRow;
  const s = chartScales(buckets, plotTop, plotBottom);
  const parts = [];

  // grid + axes labels
  const tStep = s.tMax - s.tMin > 20 ? 10 : 5;
  for (let t = Math.ceil(s.tMin / tStep) * tStep; t <= s.tMax; t += tStep) {
    const y = s.yTemp(t).toFixed(1);
    parts.push(
      `<line x1="${padLeft}" x2="${width - padRight}" y1="${y}" y2="${y}" stroke="${t === 0 ? '#60a5fa' : '#e2e8f0'}" stroke-width="1" stroke-dasharray="${t === 0 ? '4,3' : '2,3'}"/>`,
      `<text x="${padLeft - 5}" y="${(+y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="${TEMP_COLOR}">${t}°</text>`
    );
  }
  parts.push(
    `<text x="${width - padRight + 2}" y="${(plotTop + 6).toFixed(1)}" font-size="8" fill="${RAIN_COLOR}">${s.pMax}</text>`,
    `<text x="${width - padRight + 2}" y="${(plotBottom).toFixed(1)}" font-size="8" fill="${RAIN_COLOR}">0</text>`
  );

  // day separators + labels, and a note on days without forecast (past, beyond 16 days…)
  for (const d of days) {
    const x0 = xScale(d.startKm);
    const x1 = xScale(d.endKm);
    if (d !== days[0]) {
      parts.push(`<line class="wx-daysep" data-day="${d.day}" x1="${x0.toFixed(1)}" x2="${x0.toFixed(1)}" y1="0" y2="${height}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="3,3"/>`);
    }
    const hasWeather = buckets.some(b => b.day === d.day && b.weather);
    if (!hasWeather && dayNotes[d.day]) {
      const mid = ((x0 + x1) / 2).toFixed(1);
      const yMid = ((plotTop + plotBottom) / 2).toFixed(1);
      parts.push(`<text class="wx-day-note" data-day="${d.day}" x="${mid}" y="${yMid}" text-anchor="middle" font-size="10" font-weight="600" fill="#b45309">J${d.day} · ${esc(dayNotes[d.day])}</text>`);
    }
  }

  // precipitation bars
  for (const b of buckets) {
    const w = b.weather;
    if (!w) continue;
    const x0 = xScale(b.kmStart);
    const x1 = xScale(b.kmEnd);
    const bw = Math.max(1.5, x1 - x0 - 1);
    const rain = Math.max(0, w.rainMm || 0);
    const snow = Math.max(0, w.snowCm || 0);
    const yRain = s.yPrecip(rain);
    if (rain > 0.01) {
      parts.push(`<rect class="wx-rain" data-day="${b.day}" x="${(x0 + 0.5).toFixed(1)}" y="${yRain.toFixed(1)}" width="${bw.toFixed(1)}" height="${(plotBottom - yRain).toFixed(1)}" fill="${RAIN_COLOR}" opacity="0.55"><title>Pluie ${rain.toFixed(1)} mm</title></rect>`);
    }
    if (snow > 0.01) {
      const ySnow = s.yPrecip(rain + snow);
      parts.push(`<rect class="wx-snow" data-day="${b.day}" x="${(x0 + 0.5).toFixed(1)}" y="${ySnow.toFixed(1)}" width="${bw.toFixed(1)}" height="${(yRain - ySnow).toFixed(1)}" fill="${SNOW_COLOR}" opacity="0.6"><title>Neige ${snow.toFixed(1)} cm</title></rect>`);
    }
  }

  // temperature curve (one polyline per day)
  for (const d of days.length ? days : [{ day: buckets[0].day }]) {
    const pts = buckets
      .filter(b => b.day === d.day && Number.isFinite(b.weather?.tempC))
      .map(b => `${xScale(b.kmMid).toFixed(1)},${s.yTemp(b.weather.tempC).toFixed(1)}`);
    if (pts.length >= 2) {
      parts.push(`<polyline class="wx-temp" data-day="${d.day}" points="${pts.join(' ')}" fill="none" stroke="${TEMP_COLOR}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    }
    for (const b of buckets.filter(bb => bb.day === d.day && Number.isFinite(bb.weather?.tempC))) {
      parts.push(`<circle cx="${xScale(b.kmMid).toFixed(1)}" cy="${s.yTemp(b.weather.tempC).toFixed(1)}" r="1.8" fill="${TEMP_COLOR}"/>`);
    }
  }

  // wind arrows + speed, hour labels (skip labels when too dense)
  let lastLabelX = -Infinity;
  let lastWindLabelX = -Infinity;
  for (const b of buckets) {
    const x = xScale(b.kmMid);
    const w = b.weather;
    if (w && Number.isFinite(w.windKmh) && Number.isFinite(w.windDirDeg)) {
      const color = windColor(w.gustKmh ?? w.windKmh);
      const rot = (w.windDirDeg + 180) % 360; // arrow points where the wind blows to
      parts.push(
        `<g class="wx-wind" data-day="${b.day}" transform="translate(${x.toFixed(1)},8) rotate(${rot.toFixed(0)})"><path d="M0,-6 L3.5,3 L0,1 L-3.5,3 Z" fill="${color}"/><title>Vent ${windDirLabel(w.windDirDeg)} ${Math.round(w.windKmh)} km/h${Number.isFinite(w.gustKmh) ? ` (rafales ${Math.round(w.gustKmh)})` : ''}</title></g>`
      );
      if (x - lastWindLabelX >= 16) {
        parts.push(`<text x="${x.toFixed(1)}" y="${windRow - 1}" text-anchor="middle" font-size="8" fill="${color}">${Math.round(w.windKmh)}</text>`);
        lastWindLabelX = x;
      }
    }
    const xs = xScale(b.kmStart);
    if (xs - lastLabelX >= 26) {
      parts.push(`<text x="${xs.toFixed(1)}" y="${height - 3}" font-size="9" fill="#64748b">${b.hour % 24}h</text>`);
      lastLabelX = xs;
    }
  }

  // nights at bivouacs
  for (const n of nights) {
    if (!Number.isFinite(n.minTempC)) continue;
    const x = xScale(n.km);
    const label = `☾ ${Math.round(n.minTempC)}°`;
    parts.push(
      `<g class="wx-night"><rect x="${(x - 17).toFixed(1)}" y="${plotTop}" width="34" height="13" rx="3" fill="#1e293b" opacity="0.85"/><text x="${x.toFixed(1)}" y="${plotTop + 10}" text-anchor="middle" font-size="9" font-weight="700" fill="#f8fafc">${esc(label)}</text><title>Nuit ${n.night} au bivouac (${Math.round(n.alt)} m) : min ${n.minTempC.toFixed(1)} °C${Number.isFinite(n.maxGustKmh) ? `, rafales ${Math.round(n.maxGustKmh)} km/h` : ''}, pluie ${n.rainMm.toFixed(1)} mm, neige ${n.snowCm.toFixed(1)} cm</title></g>`
    );
  }

  parts.push(`<line id="wx-hover-line" x1="0" x2="0" y1="0" y2="${height}" stroke="#0f172a" stroke-width="1.2" opacity="0"/>`);
  return parts.join('');
}
