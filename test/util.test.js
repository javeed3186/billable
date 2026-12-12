import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isIsoDate, isoDateIn, addDays } from '../src/lib/util.js';
import { sslFor } from '../src/db/index.js';

test('isIsoDate rejects impossible calendar dates', () => {
  assert.equal(isIsoDate('2026-12-12'), true);
  assert.equal(isIsoDate('2028-02-29'), true); // leap year
  assert.equal(isIsoDate('2026-02-29'), false);
  assert.equal(isIsoDate('2026-02-31'), false); // Date.parse would roll this over to 3 March
  assert.equal(isIsoDate('2026-13-01'), false);
  assert.equal(isIsoDate('2026-1-01'), false);
  assert.equal(isIsoDate(''), false);
  assert.equal(isIsoDate(undefined), false);
});

test('today is computed in the business time zone, not UTC', () => {
  const lateEveningUtc = new Date('2026-12-11T20:00:00Z'); // 01:30 on the 12th in India
  assert.equal(isoDateIn('UTC', lateEveningUtc), '2026-12-11');
  assert.equal(isoDateIn('Asia/Kolkata', lateEveningUtc), '2026-12-12');
  assert.equal(isoDateIn('America/Los_Angeles', lateEveningUtc), '2026-12-11');
});

test('addDays crosses months and years without timezone drift', () => {
  assert.equal(addDays('2026-12-25', 14), '2027-01-08');
  assert.equal(addDays('2028-02-15', 14), '2028-02-29');
});

test('Postgres TLS is on for external hosts and off for Render internal URLs', () => {
  assert.equal(sslFor('postgresql://u:p@dpg-abc123-a/billable', ''), false); // Render internal
  assert.deepEqual(sslFor('postgresql://u:p@dpg-abc123-a.singapore-postgres.render.com/billable', ''), { rejectUnauthorized: false });
  assert.equal(sslFor('postgres://u:p@localhost:5432/db', ''), false);
  assert.deepEqual(sslFor('postgres://u:p@localhost:5432/db?sslmode=require', ''), { rejectUnauthorized: false });
  assert.equal(sslFor('postgres://u:p@db.example.com/db?sslmode=disable', ''), false);
  assert.equal(sslFor('postgres://u:p@db.example.com/db', 'false'), false); // explicit override
  assert.deepEqual(sslFor('postgres://u:p@dpg-abc123-a/db', 'true'), { rejectUnauthorized: false });
});
