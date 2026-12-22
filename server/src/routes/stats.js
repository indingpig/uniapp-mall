import { Router } from 'express';
import { dataStore, SEGMENT_SOURCE } from '../services/dataStore.js';
import { ok, ApiError } from '../services/errors.js';
import {
  localDayStart,
  summarizeByDay,
  summarizeSegments,
} from '../services/segmentStats.js';

/** 统计只认真实设备态；调试台显式 recordHistory 写入的段不参与口径 */
const REAL_SOURCES = [SEGMENT_SOURCE.DEVICE];
/** 单次查询最多回溯天数（月视图最多 62 天，留足余量防滥用） */
const MAX_RANGE_DAYS = 400;

/**
 * 统计接口
 *
 * 2026-12-11 口径重构：所有数字都从 `status_segments`（真实状态段）算出来，
 * 取代原先对 samples 的 `SUM(status='crying')` 聚合：
 *   - cryCount 原先是 **500ms 采样帧数**（哭 10 秒记 20 次），与历史页按状态切换
 *     计数完全对不上；现在是「进入 crying 的段数」，两页同源同值。
 *   - 新增 sleepMs / monitoredMs：睡眠柱状图改用真实每日睡眠时长；monitoredMs
 *     用来区分「整天离线（=0）」与「在线但没睡/没哭（>0 且 sleepMs=0）」。
 *   - 不再受任何 1000 条采样上限影响（状态段一次切换一行，一周也就几百行）。
 */
export function createStatsRoutes() {
  const router = Router();

  /**
   * GET /api/stats/daily?days=7
   * 逐日真实统计（升序补齐，缺日补零并标 hasData=false）。
   * 字段是原契约的超集：保留 date/maxRms/avgRms/sampleCount，新增
   * sleepMs/cryCount(真实次数)/monitoredMs/offlineMs/hasData。
   */
  router.get('/daily', (req, res) => {
    const daysRaw = Number(req.query.days);
    const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(MAX_RANGE_DAYS, Math.trunc(daysRaw)) : 7;

    const todayStart = localDayStart(Date.now());
    // 窗口起点 = 今天往前 days-1 天的本地 0 点
    let from = todayStart;
    for (let i = 1; i < days; i++) {
      const d = new Date(from);
      d.setDate(d.getDate() - 1);
      from = localDayStart(d.getTime());
    }
    const to = Date.now();

    const segments = dataStore.getSegmentsOverlapping(from, to, { asOf: to, sources: REAL_SOURCES });
    const perDay = summarizeByDay(segments, { from, to, days });

    // 原始采样的音量指标仍按 samples 聚合（只作参考列，不参与时长/次数口径）
    const rmsByDate = new Map(
      dataStore.getDailySampleStats(days).map(r => [r.date, r]),
    );

    ok(res, perDay.map((d) => {
      const rms = rmsByDate.get(d.date);
      return {
        date: d.date,
        // —— 真实口径（状态段） ——
        cryCount: d.cryCount,
        sleepMs: d.sleepMs,
        monitoredMs: d.monitoredMs,
        offlineMs: d.offlineMs,
        awakeMs: d.awakeMs,
        cryingMs: d.cryingMs,
        playingMs: d.playingMs,
        hasData: d.hasData,
        // —— 采样参考列（音量/条数，实时诊断口径） ——
        maxRms: rms?.maxRms ?? 0,
        avgRms: rms?.avgRms ?? 0,
        sampleCount: rms?.sampleCount ?? 0,
      };
    }));
  });

  /**
   * GET /api/stats/range?from=&to=
   * 任意区间的真实统计（统计页「今日/本周/本月」共用，含环比基线区间）。
   */
  router.get('/range', (req, res) => {
    const from = Number(req.query.from);
    const to = Number(req.query.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      throw new ApiError(400, 'from/to 参数无效', 'BAD_RANGE');
    }
    const spanDays = (to - from) / 86_400_000;
    if (spanDays > MAX_RANGE_DAYS) {
      throw new ApiError(400, `查询区间过长（上限 ${MAX_RANGE_DAYS} 天）`, 'RANGE_TOO_LARGE');
    }

    const segments = dataStore.getSegmentsOverlapping(from, to, { asOf: Date.now(), sources: REAL_SOURCES });
    const s = summarizeSegments(segments, { from, to });
    const perDay = summarizeByDay(segments, { from, to });

    // 区间内**新发生**的哭闹事件（左侧截断延续进来的不算一次新事件）
    const cryEvents = s.cryEpisodes.filter(e => e.startedInRange);
    const cryDurations = cryEvents.map(e => e.durationMs);

    ok(res, {
      from,
      to,
      summary: {
        sleepMs: s.sleepMs,
        cryCount: s.cryCount,
        monitoredMs: s.monitoredMs,
        offlineMs: s.offlineMs,
        spanMs: s.spanMs,
        hasData: s.hasData,
        // 单次哭闹时长（平均/最长）：由真实哭闹事件段算出，不再近似
        cryAvgMs: cryDurations.length ? Math.round(cryDurations.reduce((a, b) => a + b, 0) / cryDurations.length) : 0,
        cryMaxMs: cryDurations.length ? Math.max(...cryDurations) : 0,
      },
      // 状态时间分布（时长口径，已排除 offline）
      distribution: s.distribution,
      // 哭闹单次明细（今日视图直接渲染）
      cryEpisodes: cryEvents.map(e => ({
        startTime: e.startTime,
        endTime: e.endTime,
        durationMs: e.durationMs,
      })),
      // 按本地日期切分的睡眠时长（跨午夜正确切分）
      sleepByDay: s.sleepByDay,
      // 夜间(20:00–08:00)/小睡 拆分
      sleepSplit: s.sleepSplit,
      // 逐日真实数据（柱状图/离线整天判定用，与 /daily 同口径）
      days: perDay,
    });
  });

  /** 获取每小时统计（原始采样口径，实时/诊断用；crySampleCount 是帧数不是次数） */
  router.get('/hourly', (_req, res) => {
    const stats = dataStore.getAllHourlyStats();
    const result = [];
    for (let h = 0; h < 24; h++) {
      const s = stats[h] || { maxRms: 0, avgRms: 0, count: 0, crySampleCount: 0 };
      result.push({ hour: h, ...s });
    }
    ok(res, result);
  });

  /**
   * GET /api/stats/summary
   * today/total 都是真实状态段口径：cryCount = 进入 crying 的次数。
   */
  router.get('/summary', (_req, res) => {
    const now = Date.now();
    const todayStart = localDayStart(now);

    const todaySegments = dataStore.getSegmentsOverlapping(todayStart, now, { asOf: now, sources: REAL_SOURCES });
    const today = summarizeSegments(todaySegments, { from: todayStart, to: now });

    // total = 保留期内的全部真实段（供设备详情页等展示累计）。
    // 这里只做**单遍累加**，不复用 summarizeSegments——后者会顺带算逐小时夜间/小睡
    // 拆分与按天切分，对 400 天全量段是纯浪费（单条段切到小时级会产生上万次 Date 运算）。
    const total = dataStore.accumulateSegmentTotals(0, now, { asOf: now, sources: REAL_SOURCES });

    const todayRms = dataStore.getDailySampleStats(1)[0];

    ok(res, {
      today: {
        cryCount: today.cryCount,
        sleepMs: today.sleepMs,
        monitoredMs: today.monitoredMs,
        offlineMs: today.offlineMs,
        hasData: today.hasData,
        maxRms: todayRms?.maxRms ?? 0,
        avgRms: todayRms?.avgRms ?? 0,
        sampleCount: todayRms?.sampleCount ?? 0,
      },
      total: {
        cryCount: total.cryCount,
        sleepMs: total.sleepMs,
        monitoredMs: total.monitoredMs,
        // 全库真实采样总数（旧实现误用了今日采样数，跨天后会明显偏小）
        sampleCount: dataStore.getTotalSampleCount(),
      },
    });
  });

  return router;
}
