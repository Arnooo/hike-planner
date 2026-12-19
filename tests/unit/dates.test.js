import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PARIS_TIMEZONE,
  DEFAULT_FORECAST_HORIZON_DAYS,
  getTodayParisISO,
  parseISODateUTC,
  addDaysISO,
  formatDateLabelFr,
  formatDateShortFr,
  mapStageDates,
  classifyForecastWindow
} from '../../src/js/dates.js';

test('getTodayParisISO uses Europe/Paris calendar day across UTC midnight and DST transitions', () => {
  assert.equal(PARIS_TIMEZONE, 'Europe/Paris');
  assert.equal(DEFAULT_FORECAST_HORIZON_DAYS, 16);

  // Winter CET (UTC+1): 22:59:59Z is still Dec 19 in Paris; 23:00:00Z is Dec 20 in Paris
  assert.equal(getTodayParisISO(new Date('2026-12-19T22:59:59Z')), '2026-12-19');
  assert.equal(getTodayParisISO(new Date('2026-12-19T23:00:00Z')), '2026-12-20');

  // Summer CEST (UTC+2): 21:59:59Z is Jul 14 in Paris; 22:00:00Z is Jul 15 in Paris
  assert.equal(getTodayParisISO(new Date('2026-07-14T21:59:59Z')), '2026-07-14');
  assert.equal(getTodayParisISO(new Date('2026-07-14T22:00:00Z')), '2026-07-15');

  // Spring-forward DST day (2026-03-29: 02:00 CET -> 03:00 CEST)
  assert.equal(getTodayParisISO(new Date('2026-03-28T23:00:00Z')), '2026-03-29');
  assert.equal(getTodayParisISO(new Date('2026-03-29T00:59:59Z')), '2026-03-29');
  assert.equal(getTodayParisISO(new Date('2026-03-29T01:00:00Z')), '2026-03-29');

  // Fall-back DST day (2026-10-25: 03:00 CEST -> 02:00 CET)
  assert.equal(getTodayParisISO(new Date('2026-10-24T22:00:00Z')), '2026-10-25');
  assert.equal(getTodayParisISO(new Date('2026-10-25T22:59:59Z')), '2026-10-25');
  assert.equal(getTodayParisISO(new Date('2026-10-25T23:00:00Z')), '2026-10-26');

  assert.throws(() => getTodayParisISO(new Date('invalid')), RangeError);
});

test('parseISODateUTC strictly validates YYYY-MM-DD and rejects invalid calendar dates', () => {
  const valid = parseISODateUTC('2026-12-19');
  assert.ok(valid instanceof Date);
  assert.equal(valid.toISOString(), '2026-12-19T00:00:00.000Z');

  // Leap year rules
  assert.equal(parseISODateUTC('2028-02-29')?.toISOString(), '2028-02-29T00:00:00.000Z');
  assert.equal(parseISODateUTC('2000-02-29')?.toISOString(), '2000-02-29T00:00:00.000Z');
  assert.equal(parseISODateUTC('2026-02-29'), null);
  assert.equal(parseISODateUTC('2100-02-29'), null);

  // Impossible days & months
  assert.equal(parseISODateUTC('2026-02-30'), null);
  assert.equal(parseISODateUTC('2026-04-31'), null);
  assert.equal(parseISODateUTC('2026-13-01'), null);
  assert.equal(parseISODateUTC('2026-00-10'), null);
  assert.equal(parseISODateUTC('2026-01-00'), null);

  // Non-strict formats & non-strings
  assert.equal(parseISODateUTC('2026-2-5'), null);
  assert.equal(parseISODateUTC('19/12/2026'), null);
  assert.equal(parseISODateUTC('2026-12-19T00:00:00Z'), null);
  assert.equal(parseISODateUTC(' 2026-12-19'), null);
  assert.equal(parseISODateUTC(''), null);
  assert.equal(parseISODateUTC(null), null);
  assert.equal(parseISODateUTC(undefined), null);
  assert.equal(parseISODateUTC(20261219), null);
});

test('addDaysISO performs pure UTC arithmetic across leap years and year rollovers', () => {
  // Leap year 2028
  assert.equal(addDaysISO('2028-02-28', 0), '2028-02-28');
  assert.equal(addDaysISO('2028-02-28', 1), '2028-02-29');
  assert.equal(addDaysISO('2028-02-28', 2), '2028-03-01');

  // Non-leap year 2026
  assert.equal(addDaysISO('2026-02-28', 1), '2026-03-01');

  // Year rollover forward & backward
  assert.equal(addDaysISO('2026-12-30', 1), '2026-12-31');
  assert.equal(addDaysISO('2026-12-30', 2), '2027-01-01');
  assert.equal(addDaysISO('2027-01-01', -2), '2026-12-30');

  // DST dates in March / October must still step exactly 1 calendar day
  assert.equal(addDaysISO('2026-03-28', 2), '2026-03-30');
  assert.equal(addDaysISO('2026-10-24', 2), '2026-10-26');

  // Invalid inputs throw RangeError
  assert.throws(() => addDaysISO('2026-02-30', 1), RangeError);
  assert.throws(() => addDaysISO('2026-12-19', 1.5), RangeError);
  assert.throws(() => addDaysISO('2026-12-19', NaN), RangeError);
});

test('mapStageDates maps J1/J2/J3 with French labels across rollovers and leap years', () => {
  const dec = mapStageDates('2026-12-30');
  assert.deepEqual(
    dec.map(s => ({ day: s.day, dateISO: s.dateISO })),
    [
      { day: 1, dateISO: '2026-12-30' },
      { day: 2, dateISO: '2026-12-31' },
      { day: 3, dateISO: '2027-01-01' }
    ]
  );
  assert.equal(formatDateLabelFr('2026-12-19'), 'sam. 19 déc.');
  assert.equal(formatDateShortFr('2026-12-19'), '19 déc.');
  assert.ok(dec[0].labelFr.includes('30') && dec[0].labelFr.includes('déc'));
  assert.ok(dec[2].labelFr.includes('1') && dec[2].labelFr.includes('janv'));

  const leap = mapStageDates('2028-02-28');
  assert.deepEqual(
    leap.map(s => s.dateISO),
    ['2028-02-28', '2028-02-29', '2028-03-01']
  );

  assert.deepEqual(mapStageDates('2026-02-30'), []);
  assert.deepEqual(mapStageDates(''), []);
});

test('classifyForecastWindow handles all 16-day exact boundaries', () => {
  const today = '2026-12-19';
  const expectedMin = '2026-12-19';
  const expectedMax = '2027-01-03'; // today + 15

  // Fully past (J3 = today - 1)
  assert.deepEqual(classifyForecastWindow(addDaysISO(today, -3), today), {
    status: 'past',
    availableDays: [],
    outOfRangeDays: [1, 2, 3],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });

  // today - 1: J1 past, J2/J3 in-range -> partial
  assert.deepEqual(classifyForecastWindow(addDaysISO(today, -1), today), {
    status: 'partial',
    availableDays: [2, 3],
    outOfRangeDays: [1],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });

  // today: all 3 in-range
  assert.deepEqual(classifyForecastWindow(today, today), {
    status: 'in-range',
    availableDays: [1, 2, 3],
    outOfRangeDays: [],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });

  // today + 13: J3 = today + 15 -> upper inclusive in-range boundary
  assert.deepEqual(classifyForecastWindow(addDaysISO(today, 13), today), {
    status: 'in-range',
    availableDays: [1, 2, 3],
    outOfRangeDays: [],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });

  // today + 14: J1/J2 valid, J3 = today + 16 -> partial
  assert.deepEqual(classifyForecastWindow(addDaysISO(today, 14), today), {
    status: 'partial',
    availableDays: [1, 2],
    outOfRangeDays: [3],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });

  // today + 15: J1 valid, J2/J3 out-of-range -> partial
  assert.deepEqual(classifyForecastWindow(addDaysISO(today, 15), today), {
    status: 'partial',
    availableDays: [1],
    outOfRangeDays: [2, 3],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });

  // today + 16: all 3 beyond horizon
  assert.deepEqual(classifyForecastWindow(addDaysISO(today, 16), today), {
    status: 'beyond-horizon',
    availableDays: [],
    outOfRangeDays: [1, 2, 3],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });

  // Invalid date
  assert.deepEqual(classifyForecastWindow('2026-02-30', today), {
    status: 'invalid',
    availableDays: [],
    outOfRangeDays: [1, 2, 3],
    minDateISO: expectedMin,
    maxDateISO: expectedMax
  });
});

test('T5-U-01: extreme years, 2024/2026/2028 DST transitions, and prototype/control-char inputs', () => {
  // Century leap & non-leap rules (1999/2000/2024/2100)
  assert.equal(addDaysISO('1999-12-31', 1), '2000-01-01');
  assert.equal(parseISODateUTC('2000-02-29')?.toISOString(), '2000-02-29T00:00:00.000Z');
  assert.equal(parseISODateUTC('2024-02-29')?.toISOString(), '2024-02-29T00:00:00.000Z');
  assert.equal(addDaysISO('2024-02-28', 2), '2024-03-01');
  assert.equal(addDaysISO('2100-02-28', 1), '2100-03-01');
  assert.equal(parseISODateUTC('2100-02-29'), null);

  // Europe/Paris DST spring-forward & fall-back in 2024, 2026, and 2028
  for (const [springPrevUTC, springDay, fallPrevUTC, fallDay] of [
    ['2024-03-30T23:00:00Z', '2024-03-31', '2024-10-26T22:00:00Z', '2024-10-27'],
    ['2026-03-28T23:00:00Z', '2026-03-29', '2026-10-24T22:00:00Z', '2026-10-25'],
    ['2028-03-25T23:00:00Z', '2028-03-26', '2028-10-28T22:00:00Z', '2028-10-29']
  ]) {
    assert.equal(getTodayParisISO(new Date(springPrevUTC)), springDay);
    assert.equal(addDaysISO(springDay, 1), addDaysISO(springDay, 2).slice(0, 8) ? addDaysISO(springDay, 1) : '');
    assert.equal(mapStageDates(springDay).length, 3);
    assert.equal(getTodayParisISO(new Date(fallPrevUTC)), fallDay);
    assert.equal(mapStageDates(fallDay).length, 3);
  }
  assert.equal(addDaysISO('2024-03-30', 2), '2024-04-01');
  assert.equal(addDaysISO('2024-10-26', 2), '2024-10-28');
  assert.equal(addDaysISO('2028-03-25', 2), '2028-03-27');
  assert.equal(addDaysISO('2028-10-28', 2), '2028-10-30');

  // Prototype property names, whitespace, and control characters must all be rejected cleanly
  for (const bad of [
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    '   ',
    '2026-12-19\n',
    '2026-12-19\r',
    '2026-12-19\t',
    '\u00002026-12-19'
  ]) {
    assert.equal(parseISODateUTC(bad), null, `Expected null for ${JSON.stringify(bad)}`);
    assert.deepEqual(mapStageDates(bad), []);
    assert.equal(classifyForecastWindow(bad, '2026-12-19').status, 'invalid');
  }

  // Invalid horizonDays values
  for (const badHorizon of [0, -1, 1.5, NaN, Infinity, '16', null]) {
    const res = classifyForecastWindow('2026-12-19', '2026-12-19', badHorizon);
    assert.equal(res.status, 'invalid');
    assert.deepEqual(res.availableDays, []);
  }
});

