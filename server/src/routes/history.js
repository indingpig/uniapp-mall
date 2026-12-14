import { Router } from 'express';
import { SEGMENT_SOURCE } from '../services/dataStore.js';
import { ok } from '../services/errors.js';
import { summarizeSegments } from '../services/segmentStats.js';

/**
 * 只认真实设备态。调试台显式 recordHistory 写入的 `source='debug'` 段不参与
 * 任何口径——与 routes/stats.js 保持完全一致，保证历史页与统计页同一天数字相等，
 * 也维持「单开放段、段间无缝无叠」不变式。
 */
const REAL_SOURCES = [SEGMENT_SOURCE.DEVICE];

/**
 * 历史记录接口
 *
 * 2026-12-11 口径重构：区间查询不再返回 500ms 原始采样切片，而是直接返回
 * **完整的真实状态事件段**（一次状态切换一段，含起止时间与时长）与 noise 事件。
 *
 * 为什么要换：原实现 `getRange(from,to).slice(0, pageSize=1000).reverse()` 只取到
 * 区间**最老**的 1000 条采样——500ms 一条，仅覆盖 8.3 分钟；前端再按「最后一条采样
 * → rangeEnd」补时长，于是离线几小时/几天直接被算成「持续安睡」。
 * 现在段在服务端就裁到 [from, to)，时长只来自段本身（endTime - startTime），
 * 前端不再做任何推导，截断问题从结构上消失。
 */
export function createHistoryRoutes(dataStore) {
  const router = Router();

  /**
   * GET /api/history
   *
   * 两种模式：
   * - 区间模式（带 from & to）：返回区间内完整状态段 + noise 事件 + summary
   * - 分页模式（不带）：返回最近的原始采样分页（实时/诊断用途，首页最近事件用）
   */
  router.get('/', (req, res) => {
    const { page = 1, pageSize = 20, from, to } = req.query;
    const pageNum = Math.max(1, Number(page) || 1);
    // pageSize 只对分页模式生效；区间模式恒返回全量段，不受任何条数上限影响
    const size = Math.max(1, Number(pageSize) || 20);

    if (from && to) {
      const fromMs = Number(from);
      const toMs = Number(to);
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
        ok(res, emptyRangeResponse(fromMs, toMs));
        return;
      }

      // 开放段用「现在」充当临时终点（正在进行的这一段要能查到当前进度）
      const asOf = Date.now();
      const segments = dataStore.getSegmentsOverlapping(fromMs, toMs, { asOf, sources: REAL_SOURCES });
      const summary = summarizeSegments(segments, { from: fromMs, to: toMs });

      const events = dataStore.getEvents(fromMs, toMs);

      ok(res, {
        // 已裁到 [from, to)：起止时间/时长都是最终值，前端直接展示
        segments: summary.segments.map(s => ({
          status: s.status,
          startTime: s.startTime,
          endTime: s.endTime,
          durationMs: s.durationMs,
          startedInRange: s.startedInRange,
        })),
        events: events.map(e => ({ time: e.time, type: e.type })),
        // 历史页概要三栏直接用这三项，与统计页同源（同一天必然一致）
        summary: {
          sleepMs: summary.sleepMs,
          cryCount: summary.cryCount,
          monitoredMs: summary.monitoredMs,
          offlineMs: summary.offlineMs,
          eventCount: summary.segments.length,
          hasData: summary.hasData,
        },
        from: fromMs,
        to: toMs,
      });
      return;
    }

    // 分页模式：原始采样（首页「最近事件」、诊断用），口径不变
    const paged = dataStore.getPage({ page: pageNum, pageSize: size });
    const events = dataStore.getEvents(Date.now() - 6 * 86_400_000, Date.now());

    ok(res, {
      items: paged.items.map(r => ({
        time: r.time,
        rms: r.rms,
        peak: r.peak,
        db: Math.round(20 * Math.log10(Math.max(r.rms, 1))),
        status: r.status,
      })),
      events: events.map(e => ({ time: e.time, type: e.type })),
      total: paged.total,
      page: pageNum,
      pageSize: size,
    });
  });

  return router;
}

function emptyRangeResponse(fromMs, toMs) {
  return {
    segments: [],
    events: [],
    summary: {
      sleepMs: 0,
      cryCount: 0,
      monitoredMs: 0,
      offlineMs: 0,
      eventCount: 0,
      hasData: false,
    },
    from: Number.isFinite(fromMs) ? fromMs : 0,
    to: Number.isFinite(toMs) ? toMs : 0,
  };
}
