// =========================================================================
// UTILITAIRES GÉOMÉTRIQUES, PROFIL ALTIMÉTRIQUE & EXPORT GPX 1.1
// =========================================================================

export const PROFILE_PADDING = Object.freeze({
  left: 42,
  right: 14,
  top: 20,
  bottom: 22
});

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const clampedA = Math.min(1, Math.max(0, a));
  return R * 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));
}

export const BIVOUAC_COLORS = Object.freeze(['#2563eb', '#16a34a', '#9333ea', '#db2777', '#0891b2', '#ca8a04']);
export const DAY_COLORS = Object.freeze(['#2563eb', '#ea580c', '#16a34a', '#9333ea', '#db2777', '#0891b2', '#ca8a04']);

export function dayColor(day) {
  return DAY_COLORS[(day - 1) % DAY_COLORS.length];
}

export function computeStatsFromPoints(pts) {
  let dist = 0;
  let dPlus = 0;
  let dMinus = 0;
  let altMin = Infinity;
  let altMax = -Infinity;
  let lastRefAlt = pts.length ? pts[0].alt : 0;

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.alt < altMin) altMin = p.alt;
    if (p.alt > altMax) altMax = p.alt;
    if (i > 0) {
      dist += haversineKm(pts[i - 1].lat, pts[i - 1].lon, p.lat, p.lon);
      const diff = p.alt - lastRefAlt;
      if (diff >= 2.5) {
        dPlus += diff;
        lastRefAlt = p.alt;
      } else if (diff <= -2.5) {
        dMinus += Math.abs(diff);
        lastRefAlt = p.alt;
      }
    }
  }

  return {
    distanceKm: dist,
    dPlus: Math.round(dPlus),
    dMinus: Math.round(dMinus),
    altMin: altMin === Infinity ? 0 : Math.round(altMin),
    altMax: altMax === -Infinity ? 0 : Math.round(altMax)
  };
}

export function finalizeRoutedLoop(loop, stages, sourceLabel, sourceCls) {
  const profile = [];
  let totalKm = 0;
  let prev = null;

  const finalizedStages = stages.map((stage, sIdx) => {
    const stageProfilePts = [];
    stage.points.forEach((pt, pIdx) => {
      const [lat, lon, alt] = pt;
      if (sIdx > 0 && pIdx === 0) {
        stageProfilePts.push({ lat, lon, alt, day: stage.day });
        return;
      }
      if (prev) totalKm += haversineKm(prev[0], prev[1], lat, lon);
      const item = { km: totalKm, lat, lon, alt, day: stage.day, color: stage.color };
      profile.push(item);
      stageProfilePts.push(item);
      prev = pt;
    });
    return {
      ...stage,
      stats: computeStatsFromPoints(stageProfilePts)
    };
  });

  const totalStats = computeStatsFromPoints(profile);

  // One bivouac at the end of every stage but the last (N days -> N-1 nights).
  const bivouacSnapped = [];
  let cumKm = 0;
  for (let i = 0; i < finalizedStages.length - 1; i++) {
    cumKm += finalizedStages[i].stats.distanceKm;
    const endPt = finalizedStages[i].points[finalizedStages[i].points.length - 1];
    const def = (loop.bivouacs || [])[i] || {};
    bivouacSnapped.push({
      num: i + 1,
      name: `Bivouac ${i + 1} (fin J${i + 1})`,
      desc: '',
      color: BIVOUAC_COLORS[i % BIVOUAC_COLORS.length],
      ...def,
      coords: [endPt[0], endPt[1], Math.round(endPt[2])],
      km: cumKm
    });
  }

  const summitDef = loop.summit || { name: 'Point culminant', desc: '', coords: [0, 0, 0] };
  let maxPt = profile[0] || {
    lat: summitDef.coords[0],
    lon: summitDef.coords[1],
    alt: summitDef.coords[2],
    km: 0
  };
  for (const p of profile) {
    if (p.alt > maxPt.alt) maxPt = p;
  }

  return {
    stages: finalizedStages,
    profile,
    stats: totalStats,
    sourceLabel,
    sourceCls,
    bivouacSnapped,
    summitSnapped: {
      ...summitDef,
      coords: [maxPt.lat, maxPt.lon, Math.round(maxPt.alt)],
      km: maxPt.km
    }
  };
}

export function computeProfileBounds(routed, width, height, padding = PROFILE_PADDING) {
  const padLeft = padding.left;
  const padRight = padding.right;
  const padTop = padding.top;
  const padBottom = padding.bottom;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxKm = routed.stats.distanceKm || 1;
  const rawMinAlt = Math.floor((routed.stats.altMin - 80) / 100) * 100;
  const minAlt = routed.stats.altMin >= 0 ? Math.max(0, rawMinAlt) : rawMinAlt;
  const rawMaxAlt = Math.ceil((routed.stats.altMax + 100) / 100) * 100;
  const maxAlt = rawMaxAlt === 0 ? 0 : rawMaxAlt;
  const altSpan = (maxAlt - minAlt) || 1;

  const xScale = km => padLeft + (km / maxKm) * plotW;
  const yScale = alt => padTop + plotH - ((alt - minAlt) / altSpan) * plotH;

  return {
    padLeft,
    padRight,
    padTop,
    padBottom,
    plotW,
    plotH,
    maxKm,
    minAlt,
    maxAlt,
    xScale,
    yScale
  };
}

export function computeStageKmSpans(routed) {
  const stages = routed?.stages || [];
  const n = stages.length || 3;
  const kms = Array.from({ length: n }, (_, idx) => stages[idx]?.stats?.distanceKm ?? 0);
  const total = kms.reduce((a, b) => a + b, 0);
  return kms.map((_, idx) => idx + 1).map((day, idx) => ({
    day,
    km: kms[idx],
    fraction: total > 0 ? kms[idx] / total : 1 / n
  }));
}

export function buildProfileDaySegments(pts, stages, maxSamples = 350) {
  const step = Math.max(1, Math.floor(pts.length / maxSamples));
  const dayNums = stages && stages.length ? stages.map(s => s.day) : [1, 2, 3];
  return dayNums.map(d => {
    const seg = [];
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].day === d) {
        if (seg.length === 0 && i > 0) seg.push(pts[i - 1]);
        if (i % step === 0 || i === pts.length - 1 || (i + 1 < pts.length && pts[i + 1].day !== d)) {
          seg.push(pts[i]);
        }
      }
    }
    return { day: d, color: stages[d - 1]?.color ?? '#64748b', pts: seg };
  });
}

export function buildSvgAreaPath(segPts, xScale, yScale, minAlt) {
  if (segPts.length < 2) return '';
  let d = `M ${xScale(segPts[0].km).toFixed(1)} ${yScale(minAlt).toFixed(1)}`;
  segPts.forEach(p => {
    d += ` L ${xScale(p.km).toFixed(1)} ${yScale(p.alt).toFixed(1)}`;
  });
  d += ` L ${xScale(segPts[segPts.length - 1].km).toFixed(1)} ${yScale(minAlt).toFixed(1)} Z`;
  return d;
}

export function buildSvgLinePath(segPts, xScale, yScale) {
  if (segPts.length < 2) return '';
  return segPts
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xScale(p.km).toFixed(1)} ${yScale(p.alt).toFixed(1)}`)
    .join(' ');
}

export function hoverClientXToKm({
  clientX,
  rectLeft,
  width,
  maxKm,
  padLeft = PROFILE_PADDING.left,
  padRight = PROFILE_PADDING.right
}) {
  const plotW = width - padLeft - padRight;
  if (plotW <= 0 || maxKm <= 0) return 0;
  const relX = Math.max(padLeft, Math.min(width - padRight, clientX - rectLeft));
  return ((relX - padLeft) / plotW) * maxKm;
}

export function interpolateProfileAtKm(pts, rawKm) {
  if (!Array.isArray(pts) || pts.length === 0) return null;
  if (pts.length === 1) {
    return {
      km: pts[0].km,
      alt: Math.round(pts[0].alt),
      lat: pts[0].lat,
      lon: pts[0].lon,
      day: pts[0].day,
      slopePct: 0,
      slopeStr: '0%'
    };
  }

  const minKm = pts[0].km;
  const maxKm = pts[pts.length - 1].km;
  const km = Math.max(minKm, Math.min(maxKm, rawKm));

  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].km < km) lo = mid;
    else hi = mid;
  }

  const p1 = pts[lo];
  const p2 = pts[hi];
  const segKm = p2.km - p1.km;
  const ratio = segKm === 0 ? 0 : (km - p1.km) / segKm;

  const alt = Math.round(p1.alt + (p2.alt - p1.alt) * ratio);
  const lat = p1.lat + (p2.lat - p1.lat) * ratio;
  const lon = p1.lon + (p2.lon - p1.lon) * ratio;

  const pBefore = pts[Math.max(0, lo - 3)];
  const pAfter = pts[Math.min(pts.length - 1, hi + 3)];
  const dKm = pAfter.km - pBefore.km;
  const rawSlope = dKm > 0.01 ? Math.round(((pAfter.alt - pBefore.alt) / (dKm * 1000)) * 100) : 0;
  const slopePct = rawSlope === 0 ? 0 : rawSlope;
  const slopeStr = slopePct > 0 ? `+${slopePct}%` : `${slopePct}%`;
  const day = km <= pts[0].km ? pts[0].day : p2.day;

  return { km, alt, lat, lon, day, slopePct, slopeStr };
}

export function escapeXml(str) {
  return String(str ?? '').replace(/[<>&'"]/g, c => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;'
  }[c]));
}

export function buildGpxXml(loop, routed) {
  const startPt = routed.stages[0].points[0];
  const sum = routed.summitSnapped;

  const wpts = [
    `  <wpt lat="${startPt[0].toFixed(6)}" lon="${startPt[1].toFixed(6)}">\n    <ele>${Math.round(startPt[2])}</ele>\n    <name>${escapeXml('Depart - ' + loop.start.name)}</name>\n  </wpt>`,
    `  <wpt lat="${sum.coords[0].toFixed(6)}" lon="${sum.coords[1].toFixed(6)}">\n    <ele>${sum.coords[2]}</ele>\n    <name>${escapeXml('Sommet - ' + sum.name)}</name>\n  </wpt>`,
    ...routed.bivouacSnapped.map(
      b =>
        `  <wpt lat="${b.coords[0].toFixed(6)}" lon="${b.coords[1].toFixed(6)}">\n    <ele>${b.coords[2]}</ele>\n    <name>${escapeXml(b.name)}</name>\n    <desc>${escapeXml(b.desc)}</desc>\n  </wpt>`
    )
  ].join('\n');

  const trksegs = routed.stages
    .map(stage => {
      const ptsXml = stage.points
        .map(
          ([lat, lon, ele]) =>
            `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"><ele>${Math.round(ele)}</ele></trkpt>`
        )
        .join('\n');
      return `    <trkseg>\n${ptsXml}\n    </trkseg>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="7 Boucles Rando IGN" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(loop.title)}</name>
    <desc>${escapeXml(`${routed.stats.distanceKm.toFixed(1)} km | +${routed.stats.dPlus} m | ${routed.sourceLabel}`)}</desc>
  </metadata>
${wpts}
  <trk>
    <name>${escapeXml(loop.title)}</name>
${trksegs}
  </trk>
</gpx>`;
}

export function getGpxFilename(loopId) {
  return `boucle_${loopId}_sentiers_reels.gpx`;
}
