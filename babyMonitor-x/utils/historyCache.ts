/**
 * 历史数据共享内存缓存（历史 Tab ↔ 历史详情页）
 *
 * - 仅驻留内存，不落盘；
 * - 按 dayKey（当日零点 ms）缓存完整整理结果，最多保留最近 3 天；
 * - 历史 Tab 拉取成功后写入，详情页优先 0ms 命中；缺失或「今天」缓存超过
 *   60 秒时再后台静默刷新。
 */

import type { RangeSummary } from '@/api/baby';
import type { TimelineRow } from '@/utils/historyTimeline';

export const HISTORY_CACHE_MAX_DAYS = 3;
/** 「今天」的缓存过期时间：超过后下次进入详情页时后台刷新 */
export const HISTORY_TODAY_TTL_MS = 60_000;

export interface HistoryCacheEntry {
  /** 当日零点本地时间戳 */
  dayKey: number;
  /** 本次拉取完成时间（ms） */
  fetchedAt: number;
  /** 接口返回的当日概要（与统计页同源） */
  summary: RangeSummary;
  /** 当日全量整理后的时间线（倒序，不截断） */
  rows: TimelineRow[];
}

const cache = new Map<number, HistoryCacheEntry>();

/** 读取某天缓存（无则 undefined） */
export function getHistoryCache(dayKey: number): HistoryCacheEntry | undefined {
  if (!Number.isFinite(dayKey))
    return undefined;
  return cache.get(dayKey);
}

/** 写入某天缓存，并按最近写入顺序裁剪到 3 天以内 */
export function setHistoryCache(entry: HistoryCacheEntry): void {
  const dayKey = entry.dayKey;
  if (!Number.isFinite(dayKey))
    return;
  cache.delete(dayKey);
  cache.set(dayKey, entry);
  while (cache.size > HISTORY_CACHE_MAX_DAYS) {
    const oldest = cache.keys().next().value as number | undefined;
    if (oldest === undefined)
      break;
    cache.delete(oldest);
  }
}

/** 清空缓存（单测 / 身份切换时使用） */
export function clearHistoryCache(): void {
  cache.clear();
}

/** 当前缓存天数（单测用） */
export function historyCacheSize(): number {
  return cache.size;
}

/** dayKey 是否代表「今天」（本地时区零点比较） */
export function isTodayDayKey(dayKey: number, now: number = Date.now()): boolean {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return dayKey === start.getTime();
}

/**
 * 是否需要刷新缓存：
 * - 无缓存 → true；
 * - 过去的日期（非今天）→ false（历史不再变化）；
 * - 今天且距上次拉取 ≥ 60 秒 → true。
 */
export function shouldRefreshHistoryCache(
  entry: HistoryCacheEntry | undefined,
  dayKey: number,
  now: number = Date.now(),
): boolean {
  if (!entry)
    return true;
  if (!isTodayDayKey(dayKey, now))
    return false;
  return now - entry.fetchedAt >= HISTORY_TODAY_TTL_MS;
}
