/**
 * 历史记录 → 展示层映射（历史页 / 统计页共用）
 *
 * 2026-12-11 口径重构：历史与统计的时长/次数**全部由后端状态段算出**
 * （`/api/history`、`/api/stats/range` 直接返回真实状态事件段与概要），
 * 前端不再从 500ms 原始采样推导任何时长。
 *
 * 为什么改：原 `deriveTimeline()` 拿「最后一条采样 → rangeEnd」补最后一段时长，
 * 而 pagesize=1000 的采样切片只覆盖 8.3 分钟，于是设备离线/被截断后的几小时
 * 甚至几天都被算成「持续安睡」。现在时长只来自段的 endTime - startTime，
 * 结构上不可能再出现这类虚增。
 */
import type { StatusSegment } from '@/api/baby';

/** 时间线一行所需的事件视图（由后端状态段直接映射，不做任何推导） */
export interface StatusEvent {
  time: number;
  from: string;
  to: string;
  /** 该状态的真实持续时长 ms（后端 endTime - startTime） */
  durationMs: number;
  /** 是否在查询区间内新发生（false = 从区间之前延续进来） */
  startedInRange: boolean;
}

/**
 * 状态段 → 时间线事件（纯映射，不含任何时长计算）。
 * @param segments 后端已裁剪到查询区间的状态段
 */
export function segmentsToEvents(segments: StatusSegment[] | undefined): StatusEvent[] {
  if (!segments?.length)
    return [];
  return [...segments]
    .sort((a, b) => a.startTime - b.startTime)
    .map((s, i, arr) => ({
      time: s.startTime,
      from: arr[i - 1]?.status ?? '',
      to: s.status,
      durationMs: s.durationMs,
      startedInRange: s.startedInRange,
    }));
}

/** 时间戳 → 本地日期键 YYYY-MM-DD（勿用 toISOString：UTC 会在跨午夜后偏移一天） */
export function fmtDateKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** ms → "8h 32m" / "2m 40s" */
export function fmtDuration(ms: number): string {
  const totalMin = Math.floor(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const s = Math.floor((ms % 60_000) / 1000);
  if (h > 0)
    return `${h}h ${m}m`;
  if (m > 0)
    return `${m}m ${s}s`;
  return `${s}s`;
}
