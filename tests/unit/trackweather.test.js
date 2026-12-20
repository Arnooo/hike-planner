import test from 'node:test';
import assert from 'node:assert/strict';

import { segmentHours, computeTimeline, timeAtKm, formatClock, formatDuration } from '../../src/js/timing.js';
import {
  pickTrackSamples,
  buildCombinedWeatherUrl,
  splitCombinedPayload,
  indexHourly,
  weatherAt,
  buildHourlyBuckets,
  windDirLabel,
  formatPointWeather,
  LAPSE_RATE_C_PER_M,
  MAX_TRACK_SAMPLES
} from '../../src/js/trackweather.js';
import { buildWeatherTimelineSvg, chartScales, windColor } from '../../src/js/weatherchart.js';
import { mapStageDates } from '../../src/js/dates.js';

// 2 days, 8 km each, flat then climbing 400 m on day 2
function makeProfile() {
  const pts = [];
  for (let i = 0; i <= 80; i++) {
    const km = i * 0.1;
    pts.push({ km, lat: 44 + km * 0.009, lon: 5, alt: 500, day: 1 });
  }
  for (let i = 1; i <= 80; i++) {
    const km = 8 + i * 0.1;
    pts.push({ km, lat: 44 + km * 0.009, lon: 5, alt: 500 + i * 5, day: 2 });
  }
  return pts;
}

function hourlyPayload({ dates, temp = h => 10, wind = () => [20, 270], rain = () => 0, snow = () => 0, elevation = 500 }) {
  const time = [];
  const v = {
    temperature_2m: [], apparent_temperature: [], cloud_cover: [], rain: [], showers: [],
    precipitation: [], snowfall: [], wind_speed_10m: [], wind_direction_10m: [], wind_gusts_10m: []
  };
  for (const d of dates) {
    for (let h = 0; h < 24; h++) {
      time.push(`${d}T${String(h).padStart(2, '0')}:00`);
      const [sp, dir] = wind(d, h);
      v.temperature_2m.push(temp(d, h));
      v.apparent_temperature.push(temp(d, h) - 3);
      v.cloud_cover.push(50);
      v.rain.push(rain(d, h));
      v.showers.push(0);
      v.precipitation.push(rain(d, h) + snow(d, h) / 7);
      v.snowfall.push(snow(d, h));
      v.wind_speed_10m.push(sp);
      v.wind_direction_10m.push(dir);
      v.wind_gusts_10m.push(sp * 1.6);
    }
  }
  return { elevation, hourly: { time, ...v } };
}

test('segmentHours follows DIN 33466', () => {
  assert.equal(segmentHours(4, 0, 0), 1);
  assert.equal(segmentHours(0, 300, 0), 1);
  assert.equal(segmentHours(4, 300, 0), 1.5); // max(1,1) + 1/2
  assert.equal(segmentHours(8, 300, 500, 1.25), (2 + 1) * 1.25);
});

test('computeTimeline restarts each day at the start hour', () => {
  const profile = makeProfile();
  const tl = computeTimeline(profile, { startHour: 8 });
  assert.equal(tl.days.length, 2);
  assert.equal(tl.days[0].startHour, 8);
  assert.ok(Math.abs(tl.days[0].endHour - 10) < 0.01); // 8 km flat = 2h
  assert.equal(tl.days[1].startHour, 8);
  // day 2: 8 km & +400 m -> max(2, 1.333) + 0.667 = 2.667 h
  assert.ok(Math.abs(tl.days[1].endHour - (8 + 2 + 400 / 300 / 2)) < 0.05);
  const slow = computeTimeline(profile, { startHour: 9, paceFactor: 1.25 });
  assert.ok(Math.abs(slow.days[0].endHour - 11.5) < 0.01);
  const t = timeAtKm(profile, tl, 4);
  assert.equal(t.day, 1);
  assert.ok(Math.abs(t.hour - 9) < 0.01);
  assert.equal(timeAtKm(profile, tl, 8.05).day, 2);
});

test('formatClock and formatDuration', () => {
  assert.equal(formatClock(8.5), '08:30');
  assert.equal(formatClock(25), '01:00 (+1j)');
  assert.equal(formatDuration(5.67), '5h40');
  assert.equal(formatClock(NaN), '--:--');
});

test('pickTrackSamples keeps start, bivouac, end and caps the count', () => {
  const profile = makeProfile();
  const samples = pickTrackSamples(profile, { stepKm: 2 });
  assert.equal(samples[0].km, 0);
  assert.equal(samples[samples.length - 1].km, profile[profile.length - 1].km);
  assert.ok(samples.some(s => Math.abs(s.km - 8) < 1e-9), 'bivouac sample at km 8');
  assert.ok(samples.length <= MAX_TRACK_SAMPLES);
  const long = [];
  for (let i = 0; i <= 3000; i++) long.push({ km: i * 0.05, lat: 44, lon: 5, alt: 100, day: 1 + Math.floor(i / 1000) });
  assert.ok(pickTrackSamples(long).length <= MAX_TRACK_SAMPLES);
});

test('buildCombinedWeatherUrl puts the reference first and keeps the Open-Meteo contract', () => {
  const url = buildCombinedWeatherUrl(
    { lat: 44.12, lon: 5.8, elevation: 1200 },
    [{ lat: 44.1, lon: 5.9, alt: 500 }, { lat: 44.2, lon: 5.85, alt: 1500 }]
  );
  const q = new URL(url).searchParams;
  assert.equal(q.get('latitude'), '44.12,44.1,44.2');
  assert.equal(q.get('elevation'), '1200,500,1500');
  assert.equal(q.get('forecast_days'), '16');
  assert.equal(q.get('timezone'), 'auto');
  assert.ok(q.get('hourly').includes('wind_direction_10m'));
  assert.ok(q.get('daily').includes('snowfall_sum'));
});

test('splitCombinedPayload handles array and single-object responses', () => {
  const arr = splitCombinedPayload([{ id: 'ref' }, { id: 's1' }, { id: 's2' }], 2);
  assert.equal(arr.ref.id, 'ref');
  assert.deepEqual(arr.samples.map(s => s.id), ['s1', 's2']);
  const one = splitCombinedPayload({ id: 'only' }, 3);
  assert.equal(one.ref.id, 'only');
  assert.equal(one.samples.length, 3);
});

test('weatherAt interpolates space/time, corrects altitude and averages wind as vectors', () => {
  const dates = ['2026-12-20'];
  const samples = [
    { km: 0, lat: 44, lon: 5, alt: 500, day: 1 },
    { km: 10, lat: 44.1, lon: 5, alt: 1500, day: 1 }
  ];
  const s0 = indexHourly(hourlyPayload({ dates, temp: (d, h) => 10 + h * 0.1, wind: () => [20, 350] }));
  const s1 = indexHourly(hourlyPayload({ dates, temp: (d, h) => 4 + h * 0.1, wind: () => [20, 10], rain: (d, h) => (h === 15 ? 2.4 : 0) }));
  const mid = weatherAt(samples, [s0, s1], 5, 1000, '2026-12-20', 14.5);
  // space: (11.45 + 5.45)/2 = 8.45 at sample alt 1000 -> no correction
  assert.ok(Math.abs(mid.tempC - 8.45) < 1e-6, mid.tempC);
  // wind 350° and 10° average to ~0° (north), not 180°
  assert.ok(mid.windDirDeg < 1 || mid.windDirDeg > 359, mid.windDirDeg);
  assert.ok(Math.abs(mid.windKmh - 20 * Math.cos(Math.PI / 18)) < 0.01);
  assert.equal(windDirLabel(mid.windDirDeg), 'N');
  // altitude correction: same position, 200 m higher -> 1.3 °C colder
  const higher = weatherAt(samples, [s0, s1], 5, 1200, '2026-12-20', 14.5);
  assert.ok(Math.abs(mid.tempC - higher.tempC - 200 * LAPSE_RATE_C_PER_M) < 1e-9);
  // precipitation of the hour 14:00-15:00 is the value stamped 15:00 (nearest sample)
  const wet = weatherAt(samples, [s0, s1], 9, 1400, '2026-12-20', 14.2);
  assert.equal(wet.rainMm, 2.4);
  // outside the forecast window -> null
  assert.equal(weatherAt(samples, [s0, s1], 5, 1000, '2027-01-30', 12), null);
});

test('buildHourlyBuckets covers each walking hour and summarizes bivouac nights', () => {
  const profile = makeProfile();
  const tl = computeTimeline(profile, { startHour: 8 });
  const stageDates = mapStageDates('2026-12-20', 2);
  const dates = ['2026-12-20', '2026-12-21'];
  const samples = pickTrackSamples(profile, { stepKm: 4 });
  const series = samples.map(() => indexHourly(hourlyPayload({
    dates,
    temp: (d, h) => (h < 7 ? -4 : 6),
    snow: (d, h) => (d === '2026-12-21' && h === 10 ? 1.5 : 0)
  })));
  const { buckets, nights } = buildHourlyBuckets(profile, tl, stageDates, samples, series);
  const d1 = buckets.filter(b => b.day === 1);
  const d2 = buckets.filter(b => b.day === 2);
  assert.deepEqual(d1.map(b => b.hour), [8, 9]);
  assert.deepEqual(d2.map(b => b.hour), [8, 9, 10]);
  assert.ok(Math.abs(d1[0].kmStart) < 1e-9 && Math.abs(d1[1].kmEnd - 8) < 0.05);
  assert.ok(d2.every(b => b.dateISO === '2026-12-21'));
  assert.equal(d2.find(b => b.hour === 9).weather.snowCm, 1.5); // 09-10h bucket = value stamped 10:00
  assert.equal(nights.length, 1);
  assert.equal(nights[0].minTempC, -4);
  assert.ok(Math.abs(nights[0].km - 8) < 1e-9);
});

test('formatPointWeather renders a compact French readout', () => {
  const txt = formatPointWeather(
    { tempC: -3.24, apparentC: -9, windKmh: 35, gustKmh: 60, windDirDeg: 315, rainMm: 0, snowCm: 0.5 },
    { clock: '14:20', alt: 1650 }
  );
  assert.match(txt, /^14:20 · 1\s?650 m · -3,2 °C \(ress\. -9\) · vent NO 35 km\/h \(raf\. 60\) · neige 0,5 cm\/h$/);
  assert.match(formatPointWeather({ tempC: 5, windKmh: 5, gustKmh: 6, windDirDeg: 90, rainMm: 0, snowCm: 0 }), /sec$/);
  assert.equal(formatPointWeather(null), '');
});

test('weather timeline SVG draws bars, temperature curve, wind arrows and nights', () => {
  const buckets = [
    { day: 1, hour: 8, kmStart: 0, kmEnd: 4, kmMid: 2, weather: { tempC: -2, rainMm: 1.2, snowCm: 0.8, windKmh: 25, gustKmh: 45, windDirDeg: 300 } },
    { day: 1, hour: 9, kmStart: 4, kmEnd: 8, kmMid: 6, weather: { tempC: 3, rainMm: 0, snowCm: 0, windKmh: 10, gustKmh: 15, windDirDeg: 280 } },
    { day: 2, hour: 8, kmStart: 8, kmEnd: 12, kmMid: 10, weather: { tempC: 1, rainMm: 0, snowCm: 0, windKmh: 70, gustKmh: 90, windDirDeg: 0 } },
    { day: 2, hour: 9, kmStart: 12, kmEnd: 16, kmMid: 14, weather: null }
  ];
  const svg = buildWeatherTimelineSvg({
    buckets,
    nights: [{ night: 1, km: 8, alt: 900, minTempC: -6.4, maxGustKmh: 50, rainMm: 0, snowCm: 0 }],
    days: [{ day: 1, startKm: 0, endKm: 8 }, { day: 2, startKm: 8, endKm: 16 }],
    width: 600,
    height: 110,
    xScale: km => 42 + km * 30,
    padLeft: 42,
    padRight: 14
  });
  assert.equal((svg.match(/class="wx-rain"/g) || []).length, 1);
  assert.equal((svg.match(/class="wx-snow"/g) || []).length, 1);
  assert.equal((svg.match(/class="wx-temp"/g) || []).length, 1); // day 2 has a single valid point
  assert.equal((svg.match(/class="wx-wind"/g) || []).length, 3);
  assert.ok(svg.includes('☾ -6°'));
  assert.ok(svg.includes('id="wx-hover-line"'));
  assert.equal(buildWeatherTimelineSvg({ buckets: [], width: 10, height: 10 }), '');
});

test('chart scales keep a minimum span and include 0 mm', () => {
  const s = chartScales([{ weather: { tempC: 5, rainMm: 0, snowCm: 0 } }], 20, 100);
  assert.ok(s.tMax - s.tMin >= 6);
  assert.equal(s.pMax, 2);
  assert.equal(s.yPrecip(0), 100);
  assert.equal(windColor(10), '#16a34a');
  assert.equal(windColor(75), '#b91c1c');
});

test('buckets of later days start at the bivouac (no overlap at day boundaries)', () => {
  const profile = makeProfile();
  const tl = computeTimeline(profile, { startHour: 8 });
  const dates = ['2026-12-20', '2026-12-21'];
  const samples = pickTrackSamples(profile, { stepKm: 4 });
  const series = samples.map(() => indexHourly(hourlyPayload({ dates })));
  const { buckets } = buildHourlyBuckets(profile, tl, mapStageDates('2026-12-20', 2), samples, series);
  const d2 = buckets.filter(b => b.day === 2);
  assert.ok(Math.abs(d2[0].kmStart - 8) < 1e-9, `day 2 starts at the bivouac, got ${d2[0].kmStart}`);
  for (let i = 1; i < buckets.length; i++) {
    assert.ok(buckets[i].kmStart >= buckets[i - 1].kmEnd - 1e-6, 'buckets are ordered along the track');
    assert.ok(buckets[i].kmEnd > buckets[i].kmStart, 'buckets have a positive length');
  }
});

test('track weather request stays within Open-Meteo fair-use weights (≤ 10 hourly variables)', async () => {
  const { TRACK_HOURLY_VARS } = await import('../../src/js/trackweather.js');
  assert.ok(TRACK_HOURLY_VARS.length <= 10, `${TRACK_HOURLY_VARS.length} hourly variables`);
  assert.ok(MAX_TRACK_SAMPLES <= 16);
});

test('days without forecast get a note and separators are identifiable', () => {
  const buckets = [
    { day: 1, hour: 8, kmStart: 0, kmEnd: 4, kmMid: 2, weather: { tempC: 3, rainMm: 0, snowCm: 0, windKmh: 10, gustKmh: 12, windDirDeg: 90 } },
    { day: 1, hour: 9, kmStart: 4, kmEnd: 8, kmMid: 6, weather: { tempC: 4, rainMm: 0, snowCm: 0, windKmh: 10, gustKmh: 12, windDirDeg: 90 } },
    { day: 2, hour: 8, kmStart: 8, kmEnd: 12, kmMid: 10, weather: null },
    { day: 2, hour: 9, kmStart: 12, kmEnd: 16, kmMid: 14, weather: null }
  ];
  const svg = buildWeatherTimelineSvg({
    buckets,
    days: [{ day: 1, startKm: 0, endKm: 8 }, { day: 2, startKm: 8, endKm: 16 }],
    dayNotes: { 1: 'ignored (has weather)', 2: 'Hors fenêtre (16 j)' },
    width: 600,
    height: 110,
    xScale: km => 42 + km * 30,
    padLeft: 42,
    padRight: 14
  });
  assert.equal((svg.match(/class="wx-day-note"/g) || []).length, 1);
  assert.ok(svg.includes('J2 · Hors fenêtre (16 j)'));
  assert.ok(/class="wx-daysep" data-day="2" x1="282.0"/.test(svg));
  assert.ok(svg.includes('>8h<') && svg.includes('>9h<'), 'passage hours are still shown without weather');
});
