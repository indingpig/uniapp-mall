import EventEmitter from 'node:events';

const CRY_HISTORY_WINDOW = 10;       // 滑动窗口采样数
const CRY_TRIGGER_COUNT = 6;         // 窗口内超过阈值的次数触发哭闹
const CRY_RMS_THRESHOLD = 200;       // RMS 阈值（与固件 SHOW_THRESHOLD=150 对齐偏高）
const QUIET_RMS_THRESHOLD = 80;      // 低于此值视为安静
const QUIET_DURATION_MS = 10_000;    // 安静持续多久切换到 sleeping

const CRY_COOLDOWN_MS = 5_000;       // 哭闹触发后冷却时间
const OFFLINE_TIMEOUT_MS = 15_000;   // 多久没收到数据视为离线
const NOISE_EVENT_COOLDOWN_MS = 30_000; // 同源事件层: 睡眠中的短暂响动(未吵醒)多久记一次「有动静」

export const STATUS = {
  SLEEPING: 'sleeping',
  AWAKE: 'awake',
  CRYING: 'crying',
  PLAYING: 'playing',
  OFFLINE: 'offline',
};

export class Detector extends EventEmitter {
  constructor() {
    super();
    this.status = STATUS.AWAKE;
    this.rmsHistory = [];
    this.lastDataTime = Date.now();
    this.lastStatusChange = Date.now();
    this.lastCryTime = 0;
    this.lastNoiseTime = 0;
    this.offlineTimer = null;
    this._startOfflineWatch();
  }

  /**
   * ESP32 每次上报调用一次
   * @param {number} rms
   * @param {number} peak
   * @param {string|null} label 设备端 Edge Impulse 识别结果 (如 'babycry')。
   *   有 label 时以模型为准: babycry 直接计为哭闹样本, 且不算安静;
   *   为 null 时退回纯 RMS 阈值判定 (兼容未开监听/旧固件不上报 label 的设备)
   */
  feed(rms, peak, label = null) {
    this.lastDataTime = Date.now();
    if (this.status === STATUS.OFFLINE) {
      this._changeStatus(STATUS.AWAKE);
    }

    this.rmsHistory.push({
      rms,
      cry: label === 'babycry' || rms >= CRY_RMS_THRESHOLD,
      quiet: rms <= QUIET_RMS_THRESHOLD && label !== 'babycry',
      mid: rms > QUIET_RMS_THRESHOLD && rms < CRY_RMS_THRESHOLD && label !== 'babycry',
    });
    if (this.rmsHistory.length > CRY_HISTORY_WINDOW) {
      this.rmsHistory.shift();
    }

    const now = Date.now();

    // -- 哭闹检测 (滑动窗口)
    if (this.status !== STATUS.CRYING) {
      const cryCount = this.rmsHistory.filter(s => s.cry).length;
      if (cryCount >= CRY_TRIGGER_COUNT && now - this.lastCryTime > CRY_COOLDOWN_MS) {
        this._changeStatus(STATUS.CRYING);
        this.lastCryTime = now;
      }
    } else {
      // 正在哭闹中：如果最近窗口都很安静，切回 awake
      const quietCount = this.rmsHistory.filter(s => s.quiet).length;
      if (quietCount >= CRY_TRIGGER_COUNT) {
        this._changeStatus(STATUS.AWAKE);
      }
    }

    // -- 睡眠检测
    if (this.status === STATUS.AWAKE || this.status === STATUS.PLAYING) {
      if (now - this.lastStatusChange > QUIET_DURATION_MS) {
        const recent = this.rmsHistory.slice(-CRY_HISTORY_WINDOW);
        if (recent.length > 0 && recent.every(s => s.quiet)) {
          this._changeStatus(STATUS.SLEEPING);
        }
      }
    } else if (this.status === STATUS.SLEEPING) {
      // 睡中被吵醒
      const loud = this.rmsHistory.filter(s => s.cry).length;
      if (loud >= 2) {
        this._changeStatus(STATUS.AWAKE);
      }
      else {
        // 事件层「有动静」(设计规范 6/T-07): 睡眠中的短暂中等声响, 未达到吵醒
        // 阈值(cry 样本 <2)——不改主状态, 只记一次事件; 30s 冷却防连续翻身刷屏
        const latest = this.rmsHistory[this.rmsHistory.length - 1];
        if (latest && latest.mid && now - this.lastNoiseTime > NOISE_EVENT_COOLDOWN_MS) {
          this.lastNoiseTime = now;
          this.emit('noise', { timestamp: now, rms: latest.rms });
        }
      }
    }

    // -- 玩耍检测 (中等音量持续)
    if (this.status === STATUS.AWAKE) {
      if (now - this.lastStatusChange > 30_000) {
        const mid = this.rmsHistory.filter(s => s.mid).length;
        if (mid >= 7) {
          this._changeStatus(STATUS.PLAYING);
        }
      }
    } else if (this.status === STATUS.PLAYING) {
      const quiet = this.rmsHistory.filter(s => s.quiet).length;
      if (quiet >= 8) {
        this._changeStatus(STATUS.AWAKE);
      }
    }
  }

  _changeStatus(newStatus) {
    if (this.status === newStatus) return;
    const prev = this.status;
    this.status = newStatus;
    this.lastStatusChange = Date.now();
    this.emit('statusChange', { from: prev, to: newStatus, timestamp: this.lastStatusChange });
  }

  /**
   * 调试台强制切状态（仅调试链路调用，正常业务只走 feed()）。
   * 绕过滑动窗口统计直接落到目标态；事件结构向后兼容（debug 字段仅调试路径携带）。
   * @param {string} newStatus STATUS 枚举值，非法值直接拒绝返回 false
   * @param {object} [opts]
   * @param {object|null} [opts.debug] 调试标记，随 statusChange 事件透传给 App
   *   （如 { seq, bypassThrottle, allowForeground, stackNotify }）
   * @param {boolean} [opts.bypassCooldown] 忽略 5s 哭闹冷却（高频连发压测用）
   * @param {boolean} [opts.restore] 调试接管释放时的「回归态」动作。
   *   **不带 debug 标记，但也不算真实测量**——状态段记录器据此把调试窗口的
   *   真实段就地封口、回归态等到下一帧真实数据再重新 anchor（见 statusRecorder）。
   * @param {string} [opts.origin] 事件来源标记。调试台自己触发的切换必须传
   *   `'debug'`：这类切换既不该进真实状态段，也不该被计入真实哭闹/睡眠时长。
   *   （区别于 debug 字段：后者是下发给 App 的调试回执元数据，本参数只作内部溯源。）
   * @returns {boolean} 是否成功切换
   */
  forceStatus(newStatus, { debug = null, bypassCooldown = false, restore = false, origin = null } = {}) {
    if (!Object.values(STATUS).includes(newStatus)) return false;
    // 非 offline 目标态刷新数据时间，防止 15s 离线看门狗在模拟期间误判；
    // 目标态本身就是 offline 时保留旧时间戳，让看门狗逻辑自然成立
    if (newStatus !== STATUS.OFFLINE) this.lastDataTime = Date.now();
    if (newStatus === STATUS.CRYING) {
      this.lastCryTime = bypassCooldown ? 0 : Date.now();
    }
    const timestamp = Date.now();
    if (this.status === newStatus) {
      // 高频连点场景（已 crying 再点一次）：仍发射同态事件给调试链路，
      // 保证 App 侧每次点击都有清晰的 statusChange 上升沿；正常 _changeStatus 去重不受影响
      if (debug) {
        this.emit('statusChange', {
          from: newStatus,
          to: newStatus,
          timestamp,
          debug,
          ...(origin ? { origin } : {}),
        });
      }
      return true;
    }
    const prev = this.status;
    this.status = newStatus;
    this.lastStatusChange = timestamp;
    this.emit('statusChange', {
      from: prev,
      to: newStatus,
      timestamp,
      ...(debug ? { debug } : {}),
      ...(restore ? { restore: true } : {}),
      ...(origin ? { origin } : {}),
    });
    return true;
  }

  /**
   * 调试台模拟「有动静」事件（睡眠中的短暂响动，不改主状态）。
   * @param {object} [opts]
   * @param {number} [opts.rms] 模拟音量值（真实路径取自最新采样，调试给固定参考值）
   * @param {boolean} [opts.recordHistory] 是否落 events 表（默认 false，与历史库隔离）
   */
  emitNoise({ rms = 130, recordHistory = false } = {}) {
    const now = Date.now();
    this.lastNoiseTime = now;
    this.emit('noise', { timestamp: now, rms, recordHistory });
  }

  /** 调试接管期间维持数据新鲜度，防止离线看门狗误判（debugEngine 500ms 心跳调用） */
  markDataFresh() {
    this.lastDataTime = Date.now();
  }

  _startOfflineWatch() {
    this.offlineTimer = setInterval(() => {
      if (this.status === STATUS.OFFLINE) return;
      if (Date.now() - this.lastDataTime > OFFLINE_TIMEOUT_MS) {
        this._changeStatus(STATUS.OFFLINE);
      }
    }, 2000);
  }

  getDurationSec() {
    return Math.floor((Date.now() - this.lastStatusChange) / 1000);
  }

  destroy() {
    clearInterval(this.offlineTimer);
  }
}
