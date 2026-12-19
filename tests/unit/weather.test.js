import test from 'node:test';
import assert from 'node:assert/strict';

import { mapStageDates, classifyForecastWindow, addDaysISO } from '../../src/js/dates.js';
import {
  OPEN_METEO_ENDPOINT,
  buildOpenMeteoUrl,
  getWeatherCacheKey,
  parseOpenMeteoForecast,
  resolveStagesWeather,
  formatHoverWeatherText
} from '../../src/js/weather.js';

function makeOpenMeteoFixture(startISO = '2026-12-19', days = 16, overrides = {}) {
  const dailyTime = [];
  const tMin = [];
  const tMax = [];
  const cloud = [];
  const rain = [];
  const showers = [];
  const precip = [];
  const snow = [];

  const hourlyTime = [];
  const hTemp = [];
  const hCloud = [];
  const hRain = [];
  const hShowers = [];
  const hPrecip = [];
  const hSnow = [];

  for (let i = 0; i < days; i++) {
    const d = addDaysISO(startISO, i);
    const ov = overrides[i] || {};
    dailyTime.push(d);
    tMin.push('temperature_2m_min' in ov ? ov.temperature_2m_min : -2.0 + i * 0.5);
    tMax.push('temperature_2m_max' in ov ? ov.temperature_2m_max : 7.0 + i * 0.5);
    cloud.push('cloud_cover_mean' in ov ? ov.cloud_cover_mean : 40 + i);
    rain.push('rain_sum' in ov ? ov.rain_sum : 0.5);
    showers.push('showers_sum' in ov ? ov.showers_sum : 0.3);
    precip.push('precipitation_sum' in ov ? ov.precipitation_sum : 0.8);
    snow.push('snowfall_sum' in ov ? ov.snowfall_sum : 0.0);

    for (let hr = 0; hr < 24; hr++) {
      hourlyTime.push(`${d}T${String(hr).padStart(2, '0')}:00`);
      hTemp.push(3.5);
      hCloud.push(50);
      hRain.push(0.1);
      hShowers.push(0.05);
      hPrecip.push(0.15);
      hSnow.push(0);
    }
  }

  return {
    latitude: 44.1227,
    longitude: 5.8029,
    elevation: 1821,
    timezone: 'Europe/Paris',
    daily: {
      time: dailyTime,
      temperature_2m_min: tMin,
      temperature_2m_max: tMax,
      cloud_cover_mean: cloud,
      rain_sum: rain,
      showers_sum: showers,
      precipitation_sum: precip,
      snowfall_sum: snow
    },
    hourly: {
      time: hourlyTime,
      temperature_2m: hTemp,
      cloud_cover: hCloud,
      rain: hRain,
      showers: hShowers,
      precipitation: hPrecip,
      snowfall: hSnow
    }
  };
}

test('buildOpenMeteoUrl includes required daily/hourly variables, elevation, timezone=auto, and forecast_days=16', () => {
  const url = buildOpenMeteoUrl({ lat: 44.1227, lon: 5.8029, elevation: 1821.4 });
  assert.ok(url.startsWith(`${OPEN_METEO_ENDPOINT}?`));
  const parsed = new URL(url);

  assert.equal(parsed.searchParams.get('latitude'), '44.1227');
  assert.equal(parsed.searchParams.get('longitude'), '5.8029');
  assert.equal(parsed.searchParams.get('elevation'), '1821');
  assert.equal(parsed.searchParams.get('timezone'), 'auto');
  assert.equal(parsed.searchParams.get('forecast_days'), '16');
  assert.equal(
    parsed.searchParams.get('daily'),
    'temperature_2m_min,temperature_2m_max,cloud_cover_mean,rain_sum,showers_sum,precipitation_sum,snowfall_sum'
  );
  assert.equal(
    parsed.searchParams.get('hourly'),
    'temperature_2m,cloud_cover,rain,showers,precipitation,snowfall'
  );
  assert.ok(url.includes('rain_sum,showers_sum,precipitation_sum,snowfall_sum'));

  // Omit invalid/absent elevation cleanly and clamp forecastDays
  const noElev = new URL(buildOpenMeteoUrl({ lat: 43.7, lon: 5.5, elevation: undefined, forecastDays: 25 }));
  assert.equal(noElev.searchParams.get('elevation'), null);
  assert.equal(noElev.searchParams.get('forecast_days'), '16');

  assert.throws(() => buildOpenMeteoUrl({ lat: NaN, lon: 5.5 }), RangeError);
  assert.throws(() => buildOpenMeteoUrl({ lat: 95, lon: 5.5 }), RangeError);
});

test('getWeatherCacheKey rounds coords to 3 decimals and elevation to nearest integer', () => {
  assert.equal(getWeatherCacheKey(44.1227, 5.8029, 1821.4), '44.123,5.803,1821');
  assert.equal(getWeatherCacheKey(44.1226, 5.8028, 1820.6), '44.123,5.803,1821');
  assert.notEqual(getWeatherCacheKey(44.1227, 5.8029, 1821), getWeatherCacheKey(44.1227, 5.8029, 650));
  assert.equal(getWeatherCacheKey(43.694, 5.503, -0.1), '43.694,5.503,0');
});

test('parseOpenMeteoForecast aggregates rain+showers, snowfall, daily/hourly fields, and handles DST/null elements', () => {
  const fixture = makeOpenMeteoFixture('2026-12-19', 16, {
    0: {
      temperature_2m_min: -3.14,
      temperature_2m_max: 1.64,
      cloud_cover_mean: 87.4,
      rain_sum: 0.1,
      showers_sum: 0.2, // tests IEEE-754 0.1 + 0.2 -> 0.3
      snowfall_sum: 1.47
    },
    1: {
      rain_sum: 4.2,
      showers_sum: 1.8,
      snowfall_sum: 3.4
    },
    2: {
      rain_sum: null,
      showers_sum: 2.3,
      snowfall_sum: null
    }
  });

  const byDate = parseOpenMeteoForecast(fixture);
  assert.equal(byDate.size, 16);

  const d0 = byDate.get('2026-12-19');
  assert.equal(d0.tempMinC, -3.1);
  assert.equal(d0.tempMaxC, 1.6);
  assert.equal(d0.cloudPct, 87);
  assert.equal(d0.rainMm, 0.3);
  assert.equal(d0.snowfallCm, 1.5);
  assert.equal(d0.hourly.length, 24);
  assert.equal(d0.hourly[0].rainMm, 0.2); // round1(0.1 + 0.05) = 0.2

  const d1 = byDate.get('2026-12-20');
  assert.equal(d1.rainMm, 6);
  assert.equal(d1.snowfallCm, 3.4);

  const d2 = byDate.get('2026-12-21');
  assert.equal(d2.rainMm, 2.3);
  assert.equal(d2.snowfallCm, 0);

  // DST 23-hour day must not misalign the next day's hourly slots
  const dstPayload = makeOpenMeteoFixture('2026-03-29', 2);
  dstPayload.hourly.time.splice(2, 1); // drop 02:00 on DST spring-forward day
  dstPayload.hourly.temperature_2m.splice(2, 1);
  dstPayload.hourly.cloud_cover.splice(2, 1);
  dstPayload.hourly.rain.splice(2, 1);
  dstPayload.hourly.showers.splice(2, 1);
  dstPayload.hourly.precipitation.splice(2, 1);
  dstPayload.hourly.snowfall.splice(2, 1);
  const dstMap = parseOpenMeteoForecast(dstPayload);
  assert.equal(dstMap.get('2026-03-29').hourly.length, 23);
  assert.equal(dstMap.get('2026-03-30').hourly.length, 24);
  assert.equal(dstMap.get('2026-03-30').hourly[0].hour, 0);
});

test('parseOpenMeteoForecast rejects malformed payloads with explicit errors', () => {
  assert.throws(() => parseOpenMeteoForecast(null), /invalide/i);
  assert.throws(() => parseOpenMeteoForecast({}), /daily\.time/i);
  assert.throws(() => parseOpenMeteoForecast({ error: true, reason: 'Out of range' }), /Out of range/);
  assert.throws(() => parseOpenMeteoForecast({ daily: { time: [] } }), /daily\.time/i);
  assert.throws(
    () => parseOpenMeteoForecast({ daily: { time: ['2026-12-19'], temperature_2m_min: [1] } }),
    /températures/i
  );
  assert.throws(
    () =>
      parseOpenMeteoForecast({
        daily: {
          time: ['2026-12-19', '2026-12-20'],
          temperature_2m_min: [1],
          temperature_2m_max: [5, 6]
        }
      }),
    /incomplètes/i
  );
  assert.throws(
    () =>
      parseOpenMeteoForecast({
        daily: {
          time: ['bad-date'],
          temperature_2m_min: [1],
          temperature_2m_max: [5]
        }
      }),
    /Date journalière/i
  );
  assert.throws(
    () =>
      parseOpenMeteoForecast({
        daily: {
          time: ['2026-12-19'],
          temperature_2m_min: [null],
          temperature_2m_max: [5]
        }
      }),
    /Températures invalides/i
  );
});

test('resolveStagesWeather handles ok, partial (past & horizon), out-of-range, and API error states', () => {
  const today = '2026-12-19';
  const forecastMap = parseOpenMeteoForecast(makeOpenMeteoFixture(today, 16));

  // Nominal in-range
  const okStart = today;
  const okRes = resolveStagesWeather(
    forecastMap,
    mapStageDates(okStart),
    classifyForecastWindow(okStart, today)
  );
  assert.equal(okRes.status, 'ok');
  assert.equal(okRes.noticeFr, null);
  assert.ok(okRes.days[1] && okRes.days[2] && okRes.days[3]);
  assert.equal(okRes.days[1].dateISO, '2026-12-19');

  // Partial horizon (today + 14 -> J1 & J2 ok, J3 = null)
  const partialFuture = addDaysISO(today, 14);
  const partialFutureRes = resolveStagesWeather(
    forecastMap,
    mapStageDates(partialFuture),
    classifyForecastWindow(partialFuture, today)
  );
  assert.equal(partialFutureRes.status, 'partial');
  assert.ok(partialFutureRes.days[1] && partialFutureRes.days[2]);
  assert.equal(partialFutureRes.days[3], null);
  assert.match(partialFutureRes.noticeFr, /16 jours/);

  // Partial past (today - 1 -> J1 = null, J2 & J3 ok, French notice mentions passé)
  const partialPast = addDaysISO(today, -1);
  const partialPastRes = resolveStagesWeather(
    forecastMap,
    mapStageDates(partialPast),
    classifyForecastWindow(partialPast, today)
  );
  assert.equal(partialPastRes.status, 'partial');
  assert.equal(partialPastRes.days[1], null);
  assert.ok(partialPastRes.days[2] && partialPastRes.days[3]);
  assert.match(partialPastRes.noticeFr, /passé/i);

  // Fully past (today - 3)
  const pastStart = addDaysISO(today, -3);
  const pastRes = resolveStagesWeather(
    null,
    mapStageDates(pastStart),
    classifyForecastWindow(pastStart, today)
  );
  assert.equal(pastRes.status, 'out-of-range');
  assert.deepEqual(pastRes.days, { 1: null, 2: null, 3: null });
  assert.match(pastRes.noticeFr, /passées/i);

  // Beyond 16-day horizon (today + 16)
  const futureStart = addDaysISO(today, 16);
  const futureRes = resolveStagesWeather(
    null,
    mapStageDates(futureStart),
    classifyForecastWindow(futureStart, today)
  );
  assert.equal(futureRes.status, 'out-of-range');
  assert.deepEqual(futureRes.days, { 1: null, 2: null, 3: null });
  assert.match(futureRes.noticeFr, /16 jours/);

  // API error when dates are in range
  const errRes = resolveStagesWeather(
    null,
    mapStageDates(today),
    classifyForecastWindow(today, today)
  );
  assert.equal(errRes.status, 'error');
  assert.deepEqual(errRes.days, { 1: null, 2: null, 3: null });
  assert.match(errRes.noticeFr, /indisponible/i);
});

test('formatHoverWeatherText formats °C, %, mm, cm concisely and handles out-of-range/error notices', () => {
  const sample = {
    tempMinC: -2,
    tempMaxC: 7.5,
    cloudPct: 65,
    rainMm: 6,
    snowfallCm: 3.4
  };
  const text = formatHoverWeatherText(sample, 'sam. 19 déc.');
  assert.equal(text, 'sam. 19 déc. • -2.0/7.5°C • 65% • 6.0 mm • 3.4 cm');

  assert.equal(formatHoverWeatherText(null, 'lun. 4 janv.'), 'lun. 4 janv. • Météo hors fenêtre (16 j)');
  assert.equal(
    formatHoverWeatherText(null, 'sam. 19 déc.', { status: 'error' }),
    'sam. 19 déc. • Météo indisponible'
  );
  assert.equal(
    formatHoverWeatherText(null, 'ven. 18 déc.', { status: 'past' }),
    'ven. 18 déc. • Date passée (hors prévision)'
  );
});

test('T5-U-02: 25h fall-back DST, null hourly slots, -0/-25.4 normalization, missing fields, URL bounds, non-finite hover, and 2026-02-29 rejection', () => {
  // 25-hour fall-back DST day (2026-10-25) with null/undefined hourly entries
  const fallDst = makeOpenMeteoFixture('2026-10-25', 2, {
    0: { temperature_2m_min: -25.44, temperature_2m_max: -0.04, rain_sum: -0, showers_sum: 0 }
  });
  fallDst.hourly.time.splice(2, 0, '2026-10-25T02:00');
  fallDst.hourly.temperature_2m.splice(2, 0, null);
  fallDst.hourly.cloud_cover.splice(2, 0, undefined);
  fallDst.hourly.rain.splice(2, 0, null);
  fallDst.hourly.showers.splice(2, 0, null);
  fallDst.hourly.precipitation.splice(2, 0, null);
  fallDst.hourly.snowfall.splice(2, 0, undefined);

  const fallMap = parseOpenMeteoForecast(fallDst);
  const dFall = fallMap.get('2026-10-25');
  assert.equal(dFall.hourly.length, 25);
  assert.equal(dFall.hourly[2].tempC, null);
  assert.equal(dFall.hourly[2].cloudPct, 0);
  assert.equal(dFall.hourly[2].rainMm, 0);
  assert.equal(dFall.hourly[2].snowfallCm, 0);
  assert.equal(fallMap.get('2026-10-26').hourly.length, 24);
  assert.equal(fallMap.get('2026-10-26').hourly[0].hour, 0);
  assert.equal(dFall.tempMinC, -25.4);
  assert.ok(Object.is(dFall.tempMaxC, 0), `Expected +0, got ${dFall.tempMaxC}`);
  assert.ok(Object.is(dFall.rainMm, 0));

  // Missing optional daily fields & omitted hourly section
  const minimal = parseOpenMeteoForecast({
    daily: {
      time: ['2026-12-19'],
      temperature_2m_min: [-0.02],
      temperature_2m_max: [4.2]
    }
  });
  const m0 = minimal.get('2026-12-19');
  assert.ok(Object.is(m0.tempMinC, 0));
  assert.equal(m0.cloudPct, 0);
  assert.equal(m0.rainMm, 0);
  assert.equal(m0.precipitationMm, 0);
  assert.equal(m0.snowfallCm, 0);
  assert.deepEqual(m0.hourly, []);

  // Reject impossible calendar date 2026-02-29 & 2100-02-29
  for (const badDate of ['2026-02-29', '2100-02-29']) {
    assert.throws(
      () =>
        parseOpenMeteoForecast({
          daily: {
            time: [badDate],
            temperature_2m_min: [0],
            temperature_2m_max: [5]
          }
        }),
      /Date journalière/i
    );
  }

  // buildOpenMeteoUrl extreme bounds & validation
  const minBound = new URL(buildOpenMeteoUrl({ lat: -90, lon: -180, elevation: -50, forecastDays: 0 }));
  assert.equal(minBound.searchParams.get('latitude'), '-90');
  assert.equal(minBound.searchParams.get('longitude'), '-180');
  assert.equal(minBound.searchParams.get('elevation'), '-50');
  assert.equal(minBound.searchParams.get('forecast_days'), '1');

  const negZeroElev = new URL(buildOpenMeteoUrl({ lat: 90, lon: 180, elevation: -0.2, forecastDays: 99 }));
  assert.equal(negZeroElev.searchParams.get('elevation'), '0');
  assert.equal(negZeroElev.searchParams.get('forecast_days'), '16');

  const nullDays = new URL(buildOpenMeteoUrl({ lat: 44, lon: 5, elevation: 1000, forecastDays: null }));
  assert.equal(nullDays.searchParams.get('forecast_days'), '16');

  assert.throws(() => buildOpenMeteoUrl({ lat: -90.1, lon: 0 }), RangeError);
  assert.throws(() => buildOpenMeteoUrl({ lat: 0, lon: 180.1 }), RangeError);
  assert.throws(() => buildOpenMeteoUrl({ lat: 0, lon: -180.1 }), RangeError);
  assert.throws(() => buildOpenMeteoUrl({ lat: 0, lon: Infinity }), RangeError);

  // formatHoverWeatherText safety against non-finite temps and invalid status
  assert.equal(
    formatHoverWeatherText({ tempMinC: null, tempMaxC: undefined, cloudPct: 50, rainMm: 0, snowfallCm: 0 }, 'sam. 19 déc.'),
    'sam. 19 déc. • --/--°C • 50% • 0.0 mm • 0.0 cm'
  );
  assert.equal(
    formatHoverWeatherText({ tempMinC: NaN, tempMaxC: Infinity, cloudPct: null, rainMm: undefined, snowfallCm: NaN }, 'J1'),
    'J1 • --/--°C • 0% • 0.0 mm • 0.0 cm'
  );
  assert.equal(
    formatHoverWeatherText({ tempMinC: -0, tempMaxC: 3.2, cloudPct: 20, rainMm: 0, snowfallCm: 0 }, 'J1'),
    'J1 • 0.0/3.2°C • 20% • 0.0 mm • 0.0 cm'
  );
  assert.equal(
    formatHoverWeatherText(null, 'J1', { status: 'invalid' }),
    'J1 • Date invalide'
  );
});

