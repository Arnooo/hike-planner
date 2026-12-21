import test from 'node:test';
import assert from 'node:assert/strict';

import { segmentHours, computeTimeline, timeAtKm, formatClock, formatDuration } from '../../src/js/timing.js';
import {
  pickTrackSamples,
  buildTrackWeatherUrl,
  splitTrackPayload,
  indexHourly,
  buildDayForecastMap,
  weatherAt,
  buildTripHours,
  absHourOf,
  windChillC,
  windDirLabel,
  pickCloudPositions,
  buildCloudProfileUrl,
  indexCloudProfile,
  cloudColumnAt,
  weatherCodeLabel,
  CLOUD_LEVELS,
  CLOUD_LEVEL_VARS,
  formatPointWeather,
  LAPSE_RATE_C_PER_M,
  MAX_TRACK_SAMPLES,
  TRACK_HOURLY_VARS
} from '../../src/js/trackweather.js';
import { sunElevationDeg, isNightAt, localToUtcMs } from '../../src/js/solar.js';
import { buildMeteogramSvg, meteogramScales, windBarb, skyKind, skyIcon, windColor, smoothPath, PRECIP_MAX_MMH } from '../../src/js/meteogram.js';
import { altFrac, altOfFrac, coverAtAltitude, buildCloudField, blurField, cloudColor, renderCloudSection, CLOUD_STEPS } from '../../src/js/clouds.js';
import {
  precipColor,
  precipAlpha,
  gridPoints,
  buildPrecipGridUrl,
  precipValuesAt,
  rasterizePrecip
} from '../../src/js/weathermap.js';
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

function hourlyPayload({ dates, temp = () => 10, wind = () => [20, 270], rain = () => 0, snow = () => 0, showers = () => 0, cloud = () => 50, code = () => 3, freezing = () => 1500 }) {
  const time = [];
  const v = Object.fromEntries(TRACK_HOURLY_VARS.map(k => [k, []]));
  for (const d of dates) {
    for (let h = 0; h < 24; h++) {
      time.push(`${d}T${String(h).padStart(2, '0')}:00`);
      const [sp, dir] = wind(d, h);
      v.temperature_2m.push(temp(d, h));
      v.precipitation.push(rain(d, h) + showers(d, h) + snow(d, h) / 0.7);
      v.showers.push(showers(d, h));
      v.snowfall.push(snow(d, h));
      v.cloud_cover.push(cloud(d, h));
      v.weather_code.push(code(d, h));
      v.freezing_level_height.push(freezing(d, h));
      v.wind_speed_10m.push(sp);
      v.wind_direction_10m.push(dir);
      v.wind_gusts_10m.push(sp * 1.6);
    }
  }
  return { utc_offset_seconds: 3600, hourly: { time, ...v } };
}

// ---------------------------------------------------------------------------- timing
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
  assert.ok(Math.abs(tl.days[0].endHour - 10) < 0.01); // 8 km flat = 2h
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

// ---------------------------------------------------------------------------- request
test('pickTrackSamples keeps start, bivouac, end and caps the count', () => {
  const profile = makeProfile();
  const samples = pickTrackSamples(profile, { stepKm: 2 });
  assert.equal(samples[0].km, 0);
  assert.equal(samples[samples.length - 1].km, profile[profile.length - 1].km);
  assert.ok(samples.some(s => Math.abs(s.km - 8) < 1e-9), 'bivouac sample at km 8');
  const long = [];
  for (let i = 0; i <= 3000; i++) long.push({ km: i * 0.05, lat: 44, lon: 5, alt: 100, day: 1 + Math.floor(i / 1000) });
  assert.ok(pickTrackSamples(long).length <= MAX_TRACK_SAMPLES);
});

test('one Open-Meteo request: every track sample at its own elevation, ≤ 10 hourly variables', () => {
  const url = buildTrackWeatherUrl([{ lat: 44.1, lon: 5.9, alt: 500 }, { lat: 44.2, lon: 5.85, alt: 1500 }]);
  const q = new URL(url).searchParams;
  assert.equal(q.get('latitude'), '44.1,44.2');
  assert.equal(q.get('elevation'), '500,1500');
  assert.equal(q.get('forecast_days'), '16');
  assert.equal(q.get('daily'), null, 'no daily block anymore');
  for (const v of ['weather_code', 'showers', 'freezing_level_height', 'snowfall', 'wind_direction_10m']) {
    assert.ok(q.get('hourly').split(',').includes(v), v);
  }
  assert.ok(TRACK_HOURLY_VARS.length <= 10);
  assert.ok(MAX_TRACK_SAMPLES <= 16);
});

test('splitTrackPayload handles array and single-object responses', () => {
  assert.deepEqual(splitTrackPayload([{ id: 1 }, { id: 2 }], 2).map(x => x.id), [1, 2]);
  assert.equal(splitTrackPayload({ id: 'only' }, 3).length, 3);
  assert.deepEqual(splitTrackPayload([{ id: 1 }], 3).map(x => x.id), [1, 1, 1]);
});

test('buildDayForecastMap tells which dates have a forecast (for the 16-day notices)', () => {
  const s = indexHourly(hourlyPayload({ dates: ['2026-12-20', '2026-12-21'], temp: (d, h) => h, snow: (d, h) => (h === 5 ? 1.4 : 0) }));
  const map = buildDayForecastMap([s]);
  assert.deepEqual([...map.keys()], ['2026-12-20', '2026-12-21']);
  assert.equal(map.get('2026-12-20').tempMaxC, 23);
  assert.ok(Math.abs(map.get('2026-12-21').snowfallCm - 1.4) < 1e-9);
  assert.equal(buildDayForecastMap([]).size, 0);
});

// ---------------------------------------------------------------------------- point weather
test('weatherAt interpolates space/time, corrects altitude, splits rain/snow, averages wind as vectors', () => {
  const dates = ['2026-12-20'];
  const samples = [
    { km: 0, lat: 44, lon: 5, alt: 500, day: 1 },
    { km: 10, lat: 44.1, lon: 5, alt: 1500, day: 1 }
  ];
  const s0 = indexHourly(hourlyPayload({ dates, temp: (d, h) => 10 + h * 0.1, wind: () => [20, 350] }));
  const s1 = indexHourly(hourlyPayload({
    dates,
    temp: (d, h) => 4 + h * 0.1,
    wind: () => [20, 10],
    rain: (d, h) => (h === 15 ? 2.4 : 0),
    snow: (d, h) => (h === 16 ? 1.4 : 0),
    showers: (d, h) => (h === 17 ? 0.8 : 0),
    code: (d, h) => (h === 16 ? 73 : 3),
    freezing: () => 1200
  }));
  const mid = weatherAt(samples, [s0, s1], 5, 1000, '2026-12-20', 14.5);
  assert.ok(Math.abs(mid.tempC - 8.45) < 1e-6, mid.tempC);
  assert.ok(mid.windDirDeg < 1 || mid.windDirDeg > 359, mid.windDirDeg);
  assert.equal(windDirLabel(mid.windDirDeg), 'N');
  assert.equal(mid.freezingM, 1350); // (1500 + 1200) / 2
  const higher = weatherAt(samples, [s0, s1], 5, 1200, '2026-12-20', 14.5);
  assert.ok(Math.abs(mid.tempC - higher.tempC - 200 * LAPSE_RATE_C_PER_M) < 1e-9);
  const wet = weatherAt(samples, [s0, s1], 9, 1400, '2026-12-20', 14.2);
  assert.equal(wet.rainMm, 2.4);
  assert.equal(wet.snowCm, 0);
  const snowy = weatherAt(samples, [s0, s1], 9, 1400, '2026-12-20', 15.5);
  assert.ok(Math.abs(snowy.snowCm - 1.4) < 1e-9 && snowy.rainMm < 1e-9, JSON.stringify(snowy));
  assert.equal(snowy.code, 73);
  const showery = weatherAt(samples, [s0, s1], 9, 1400, '2026-12-20', 16.5);
  assert.equal(showery.showersMm, 0.8);
  assert.ok(showery.rainMm < 1e-9, 'showers are not counted as continuous rain');
  assert.equal(weatherAt(samples, [s0, s1], 5, 1000, '2027-01-30', 12), null);
});

test('windChillC follows the Environment Canada index', () => {
  assert.equal(windChillC(15, 40), 15);
  assert.equal(windChillC(-5, 3), -5);
  assert.ok(Math.abs(windChillC(-5, 30) - -13.0) < 0.3);
});

test('sun elevation drives day / night', () => {
  assert.ok(sunElevationDeg(44, 5, Date.UTC(2026, 5, 21, 12)) > 60);
  assert.ok(sunElevationDeg(44, 5, Date.UTC(2026, 11, 21, 22)) < -30);
  assert.equal(localToUtcMs('2026-12-20', 8, 3600), Date.UTC(2026, 11, 20, 7));
  assert.equal(isNightAt(44, 5, '2026-12-20', 7, 3600), true); // sunrise ~08:00 in December
  assert.equal(isNightAt(44, 5, '2026-12-20', 12, 3600), false);
  assert.equal(isNightAt(44, 5, '2026-12-20', 18, 3600), true);
});

// ---------------------------------------------------------------------------- trip hours
test('buildTripHours follows the hiker hour by hour: walk, bivouac at night, padding', () => {
  const profile = makeProfile();
  const tl = computeTimeline(profile, { startHour: 8 });
  const stageDates = mapStageDates('2026-12-20', 2);
  const samples = pickTrackSamples(profile, { stepKm: 4 });
  const series = samples.map(() => indexHourly(hourlyPayload({
    dates: ['2026-12-20', '2026-12-21'],
    temp: (d, h) => (h < 7 ? -4 : 6)
  })));
  const { hours, nights } = buildTripHours(profile, tl, stageDates, samples, series, { padHours: 2 });
  assert.equal(hours[0].absHour, 6);
  assert.equal(hours[0].phase, 'before');
  const last = hours[hours.length - 1];
  assert.equal(last.phase, 'after');
  assert.equal(last.dateISO, '2026-12-21');
  const walk1 = hours.filter(h => h.phase === 'walk' && h.day === 1);
  assert.deepEqual(walk1.map(h => h.hour), [8, 9]);
  assert.ok(walk1[0].km < walk1[1].km);
  const biv = hours.filter(h => h.phase === 'bivouac');
  assert.ok(biv.length >= 20, `bivouac night hours: ${biv.length}`);
  assert.ok(biv.every(h => Math.abs(h.km - 8) < 1e-9 && h.bivouac === 1));
  assert.ok(hours.find(h => h.dateISO === '2026-12-20' && h.hour === 23).isNight);
  assert.ok(!hours.find(h => h.dateISO === '2026-12-20' && h.hour === 12).isNight);
  assert.equal(nights.length, 1);
  assert.equal(nights[0].minTempC, -4);
  assert.equal(absHourOf(2, 9.5), 33.5);
  const dry = buildTripHours(profile, tl, stageDates, samples, []);
  assert.equal(dry.hours.length, hours.length);
  assert.ok(dry.hours.every(h => h.weather === null));
});

test('formatPointWeather renders a compact French readout with feels-like and clouds', () => {
  const txt = formatPointWeather(
    { tempC: -3.24, feelsC: -9, cloudPct: 80, code: 71, windKmh: 35, gustKmh: 60, windDirDeg: 315, rainMm: 0, showersMm: 0, snowCm: 0.5, freezingM: 1234 },
    { clock: '14:20', alt: 1650 }
  );
  assert.match(txt, /^14:20 · 1\s?650 m · -3,2 °C \(ress\. -9\) · neige faible · nuages 80 % · vent NO 35 km\/h \(raf\. 60\) · neige 0,5 cm\/h · iso 0° 1230 m$/);
  assert.equal(weatherCodeLabel(77), 'neige roulée');
  assert.equal(weatherCodeLabel(NaN), '');
  assert.match(formatPointWeather({ tempC: 5, feelsC: 5, windKmh: 5, gustKmh: 6, windDirDeg: 90, rainMm: 0, snowCm: 0 }), /sec$/);
  assert.equal(formatPointWeather(null), '');
});

// ---------------------------------------------------------------------------- meteogram
test('wind barbs follow the knots convention (half = 5 kt, full = 10 kt, pennant = 50 kt)', () => {
  const count = (svg, re) => (svg.match(re) || []).length;
  const b15 = windBarb(10, 10, 270, 15 * 1.852);
  assert.match(b15, /data-kt="15"/);
  assert.match(b15, /rotate\(270\)/);
  assert.equal(count(b15, /<line /g), 3); // staff + full + half
  const b65 = windBarb(10, 10, 0, 65 * 1.852);
  assert.equal(count(b65, /<path /g), 1); // pennant
  assert.match(windBarb(0, 0, 0, 2), /data-kt="0"><circle/); // calm
  assert.equal(windBarb(0, 0, NaN, 10), '');
  assert.equal(windColor(10), '#334155');
  assert.equal(windColor(75), '#b91c1c');
});

test('sky icons follow the WMO weather code (fallback on cloud cover), sun or moon', () => {
  assert.deepEqual(skyKind({ code: 0 }), { sky: 'clear', precip: 'none' });
  assert.deepEqual(skyKind({ code: 45 }), { sky: 'fog', precip: 'none' });
  assert.deepEqual(skyKind({ code: 73 }), { sky: 'overcast', precip: 'snow' });
  assert.deepEqual(skyKind({ code: 81 }), { sky: 'partly', precip: 'showers' });
  assert.deepEqual(skyKind({ code: 95 }), { sky: 'overcast', precip: 'thunder' });
  assert.deepEqual(skyKind({ cloudPct: 10, rainMm: 0, snowCm: 0 }), { sky: 'clear', precip: 'none' });
  assert.match(skyIcon(0, 0, { code: 0 }, false), /#facc15/);
  assert.doesNotMatch(skyIcon(0, 0, { code: 0 }, true), /#facc15/);
  assert.match(skyIcon(0, 0, { code: 95 }, false), /data-precip="thunder"/);
});

test('meteogram SVG: walk windows, nights, clouds, precip, temperature, bivouac, notes', () => {
  const profile = makeProfile();
  const tl = computeTimeline(profile, { startHour: 8 });
  const stageDates = mapStageDates('2026-12-20', 2);
  const samples = pickTrackSamples(profile, { stepKm: 4 });
  const series = samples.map(() => indexHourly(hourlyPayload({
    dates: ['2026-12-20', '2026-12-21'],
    temp: (d, h) => (h < 7 ? -4 : 6),
    rain: (d, h) => (d === '2026-12-20' && h === 10 ? 1.5 : 0),
    snow: (d, h) => (d === '2026-12-21' && h === 4 ? 2 : 0),
    showers: (d, h) => (d === '2026-12-20' && h === 15 ? 0.6 : 0),
    code: (d, h) => (d === '2026-12-21' && h === 6 ? 95 : 3)
  })));
  const { hours, nights } = buildTripHours(profile, tl, stageDates, samples, series);
  const { svg, xOfAbs, absOfX } = buildMeteogramSvg({
    hours, nights, days: tl.days, dayColors: { 1: '#2563eb', 2: '#ea580c' }, width: 900, height: 240,
    cloudImage: 'data:image/png;base64,AAAA', nowAbs: 12.5
  });
  const count = cls => (svg.match(new RegExp(`class="${cls}"`, 'g')) || []).length;
  assert.equal(count('mg-walk'), hours.filter(h => h.phase === 'walk').length);
  assert.ok(count('mg-night') > 10);
  assert.equal(count('mg-clouds'), 1);
  assert.equal(count('mg-terrain'), 1);
  assert.equal(count('mg-iso0'), 1);
  assert.equal(count('mg-now'), 1);
  assert.equal(count('mg-rain'), 1);
  assert.equal(count('mg-showers'), 1);
  assert.ok(count('mg-snow') >= 1);
  assert.ok((svg.match(/class="mg-mark"[^>]*>(<tspan[^>]*>)?(✱|⚡)/g) || []).length >= 2, 'snow and thunder marks');
  assert.equal(count('mg-temp'), 1);
  assert.equal(count('mg-feels'), 1);
  assert.equal(count('mg-bivouac'), 1);
  assert.ok(count('mg-barb') > 5 && count('mg-icon') > 5);
  assert.ok(svg.includes('id="mg-hover-line"'));
  assert.ok(svg.includes('>dimanche 20.12<'));
  assert.equal(Math.round(absOfX(xOfAbs(30))), 30);
  const noWx = buildTripHours(profile, tl, stageDates, samples, []);
  const blank = buildMeteogramSvg({ hours: noWx.hours, days: tl.days, dayNotes: { 1: 'Date passée', 2: 'Hors fenêtre (16 j)' }, width: 900, height: 240 });
  assert.ok(!blank.svg.includes('mg-clouds') && !blank.svg.includes('mg-now'));
  assert.ok(blank.svg.includes('J2 · Hors fenêtre (16 j)'));
  assert.equal((blank.svg.match(/class="mg-temp"/g) || []).length, 0);
  assert.equal(buildMeteogramSvg({ hours: [], width: 10, height: 10 }).svg, '');
});

test('meteogram scales keep a minimum temperature span and include 0 mm', () => {
  const s = meteogramScales([{ weather: { tempC: 5, precipMm: 0 } }], 20, 100);
  assert.ok(s.tMax - s.tMin >= 8);
  assert.equal(s.pMax, PRECIP_MAX_MMH);
  assert.equal(s.yPrecip(0), 100);
  assert.equal(s.yPrecip(99), 20, 'precipitation is clipped to the fixed 0-5 mm/h scale');
  assert.equal(s.yAlt(0), 100);
  assert.equal(s.yAlt(12), 20);
  assert.ok(s.yAlt(1.5) < 100 - 80 * 0.25, 'non-linear axis gives the low clouds room');
});

// ---------------------------------------------------------------------------- weather map
test('precipitation forecast layer: grid, request, values, smooth radar colors', () => {
  const pts = gridPoints(43, 5, 44, 6, 10, 7);
  assert.equal(pts.length, 70);
  assert.equal(pts[0].lat, 43.071);
  const url = new URL(buildPrecipGridUrl(pts.slice(0, 2), '2026-12-22'));
  assert.equal(url.searchParams.get('hourly'), 'precipitation,snowfall');
  assert.equal(url.searchParams.get('start_date'), '2026-12-22');
  const payload = { hourly: { time: ['t0', 't1', 't2'], precipitation: [0, 2, 0], snowfall: [0, 0.7, 0] } };
  const [v] = precipValuesAt(payload, 0, 1);
  assert.equal(v.mmh, 2);
  assert.ok(Math.abs(v.snowFraction - 0.5) < 1e-9);
  assert.equal(precipColor(0.05), null);
  assert.deepEqual(precipColor(1), [34, 197, 94]);
  assert.notDeepEqual(precipColor(1, 1), precipColor(1, 0));
  assert.ok(precipAlpha(0.2) < precipAlpha(8));
  const px = rasterizePrecip([{ mmh: 4, snowFraction: 0 }, { mmh: 0, snowFraction: 0 }], 2, 1, 4, 2);
  assert.equal(px.length, 4 * 2 * 4);
  assert.ok(px[3] > 0, 'wet west side is painted');
  assert.equal(px[(4 - 1) * 4 + 3], 0, 'dry east edge stays transparent');
});

test('a very short stage still gets a walking hour (overlap >= 1 min)', () => {
  const profile = [
    { km: 0, lat: 44, lon: 5, alt: 500, day: 1 },
    { km: 1, lat: 44.009, lon: 5, alt: 500, day: 1 },
    { km: 9, lat: 44.081, lon: 5, alt: 500, day: 2 }
  ];
  const tl = computeTimeline(profile, { startHour: 8 }); // J1 = 15 min
  const { hours } = buildTripHours(profile, tl, mapStageDates('2026-12-20', 2), [], []);
  const walk1 = hours.filter(h => h.phase === 'walk' && h.day === 1);
  assert.deepEqual(walk1.map(h => h.hour), [8]);
  assert.ok(walk1[0].km > 0 && walk1[0].km <= 1);
});

// ---------------------------------------------------------------------------- clouds
test('cloud profile request: key positions, 14 pressure levels, trip dates only', () => {
  const samples = pickTrackSamples(makeProfile(), { stepKm: 2 });
  const pos = pickCloudPositions(samples);
  assert.deepEqual(pos.map(p => p.km), [0, 8, 16]); // start, bivouac, end
  const url = new URL(buildCloudProfileUrl(pos, '2026-12-20', '2026-12-21'));
  assert.equal(url.searchParams.get('hourly').split(',').length, 14);
  assert.equal(url.searchParams.get('start_date'), '2026-12-20');
  assert.equal(url.searchParams.get('forecast_days'), null);
  assert.equal(CLOUD_LEVELS.length, CLOUD_LEVEL_VARS.length);
  const many = Array.from({ length: 12 }, (_, i) => ({ km: i, day: i + 1, lat: 44, lon: 5, alt: 0 }));
  assert.equal(pickCloudPositions(many).length, 6);
});

test('cloudColumnAt interpolates between positions and hours', () => {
  const mk = val => {
    const hourly = { time: ['2026-12-20T10:00', '2026-12-20T11:00'] };
    CLOUD_LEVEL_VARS.forEach((v, i) => { hourly[v] = [val(i, 0), val(i, 1)]; });
    return indexCloudProfile({ hourly });
  };
  const a = mk(() => 0);
  const b = mk((lvl, t) => (lvl === 5 ? 100 : 0) + t * 0);
  const col = cloudColumnAt([{ km: 0 }, { km: 10 }], [a, b], 5, '2026-12-20', 10.5);
  assert.equal(col.length, 14);
  assert.equal(col[5], 50);
  assert.equal(col[0], 0);
  assert.equal(cloudColumnAt([{ km: 0 }], [a], 0, '2027-01-01', 10), null);
  assert.equal(indexCloudProfile({ hourly: { time: [] } }), null);
});

test('non-linear altitude axis and vertical interpolation', () => {
  assert.equal(altFrac(0), 0);
  assert.equal(altFrac(12), 1);
  assert.ok(altFrac(1.5) > 0.3 && altFrac(1.5) < 0.33);
  assert.ok(Math.abs(altOfFrac(altFrac(4.2)) - 4.2) < 1e-9);
  const levels = [0.5, 1.5, 3];
  assert.equal(coverAtAltitude([0, 100, 0], levels, 1), 50);
  assert.equal(coverAtAltitude([20, 0, 0], levels, 0.1), 20);
  assert.ok(Number.isNaN(coverAtAltitude(null, levels, 1)));
});

test('cloud section: field, smoothing, 5 grey steps, transparent clear sky and missing hours', () => {
  const levelsKm = CLOUD_LEVELS.map(l => l.km);
  const low = CLOUD_LEVELS.map(l => (l.km < 2 ? 100 : 0));
  const columns = [low, low, null, low];
  const field = buildCloudField(columns, levelsKm, 32);
  assert.equal(field.length, 32 * 4);
  assert.ok(field[0] > 99 && field[31 * 4] < 1, 'cloudy at the bottom, clear at the top');
  assert.ok(Number.isNaN(field[2]));
  const blurred = blurField(field, 32, 4, 2);
  assert.ok(Number.isNaN(blurred[2]) && blurred[0] > 50);
  assert.equal(cloudColor(3), null);
  assert.deepEqual(cloudColor(100).slice(0, 3), CLOUD_STEPS[4].rgb);
  assert.ok(cloudColor(30)[3] > cloudColor(9)[3]);
  const px = renderCloudSection(columns, levelsKm, 8, 16, 32);
  const alphaAt = (x, y) => px[(y * 8 + x) * 4 + 3];
  assert.ok(alphaAt(0, 15) > 150, 'low cloud painted near the ground');
  assert.equal(alphaAt(0, 0), 0, 'clear sky at 12 km stays transparent');
  assert.equal(alphaAt(5, 15), 0, 'hour without data stays transparent');
});

test('smoothPath draws a Catmull-Rom Bézier through every point', () => {
  const d = smoothPath([[0, 0], [10, 10], [20, 0]]);
  assert.match(d, /^M0\.0,0\.0 C/);
  assert.equal((d.match(/C/g) || []).length, 2);
  assert.ok(d.endsWith('20.0,0.0'));
  assert.equal(smoothPath([[0, 0]]), '');
});
