import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PERTUIS_COORDS,
  LURE_GEOPORTAIL_J1,
  LURE_GEOPORTAIL_J2,
  LURE_GEOPORTAIL_J3,
  LOOPS,
  getLoopById
} from '../../src/js/loops.js';
import { haversineKm } from '../../src/js/geo.js';

test('PERTUIS_COORDS points to Pertuis in Provence', () => {
  assert.deepEqual(PERTUIS_COORDS, [43.6945, 5.5030]);
});

test('LURE_GEOPORTAIL_J1/J2/J3 have exact point counts and valid [lat, lon, alt] tuples', () => {
  assert.equal(LURE_GEOPORTAIL_J1.length, 70);
  assert.equal(LURE_GEOPORTAIL_J2.length, 74);
  assert.equal(LURE_GEOPORTAIL_J3.length, 69);

  for (const track of [LURE_GEOPORTAIL_J1, LURE_GEOPORTAIL_J2, LURE_GEOPORTAIL_J3]) {
    for (const pt of track) {
      assert.equal(pt.length, 3);
      const [lat, lon, alt] = pt;
      assert.ok(Number.isFinite(lat) && lat > 43 && lat < 45);
      assert.ok(Number.isFinite(lon) && lon > 5 && lon < 7);
      assert.ok(Number.isFinite(alt) && alt > 0);
    }
  }
});

test('LOOPS defines all 6 expected 3-day loops with valid metadata and stages', () => {
  assert.equal(LOOPS.length, 6);
  const ids = LOOPS.map(l => l.id);
  assert.deepEqual(ids, ['lure', 'mourre_negre', 'digne', 'baronnies', 'maures', 'nesque']);
  assert.equal(new Set(ids).size, 6);

  for (const loop of LOOPS) {
    assert.ok(loop.shortName.length > 0);
    assert.ok(loop.title.length > 0);
    assert.ok(loop.subtitle.length > 0);
    assert.ok(loop.driveTime.length > 0);
    assert.ok(loop.coldBadge?.text && loop.coldBadge?.cls);
    assert.ok(loop.globalColor.startsWith('#'));
    assert.ok(loop.tips.length > 0);

    assert.equal(loop.start.coords.length, 3);
    assert.equal(loop.summit.coords.length, 3);

    assert.equal(loop.bivouacs.length, 2);
    assert.deepEqual(loop.bivouacs.map(b => b.num), [1, 2]);
    for (const biv of loop.bivouacs) {
      assert.equal(biv.coords.length, 3);
      assert.ok(biv.name.length > 0 && biv.desc.length > 0);
    }

    assert.equal(loop.stagesDef.length, 3);
    assert.deepEqual(loop.stagesDef.map(s => s.day), [1, 2, 3]);
    assert.deepEqual(loop.stagesDef.map(s => s.color), ['#2563eb', '#ea580c', '#16a34a']);
    for (const stage of loop.stagesDef) {
      assert.ok(stage.waypoints.length >= 2);
    }
  }
});

test('all loops close seamlessly across stages (exact for dynamic loops, <0.2km for Lure static)', () => {
  for (const loop of LOOPS) {
    const [s1, s2, s3] = loop.stagesDef;
    if (loop.useStaticGeojson) {
      assert.ok(loop.id === 'lure');
      const d12 = haversineKm(
        s1.staticPoints.at(-1)[0],
        s1.staticPoints.at(-1)[1],
        s2.staticPoints[0][0],
        s2.staticPoints[0][1]
      );
      const d23 = haversineKm(
        s2.staticPoints.at(-1)[0],
        s2.staticPoints.at(-1)[1],
        s3.staticPoints[0][0],
        s3.staticPoints[0][1]
      );
      const d31 = haversineKm(
        s3.staticPoints.at(-1)[0],
        s3.staticPoints.at(-1)[1],
        s1.staticPoints[0][0],
        s1.staticPoints[0][1]
      );
      assert.ok(d12 < 0.2, `Lure J1->J2 gap too large: ${d12}`);
      assert.ok(d23 < 0.2, `Lure J2->J3 gap too large: ${d23}`);
      assert.ok(d31 < 0.2, `Lure J3->J1 gap too large: ${d31}`);
    } else {
      assert.deepEqual(s1.waypoints.at(-1), s2.waypoints[0]);
      assert.deepEqual(s2.waypoints.at(-1), s3.waypoints[0]);
      assert.deepEqual(s3.waypoints.at(-1), s1.waypoints[0]);
    }
  }
});

test('getLoopById returns matching loop or null', () => {
  for (const loop of LOOPS) {
    assert.equal(getLoopById(loop.id), loop);
  }
  assert.equal(getLoopById('unknown'), null);
  assert.equal(getLoopById(''), null);
  assert.equal(getLoopById(undefined), null);
});
