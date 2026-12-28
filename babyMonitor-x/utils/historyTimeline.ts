/**
 * 历史时间线共享模型（历史 Tab 轻预览 / 历史详情页共用）
 *
 * 口径说明（与统计页一致）：
 * - 状态行直接来自后端 status_segments（已由服务端裁剪到查询区间并给出真实时长）；
 * - 「有动静」事件来自后端 events（noise）；
 * - 有效事件 = 状态段时长 ≥ 1 分钟且不是翻身/动静事件（详情页「仅看有效事件」开关）。
 */

import type { StatusSegment, TimelineEvent } from '@/api/baby';
import type { CardState } from '@/constants/babyStatus';
import { EVENT_META, toCardState } from '@/constants/babyStatus';
import { ICON_GLYPHS } from '@/constants/iconGlyphs';

/** 历史 Tab 轻预览上限（Q1 拍板：30 条） */
export const HISTORY_PREVIEW_LIMIT = 30;
/** 历史详情页每次追加条数 */
export const HISTORY_PAGE_SIZE = 40;
/** 「有效事件」最短时长阈值：1 分钟 */
export const HISTORY_VALID_MIN_MS = 60_000;

export type TimelineCategory = 'cry' | 'sleep' | 'awake' | 'noise' | 'offline';
export type HistoryFilterKey = 'all' | TimelineCategory;
export type TimelineSortOrder = 'desc' | 'asc';

export interface HistoryFilterOption {
  key: HistoryFilterKey;
  label: string;
}

export const HISTORY_FILTERS: readonly HistoryFilterOption[] = [
  { key: 'all', label: '全部' },
  { key: 'cry', label: '哭闹' },
  { key: 'sleep', label: '安睡' },
  { key: 'awake', label: '清醒' },
  { key: 'noise', label: '有动静' },
  { key: 'offline', label: '离线' },
];

export interface TimelineRow {
  key: string;
  /** 事件开始时间（排序与左侧时间列） */
  ts: number;
  /** 事件结束时间（有动静事件与 ts 相同） */
  endTs: number;
  durationMs: number;
  category: TimelineCategory;
  state: CardState;
  /** 左侧时间列：HH:mm */
  timeText: string;
  /** 精确起止时间：`HH:mm – HH:mm`（有动静为 `HH:mm`） */
  rangeText: string;
  title: string;
  /** 简版时长文案（历史 Tab）：`持续 22 分钟` / `短暂出现` */
  detail: string;
  /** 详情页副文案：`17:02 – 17:03 · 持续 1 分钟` / `16:35 · 短暂出现` */
  subText: string;
  glyph: string;
  chipClass: string;
  glyphClass: string;
  /** 是否属于有效事件（≥1 分钟的状态段；翻身/动静事件恒为 false） */
  valid: boolean;
}

const STATE_CHIP_CLASS: Record<CardState, string> = {
  sleep: 'tl-row__chip--sleep',
  awake: 'tl-row__chip--awake',
  active: 'tl-row__chip--active',
  noise: 'tl-row__chip--noise',
  cry: 'tl-row__chip--cry',
  offline: 'tl-row__chip--offline',
};

const STATE_GLYPH_CLASS: Record<CardState, string> = {
  sleep: 'tl-row__glyph--sleep',
  awake: 'tl-row__glyph--awake',
  active: 'tl-row__glyph--active',
  noise: 'tl-row__glyph--noise',
  cry: 'tl-row__glyph--cry',
  offline: 'tl-row__glyph--offline',
};

const META_TITLE: Record<string, string> = {
  sleeping: '开始安睡',
  awake: '开始清醒',
  playing: '清醒活跃',
  crying: '开始哭闹',
  offline: '设备离线',
};

const META_SUB: Record<string, string> = {
  sleeping: '音量回落至底噪区间',
  awake: '有咿呀声活动',
  playing: '持续发声，起伏较大',
  crying: '哭声特征匹配',
  offline: '连接中断',
};

const META_TITLE_CARRY: Record<string, string> = {
  sleeping: '延续安睡（跨日）',
  awake: '延续清醒（跨日）',
  playing: '延续活跃（跨日）',
  crying: '延续哭闹（跨日）',
  offline: '延续离线（跨日）',
};

const META_SUB_CARRY: Record<string, string> = {
  sleeping: '当日零点已处于安睡',
  awake: '当日零点已处于清醒',
  playing: '当日零点已处于活跃',
  crying: '当日零点前开始哭闹',
  offline: '当日零点前已离线',
};

function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}

/** 时间戳 → 本地 HH:mm */
export function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 状态字符串 → 筛选分类 */
export function toTimelineCategory(status: string): TimelineCategory {
  switch (status) {
    case 'crying':
      return 'cry';
    case 'sleeping':
      return 'sleep';
    case 'awake':
    case 'playing':
      return 'awake';
    case 'offline':
      return 'offline';
    default:
      return 'offline';
  }
}

/** 时长文案：≥1 分钟按分钟取整（与原历史页一致），不足 1 分钟为「短暂出现」 */
function durationDetail(durationMs: number): string {
  if (durationMs < HISTORY_VALID_MIN_MS)
    return '短暂出现';
  return `持续 ${Math.max(1, Math.round(durationMs / 60_000))} 分钟`;
}

function buildStatusRow(segment: StatusSegment, idx: number): TimelineRow {
  const state = toCardState(segment.status);
  const meta = EVENT_META[state];
  const durationMs = Math.max(0, segment.durationMs ?? (segment.endTime - segment.startTime));
  const startTs = segment.startTime;
  const endTs = Math.max(startTs, segment.endTime ?? startTs + durationMs);
  const carry = !segment.startedInRange;
  const title = carry
    ? `${META_TITLE_CARRY[segment.status] ?? '状态延续（跨日）'} · ${META_SUB_CARRY[segment.status] ?? ''}`
    : `${META_TITLE[segment.status] ?? '状态切换'} · ${META_SUB[segment.status] ?? ''}`;
  const detail = durationDetail(durationMs);
  const timeText = fmtClock(startTs);
  const rangeText = `${timeText} – ${fmtClock(endTs)}`;
  const subText = durationMs >= HISTORY_VALID_MIN_MS ? `${rangeText} · ${detail}` : `${timeText} · ${detail}`;
  return {
    key: `seg-${startTs}-${segment.status}-${idx}`,
    ts: startTs,
    endTs,
    durationMs,
    category: toTimelineCategory(segment.status),
    state,
    timeText,
    rangeText,
    title,
    detail,
    subText,
    glyph: ICON_GLYPHS[meta.icon] ?? '',
    chipClass: STATE_CHIP_CLASS[state],
    glyphClass: STATE_GLYPH_CLASS[state],
    valid: durationMs >= HISTORY_VALID_MIN_MS,
  };
}

function buildNoiseRow(event: TimelineEvent, idx: number): TimelineRow {
  const meta = EVENT_META.noise;
  const ts = event.time;
  const timeText = fmtClock(ts);
  return {
    key: `noise-${ts}-${idx}`,
    ts,
    endTs: ts,
    durationMs: 0,
    category: 'noise',
    state: 'noise',
    timeText,
    rangeText: timeText,
    title: '有动静 · 翻身声检测',
    detail: '短暂出现',
    subText: `${timeText} · 短暂出现`,
    glyph: ICON_GLYPHS[meta.icon] ?? '',
    chipClass: STATE_CHIP_CLASS.noise,
    glyphClass: STATE_GLYPH_CLASS.noise,
    valid: false,
  };
}

/**
 * 构建时间线行（默认按时间倒序：最新在前）。
 * 纯函数，不修改入参。
 */
export function buildTimelineRows(
  segments: StatusSegment[] | undefined,
  events: TimelineEvent[] | undefined,
): TimelineRow[] {
  const statusRows = (segments ?? []).map((s, i) => buildStatusRow(s, i));
  const noiseRows = (events ?? [])
    .filter(e => e.type === 'noise')
    .map((e, i) => buildNoiseRow(e, i));
  return [...statusRows, ...noiseRows].sort((a, b) => b.ts - a.ts);
}

/** 按时间排序（返回新数组，不修改入参） */
export function sortTimelineRows(rows: TimelineRow[], order: TimelineSortOrder): TimelineRow[] {
  const next = [...rows];
  next.sort((a, b) => (order === 'asc' ? a.ts - b.ts : b.ts - a.ts));
  return next;
}

/** 统计各分类条数（基于全量行，不随仅看有效事件变化，以保持筛选胶囊稳定） */
export function countTimelineByCategory(rows: TimelineRow[]): Record<HistoryFilterKey, number> {
  const counts: Record<HistoryFilterKey, number> = {
    all: rows.length,
    cry: 0,
    sleep: 0,
    awake: 0,
    noise: 0,
    offline: 0,
  };
  for (const r of rows)
    counts[r.category]++;
  return counts;
}

export interface TimelineQuery {
  filter?: HistoryFilterKey;
  onlyValid?: boolean;
  order?: TimelineSortOrder;
}

/** 按分类 / 有效事件 / 时间顺序筛选并排序（返回新数组） */
export function queryTimelineRows(rows: TimelineRow[], query: TimelineQuery = {}): TimelineRow[] {
  const filter = query.filter ?? 'all';
  const onlyValid = query.onlyValid ?? false;
  const order = query.order ?? 'desc';
  const filtered = rows.filter((r) => {
    if (filter !== 'all' && r.category !== filter)
      return false;
    if (onlyValid && !r.valid)
      return false;
    return true;
  });
  return sortTimelineRows(filtered, order);
}

/** 筛选胶囊文案（分类名） */
export function timelineFilterLabel(filter: HistoryFilterKey): string {
  return HISTORY_FILTERS.find(f => f.key === filter)?.label ?? '全部';
}

/**
 * 轻快照签名（历史 Tab 轻预览用）：
 * 当天日期 / 总条数 / 最新一条的 key 与时长任一变化即视为需要重绘——
 * 尤其「进行中」状态段（持续安睡/清醒等）在 60s 刷新后条数与 key 不变，
 * 必须把 durationMs 纳入签名，否则顶部概要已更新但列表首行时长文案仍停在旧值。
 */
export function buildHistorySnapshotKey(dayKey: number, rows: readonly TimelineRow[]): string {
  const first = rows[0];
  return `${dayKey}:${rows.length}:${first?.key ?? ''}:${first?.durationMs ?? 0}`;
}

/**
 * 规范化路由传入的 dayKey（当日零点 ms）：
 * 非数字、非正数或越界时间戳（如 1e20，new Date 后为 Invalid Date）一律回落为今天零点。
 */
export function normalizeDayKey(value: unknown, now: number = Date.now()): number {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) {
    const d = new Date(n);
    if (Number.isFinite(d.getTime())) {
      d.setHours(0, 0, 0, 0);
      const ts = d.getTime();
      if (Number.isFinite(ts))
        return ts;
    }
  }
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return today.getTime();
}
