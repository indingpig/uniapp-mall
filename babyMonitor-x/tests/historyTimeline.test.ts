import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { RangeSummary, StatusSegment, TimelineEvent } from '@/api/baby';
import type { HistoryCacheEntry } from '@/utils/historyCache';
import {
  HISTORY_PREVIEW_LIMIT,
  buildHistorySnapshotKey,
  buildTimelineRows,
  countTimelineByCategory,
  fmtClock,
  normalizeDayKey,
  queryTimelineRows,
  sortTimelineRows,
  timelineFilterLabel,
  toTimelineCategory,
} from '@/utils/historyTimeline';
import {
  HISTORY_CACHE_MAX_DAYS,
  HISTORY_TODAY_TTL_MS,
  clearHistoryCache,
  getHistoryCache,
  historyCacheSize,
  isTodayDayKey,
  setHistoryCache,
  shouldRefreshHistoryCache,
} from '@/utils/historyCache';

function localMs(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number {
  return new Date(y, mo - 1, d, h, mi, s).getTime();
}

function seg(
  status: StatusSegment['status'],
  start: number,
  durationMs: number,
  startedInRange = true,
): StatusSegment {
  return { status, startTime: start, endTime: start + durationMs, durationMs, startedInRange };
}

function summary(overrides: Partial<RangeSummary> = {}): RangeSummary {
  return {
    sleepMs: 0,
    cryCount: 0,
    monitoredMs: 0,
    offlineMs: 0,
    eventCount: 0,
    hasData: true,
    ...overrides,
  };
}

beforeEach(() => {
  clearHistoryCache();
});

test('预览上限为 30 条', () => {
  assert.equal(HISTORY_PREVIEW_LIMIT, 30);
});

test('fmtClock 按本地时区输出 HH:mm', () => {
  assert.equal(fmtClock(localMs(2026, 12, 28, 7, 5)), '07:05');
  assert.equal(fmtClock(localMs(2026, 12, 28, 17, 2)), '17:02');
});

test('toTimelineCategory：哭闹/安睡/清醒(含活跃)/离线映射', () => {
  assert.equal(toTimelineCategory('crying'), 'cry');
  assert.equal(toTimelineCategory('sleeping'), 'sleep');
  assert.equal(toTimelineCategory('awake'), 'awake');
  assert.equal(toTimelineCategory('playing'), 'awake');
  assert.equal(toTimelineCategory('offline'), 'offline');
});

test('buildTimelineRows：状态段与有动静合并，默认倒序，并生成起止时间与有效标记', () => {
  const t0 = localMs(2026, 12, 28, 14, 35);
  const t1 = localMs(2026, 12, 28, 16, 40);
  const t2 = localMs(2026, 12, 28, 17, 2);
  const noiseTs = localMs(2026, 12, 28, 16, 35);

  const segments: StatusSegment[] = [
    seg('offline', t0, 2 * 60_000),
    seg('sleeping', t1, 22 * 60_000),
    seg('crying', t2, 45_000),
  ];
  const events: TimelineEvent[] = [{ time: noiseTs, type: 'noise' }];

  const rows = buildTimelineRows(segments, events);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(r => r.timeText), ['17:02', '16:40', '16:35', '14:35']);

  const cry = rows[0]!;
  assert.equal(cry.category, 'cry');
  assert.equal(cry.title, '开始哭闹 · 哭声特征匹配');
  assert.equal(cry.detail, '短暂出现');
  assert.equal(cry.rangeText, '17:02 – 17:02');
  assert.equal(cry.subText, '17:02 · 短暂出现');
  assert.equal(cry.valid, false);

  const sleep = rows[1]!;
  assert.equal(sleep.category, 'sleep');
  assert.equal(sleep.detail, '持续 22 分钟');
  assert.equal(sleep.subText, '16:40 – 17:02 · 持续 22 分钟');
  assert.equal(sleep.valid, true);

  const noise = rows[2]!;
  assert.equal(noise.category, 'noise');
  assert.equal(noise.title, '有动静 · 翻身声检测');
  assert.equal(noise.subText, '16:35 · 短暂出现');
  assert.equal(noise.valid, false);

  const offline = rows[3]!;
  assert.equal(offline.category, 'offline');
  assert.equal(offline.detail, '持续 2 分钟');
  assert.equal(offline.valid, true);
});

test('buildTimelineRows：跨日延续段保留延续文案，起点从 00:00 起算', () => {
  const dayStart = localMs(2026, 12, 28, 0, 0);
  const end = localMs(2026, 12, 28, 7, 30);
  const rows = buildTimelineRows([seg('sleeping', dayStart, end - dayStart, false)], []);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.title, '延续安睡（跨日） · 当日零点已处于安睡');
  assert.equal(row.rangeText, '00:00 – 07:30');
  assert.equal(row.detail, '持续 450 分钟');
  assert.equal(row.valid, true);
});

test('buildTimelineRows：空输入返回空数组，且不修改入参', () => {
  assert.deepEqual(buildTimelineRows(undefined, undefined), []);
  const segments: StatusSegment[] = [seg('awake', 2000, 60_000), seg('sleeping', 1000, 60_000)];
  const snapshot = segments.map(s => ({ ...s }));
  buildTimelineRows(segments, []);
  assert.deepEqual(segments, snapshot);
});

test('countTimelineByCategory：基于全量统计各分类数量', () => {
  const dayStart = localMs(2026, 12, 28, 0, 0);
  const rows = buildTimelineRows(
    [
      seg('sleeping', dayStart + 1000, 60_000),
      seg('crying', dayStart + 120_000, 60_000),
      seg('awake', dayStart + 240_000, 60_000),
      seg('playing', dayStart + 360_000, 30_000),
      seg('offline', dayStart + 480_000, 60_000),
    ],
    [{ time: dayStart + 600_000, type: 'noise' }],
  );
  assert.deepEqual(countTimelineByCategory(rows), {
    all: 6,
    cry: 1,
    sleep: 1,
    awake: 2,
    noise: 1,
    offline: 1,
  });
});

test('queryTimelineRows：分类 + 仅看有效事件 + 正倒序组合', () => {
  const base = localMs(2026, 12, 28, 10, 0);
  const rows = buildTimelineRows(
    [
      seg('crying', base, 45_000), // 短哭闹（无效）
      seg('crying', base + 120_000, 2 * 60_000), // 长哭闹（有效）
      seg('sleeping', base + 300_000, 10 * 60_000), // 安睡（有效）
    ],
    [
      { time: base + 60_000, type: 'noise' },
      { time: base + 180_000, type: 'noise' },
    ],
  );

  assert.equal(queryTimelineRows(rows).length, 5);
  assert.equal(queryTimelineRows(rows, { filter: 'cry' }).length, 2);
  assert.equal(queryTimelineRows(rows, { filter: 'cry', onlyValid: true }).length, 1);
  assert.equal(queryTimelineRows(rows, { onlyValid: true }).length, 2);

  const asc = queryTimelineRows(rows, { filter: 'all', order: 'asc' });
  assert.equal(asc[0]!.timeText, '10:00');
  assert.equal(asc[asc.length - 1]!.timeText, '10:05');

  const desc = sortTimelineRows(rows, 'desc');
  assert.equal(desc[0]!.timeText, '10:05');
  assert.equal(timelineFilterLabel('noise'), '有动静');
  assert.equal(timelineFilterLabel('all'), '全部');
});

test('historyCache：按 dayKey 存取、最多保留 3 天（LRU 写入顺序）', () => {
  const summaryData = summary({ sleepMs: 1000, cryCount: 2, hasData: true });
  const makeEntry = (dayKey: number): HistoryCacheEntry => ({
    dayKey,
    fetchedAt: dayKey + 123,
    summary: summaryData,
    rows: [],
  });

  for (let i = 0; i < HISTORY_CACHE_MAX_DAYS; i++)
    setHistoryCache(makeEntry(i));
  assert.equal(historyCacheSize(), 3);
  assert.ok(getHistoryCache(0));

  // 访问/写入第 4 天 → 淘汰最早写入的第 0 天
  setHistoryCache(makeEntry(3));
  assert.equal(historyCacheSize(), 3);
  assert.equal(getHistoryCache(0), undefined);
  assert.ok(getHistoryCache(3));

  // 覆盖已有 dayKey 会刷新顺序，不增加条数（此时顺序变为 2,3,1）
  setHistoryCache(makeEntry(1));
  assert.equal(historyCacheSize(), 3);
  setHistoryCache(makeEntry(4));
  assert.equal(getHistoryCache(2), undefined);
  assert.ok(getHistoryCache(1));
  assert.ok(getHistoryCache(3));
  assert.ok(getHistoryCache(4));

  clearHistoryCache();
  assert.equal(historyCacheSize(), 0);
  assert.equal(getHistoryCache(4), undefined);
});

test('normalizeDayKey：合法时间戳归一为本地零点，非法/越界回落今天零点', () => {
  const now = localMs(2026, 12, 28, 17, 0);
  const todayZero = localMs(2026, 12, 28, 0, 0);
  const targetZero = localMs(2026, 12, 26, 0, 0);

  assert.equal(normalizeDayKey(localMs(2026, 12, 26, 13, 45), now), targetZero);
  assert.equal(normalizeDayKey(String(localMs(2026, 12, 26, 23, 59)), now), targetZero);
  // 极端 / 非法值统一回落今天零点，避免标题出现 NaN月NaN日
  assert.equal(normalizeDayKey(1e20, now), todayZero);
  assert.equal(normalizeDayKey(Number.POSITIVE_INFINITY, now), todayZero);
  assert.equal(normalizeDayKey(-1, now), todayZero);
  assert.equal(normalizeDayKey(0, now), todayZero);
  assert.equal(normalizeDayKey(undefined, now), todayZero);
  assert.equal(normalizeDayKey('not-a-number', now), todayZero);
});

test('buildHistorySnapshotKey：进行中状态段时长变化会改变快照签名', () => {
  const dayKey = localMs(2026, 12, 28, 0, 0);
  const base = localMs(2026, 12, 28, 16, 0);

  const rowsAt60 = buildTimelineRows([seg('sleeping', base, 60_000)], []);
  const rowsAt120 = buildTimelineRows([seg('sleeping', base, 120_000)], []);

  // 条数、首条 key 均相同，仅时长变化：签名必须不同才能触发列表重绘
  assert.equal(rowsAt60[0]!.key, rowsAt120[0]!.key);
  assert.notEqual(
    buildHistorySnapshotKey(dayKey, rowsAt60),
    buildHistorySnapshotKey(dayKey, rowsAt120),
  );
  // 相同数据签名稳定
  assert.equal(
    buildHistorySnapshotKey(dayKey, rowsAt60),
    buildHistorySnapshotKey(dayKey, buildTimelineRows([seg('sleeping', base, 60_000)], [])),
  );
  // 不同日期签名不同
  assert.notEqual(
    buildHistorySnapshotKey(dayKey, rowsAt60),
    buildHistorySnapshotKey(dayKey + 86_400_000, rowsAt60),
  );
});

test('historyCache：今天缓存 60 秒过期，过去日期不自动过期', () => {
  const now = localMs(2026, 12, 28, 17, 0);
  const todayKey = localMs(2026, 12, 28, 0, 0);
  const yesterdayKey = localMs(2026, 12, 27, 0, 0);
  assert.equal(isTodayDayKey(todayKey, now), true);
  assert.equal(isTodayDayKey(yesterdayKey, now), false);

  const todayEntry: HistoryCacheEntry = {
    dayKey: todayKey,
    fetchedAt: now - HISTORY_TODAY_TTL_MS + 1,
    summary: summary(),
    rows: [],
  };
  assert.equal(shouldRefreshHistoryCache(todayEntry, todayKey, now), false);
  assert.equal(shouldRefreshHistoryCache(todayEntry, todayKey, now + 1), true);
  assert.equal(shouldRefreshHistoryCache(todayEntry, yesterdayKey, now), false);

  const pastEntry: HistoryCacheEntry = {
    dayKey: yesterdayKey,
    fetchedAt: 1,
    summary: summary(),
    rows: [],
  };
  assert.equal(shouldRefreshHistoryCache(pastEntry, yesterdayKey, now), false);
  assert.equal(shouldRefreshHistoryCache(undefined, todayKey, now), true);
});
