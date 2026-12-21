// =========================================================================
// MODÈLE « RANDONNÉE » GÉNÉRIQUE (N jours) — conversion boucle ⇄ document
// =========================================================================
// Un document de randonnée (sauvegardé par utilisateur ou issu d'une recherche)
// contient sa géométrie complète : il s'affiche sans nouveau calcul de routage.

import { dayColor, BIVOUAC_COLORS, computeStatsFromPoints, haversineKm } from './geo.js';

export const HIKE_SCHEMA_VERSION = 1;

const DEFAULT_SOURCE_CLS = 'bg-slate-100 text-slate-800 border-slate-200';

function round5(v) {
  return Math.round(v * 1e5) / 1e5;
}

function cleanPoint(p) {
  return [round5(p[0]), round5(p[1]), Math.round(p[2] ?? 0)];
}

/** Statistiques globales d'un document (somme des étapes, D+ cumulé). */
export function computeHikeStats(stages) {
  const pts = [];
  for (const st of stages) {
    for (const p of st.points) pts.push({ lat: p[0], lon: p[1], alt: p[2] ?? 0 });
  }
  const s = computeStatsFromPoints(pts);
  return { ...s, distanceKm: Math.round(s.distanceKm * 10) / 10 };
}

/**
 * Convertit une boucle du catalogue + son tracé routé (finalizeRoutedLoop) en document
 * de randonnée sauvegardable.
 */
export function loopToHikeDoc(loop, routed, extra = {}) {
  const stages = routed.stages.map(st => ({
    day: st.day,
    color: st.color,
    title: st.title,
    ...(st.durationDry ? { durationDry: st.durationDry, durationWinter: st.durationWinter } : {}),
    points: st.points.map(cleanPoint)
  }));
  return {
    schema: HIKE_SCHEMA_VERSION,
    title: loop.title,
    shortName: loop.shortName || loop.title,
    subtitle: loop.subtitle || '',
    driveTime: loop.driveTime || '',
    kind: 'loop',
    color: loop.globalColor || '#0284c7',
    tips: loop.tips || '',
    ...(loop.coldBadge ? { coldBadge: loop.coldBadge } : {}),
    start: loop.start,
    summit: {
      name: routed.summitSnapped.name,
      desc: routed.summitSnapped.desc || '',
      coords: routed.summitSnapped.coords
    },
    bivouacs: routed.bivouacSnapped.map(b => ({
      num: b.num,
      name: b.name,
      desc: b.desc || '',
      color: b.color,
      coords: b.coords
    })),
    stages,
    stats: computeHikeStats(stages),
    source: {
      type: 'catalogue',
      label: routed.sourceLabel,
      cls: routed.sourceCls || DEFAULT_SOURCE_CLS,
      catalogueId: loop.id
    },
    notes: '',
    ...extra
  };
}

/**
 * Convertit un document de randonnée en objet « boucle » affichable par la vue détail
 * (tracé statique : aucun appel de routage).
 */
export function hikeDocToLoop(doc, id) {
  const stages = Array.isArray(doc.stages) ? doc.stages : [];
  const first = stages[0]?.points?.[0] || [0, 0, 0];
  const color = doc.color || '#0284c7';
  return {
    id,
    shortName: doc.shortName || doc.title,
    title: doc.title,
    subtitle: doc.subtitle || '',
    driveTime: doc.driveTime || '',
    coldBadge: doc.coldBadge || null,
    globalColor: color,
    useStaticGeojson: true,
    sourceLabel: doc.source?.label || 'Tracé sauvegardé',
    sourceCls: doc.source?.cls || DEFAULT_SOURCE_CLS,
    tips: doc.tips || '',
    kind: doc.kind || 'loop',
    start: doc.start || { name: 'Départ', coords: first, desc: '' },
    summit: doc.summit || { name: 'Point culminant', coords: first, desc: '' },
    bivouacs: (doc.bivouacs || []).map((b, i) => ({
      num: b.num ?? i + 1,
      name: b.name || `Bivouac ${i + 1}`,
      desc: b.desc || '',
      color: b.color || BIVOUAC_COLORS[i % BIVOUAC_COLORS.length],
      coords: b.coords
    })),
    stagesDef: stages.map(st => ({
      day: st.day,
      color: st.color || dayColor(st.day),
      title: st.title || `Jour ${st.day}`,
      durationDry: st.durationDry,
      durationWinter: st.durationWinter,
      staticPoints: st.points,
      waypoints: [st.points[0], st.points[st.points.length - 1]].map(p => [p[0], p[1]])
    })),
    controlPoints: Array.isArray(doc.controlPoints) ? doc.controlPoints : null,
    doc
  };
}

/** Résumé court pour les listes (« 3 j · 40,9 km · +2 100 m »). */
export function formatHikeSummary(stats, days) {
  if (!stats) return `${days} j`;
  const km = Number(stats.distanceKm || 0).toFixed(1).replace('.', ',');
  const dplus = Math.round(stats.dPlus || 0).toLocaleString('fr-FR');
  return `${days} j · ${km} km · +${dplus} m`;
}

/** Distance (km) entre deux points [lat, lon]. */
export function distanceKm(a, b) {
  return haversineKm(a[0], a[1], b[0], b[1]);
}
