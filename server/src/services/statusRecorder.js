import { SEAL_REASON, SEGMENT_SOURCE } from './dataStore.js';
import { STATUS } from './detector.js';

/**
 * 状态段记录器：把 detector 的真实状态变化落成 `status_segments` 行。
 *
 * 核心不变式
 * ----------
 * 1. **单开放段**：任何时刻最多一条 end_time IS NULL 的段。切换 = 封旧开新，
 *    同一时刻无缝无叠，所有段时长之和恒等于设备真实在网时间。
 * 2. **真实段只由真实数据开启**：第一帧真实 audio 到达时才 anchor 第一段（ensureOpen）。
 *    进程刚起、还没收到任何数据时不会凭空造一条「在线」段。
 * 3. **调试窗口是空洞，不是在线时间**：调试接管开始时把开放的真实段就地封口
 *    （sealForDebug），接管期间的状态变化全部不进真实段；释放接管后由下一帧
 *    真实数据重新 anchor。因此调试台既不会污染历史库，也不会被算成安睡。
 *
 * 边界封口（严禁把离线空窗算成在线状态）
 * --------------------------------------
 * - 转 offline / 设备断开：封到 `detector.lastDataTime`（最后一帧真实数据的时刻），
 *   而不是看门狗触发时刻——设备 12:00 断、12:00:15 才判离线，那 15s 不算在线。
 * - 进程重启：启动时把遗留开放段按 `meta.last_alive_ms`（存活心跳）封口；
 *   离线段收敛到起点，在线段收敛到「最后一次确认存活」——停机时间绝不计入。
 * - 优雅退出：按当前时刻封口。
 * - 跨午夜：不在这里切（会膨胀行数），由 segmentStats 在查询期按本地时区切分。
 */
export class StatusRecorder {
  /**
   * @param {import('./dataStore.js').DataStore} dataStore
   * @param {import('./detector.js').Detector} detector
   * @param {object} [deps]
   * @param {() => number} [deps.now] 时间源（测试可注入）
   */
  constructor(dataStore, detector, { now = () => Date.now(), logger = console } = {}) {
    this.dataStore = dataStore;
    this.detector = detector;
    this.now = now;
    this.logger = logger;
    /** 当前开放段 id（null = 当前没有正在记录的真实段） */
    this.openId = null;
    /** 开放段对应的状态 */
    this.openStatus = null;
    this._startedAt = null;
    this._sealedOnBoot = this._sealBootState();
  }

  /**
   * 启动恢复：上次进程退出/断电时遗留的开放段必须封口，否则它会被算成
   * 「从那时一直持续到现在」的在线状态（停机空窗被误计为持续安睡）。
   *
   * 按**全量**清理而不是只看最老/最新一条：单开放段不变式由本记录器维护，
   * 但历史版本或外部写入可能留下多条 end_time IS NULL 的脏数据，
   * 启动时一次收干净最稳妥（否则多条「开放段」会同时被当作持续中）。
   * @returns {number} 被封口的段数（诊断用）
   */
  _sealBootState() {
    const opens = this.dataStore.getAllOpenSegments?.() ?? [];
    if (opens.length === 0) return 0;

    const now = this.now();
    const lastAlive = Number(this.dataStore.getMeta('last_alive_ms', 0)) || 0;

    for (const open of opens) {
      const start = open.start_time;
      // 离线段：它本来就没在网，收敛到起点，不猜长度
      // 在线段：封到「最后一次确认存活」的时刻，夹在 [start, now]。
      //   没有心跳记录（老版本库/首次升级）时退化为收到起点——
      //   宁可为 0 也绝不让停机几小时被算成持续安睡。
      const sealAt = open.status === STATUS.OFFLINE
        ? start
        : Math.min(now, Math.max(start, lastAlive || start));

      this.dataStore.closeSegment(open.id, sealAt, SEAL_REASON.BOOT);
      this.dataStore.setMeta('boot_seal_count', Number(this.dataStore.getMeta('boot_seal_count', 0)) + 1);
      this.logger.log?.(
        `[StatusRecorder] 启动封口遗留段 ${open.status}：${new Date(start).toISOString()} → ${new Date(sealAt).toISOString()}`,
      );
    }
    return opens.length;
  }

  /* ------------------------------ 内部 ------------------------------ */

  /** 当前是否持有「非 offline 的真实开放段」（在线中） */
  isOnlineOpen() {
    return this.openId != null && this.openStatus !== STATUS.OFFLINE;
  }

  /**
   * 写入存活心跳（供下次启动结算遗留段）。
   * 只在**在线**时才写：心跳的用途是给「正在累积的在线段」定终点，
   * 空转/离线期间写它既无意义，又会让空闲进程持续碰 SQLite（WAL 反复落盘）。
   * @returns {boolean} 是否写入
   */
  touchAlive(ts = this.now()) {
    if (!this.isOnlineOpen()) return false;
    try {
      this.dataStore.setMeta('last_alive_ms', ts);
      return true;
    } catch (e) {
      this.logger.warn?.('[StatusRecorder] 存活心跳写入失败:', e?.message ?? e);
      return false;
    }
  }

  /**
   * 封口当前开放段（幂等：没有开放段就什么都不做）。
   *
   * 零时长段直接删除而不是写成 start==end 的行：同一毫秒内开闭的段不代表任何
   * 真实占用时间（典型场景：断线后设备立刻重连、首帧 feed() 当场切状态），
   * 留着只会让历史时间线出现「00:00 开始安睡 · 持续 0s」这类脏行，
   * 也会破坏「段时长之和 == 在线时间」的直觉。
   */
  _close(at, reason) {
    if (this.openId == null) return false;
    const id = this.openId;
    const startedAt = this._startedAt;
    this.openId = null;
    this.openStatus = null;
    this._startedAt = null;
    if (Number.isFinite(startedAt) && at <= startedAt) {
      this.dataStore.deleteSegment?.(id);
      return false;
    }
    return this.dataStore.closeSegment(id, at, reason);
  }

  /** 开一条新段（先封旧段，保证单开放段不变式） */
  _open(status, at) {
    this._close(at, SEAL_REASON.STATUS_CHANGE);
    this.openId = this.dataStore.openSegment({
      status,
      startTime: at,
      source: SEGMENT_SOURCE.DEVICE,
    });
    this.openStatus = status;
    this._startedAt = at;
  }

  /** 把封口时刻夹到「不早于段起点、不晚于 now」——绝不产生负时长 */
  _clampSeal(at) {
    const now = this.now();
    const floor = this._startedAt ?? at;
    return Math.min(now, Math.max(floor, at));
  }

  /* ------------------------------ 真实链路 ------------------------------ */

  /**
   * 真实数据帧到达：确保当前存在一条能反映 `status` 的开放段。
   *
   * 这是「真实段只由真实数据开启」的落点，也覆盖进程启动后的首次 anchor。
   *
   * **必须在 detector.feed() 之后调用**（见 ws/handler.js）：feed() 可能已经
   * 把状态改成新值，此时直接按新状态 anchor，不会多留一条 0ms 的中间脏段。
   *
   * 关键修复（设备闪断重连）：
   * WS 断开时 `sealForDeviceLoss()` 会开一条 offline 段，但 detector 自身状态
   * 仍停在原在线态（要等 15s 看门狗才转 offline）。若设备 15s 内重连并发帧：
   * 旧实现只判断 `openId != null` 就直接返回，offline 段会**永久卡住开放**，
   * 而 detector 状态没变化也不发 statusChange——后续几小时真实睡眠全部丢失。
   * 现在：只要来的是在线数据，就把残留的 offline 段封口并立即转回该状态。
   *
   * @param {string} status 当前 detector 状态（feed() 之后读取）
   * @param {number} [at]
   * @returns {boolean} 是否新开了段
   */
  ensureOpen(status, at = this.now()) {
    if (status === STATUS.OFFLINE) return false; // 离线段只由 sealForOffline/设备断开负责

    // 已有开放段且不是 offline → 保持原样（状态切换走 onStatusChange）
    if (this.openId != null && this.openStatus !== STATUS.OFFLINE) return false;

    // 到这里：要么没有开放段，要么开放段还停在 offline（闪断重连的残留）——
    // 两种情况都以当前真实状态重新开段。_open 内部会先封掉旧 offline 段。
    this._open(status, this._clampSeal(at));
    return true;
  }

  /**
   * detector 的 statusChange 落到这里。
   * @param {object} evt
   * @param {string} evt.from
   * @param {string} evt.to
   * @param {number} evt.timestamp
   * @param {object|null} [evt.debug] 调试链路回执标记（存在 = 调试态，不落真实段）
   * @param {string|undefined} [evt.origin] 内部来源标记，'debug' = 调试态切换
   * @param {boolean} [evt.restore] 调试接管释放的「回归态」，不是真实测量
   */
  onStatusChange({ to, timestamp, debug, origin, restore } = {}) {
    // 调试态一律不进真实段序列（调试台默认零污染）
    if (debug || origin === SEGMENT_SOURCE.DEBUG) return;
    // 释放接管的回归态：由下一帧真实数据重新 anchor，不在这里凭空开段
    if (restore) {
      this._close(this._clampSeal(timestamp ?? this.now()), SEAL_REASON.STATUS_CHANGE);
      return;
    }

    const at = Number.isFinite(timestamp) ? this._clampSeal(timestamp) : this.now();
    if (to === STATUS.OFFLINE) {
      this.sealForOffline(at);
      return;
    }
    if (this.openStatus === to && this.openId != null) return; // 同状态上升沿，段本身没变
    this._open(to, at);
  }

  /**
   * 设备离线（15s 看门狗触发）：在最后一帧数据时刻结束在线段，再开一段 offline。
   *
   * offline 段是**真实段**——它让「设备离线空窗」显式存在，从而永远不会被
   * 折算成安睡/清醒；统计页的有效监测时长也从这里扣减。
   *
   * **只有当前确实持有在线开放段时才写**：Detector 构造后默认 awake 且立刻启动
   * 看门狗，空服务（从未连过设备）15s 后就会走到这里；调试台释放接管回 awake
   * 但无真机时同理。这些场景下不存在「真实在线时间」，凭空写一条
   * `source='device'` 的 offline 段会污染历史库（还会把 hasData 语义搅乱）。
   *
   * @param {number} [at] 触发时刻（缺省 now）
   * @returns {boolean} 是否真的转了离线段
   */
  sealForOffline(at = this.now()) {
    // 已经是离线段 / 没有开放段 → 无事可做，绝不凭空造段
    if (this.openId == null || this.openStatus === STATUS.OFFLINE) return false;
    const lastData = Number(this.detector?.lastDataTime) || at;
    const sealAt = this._clampSeal(lastData);
    this._close(sealAt, SEAL_REASON.OFFLINE);
    this._open(STATUS.OFFLINE, sealAt);
    return true;
  }

  /**
   * 设备 WS 断开：同样在最后一帧时刻封口（与看门狗重复调用无副作用）。
   * 与 sealForOffline 一致，**没有在线开放段时不写任何东西**——
   * 设备刚握手、一帧真实数据都没发过就断开，不代表任何真实离线时长。
   */
  sealForDeviceLoss() {
    if (this.openId == null || this.openStatus === STATUS.OFFLINE) return false;
    const lastData = Number(this.detector?.lastDataTime) || this.now();
    const sealAt = this._clampSeal(lastData);
    this._close(sealAt, SEAL_REASON.DISCONNECT);
    this._open(STATUS.OFFLINE, sealAt);
    return true;
  }

  /**
   * 调试接管开始：把当前真实段就地封口，调试窗口成为历史里的空洞。
   * 这样调试期间的模拟安睡/哭闹既不会写进真实历史，也不会被当成真实在线时间。
   */
  sealForDebug(at = this.now()) {
    return this._close(this._clampSeal(at), SEAL_REASON.STATUS_CHANGE);
  }

  /** 进程优雅退出：按当前时刻封口，下次启动不会把停机时间算成在线 */
  sealOnShutdown(at = this.now()) {
    this.touchAlive(at);
    return this._close(this._clampSeal(at), SEAL_REASON.SHUTDOWN);
  }

  /**
   * 调试台显式 recordHistory=true：写一条**已封口**的 debug 段。
   * 它是独立行（不参与真实段序列，不打断单开放段不变式），统计接口按来源过滤，
   * 因此不会污染真实口径。
   */
  addDebugSegment({ status, startTime, durationMs }) {
    return this.dataStore.addSegment({
      status,
      startTime,
      endTime: startTime + Math.max(0, durationMs),
      source: SEGMENT_SOURCE.DEBUG,
      sealReason: SEAL_REASON.STATUS_CHANGE,
    });
  }

  /** 当前开放段快照（调试台/诊断用） */
  getOpenSnapshot() {
    if (this.openId == null) return null;
    return {
      id: this.openId,
      status: this.openStatus,
      startTime: this._startedAt,
      durationMs: Math.max(0, this.now() - (this._startedAt ?? this.now())),
    };
  }
}
