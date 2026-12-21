import test from 'node:test';
import assert from 'node:assert/strict';

import {
  douglasPeucker,
  initFromRouted,
  splitTrackAtControlPoints,
  nearestOnTrack,
  insertViaPoint,
  moveControlPoint,
  removeControlPoint,
  setControlPointKind,
  applyRoute,
  toStages,
  dayCount,
  segmentDays,
  hasPending,
  EditHistory,
  MAX_EDIT_DAYS
} from '../../src/js/trackedit.js';
import { routeBetween, densifyStraight, clearRouteCache } from '../../src/js/routing.js';
import { finalizeRoutedLoop } from '../../src/js/geo.js';

// 2-day zig-zag track (day 1: 0 -> 0.1° east, day 2: back north-east)
function makeRouted() {
  const s1 = [];
  for (let i = 0; i <= 40; i++) s1.push([44 + (i % 2 ? 0.002 : 0) + (i > 20 ? (i - 20) * 0.002 : 0), 5 + i * 0.0025, 500 + i * 10]);
  const s2 = [s1[s1.length - 1]];
  for (let i = 1; i <= 40; i++) s2.push([s1[40][0] + i * 0.002, s1[40][1] + i * 0.001, 900 - i * 5]);
  const loop = { summit: { name: 'Sommet', coords: [0, 0, 0], desc: '' }, bivouacs: [] };
  return finalizeRoutedLoop(loop, [
    { day: 1, color: '#2563eb', title: 'J1', points: s1 },
    { day: 2, color: '#ea580c', title: 'J2', points: s2 }
  ], 'test', 'cls');
}

function trackLength(state) {
  return state.segments.reduce((n, s) => n + s.points.length - 1, 0);
}

test('douglasPeucker keeps the ends and the corners', () => {
  const pts = [[44, 5], [44, 5.01], [44, 5.02], [44.02, 5.02], [44.04, 5.02]];
  assert.deepEqual(douglasPeucker(pts, 0.05), [0, 2, 4]);
  assert.deepEqual(douglasPeucker([[44, 5], [44.1, 5]], 0.1), [0, 1]);
});

test('initFromRouted: start, vias, bivouac at the day boundary, end — geometry preserved', () => {
  const routed = makeRouted();
  const st = initFromRouted(routed);
  const kinds = st.controlPoints.map(c => c.kind);
  assert.equal(kinds[0], 'start');
  assert.equal(kinds.at(-1), 'end');
  assert.equal(kinds.filter(k => k === 'bivouac').length, 1);
  assert.equal(dayCount(st), 2);
  assert.equal(st.segments.length, st.controlPoints.length - 1);
  assert.equal(trackLength(st), 80, 'no point lost when cutting the track');
  for (let k = 0; k < st.segments.length - 1; k++) {
    assert.deepEqual(st.segments[k].points.at(-1).slice(0, 2), st.segments[k + 1].points[0].slice(0, 2));
  }
  const bivIdx = kinds.indexOf('bivouac');
  const end1 = routed.stages[0].points.at(-1);
  assert.deepEqual([st.controlPoints[bivIdx].lat, st.controlPoints[bivIdx].lon], [end1[0], end1[1]]);
  assert.ok(st.controlPoints.length <= 2 * 8, 'at most 8 control points per day');
});

test('stages rebuilt from the edit state are identical to the original days', () => {
  const routed = makeRouted();
  const stages = toStages(initFromRouted(routed), ['Jour A', 'Jour B']);
  assert.equal(stages.length, 2);
  assert.equal(stages[0].title, 'Jour A');
  assert.deepEqual(stages[0].points.map(p => p.slice(0, 2)), routed.stages[0].points.map(p => p.slice(0, 2)));
  assert.deepEqual(stages[1].points.at(-1).slice(0, 2), routed.stages[1].points.at(-1).slice(0, 2));
  assert.deepEqual(stages[1].points[0], stages[0].points.at(-1), 'day 2 starts at the bivouac');
});

test('saved control points are reused to cut the track', () => {
  const routed = makeRouted();
  const saved = initFromRouted(routed).controlPoints.filter((c, i, all) => c.kind !== 'via' || i === 2);
  const st = initFromRouted(routed, saved);
  assert.deepEqual(st.controlPoints.map(c => c.kind), saved.map(c => c.kind));
  assert.equal(trackLength(st), 80);
  const segs = splitTrackAtControlPoints(routed.stages[0].points, [
    { lat: 44, lon: 5, kind: 'start' }, { lat: 44.0, lon: 5.05, kind: 'end' }
  ]);
  assert.equal(segs.length, 1);
});

test('tap on the track adds a via point without re-routing', () => {
  const st = initFromRouted(makeRouted());
  const p = st.segments[0].points[1];
  const hit = nearestOnTrack(st, p[0] + 0.0001, p[1]);
  assert.equal(hit.segIndex, 0);
  assert.ok(hit.distM < 15, hit.distM);
  const { state, index } = insertViaPoint(st, p[0] + 0.0001, p[1]);
  assert.equal(index, 1);
  assert.equal(state.controlPoints.length, st.controlPoints.length + 1);
  assert.equal(state.controlPoints[1].kind, 'via');
  assert.equal(trackLength(state), trackLength(st) + 1, 'split adds the projected point once per side');
  assert.ok(!hasPending(state));
  assert.equal(st.controlPoints.length + 1, state.controlPoints.length, 'input state untouched');
});

test('dragging a point marks both neighbour segments for routing; routing snaps them back', () => {
  const st = initFromRouted(makeRouted());
  const { state, dirty } = moveControlPoint(st, 1, 44.05, 5.03);
  assert.deepEqual(dirty, [0, 1]);
  assert.ok(hasPending(state));
  assert.equal(state.segments[0].points.length, 2);
  const routed = applyRoute(state, 0, [[44.0001, 5.0001, 500], [44.03, 5.02, 700], [44.0499, 5.0301, 800]], 'brouter');
  assert.equal(routed.segments[0].source, 'brouter');
  assert.deepEqual([routed.controlPoints[1].lat, routed.controlPoints[1].lon], [44.0499, 5.0301]);
  const dragStart = moveControlPoint(st, 0, 44.01, 5.0);
  assert.deepEqual(dragStart.dirty, [0]);
});

test('removing a via point merges two segments; start and end cannot be removed', () => {
  const st = initFromRouted(makeRouted());
  const { state, dirty } = removeControlPoint(st, 1);
  assert.deepEqual(dirty, [0]);
  assert.equal(state.controlPoints.length, st.controlPoints.length - 1);
  assert.equal(state.segments.length, st.segments.length - 1);
  assert.equal(removeControlPoint(st, 0).state, st);
  assert.equal(removeControlPoint(st, st.controlPoints.length - 1).dirty.length, 0);
});

test('via ⇄ bivouac adds / removes a day (max 14 days)', () => {
  const st = initFromRouted(makeRouted());
  const viaIdx = st.controlPoints.findIndex(c => c.kind === 'via');
  const more = setControlPointKind(st, viaIdx, 'bivouac');
  assert.equal(dayCount(more), 3);
  assert.equal(toStages(more).length, 3);
  assert.deepEqual(segmentDays(more).slice(0, viaIdx + 1).at(-1), 2 - (viaIdx === 0 ? 1 : 0) || segmentDays(more)[viaIdx]);
  const bivIdx = st.controlPoints.findIndex(c => c.kind === 'bivouac');
  assert.equal(dayCount(setControlPointKind(st, bivIdx, 'via')), 1);
  assert.equal(setControlPointKind(st, 0, 'bivouac'), null);
  const crowded = { ...st, controlPoints: st.controlPoints.map((c, i) => (i > 0 && i < st.controlPoints.length - 1 ? { ...c, kind: 'bivouac' } : c)) };
  if (dayCount(crowded) >= MAX_EDIT_DAYS) assert.equal(setControlPointKind(crowded, viaIdx, 'bivouac'), null);
});

test('history: push, undo, redo, replaceTop', () => {
  const st = initFromRouted(makeRouted());
  const h = new EditHistory(st);
  assert.ok(!h.canUndo());
  const a = insertViaPoint(st, st.segments[0].points[3][0], st.segments[0].points[3][1]).state;
  h.push(a);
  assert.equal(h.current.controlPoints.length, st.controlPoints.length + 1);
  h.replaceTop({ ...a, controlPoints: a.controlPoints.map(c => ({ ...c, lat: c.lat + 0 })) });
  assert.equal(h.undo().controlPoints.length, st.controlPoints.length);
  assert.ok(h.canRedo());
  assert.equal(h.redo().controlPoints.length, st.controlPoints.length + 1);
  h.undo();
  h.push(st);
  assert.ok(!h.canRedo(), 'a new action clears the redo branch');
});

// ---------------------------------------------------------------- routing cascade
function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return handler(String(url));
  };
  return fn(calls).finally(() => {
    globalThis.fetch = original;
  });
}
const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });

test('routeBetween uses BRouter first and caches it', async () => {
  clearRouteCache();
  await withFetch(url => {
    if (url.includes('brouter')) {
      return json({ features: [{ geometry: { coordinates: [[5, 44, 500], [5.01, 44.01, 600]] } }] });
    }
    throw new Error(`unexpected ${url}`);
  }, async calls => {
    const r = await routeBetween([44, 5], [44.01, 5.01]);
    assert.equal(r.source, 'brouter');
    assert.deepEqual(r.points[1], [44.01, 5.01, 600]);
    await routeBetween([44, 5], [44.01, 5.01]);
    assert.equal(calls.length, 1, 'cached');
  });
});

test('routeBetween falls back to IGN, then to a straight line with IGN altitudes (not cached)', async () => {
  clearRouteCache();
  await withFetch(url => {
    if (url.includes('brouter')) return json({}, 503);
    if (url.includes('itineraire')) return json({ geometry: { coordinates: [[5, 44], [5.005, 44.005], [5.01, 44.01]] } });
    if (url.includes('elevation.json')) {
      const n = url.split('lat=')[1].split('&')[0].split('|').length;
      return json({ elevations: Array.from({ length: n }, (_, i) => 700 + i) });
    }
    throw new Error(url);
  }, async () => {
    const r = await routeBetween([44, 5], [44.01, 5.01]);
    assert.equal(r.source, 'ign');
    assert.equal(r.points[0][2], 700);
  });
  clearRouteCache();
  await withFetch(url => {
    if (url.includes('elevation.json')) {
      const n = url.split('lat=')[1].split('&')[0].split('|').length;
      return json({ elevations: Array.from({ length: n }, () => 1234) });
    }
    return json({}, 500);
  }, async calls => {
    const r = await routeBetween([44, 5], [44.01, 5]);
    assert.equal(r.source, 'straight');
    assert.ok(r.points.length > 20, 'densified every ~50 m');
    assert.ok(r.points.every(p => p[2] === 1234));
    const before = calls.length;
    await routeBetween([44, 5], [44.01, 5]);
    assert.ok(calls.length > before, 'degraded result is not cached');
  });
  assert.equal(densifyStraight([44, 5], [44, 5]).length, 2);
});
