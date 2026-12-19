import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROFILE_PADDING,
  haversineKm,
  computeStatsFromPoints,
  finalizeRoutedLoop,
  computeProfileBounds,
  computeStageKmSpans,
  buildProfileDaySegments,
  buildSvgAreaPath,
  buildSvgLinePath,
  hoverClientXToKm,
  interpolateProfileAtKm,
  escapeXml,
  buildGpxXml,
  getGpxFilename
} from '../../src/js/geo.js';
import { getLoopById } from '../../src/js/loops.js';

test('haversineKm satisfies identity, symmetry, and geographic distances', () => {
  assert.equal(haversineKm(44.1, 5.8, 44.1, 5.8), 0);

  const dAB = haversineKm(43.6945, 5.5030, 44.1227, 5.8029);
  const dBA = haversineKm(44.1227, 5.8029, 43.6945, 5.5030);
  assert.ok(Math.abs(dAB - dBA) < 1e-12);
  assert.ok(dAB > 52 && dAB < 54, `Pertuis->Lure expected ~53 km, got ${dAB}`);

  const oneDegLat = haversineKm(44, 5, 45, 5);
  assert.ok(Math.abs(oneDegLat - 111.19) < 0.5);

  // Antipodal points must remain finite (clamped a in [0, 1])
  const antipode = haversineKm(44.1, 5.8, -44.1, -174.2);
  assert.ok(Number.isFinite(antipode) && antipode > 20000 && antipode < 20030);
});

test('computeStatsFromPoints handles empty, single, flat, and 2.5m hysteresis boundary', () => {
  assert.deepEqual(computeStatsFromPoints([]), {
    distanceKm: 0,
    dPlus: 0,
    dMinus: 0,
    altMin: 0,
    altMax: 0
  });

  assert.deepEqual(computeStatsFromPoints([{ lat: 44.1, lon: 5.8, alt: 1200 }]), {
    distanceKm: 0,
    dPlus: 0,
    dMinus: 0,
    altMin: 1200,
    altMax: 1200
  });

  // Noise strictly within (-2.5, +2.5) around ref 100 must yield 0 D+/D-
  const noiseStats = computeStatsFromPoints([
    { lat: 44.1, lon: 5.8, alt: 100 },
    { lat: 44.101, lon: 5.8, alt: 102.4 },
    { lat: 44.102, lon: 5.8, alt: 97.6 },
    { lat: 44.103, lon: 5.8, alt: 101.9 },
    { lat: 44.104, lon: 5.8, alt: 100 }
  ]);
  assert.equal(noiseStats.dPlus, 0);
  assert.equal(noiseStats.dMinus, 0);
  assert.ok(noiseStats.distanceKm > 0);

  // Exact +/- 2.5m threshold triggers update
  const exactStats = computeStatsFromPoints([
    { lat: 44.1, lon: 5.8, alt: 100 },
    { lat: 44.101, lon: 5.8, alt: 102.5 },
    { lat: 44.102, lon: 5.8, alt: 100.0 }
  ]);
  assert.equal(exactStats.dPlus, 3);
  assert.equal(exactStats.dMinus, 3);

  // Gradual drift retains reference until cumulative delta >= 2.5m
  const driftStats = computeStatsFromPoints([
    { lat: 44.1, lon: 5.8, alt: 100 },
    { lat: 44.101, lon: 5.8, alt: 101.2 },
    { lat: 44.102, lon: 5.8, alt: 102.4 },
    { lat: 44.103, lon: 5.8, alt: 103.0 }
  ]);
  assert.equal(driftStats.dPlus, 3);
  assert.equal(driftStats.dMinus, 0);
  assert.equal(driftStats.altMin, 100);
  assert.equal(driftStats.altMax, 103);
});

test('finalizeRoutedLoop matches Lure baseline stats and does not mutate input stages', () => {
  const lure = getLoopById('lure');
  assert.ok(lure);

  const inputStages = lure.stagesDef.map(s => ({
    day: s.day,
    color: s.color,
    title: s.title,
    durationDry: s.durationDry,
    durationWinter: s.durationWinter,
    points: s.staticPoints
  }));

  const routed = finalizeRoutedLoop(lure, inputStages, 'Trace Géoportail', 'bg-sky-100');

  // Verify input stages were not mutated
  for (const s of inputStages) {
    assert.equal(s.stats, undefined);
  }

  assert.equal(routed.profile.length, 211);
  assert.ok(Math.abs(routed.stats.distanceKm - 40.51449724132968) < 1e-6);
  assert.equal(routed.stats.dPlus, 2631);
  assert.equal(routed.stats.dMinus, 2630);
  assert.equal(routed.stats.altMin, 494);
  assert.equal(routed.stats.altMax, 1821);

  assert.equal(routed.bivouacSnapped.length, 2);
  assert.deepEqual(routed.bivouacSnapped[0].coords, [44.11228, 5.85493, 1569]);
  assert.deepEqual(routed.bivouacSnapped[1].coords, [44.13431, 5.82255, 1147]);
  assert.equal(routed.summitSnapped.coords[2], 1821);
  assert.ok(Math.abs(routed.summitSnapped.km - 14.39429) < 0.01);

  const spans = computeStageKmSpans(routed);
  assert.equal(spans.length, 3);
  const fractionSum = spans.reduce((acc, sp) => acc + sp.fraction, 0);
  assert.ok(Math.abs(fractionSum - 1) < 1e-12);
});

test('escapeXml escapes XML special characters while preserving UTF-8 accents', () => {
  assert.equal(escapeXml(`A < B & C > D "E" 'F'`), 'A &lt; B &amp; C &gt; D &quot;E&quot; &apos;F&apos;');
  assert.equal(escapeXml('Crête & Vallée — L’Été'), 'Crête &amp; Vallée — L’Été');
  assert.equal(escapeXml(''), '');
  assert.equal(escapeXml(null), '');
  assert.equal(escapeXml(undefined), '');
});

test('buildGpxXml generates valid GPX 1.1 with 4 wpt, 3 trkseg, 213 trkpt, and escaped metadata', () => {
  const lure = getLoopById('lure');
  const stages = lure.stagesDef.map(s => ({
    day: s.day,
    color: s.color,
    title: s.title,
    points: s.staticPoints
  }));
  const routed = finalizeRoutedLoop(lure, stages, 'Trace & Géoportail <test>', 'cls');

  const gpx = buildGpxXml(
    { ...lure, title: 'Lure & <Crête> "Test" \'1\'' },
    routed
  );

  assert.ok(gpx.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(gpx.includes('<gpx version="1.1" creator="7 Boucles Rando IGN" xmlns="http://www.topografix.com/GPX/1/1">'));
  assert.ok(gpx.includes('<name>Lure &amp; &lt;Crête&gt; &quot;Test&quot; &apos;1&apos;</name>'));
  assert.ok(gpx.includes('Trace &amp; Géoportail &lt;test&gt;'));

  const wptMatches = gpx.match(/<wpt /g) || [];
  const trksegMatches = gpx.match(/<trkseg>/g) || [];
  const trkptMatches = gpx.match(/<trkpt /g) || [];

  assert.equal(wptMatches.length, 4);
  assert.equal(trksegMatches.length, 3);
  assert.equal(trkptMatches.length, 70 + 74 + 69);
  assert.equal(getGpxFilename('lure'), 'boucle_lure_sentiers_reels.gpx');
});

test('SVG profile bounds, downsampling, hoverClientXToKm, and interpolateProfileAtKm', () => {
  const lure = getLoopById('lure');
  const stages = lure.stagesDef.map(s => ({
    day: s.day,
    color: s.color,
    title: s.title,
    points: s.staticPoints
  }));
  const routed = finalizeRoutedLoop(lure, stages, 'Trace Géoportail', 'cls');

  const bounds = computeProfileBounds(routed, 856, 168);
  assert.equal(bounds.padLeft, PROFILE_PADDING.left);
  assert.equal(bounds.padRight, PROFILE_PADDING.right);
  assert.equal(bounds.plotW, 800);
  assert.equal(bounds.minAlt, 400);
  assert.equal(bounds.maxAlt, 2000);
  assert.equal(bounds.xScale(0), PROFILE_PADDING.left);
  assert.equal(bounds.xScale(bounds.maxKm), 856 - PROFILE_PADDING.right);

  // hoverClientXToKm clamping & midpoint
  assert.equal(hoverClientXToKm({ clientX: 0, rectLeft: 100, width: 856, maxKm: 40 }), 0);
  assert.equal(hoverClientXToKm({ clientX: 2000, rectLeft: 100, width: 856, maxKm: 40 }), 40);
  const midClientX = 100 + PROFILE_PADDING.left + 400;
  assert.equal(hoverClientXToKm({ clientX: midClientX, rectLeft: 100, width: 856, maxKm: 40 }), 20);
  assert.equal(hoverClientXToKm({ clientX: 150, rectLeft: 100, width: 40, maxKm: 40 }), 0);

  // interpolateProfileAtKm edge cases & interpolation
  assert.equal(interpolateProfileAtKm([], 5), null);
  const single = interpolateProfileAtKm([{ km: 0, lat: 44, lon: 5.5, alt: 500.4, day: 1 }], 10);
  assert.deepEqual(single, { km: 0, alt: 500, lat: 44, lon: 5.5, day: 1, slopePct: 0, slopeStr: '0%' });

  const synthetic = [
    { km: 0, lat: 44.0, lon: 5.0, alt: 500, day: 1 },
    { km: 1, lat: 44.1, lon: 5.2, alt: 600, day: 1 },
    { km: 2, lat: 44.2, lon: 5.4, alt: 500, day: 2 }
  ];
  const atStart = interpolateProfileAtKm(synthetic, -5);
  assert.equal(atStart.km, 0);
  assert.equal(atStart.day, 1);

  const atMid = interpolateProfileAtKm(synthetic, 0.5);
  assert.equal(atMid.alt, 550);
  assert.ok(Math.abs(atMid.lat - 44.05) < 1e-9);
  assert.ok(Math.abs(atMid.lon - 5.1) < 1e-9);
  assert.equal(atMid.day, 1);

  const inDay2 = interpolateProfileAtKm(synthetic, 1.5);
  assert.equal(inDay2.day, 2);
  assert.equal(inDay2.alt, 550);

  const flat = interpolateProfileAtKm(
    [
      { km: 0, lat: 44, lon: 5, alt: 500, day: 1 },
      { km: 0.005, lat: 44, lon: 5, alt: 510, day: 1 }
    ],
    0.0025
  );
  assert.equal(flat.slopePct, 0);
  assert.equal(flat.slopeStr, '0%');

  // Slope positive/negative on Lure ascent and descent
  const climb = interpolateProfileAtKm(routed.profile, 2.0);
  assert.ok(climb.slopePct > 0);
  assert.ok(climb.slopeStr.startsWith('+'));

  const descent = interpolateProfileAtKm(routed.profile, 22.0);
  assert.ok(descent.slopePct < 0);
  assert.ok(descent.slopeStr.startsWith('-'));

  // Day segmentation preserves continuity across >350 points
  const largePts = Array.from({ length: 750 }, (_, i) => ({
    km: i * 0.1,
    lat: 44 + i * 0.0001,
    lon: 5.5,
    alt: 500 + (i % 100),
    day: i < 250 ? 1 : i < 500 ? 2 : 3
  }));
  const segs = buildProfileDaySegments(largePts, routed.stages, 350);
  assert.equal(segs.length, 3);
  assert.ok(segs[0].pts.length < 250);
  assert.equal(segs[1].pts[0], segs[0].pts.at(-1));
  assert.equal(segs[2].pts[0], segs[1].pts.at(-1));

  assert.ok(buildSvgLinePath(segs[0].pts, bounds.xScale, bounds.yScale).startsWith('M '));
  assert.ok(buildSvgAreaPath(segs[0].pts, bounds.xScale, bounds.yScale, bounds.minAlt).endsWith(' Z'));
});

test('T5-U-03: antipodal/pole-to-pole haversineKm and negative-elevation stats + computeProfileBounds', () => {
  // Pole-to-pole & equatorial antipodes (~pi * R = ~20015.09 km)
  const poleToPole = haversineKm(90, 0, -90, 0);
  const eqAntipode = haversineKm(0, 0, 0, 180);
  assert.ok(Number.isFinite(poleToPole) && Math.abs(poleToPole - Math.PI * 6371) < 1e-6);
  assert.ok(Number.isFinite(eqAntipode) && Math.abs(eqAntipode - Math.PI * 6371) < 1e-6);

  // Negative elevations (e.g., Dead Sea depression -420 m .. -150 m)
  const negPts = [
    { lat: 31.5, lon: 35.4, alt: -420 },
    { lat: 31.55, lon: 35.42, alt: -300 },
    { lat: 31.6, lon: 35.45, alt: -150 }
  ];
  const negStats = computeStatsFromPoints(negPts);
  assert.equal(negStats.altMin, -420);
  assert.equal(negStats.altMax, -150);
  assert.equal(negStats.dPlus, 270);
  assert.equal(negStats.dMinus, 0);

  const bounds = computeProfileBounds({ stats: { distanceKm: 20, altMin: -420, altMax: -150 } }, 800, 140);
  assert.equal(bounds.minAlt, -500);
  assert.equal(bounds.maxAlt, 0);
  assert.ok(Object.is(bounds.maxAlt, 0), 'Expected +0 for maxAlt');
  assert.ok(bounds.minAlt <= -420 && bounds.maxAlt >= -150);
  assert.ok(bounds.yScale(-150) < bounds.yScale(-420), 'Higher elevation must map to smaller SVG y');
  assert.ok(bounds.yScale(-420) <= bounds.padTop + bounds.plotH);
});

