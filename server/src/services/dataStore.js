import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 数据层：SQLite（node:sqlite 内置，Node 22+ 无需装包）
 *
 * 2026-11-25 从内存数组迁移。原实现的硬伤不是性能而是「留存」：
 * MAX_HISTORY=500 条 @500ms ≈ 只有 4.2 分钟，导致统计页按周/月查恒空、
 * 历史页第 2 页起恒空（先 getRecent(pageSize) 再 slice）、重启进程即清空。
 *
 * 2026-12-11 口径重构（本次）：新增 `status_segments` 作为历史与统计的**唯一真值源**。
 * 设备 500ms 一帧的原始采样（samples）有两个先天缺陷，无法直接充当业务口径：
 *   1. 哭闹次数：`SUM(status='crying')` 数的是**帧数**（哭 10s 记 20 次），数字虚高；
 *   2. 离线空窗：`offline` 从不写进 samples（feed() 收到数据即把 offline 翻回
 *      awake，addRecord 只在 feed() 之后调用），所以「设备断了 6 小时」在采样里
 *      完全不可见——前端推时间线只能把这段空白算成最后一条的状态（假的持续安睡）。
 * 因此把「状态区间」本身落库：一次状态切换 = 一行，时长由 end_time - start_time
 * 精确得出，跨午夜/离线/重启的边界全部显式封口（见 statusRecorder.js）。
 *
 * samples 表保留原定位——实时/诊断数据源（/api/baby/volume、getHasDevice 判据、
 * 首页最近事件），不参与历史与统计的时长与次数口径。
 */

/** 原始采样保留天数。90 天 @4.4MB/天 ≈ 400 MB，对个人云主机足够宽裕 */
const RETENTION_DAYS = 90;
/** 状态段保留天数：一行代表一次切换（每天百来行量级），留一年做同比很宽裕 */
const SEGMENT_RETENTION_DAYS = 400;

const DB_DIR = path.resolve(import.meta.dirname, '../../data');
// BABYCRY_DB_FILE 仅供测试隔离用（同 familyStore 的 FAMILY_DATA_FILE 惯例），
// 缺省为仓库内 data/babycry.db
const DB_PATH = process.env.BABYCRY_DB_FILE || path.join(DB_DIR, 'babycry.db');

// 本地日期键（toISOString 是 UTC，跨午夜后会把日期标偏一天）
const localDateKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** 状态段来源：device = 真实设备态；debug = 调试台显式 recordHistory 写入 */
export const SEGMENT_SOURCE = { DEVICE: 'device', DEBUG: 'debug' };

/** 状态段封口原因：仅作诊断留痕，不参与统计口径 */
export const SEAL_REASON = {
  STATUS_CHANGE: 'status_change',
  OFFLINE: 'offline',
  DISCONNECT: 'disconnect',
  SHUTDOWN: 'shutdown',
  BOOT: 'boot',
};

class DataStore {
  constructor(dbPath = DB_PATH) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);

    // WAL: 读写不互相阻塞（WS 高频写 + HTTP 并发读的典型场景）
    this.db.exec('PRAGMA journal_mode = WAL');
    // NORMAL: WAL 下的安全/性能平衡点，断电最多丢最后一个事务，对监护采样可接受
    this.db.exec('PRAGMA synchronous = NORMAL');

    this._migrate();
    this._prepare();

    // 上次进程可能没跑完清理，启动时补一次；之后每小时一次
    this.purge();
    this._purgeTimer = setInterval(() => this.purge(), 3_600_000);
    // 不要让定时器阻止进程退出（测试/脚本场景）
    this._purgeTimer.unref?.();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS samples (
        time   INTEGER NOT NULL,
        rms    INTEGER NOT NULL,
        peak   INTEGER NOT NULL,
        status TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_samples_time ON samples(time);

      CREATE TABLE IF NOT EXISTS events (
        time INTEGER NOT NULL,
        type TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_time ON events(time);

      CREATE TABLE IF NOT EXISTS status_segments (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        status      TEXT    NOT NULL,
        start_time  INTEGER NOT NULL,
        end_time    INTEGER,
        source      TEXT    NOT NULL DEFAULT 'device',
        seal_reason TEXT    NOT NULL DEFAULT 'status_change'
      );
      CREATE INDEX IF NOT EXISTS idx_segments_start ON status_segments(start_time);
      CREATE INDEX IF NOT EXISTS idx_segments_end   ON status_segments(end_time);
      CREATE INDEX IF NOT EXISTS idx_segments_open  ON status_segments(end_time) WHERE end_time IS NULL;

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  _prepare() {
    // 预编译语句：高频写入路径复用，避免每次解析 SQL
    this._insSample = this.db.prepare(
      'INSERT INTO samples (time, rms, peak, status) VALUES (?, ?, ?, ?)',
    );
    this._insEvent = this.db.prepare('INSERT INTO events (time, type) VALUES (?, ?)');
    this._insSegment = this.db.prepare(
      'INSERT INTO status_segments (status, start_time, end_time, source, seal_reason) VALUES (?, ?, ?, ?, ?)',
    );
    this._upsertMeta = this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
  }

  /* ------------------------------ 写入：原始采样 ------------------------------ */

  /** 每次收到 ESP32 数据都记录（实时/诊断用途，不充当业务时长口径） */
  addRecord(rms, peak, status) {
    this._insSample.run(Date.now(), rms, peak, status);
  }

  /** 记录事件层事件（「有动静」等） */
  addEvent(type, time = Date.now()) {
    this._insEvent.run(time, type);
  }

  /* ------------------------------ 写入：状态段 ------------------------------ */

  /**
   * 新开一条尚未封口的状态段（end_time = NULL）。
   * 调用方负责保证同一时刻最多只有一条开放段（见 statusRecorder）。
   * @returns {number} 新行 id
   */
  openSegment({ status, startTime = Date.now(), source = SEGMENT_SOURCE.DEVICE }) {
    const r = this._insSegment.run(status, startTime, null, source, SEAL_REASON.STATUS_CHANGE);
    return Number(r.lastInsertRowid);
  }

  /**
   * 直接写入一条**已封口**的完整状态段（调试 recordHistory、回填等场景）。
   * 时长 0 的段（同刻开闭）不写——它不代表任何真实在网时间。
   * @returns {boolean} 是否写入
   */
  addSegment({ status, startTime, endTime, source = SEGMENT_SOURCE.DEVICE, sealReason = SEAL_REASON.STATUS_CHANGE }) {
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) {
      return false;
    }
    this._insSegment.run(status, startTime, endTime, source, sealReason);
    return true;
  }

  /**
   * 封口指定 id 的开放段。end 早于 start 时收敛到 start（时长 0 而非负值）；
   * 已封口的段不会二次改动（WHERE end_time IS NULL 保证幂等）。
   * @returns {boolean} 是否真的封了口
   */
  closeSegment(id, endTime = Date.now(), sealReason = SEAL_REASON.STATUS_CHANGE) {
    const row = this.db
      .prepare('SELECT id, start_time, end_time FROM status_segments WHERE id = ?')
      .get(id);
    if (!row || row.end_time != null) return false;
    const end = Math.max(row.start_time, Math.trunc(endTime));
    this.db
      .prepare('UPDATE status_segments SET end_time = ?, seal_reason = ? WHERE id = ? AND end_time IS NULL')
      .run(end, sealReason, id);
    return true;
  }

  /**
   * 封口所有开放段（重启恢复 / 优雅退出）。
   * end 取 `max(start_time, endTime)`：段起点晚于 target 时收敛到起点，绝不产生负时长。
   * @returns {number} 被封口的行数
   */
  closeAllOpenSegments(endTime = Date.now(), sealReason = SEAL_REASON.BOOT) {
    const rows = this.db
      .prepare('SELECT id FROM status_segments WHERE end_time IS NULL')
      .all();
    for (const r of rows) this.closeSegment(r.id, endTime, sealReason);
    return rows.length;
  }

  /** 删除一条段（零时长脏段清理）：正常封口路径不会用到 */
  deleteSegment(id) {
    return this.db.prepare('DELETE FROM status_segments WHERE id = ?').run(id).changes > 0;
  }

  /** 全部开放段（理论上恒 0~1 条；启动恢复按全量清理，防历史脏数据遗留多条） */
  getAllOpenSegments() {
    return this.db
      .prepare('SELECT id, status, start_time, source FROM status_segments WHERE end_time IS NULL ORDER BY start_time ASC')
      .all();
  }

  /** 当前开放段（最多一条；没有则 null） */
  getOpenSegment(source = null) {
    if (source) {
      return this.db
        .prepare('SELECT * FROM status_segments WHERE end_time IS NULL AND source = ? ORDER BY start_time DESC LIMIT 1')
        .get(source) ?? null;
    }
    return this.db
      .prepare('SELECT * FROM status_segments WHERE end_time IS NULL ORDER BY start_time DESC LIMIT 1')
      .get() ?? null;
  }

  /* ------------------------------ 读取：状态段 ------------------------------ */

  /**
   * 取与 [from, to) 有交集的状态段（按 start_time 升序）。
   * 未封口的开放段用 asOf 充当临时终点，**不裁剪到 to**——调用方（segmentStats）
   * 统一裁切，避免「裁到 to 后无法判断该段是否延续到区间之外」。
   * @param {number} from 区间起点（ms，含）
   * @param {number} to   区间终点（ms，不含）
   * @param {object} [opts]
   * @param {number} [opts.asOf] 未封口段的临时终点，缺省 Date.now()
   * @param {string[]} [opts.sources] 来源过滤，缺省全部
   * @returns {{id:number,status:string,startTime:number,endTime:number,open:boolean,source:string}[]}
   */
  getSegmentsOverlapping(from, to, { asOf = Date.now(), sources = null } = {}) {
    // 占位顺序：to（起点早于区间终点）/ asOf（开放段的临时终点）/ from（终点晚于区间起点）
    const params = [to, asOf, from];
    let sql = `
      SELECT id, status, start_time, end_time, source FROM status_segments
      WHERE start_time < ? AND COALESCE(end_time, ?) > ?
    `;
    if (sources?.length) {
      sql += ` AND source IN (${sources.map(() => '?').join(',')})`;
      params.push(...sources);
    }
    sql += ' ORDER BY start_time ASC';
    return this.db.prepare(sql).all(...params).map(r => ({
      id: r.id,
      status: r.status,
      startTime: r.start_time,
      endTime: r.end_time ?? asOf,
      open: r.end_time == null,
      source: r.source,
    }));
  }

  /** 区间内的状态切换次数（进入目标状态），供轻量用途（如 cries 计数） */
  countSegmentsStarting(from, to, status = null, sources = null) {
    let sql = 'SELECT COUNT(*) AS c FROM status_segments WHERE start_time >= ? AND start_time < ?';
    const params = [from, to];
    if (status) {
      sql += ' AND status = ?';
      params.push(status);
    }
    if (sources?.length) {
      sql += ` AND source IN (${sources.map(() => '?').join(',')})`;
      params.push(...sources);
    }
    return this.db.prepare(sql).get(...params).c;
  }

  /* ------------------------------ meta ------------------------------ */

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  setMeta(key, value) {
    this._upsertMeta.run(key, JSON.stringify(value));
  }

  /* ------------------------------ 查询：原始采样 ------------------------------ */

  /**
   * 获取最近 N 条（返回按时间升序，与原内存版 slice(-n) 语义一致）。
   * 原实现 shift() 丢老数据，这里改为 LIMIT + 倒序取再翻转。
   */
  getRecent(n = 100) {
    const rows = this.db
      .prepare('SELECT time, rms, peak, status FROM samples ORDER BY time DESC LIMIT ?')
      .all(n);
    return rows.reverse();
  }

  /** 按时间范围获取（升序） */
  getRange(from, to) {
    return this.db
      .prepare('SELECT time, rms, peak, status FROM samples WHERE time >= ? AND time <= ? ORDER BY time ASC')
      .all(from, to);
  }

  /**
   * 分页查询（修掉原「第 2 页恒空」bug）。
   * 原实现：先 getRecent(pageSize) 再 slice，total 恒 ≤ pageSize，page≥2 必空。
   * 现用 LIMIT/OFFSET + 独立 COUNT，total 为真实总数。
   */
  getPage({ page = 1, pageSize = 20 } = {}) {
    const total = this.db.prepare('SELECT COUNT(*) AS c FROM samples').get().c;
    const offset = (Math.max(1, page) - 1) * pageSize;
    const items = this.db
      .prepare('SELECT time, rms, peak, status FROM samples ORDER BY time DESC LIMIT ? OFFSET ?')
      .all(pageSize, offset);
    return { items, total };
  }

  /** 按时间范围获取事件层记录 */
  getEvents(from, to) {
    return this.db
      .prepare('SELECT time, type FROM events WHERE time >= ? AND time <= ? ORDER BY time ASC')
      .all(from, to);
  }

  /** 获取当前小时统计（原始采样口径，实时/诊断用） */
  getCurrentHourStats() {
    const now = new Date();
    const start = new Date(now);
    start.setMinutes(0, 0, 0);
    return this._aggregate(start.getTime(), start.getTime() + 3_600_000);
  }

  /**
   * 逐小时统计（原始采样口径，实时/诊断用）。
   * 按「指定时间范围内、本地时区的小时」聚合，不跨天串味。
   */
  getAllHourlyStats() {
    // 默认看今天 0 点起的 24 小时；返回结构保持（键为 '0'...'23'）
    const now = new Date();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);

    const rows = this.db
      .prepare(`
        SELECT
          CAST(strftime('%H', time / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
          MAX(rms)                                    AS maxRms,
          ROUND(AVG(rms))                             AS avgRms,
          COUNT(*)                                    AS count,
          SUM(CASE WHEN status = 'crying' THEN 1 ELSE 0 END) AS crySampleCount
        FROM samples
        WHERE time >= ?
        GROUP BY hour
      `)
      .all(dayStart.getTime());

    const stats = {};
    for (const r of rows) {
      stats[r.hour] = {
        maxRms: r.maxRms,
        avgRms: r.avgRms,
        count: r.count,
        crySampleCount: r.crySampleCount,
      };
    }
    return stats;
  }

  /**
   * 区间真实段的总量累加（cryCount / sleepMs / monitoredMs / offlineMs）。
   * 供 /api/stats/summary 的 total 使用：只做一遍线性扫描，
   * 不触发 summarizeSegments 里的按天切分与夜间/小睡逐小时拆分。
   * @param {number} from
   * @param {number} to
   * @param {object} [opts] 透传给 getSegmentsOverlapping（asOf / sources）
   */
  accumulateSegmentTotals(from, to, opts = {}) {
    const rows = this.getSegmentsOverlapping(from, to, opts);
    let cryCount = 0;
    let sleepMs = 0;
    let monitoredMs = 0;
    let offlineMs = 0;
    for (const seg of rows) {
      // 与 segmentStats.clampSegments 同规则：裁到区间后取有效长度
      const start = Math.max(seg.startTime, from);
      const end = Math.min(seg.endTime, to);
      const dur = end - start;
      if (dur <= 0) continue;
      if (seg.status === 'offline') {
        offlineMs += dur;
        continue;
      }
      monitoredMs += dur;
      if (seg.status === 'sleeping') sleepMs += dur;
      // 哭闹次数只算区间内**新进入**的（区间左侧延续进来的不算一次新事件）
      else if (seg.status === 'crying' && seg.startTime >= from) cryCount += 1;
    }
    return { cryCount, sleepMs, monitoredMs, offlineMs };
  }

  /** 全库采样总条数（保留期内），供 /api/stats/summary 的 total.sampleCount */
  getTotalSampleCount() {
    return this.db.prepare('SELECT COUNT(*) AS c FROM samples').get().c;
  }

  /**
   * 逐日**采样**参考指标（音量/条数），供统计接口附在原契约字段上。
   * 注意：这里没有 cryCount——采样帧数不是哭闹次数，真实次数走 status_segments。
   * @param {number} days 回溯天数（含今天）
   */
  getDailySampleStats(days = 7) {
    const now = new Date();
    const rangeStart = new Date(now);
    rangeStart.setHours(0, 0, 0, 0);
    rangeStart.setDate(rangeStart.getDate() - (days - 1));
    const from = rangeStart.getTime();

    const rows = this.db
      .prepare(`
        SELECT
          strftime('%Y-%m-%d', time / 1000, 'unixepoch', 'localtime') AS date,
          MAX(rms)                    AS maxRms,
          ROUND(AVG(rms))             AS avgRms,
          COUNT(*)                    AS sampleCount
        FROM samples
        WHERE time >= ?
        GROUP BY date
      `)
      .all(from);

    return rows.map(r => ({
      date: r.date,
      maxRms: r.maxRms,
      avgRms: r.avgRms,
      sampleCount: r.sampleCount,
    }));
  }

  _aggregate(from, to) {
    const r = this.db
      .prepare('SELECT MAX(rms) AS maxRms, ROUND(AVG(rms)) AS avgRms, COUNT(*) AS count FROM samples WHERE time >= ? AND time < ?')
      .get(from, to);
    if (!r || !r.count) return null;
    return { maxRms: r.maxRms, avgRms: r.avgRms, count: r.count };
  }

  /* ------------------------------ 维护 ------------------------------ */

  /** 清理超过保留期的原始采样与状态段。 */
  purge() {
    const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
    const segCutoff = Date.now() - SEGMENT_RETENTION_DAYS * 86_400_000;
    try {
      this.db.prepare('DELETE FROM samples WHERE time < ?').run(cutoff);
      this.db.prepare('DELETE FROM events WHERE time < ?').run(cutoff);
      // 只删已封口且整段都过期的段：开放段（end_time IS NULL）永远保留
      this.db.prepare('DELETE FROM status_segments WHERE end_time IS NOT NULL AND end_time < ?').run(segCutoff);
    }
    catch (e) {
      console.warn('[DataStore] purge 失败:', e?.message ?? e);
    }
  }

  /** 手动关闭（测试用；生产靠进程退出） */
  close() {
    clearInterval(this._purgeTimer);
    this.db.close();
  }
}

export const dataStore = new DataStore();
export { DataStore, RETENTION_DAYS, SEGMENT_RETENTION_DAYS, DB_PATH, localDateKey };
