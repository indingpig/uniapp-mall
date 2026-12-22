/**
 * 状态段 → 业务口径统计（纯函数，无 IO，便于单元测试）
 *
 * 输入是 dataStore.getSegmentsOverlapping() 返回的**真实状态区间**（一次状态切换
 * 一行，含 sleeping/awake/crying/playing/offline），输出历史页与统计页需要的一切：
 * 区间时长、按本地日期切分、状态分布、哭闹事件列表、夜间/小睡拆分。
 *
 * 三条不可退让的口径（对应本次改造的三个 bug）：
 *   1. **时长只来自段本身**（endTime - startTime），不靠「下一条采样」推导，
 *      因此不会有「最后一条采样到区间末端」被算成持续状态的问题。
 *   2. **offline 段不折算成任何在线状态**：它只贡献 offlineMs / 有效监测时长的扣减，
 *      绝不进 sleepMs / awakeMs。
 *   3. **哭闹次数 = 进入 crying 的段数**，与每天/每周/每月口径同源，历史页与统计页
 *      对同一天必然给出同一个数字。
 */

/** 参与「在线」时长统计的状态（offline 除外） */
export const ONLINE_STATUSES = ['sleeping', 'awake', 'crying', 'playing'];

/** 夜间/小睡的分界（本地小时）：20:00–08:00 记夜间，08:00–20:00 记小睡 */
export const NIGHT_START_HOUR = 20;
export const NIGHT_END_HOUR = 8;

const DAY_MS = 86_400_000;

/** 时间戳 → 本地日期键 YYYY-MM-DD（勿用 toISOString：UTC 会跨午夜偏移） */
export function localDateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 某时刻当天 0 点的本地时间戳 */
export function localDayStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 某时刻次日 0 点的本地时间戳（按日历 +1 天，DST 下也不是简单 +24h） */
export function nextLocalDayStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

/**
 * 把一个 [start, end) 区间按**本地日期边界**切成若干 {dateKey, ms} 片段。
 * 跨午夜的段（如 23:00 → 次日 01:00）会得到两天各 1h，而不是整天记在起始日。
 * 用日历逐步推进而非 start + 86400000，夏令时切换日也不会偏一小时。
 * @param {number} start
 * @param {number} end
 * @returns {{dateKey: string, ms: number}[]}
 */
export function splitByLocalDay(start, end) {
  const out = [];
  if (!(end > start)) return out;
  let cursor = start;
  // 防御：单段理论上不会超过数十天，循环上限兜住脏数据（end 传了 Infinity 之类）
  for (let guard = 0; cursor < end && guard < 4000; guard++) {
    const boundary = nextLocalDayStart(cursor);
    const sliceEnd = Math.min(boundary, end);
    out.push({ dateKey: localDateKey(cursor), ms: sliceEnd - cursor });
    cursor = sliceEnd;
  }
  return out;
}

/**
 * 把段裁剪到 [from, to) 并补齐端点字段。
 * 返回的 startTime/endTime 已是**裁剪后**的值——前端不需要再做任何区间推导，
 * 「最后一段延续到区间外」这种情况在服务端就已经被裁干净了。
 * @param {{status:string, startTime:number, endTime:number}[]} segments
 * @param {number} from
 * @param {number} to
 */
export function clampSegments(segments, from, to) {
  const out = [];
  for (const s of segments) {
    const start = Math.max(s.startTime, from);
    const end = Math.min(s.endTime, to);
    if (!(end > start)) continue; // 零长/负长段丢弃：不代表任何真实占用时间
    out.push({
      status: s.status,
      startTime: start,
      endTime: end,
      durationMs: end - start,
      // 是否由区间起点截断（该状态在区间开始前就已持续）——历史页据此决定要不要显示成「切换」行
      startedInRange: s.startTime >= from,
    });
  }
  // 起点排序稳定输出（SQL 已排序，这里兜住调用方传入手工构造的数组）
  return out.sort((a, b) => a.startTime - b.startTime);
}

/**
 * 统计核心：给一段真实状态段，算出所有业务口径。
 *
 * @param {{status:string,startTime:number,endTime:number}[]} segments 原始段（未裁剪）
 * @param {object} [opts]
 * @param {number} [opts.from] 区间起点（缺省按段的最早起点）
 * @param {number} [opts.to] 区间终点（缺省按段的最晚终点）
 * @returns {{
 *   segments: Array, sleepMs: number, cryCount: number, onlineMs: number,
 *   offlineMs: number, monitoredMs: number, spanMs: number,
 *   sleepByDay: Record<string, number>, cryEpisodes: Array,
 *   distribution: {status:string, ms:number, ratio:number}[],
 *   sleepSplit: {nightMs:number, napMs:number},
 *   hasData: boolean
 * }}
 */
export function summarizeSegments(segments, { from, to } = {}) {
  const list = Array.isArray(segments) ? segments.filter(s => s && Number.isFinite(s.startTime)) : [];

  const rangeFrom = Number.isFinite(from)
    ? from
    : (list.length ? Math.min(...list.map(s => s.startTime)) : 0);
  const rangeTo = Number.isFinite(to)
    ? to
    : (list.length ? Math.max(...list.map(s => s.endTime ?? s.startTime)) : 0);

  const clamped = clampSegments(list, rangeFrom, rangeTo);

  const statusMs = {};
  let sleepMs = 0;
  let onlineMs = 0;
  let offlineMs = 0;
  const sleepByDay = {};
  const cryEpisodes = [];
  let sleepNightMs = 0;
  let sleepNapMs = 0;

  for (const seg of clamped) {
    const { status, startTime, endTime, durationMs } = seg;
    statusMs[status] = (statusMs[status] ?? 0) + durationMs;

    if (status === 'offline') {
      offlineMs += durationMs;
      continue; // 离线绝不计入任何在线状态
    }
    onlineMs += durationMs;

    if (status === 'sleeping') {
      sleepMs += durationMs;
      for (const part of splitByLocalDay(startTime, endTime)) {
        sleepByDay[part.dateKey] = (sleepByDay[part.dateKey] ?? 0) + part.ms;
      }
      const split = splitSleepNightNap(startTime, endTime);
      sleepNightMs += split.nightMs;
      sleepNapMs += split.napMs;
    }

    if (status === 'crying') {
      cryEpisodes.push({
        startTime,
        endTime,
        durationMs,
        // 区间左侧截断的哭闹不属于本次区间内的「新发生」事件，不计数
        startedInRange: seg.startedInRange,
      });
    }
  }

  // 哭闹次数 = 本次区间内**新进入** crying 的次数（区间外延续进来的不算一次提醒）
  const cryCount = cryEpisodes.filter(e => e.startedInRange).length;

  const distributionTotal = Object.entries(statusMs)
    .filter(([s]) => s !== 'offline')
    .reduce((sum, [, ms]) => sum + ms, 0);
  const distribution = Object.entries(statusMs)
    .filter(([s]) => s !== 'offline')
    .map(([status, ms]) => ({ status, ms, ratio: distributionTotal > 0 ? ms / distributionTotal : 0 }))
    .sort((a, b) => b.ratio - a.ratio);

  return {
    segments: clamped,
    sleepMs,
    cryCount,
    cryEpisodes,
    onlineMs,
    offlineMs,
    // 有效监测时长：设备真实在线的累计时间（不含离线空窗）。
    // 用它区分「整天离线（=0）」与「在线但没睡/没哭（>0 且 sleepMs=0）」
    monitoredMs: onlineMs,
    spanMs: Math.max(0, rangeTo - rangeFrom),
    sleepByDay,
    distribution,
    sleepSplit: { nightMs: sleepNightMs, napMs: sleepNapMs },
    // 与 summarizeByDay 的 hasData（monitoredMs > 0）严格同口径：
    // 整天只有 offline 段时，区间里**没有任何真实在线时间**，不能算作有数据
    hasData: onlineMs > 0,
  };
}

/**
 * 把一个睡眠区间按夜间(20:00–08:00)/白天切成 nightMs / napMs。
 * 用小时边界逐段切（跨午夜也正确），不走「按开局小时整段归类」的近似口径。
 * @param {number} start
 * @param {number} end
 */
export function splitSleepNightNap(start, end) {
  let nightMs = 0;
  let napMs = 0;
  let cursor = start;
  for (let guard = 0; cursor < end && guard < 400; guard++) {
    const d = new Date(cursor);
    const hour = d.getHours();
    // 下一个整点（本地）：用 setHours 递增，DST 下也不会错位
    const nextHour = new Date(cursor);
    nextHour.setHours(hour + 1, 0, 0, 0);
    const sliceEnd = Math.min(nextHour.getTime(), end);
    if (sliceEnd <= cursor) break; // 防御：异常时间戳不让循环空转
    const ms = sliceEnd - cursor;
    if (hour >= NIGHT_START_HOUR || hour < NIGHT_END_HOUR) nightMs += ms;
    else napMs += ms;
    cursor = sliceEnd;
  }
  return { nightMs, napMs };
}

/**
 * 按天汇总（升序补齐 days 天，缺日补零并标记 hasData=false）。
 * 统计页的每日睡眠柱、离线整天琥珀空态、周/月求和全部走这里。
 *
 * @param {{status:string,startTime:number,endTime:number}[]} segments 覆盖整个窗口的段
 * @param {object} opts
 * @param {number} opts.from 窗口起点（应为本地 0 点）
 * @param {number} opts.to 窗口终点
 * @param {number} [opts.days] 天数（缺省按 from/to 推算）
 * @returns {{date:string,sleepMs:number,cryCount:number,monitoredMs:number,
 *            offlineMs:number,awakeMs:number,cryingMs:number,hasData:boolean}[]}
 */
export function summarizeByDay(segments, { from, to, days } = {}) {
  const clamped = clampSegments(Array.isArray(segments) ? segments : [], from, to);

  // 单次遍历：每个段按本地日期切分到各天
  const buckets = new Map();
  const bucketOf = (dateKey) => {
    let b = buckets.get(dateKey);
    if (!b) {
      b = { sleepMs: 0, cryCount: 0, onlineMs: 0, offlineMs: 0, awakeMs: 0, cryingMs: 0, playingMs: 0 };
      buckets.set(dateKey, b);
    }
    return b;
  };

  for (const seg of clamped) {
    for (const part of splitByLocalDay(seg.startTime, seg.endTime)) {
      const b = bucketOf(part.dateKey);
      if (seg.status === 'offline') {
        b.offlineMs += part.ms;
        continue;
      }
      b.onlineMs += part.ms;
      if (seg.status === 'sleeping') b.sleepMs += part.ms;
      else if (seg.status === 'crying') b.cryingMs += part.ms;
      else if (seg.status === 'awake') b.awakeMs += part.ms;
      else if (seg.status === 'playing') b.playingMs += part.ms;
    }
    // 哭闹次数记在**段起点所在日**（跨午夜的一次哭闹不拆成两次）
    if (seg.status === 'crying' && seg.startedInRange) {
      bucketOf(localDateKey(seg.startTime)).cryCount += 1;
    }
  }

  const dayCount = Number.isFinite(days) && days > 0
    ? Math.trunc(days)
    : Math.max(1, Math.round((localDayStart(to) - localDayStart(from)) / DAY_MS) + 1);

  const out = [];
  let cursor = localDayStart(from);
  for (let i = 0; i < dayCount; i++) {
    const key = localDateKey(cursor);
    const b = buckets.get(key);
    const offlineMs = b?.offlineMs ?? 0;
    const monitoredMs = b?.onlineMs ?? 0;
    out.push({
      date: key,
      sleepMs: b?.sleepMs ?? 0,
      cryCount: b?.cryCount ?? 0,
      monitoredMs,
      offlineMs,
      awakeMs: b?.awakeMs ?? 0,
      cryingMs: b?.cryingMs ?? 0,
      playingMs: b?.playingMs ?? 0,
      // hasData = 当天设备真实在线过。区分「整天离线」与「在线但无睡眠/无哭闹」
      hasData: monitoredMs > 0,
    });
    cursor = nextLocalDayStart(cursor);
  }
  return out;
}
