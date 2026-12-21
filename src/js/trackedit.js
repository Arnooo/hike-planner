// =========================================================================
// ÉDITION DU TRACÉ (modèle pur, sans DOM) : points de contrôle + tronçons
// =========================================================================
// Le tracé est piloté par des points de contrôle (départ, points de passage, bivouacs,
// arrivée). Entre deux points consécutifs, un tronçon porte la géométrie [[lat, lon, alt]].
// Un bivouac termine une journée : N bivouacs => N + 1 jours.

import { haversineKm, dayColor } from './geo.js';

export const MAX_EDIT_DAYS = 14;
export const MAX_CONTROL_POINTS = 300;
const KINDS = new Set(['start', 'via', 'bivouac', 'end']);

function clonePt(p) {
  return [p[0], p[1], p[2] ?? 0];
}

/** Copie profonde d'un état d'édition. */
export function cloneState(state) {
  return {
    controlPoints: state.controlPoints.map(c => ({ ...c })),
    segments: state.segments.map(s => ({ ...s, points: s.points.map(clonePt) }))
  };
}

// ---- géométrie locale (mètres, projection équirectangulaire) ------------------------

function toXY(p, ref) {
  const k = Math.cos((ref[0] * Math.PI) / 180);
  return [((p[1] - ref[1]) * Math.PI / 180) * 6371000 * k, ((p[0] - ref[0]) * Math.PI / 180) * 6371000];
}

/** Projection de `p` sur le segment [a, b] : { t (0-1), distM }. */
export function projectOnSegment(p, a, b) {
  const A = toXY(a, p);
  const B = toXY(b, p);
  const dx = B[0] - A[0];
  const dy = B[1] - A[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(A[0] * dx + A[1] * dy) / len2)) : 0;
  const x = A[0] + dx * t;
  const y = A[1] + dy * t;
  return { t, distM: Math.hypot(x, y) };
}

function perpDistM(p, a, b) {
  return projectOnSegment(p, a, b).distM;
}

/** Indices conservés par Douglas-Peucker (tolérance en km). */
export function douglasPeucker(points, tolKm) {
  if (points.length <= 2) return points.map((_, i) => i);
  const keep = new Set([0, points.length - 1]);
  const stack = [[0, points.length - 1]];
  const tolM = tolKm * 1000;
  while (stack.length) {
    const [i0, i1] = stack.pop();
    let maxD = -1;
    let idx = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = perpDistM(points[i], points[i0], points[i1]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx > 0 && maxD > tolM) {
      keep.add(idx);
      stack.push([i0, idx], [idx, i1]);
    }
  }
  return [...keep].sort((a, b) => a - b);
}

/** Points de contrôle d'une étape : 3 à `maxPerStage` points (tolérance adaptée). */
function stageControlIndices(points, maxPerStage = 8) {
  let tol = 0.15;
  let idx = douglasPeucker(points, tol);
  while (idx.length > maxPerStage && tol < 50) {
    tol *= 1.6;
    idx = douglasPeucker(points, tol);
  }
  if (idx.length === 2 && points.length > 4) {
    idx = [0, Math.floor(points.length / 2), points.length - 1];
  }
  return idx;
}

/**
 * Découpe une trace continue aux points de contrôle (recherche monotone du point le plus proche).
 * Les points de contrôle ne sont pas déplacés ; chaque tronçon commence/finit sur eux.
 */
export function splitTrackAtControlPoints(track, controlPoints) {
  const cut = [0];
  let from = 0;
  for (let k = 1; k < controlPoints.length - 1; k++) {
    const cp = [controlPoints[k].lat, controlPoints[k].lon];
    let best = from;
    let bestD = Infinity;
    for (let i = from; i < track.length; i++) {
      const d = haversineKm(cp[0], cp[1], track[i][0], track[i][1]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    cut.push(Math.max(best, from));
    from = Math.max(best, from);
  }
  cut.push(track.length - 1);
  const segments = [];
  for (let k = 0; k < cut.length - 1; k++) {
    let pts = track.slice(cut[k], cut[k + 1] + 1).map(clonePt);
    if (pts.length < 2) pts = [clonePt(track[cut[k]]), clonePt(track[Math.min(track.length - 1, cut[k] + 1)])];
    const a = controlPoints[k];
    const b = controlPoints[k + 1];
    pts[0] = [a.lat, a.lon, pts[0][2]];
    pts[pts.length - 1] = [b.lat, b.lon, pts[pts.length - 1][2]];
    segments.push({ points: pts, source: 'original' });
  }
  return segments;
}

/**
 * État d'édition initial depuis un tracé routé (`finalizeRoutedLoop`). Reprend les points de
 * contrôle d'une édition précédente (`savedControlPoints`) s'ils existent ; sinon simplifie chaque
 * étape. La géométrie existante est conservée (aucun re-routage tant qu'on ne touche rien).
 */
export function initFromRouted(routed, savedControlPoints = null) {
  const track = [];
  const stageEnds = [];
  routed.stages.forEach((st, s) => {
    st.points.forEach((p, i) => {
      if (s > 0 && i === 0) return; // stage start = previous bivouac
      track.push(clonePt(p));
    });
    stageEnds.push(track.length - 1);
  });
  let controlPoints;
  if (Array.isArray(savedControlPoints) && savedControlPoints.length >= 2) {
    controlPoints = savedControlPoints
      .filter(c => Number.isFinite(c.lat) && Number.isFinite(c.lon) && KINDS.has(c.kind))
      .map(c => ({ lat: c.lat, lon: c.lon, kind: c.kind }));
  } else {
    controlPoints = [];
    let offset = 0;
    routed.stages.forEach((st, s) => {
      const pts = s === 0 ? st.points : [track[offset], ...st.points.slice(1)];
      const idx = stageControlIndices(pts);
      idx.forEach((i, j) => {
        if (s > 0 && j === 0) return; // already added as the previous bivouac
        const p = pts[i];
        const last = j === idx.length - 1;
        const kind = s === 0 && j === 0 ? 'start' : last ? (s === routed.stages.length - 1 ? 'end' : 'bivouac') : 'via';
        controlPoints.push({ lat: p[0], lon: p[1], kind });
      });
      offset = stageEnds[s];
    });
  }
  return { controlPoints, segments: splitTrackAtControlPoints(track, controlPoints) };
}

/** Nombre de jours (bivouacs + 1). */
export function dayCount(state) {
  return 1 + state.controlPoints.filter(c => c.kind === 'bivouac').length;
}

/** Jour (1..N) de chaque tronçon. */
export function segmentDays(state) {
  let day = 1;
  return state.segments.map((_, k) => {
    const d = day;
    if (state.controlPoints[k + 1]?.kind === 'bivouac') day++;
    return d;
  });
}

/** Point du tracé le plus proche de (lat, lon) : { segIndex, edgeIndex, t, lat, lon, distM }. */
export function nearestOnTrack(state, lat, lon) {
  let best = null;
  const p = [lat, lon];
  state.segments.forEach((seg, s) => {
    for (let i = 0; i < seg.points.length - 1; i++) {
      const a = seg.points[i];
      const b = seg.points[i + 1];
      const { t, distM } = projectOnSegment(p, a, b);
      if (!best || distM < best.distM) {
        best = {
          segIndex: s,
          edgeIndex: i,
          t,
          distM,
          lat: a[0] + (b[0] - a[0]) * t,
          lon: a[1] + (b[1] - a[1]) * t,
          alt: (a[2] ?? 0) + ((b[2] ?? 0) - (a[2] ?? 0)) * t
        };
      }
    }
  });
  return best;
}

/** Ajoute un point de passage sur le tracé, au plus près de (lat, lon), sans re-routage. */
export function insertViaPoint(state, lat, lon) {
  if (state.controlPoints.length >= MAX_CONTROL_POINTS) return { state, index: -1 };
  const hit = nearestOnTrack(state, lat, lon);
  if (!hit) return { state, index: -1 };
  const next = cloneState(state);
  const seg = next.segments[hit.segIndex];
  const mid = [hit.lat, hit.lon, hit.alt];
  const a = { points: [...seg.points.slice(0, hit.edgeIndex + 1), mid], source: seg.source };
  const b = { points: [mid, ...seg.points.slice(hit.edgeIndex + 1)], source: seg.source };
  next.segments.splice(hit.segIndex, 1, a, b);
  next.controlPoints.splice(hit.segIndex + 1, 0, { lat: hit.lat, lon: hit.lon, kind: 'via' });
  return { state: next, index: hit.segIndex + 1 };
}

function pendingSegment(a, b) {
  return { points: [[a.lat, a.lon, 0], [b.lat, b.lon, 0]], source: 'pending' };
}

/** Déplace un point ; renvoie les tronçons à re-router. */
export function moveControlPoint(state, index, lat, lon) {
  const next = cloneState(state);
  next.controlPoints[index] = { ...next.controlPoints[index], lat, lon };
  const dirty = [];
  if (index > 0) dirty.push(index - 1);
  if (index < next.controlPoints.length - 1) dirty.push(index);
  for (const s of dirty) next.segments[s] = pendingSegment(next.controlPoints[s], next.controlPoints[s + 1]);
  return { state: next, dirty };
}

/** Supprime un point (pas le départ ni l'arrivée) ; le tronçon fusionné est à re-router. */
export function removeControlPoint(state, index) {
  const cp = state.controlPoints[index];
  if (!cp || cp.kind === 'start' || cp.kind === 'end') return { state, dirty: [] };
  const next = cloneState(state);
  next.controlPoints.splice(index, 1);
  next.segments.splice(index - 1, 2, pendingSegment(next.controlPoints[index - 1], next.controlPoints[index]));
  return { state: next, dirty: [index - 1] };
}

/** Point de passage ⇄ bivouac (ajoute / retire un jour). Renvoie null si impossible. */
export function setControlPointKind(state, index, kind) {
  const cp = state.controlPoints[index];
  if (!cp || cp.kind === 'start' || cp.kind === 'end' || !['via', 'bivouac'].includes(kind)) return null;
  if (cp.kind === kind) return state;
  if (kind === 'bivouac' && dayCount(state) >= MAX_EDIT_DAYS) return null;
  const next = cloneState(state);
  next.controlPoints[index].kind = kind;
  return next;
}

/** Remplace la géométrie d'un tronçon après routage. */
export function applyRoute(state, segIndex, points, source) {
  const next = cloneState(state);
  const a = next.controlPoints[segIndex];
  const b = next.controlPoints[segIndex + 1];
  const pts = points.map(clonePt);
  // the routed line starts / ends on the trail nearest to the control points: snap the points on it
  next.controlPoints[segIndex] = { ...a, lat: pts[0][0], lon: pts[0][1] };
  next.controlPoints[segIndex + 1] = { ...b, lat: pts[pts.length - 1][0], lon: pts[pts.length - 1][1] };
  next.segments[segIndex] = { points: pts, source };
  return next;
}

/** Étapes au format `finalizeRoutedLoop` (une par jour, contiguës). */
export function toStages(state, titles = []) {
  const stages = [];
  let day = 1;
  let pts = [];
  state.segments.forEach((seg, k) => {
    const add = pts.length ? seg.points.slice(1) : seg.points;
    pts.push(...add.map(clonePt));
    const endKind = state.controlPoints[k + 1]?.kind;
    if (endKind === 'bivouac' || k === state.segments.length - 1) {
      stages.push({ day, color: dayColor(day), title: titles[day - 1] || `Jour ${day}`, points: pts });
      day++;
      pts = [[...stages[stages.length - 1].points.at(-1)]]; // next day starts at the bivouac
    }
  });
  return stages;
}

/** Vrai si un tronçon attend encore son routage. */
export function hasPending(state) {
  return state.segments.some(s => s.source === 'pending');
}

/** Pile annuler / rétablir de snapshots. */
export class EditHistory {
  constructor(initial, limit = 60) {
    this.stack = [cloneState(initial)];
    this.pos = 0;
    this.limit = limit;
  }

  get current() {
    return cloneState(this.stack[this.pos]);
  }

  push(state) {
    this.stack = this.stack.slice(0, this.pos + 1);
    this.stack.push(cloneState(state));
    if (this.stack.length > this.limit) this.stack.shift();
    this.pos = this.stack.length - 1;
  }

  /** Remplace l'état courant (fin d'un routage asynchrone de la même action). */
  replaceTop(state) {
    this.stack[this.pos] = cloneState(state);
  }

  canUndo() {
    return this.pos > 0;
  }

  canRedo() {
    return this.pos < this.stack.length - 1;
  }

  undo() {
    if (this.canUndo()) this.pos--;
    return this.current;
  }

  redo() {
    if (this.canRedo()) this.pos++;
    return this.current;
  }
}
