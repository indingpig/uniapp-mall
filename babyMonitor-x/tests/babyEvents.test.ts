import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fmtDateKey, fmtDuration, segmentsToEvents } from '@/utils/babyEvents';

test('segmentsToEvents：空输入返回空数组', () => {
  assert.deepEqual(segmentsToEvents(undefined), []);
  assert.deepEqual(segmentsToEvents([]), []);
});

test('segmentsToEvents：按 startTime 升序映射，from 取前一段状态', () => {
  const events = segmentsToEvents([
    { status: 'crying', startTime: 3000, endTime: 4000, durationMs: 1000, startedInRange: true },
    { status: 'sleeping', startTime: 1000, endTime: 3000, durationMs: 2000, startedInRange: false },
    { status: 'awake', startTime: 4000, endTime: 9000, durationMs: 5000, startedInRange: true },
  ]);

  assert.deepEqual(events, [
    { time: 1000, from: '', to: 'sleeping', durationMs: 2000, startedInRange: false },
    { time: 3000, from: 'sleeping', to: 'crying', durationMs: 1000, startedInRange: true },
    { time: 4000, from: 'crying', to: 'awake', durationMs: 5000, startedInRange: true },
  ]);
});

test('fmtDateKey：按本地时区输出 YYYY-MM-DD', () => {
  assert.equal(fmtDateKey(new Date(2026, 0, 5, 23, 59, 59).getTime()), '2026-01-05');
  assert.equal(fmtDateKey(new Date(2026, 11, 31, 0, 0, 0).getTime()), '2026-12-31');
});

test('fmtDuration：小时 / 分钟 / 秒三档格式', () => {
  assert.equal(fmtDuration((8 * 3600 + 32 * 60) * 1000), '8h 32m');
  assert.equal(fmtDuration((2 * 60 + 40) * 1000), '2m 40s');
  assert.equal(fmtDuration(59_999), '59s');
  assert.equal(fmtDuration(60_000), '1m 0s');
  assert.equal(fmtDuration(0), '0s');
});
