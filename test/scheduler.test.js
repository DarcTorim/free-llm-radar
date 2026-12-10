import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCron, cronMatch, nextRun } from '../src/scheduler.js';

test('cron: шаги, диапазоны, списки, день недели', () => {
  const d = new Date(2026, 10, 23, 9, 0); // пн 23.11.2026 09:00
  assert.ok(cronMatch('0 9 * * *', d));
  assert.ok(cronMatch('*/15 * * * *', d));
  assert.ok(cronMatch('0 9 * * 1-5', d));
  assert.ok(!cronMatch('0 9 * * 6,0', d));
  assert.ok(cronMatch('0 9 * * 7', new Date(2026, 10, 29, 9, 0))); // вс как 7
  assert.ok(cronMatch('0 9 1 * 1', d)); // dom ИЛИ dow
  assert.throws(() => parseCron('61 * * * *'));
  assert.throws(() => parseCron('* * *'));
  assert.equal(new Date(nextRun('0 10 * * 1', d)).getHours(), 10); // тот же понедельник, 10:00
  assert.equal(new Date(nextRun('0 10 * * 1', new Date(2026, 10, 23, 11, 0))).getDate(), 30);
});
