import http from '@/utils/request';

export interface BabyStatusData {
  status: 'sleeping' | 'awake' | 'crying' | 'playing' | 'offline';
  statusText: string;
  iconKey: string;
  iconColor: string;
  durationSec: number;
  isOnline: boolean;
}

export interface VolumeData {
  rms: number;
  peak: number;
  db: number;
  timestamp: number;
}

/** OTA 升级运行态 */
export interface OtaStateData {
  state: 'idle' | 'triggered' | 'downloading' | 'rebooting' | 'done' | 'failed';
  targetVersion: string | null;
  percent: number;
  error: string | null;
  updatedAt: number;
}

/** 可用固件更新（仅「在线 && 设备已上报版本 && 存在更高版本」时非 null） */
export interface FirmwareUpdateData {
  version: string;
  notes?: string;
  size?: number;
  /** 发布时间戳（manifest 可选字段；0/缺失时隐藏日期展示） */
  publishedAt?: number;
}

export interface DeviceData {
  name: string;
  connectionText: string;
  signalStrength: number;
  isOnline: boolean;
  /** 设备网络遥测（deviceInfo 建连上报），离线/旧固件缺失 */
  ssid?: string;
  ip?: string;
  rssi?: number;
  /** 设备固件版本（OTA 阶段 1 起上报；旧固件缺失） */
  fwVersion?: string;
  /** 可用固件更新（在线且有更高版本时非 null） */
  firmwareUpdate?: FirmwareUpdateData | null;
  /** OTA 升级运行态 */
  otaState?: OtaStateData;
}

export function fetchBabyStatus(): Promise<BabyStatusData> {
  return http.get<BabyStatusData>('/api/baby/status').then(res => res.data);
}

export function fetchVolume(): Promise<VolumeData> {
  return http.get<VolumeData>('/api/baby/volume').then(res => res.data);
}

export function fetchDevice(): Promise<DeviceData> {
  return http.get<DeviceData>('/api/baby/device').then(res => res.data);
}

/**
 * 远程开启设备配网窗口（场景 C 在线一键换网，仅 owner）；
 * 设备离线时服务端回 503 DEVICE_OFFLINE，由调用方引导走离线流程
 */
export function openDeviceProvision(): Promise<{ sent: boolean; windowSec: number }> {
  return http.post<{ sent: boolean; windowSec: number }>('/api/baby/device/open-provision').then(res => res.data);
}

/**
 * 触发 OTA 远程固件升级（仅 owner，方案 §3.2）。
 * 服务端校验链失败的业务码：503 DEVICE_OFFLINE / 404 NO_FIRMWARE_UPDATE /
 * 409 OTA_IN_PROGRESS，由调用方映射提示
 */
export function triggerFirmwareOta(): Promise<{ accepted: boolean; version: string; size: number }> {
  return http.post<{ accepted: boolean; version: string; size: number }>('/api/baby/ota/trigger').then(res => res.data);
}

/** 设备级设置（设计规范 v1.1.38：05 页「哭声提醒」设备总闸，仅 owner 可写） */
export interface DeviceSettingsData {
  cryAlertEnabled: boolean;
}

/** 读取设备级设置（owner/member 均可读；缺省 cryAlertEnabled=true） */
export function fetchDeviceSettings(): Promise<DeviceSettingsData> {
  return http.get<DeviceSettingsData>('/api/baby/settings').then(res => res.data);
}

/** 更新设备级设置（仅 owner；成员写入服务端回 403 FORBIDDEN） */
export function updateDeviceSettings(data: DeviceSettingsData): Promise<DeviceSettingsData> {
  // 内联字面量传参：RequestOptions.data 要求 Record<string, unknown>，
  // interface 无隐式索引签名，展开成字面量类型才可赋值
  return http.post<DeviceSettingsData>('/api/baby/settings', { ...data }).then(res => res.data);
}

export interface HistoryRecord {
  time: number;
  rms: number;
  peak: number;
  db: number;
  status: BabyStatusData['status'];
}

/** 事件层记录（设计规范 6/T-07）：「有动静」等不改主状态的事件，时间线单条呈现 */
export interface TimelineEvent {
  time: number;
  type: 'noise';
}

/**
 * 真实状态段（一次状态切换一段，服务端已裁到查询区间）。
 * 时长只来自 endTime - startTime——前端不再做任何「最后一条到区间末端」推导，
 * 因此设备离线/数据截断绝不会被算成持续安睡。
 */
export interface StatusSegment {
  status: BabyStatusData['status'];
  startTime: number;
  endTime: number;
  durationMs: number;
  /** 是否在区间内新发生（false = 从区间之前延续进来的段） */
  startedInRange: boolean;
}

/** 区间概要：历史页概要三栏与统计页同源，同一天必然给出同一组数字 */
export interface RangeSummary {
  sleepMs: number;
  cryCount: number;
  /** 有效监测时长（设备真实在线累计，不含离线空窗） */
  monitoredMs: number;
  offlineMs: number;
  eventCount: number;
  hasData: boolean;
}

export interface HistoryRangeData {
  segments: StatusSegment[];
  events: TimelineEvent[];
  summary: RangeSummary;
  from: number;
  to: number;
}

/** 首页「最近事件」等仍用采样分页接口（实时/诊断口径，保持不变） */
export function fetchBabyHistory(): Promise<{ items: HistoryRecord[]; events?: TimelineEvent[] }> {
  return http.get<{ items: HistoryRecord[]; events?: TimelineEvent[] }>('/api/history').then(res => res.data);
}

/**
 * 区间历史：直接拿完整真实状态段（不受任何 pageSize/1000 条采样上限影响）
 */
export function fetchHistoryRange(from: number, to: number): Promise<HistoryRangeData> {
  return http
    .get<HistoryRangeData>(`/api/history?from=${from}&to=${to}`)
    .then(res => res.data);
}

/**
 * 逐日**真实状态段**统计（`/api/stats/range` 的 days、`/api/stats/daily` 的公共部分）。
 * 字段全部来自 status_segments，不含任何采样参考列。
 */
export interface DailySegmentStat {
  date: string;
  /** 真实哭闹次数（进入 crying 的次数，与历史页同口径） */
  cryCount: number;
  /** 当天真实安睡时长 ms（跨午夜已按本地时区切分） */
  sleepMs: number;
  /** 当天有效监测时长 ms（设备真实在线累计，不含离线空窗） */
  monitoredMs: number;
  /** 当天离线时长 ms */
  offlineMs: number;
  awakeMs: number;
  cryingMs: number;
  playingMs: number;
  /** 当天是否采集到任何数据。false = 整天离线（琥珀空态），与「在线但没睡」区分 */
  hasData: boolean;
}

/**
 * `/api/stats/daily` 的返回项：真实口径 + 采样参考列。
 * `/api/stats/range` 的 `days` 只给 DailySegmentStat（不带采样列），两者结构不同，
 * 故拆成继承关系而不是同一个接口——避免 range.days 的类型声明与运行时字段不符。
 */
export interface DailyStat extends DailySegmentStat {
  /** 以下为采样参考列（音量/条数，不参与时长与次数口径） */
  maxRms: number;
  avgRms: number;
  sampleCount: number;
}

export function fetchDailyStats(days = 7): Promise<DailyStat[]> {
  return http.get<DailyStat[]>(`/api/stats/daily?days=${days}`).then(res => res.data);
}

/** 哭闹单次明细（真实哭闹事件段） */
export interface CryEpisode {
  startTime: number;
  endTime: number;
  durationMs: number;
}

export interface StatsRangeData {
  from: number;
  to: number;
  summary: {
    sleepMs: number;
    cryCount: number;
    monitoredMs: number;
    offlineMs: number;
    spanMs: number;
    hasData: boolean;
    cryAvgMs: number;
    cryMaxMs: number;
  };
  /** 状态时间分布（时长口径，已排除 offline） */
  distribution: { status: string; ms: number; ratio: number }[];
  cryEpisodes: CryEpisode[];
  /** 按本地日期切分的睡眠时长（跨午夜正确切分） */
  sleepByDay: Record<string, number>;
  /** 夜间(20:00–08:00) / 小睡 拆分 */
  sleepSplit: { nightMs: number; napMs: number };
  /** 逐日真实数据（与 /daily 同口径，但不含采样参考列） */
  days: DailySegmentStat[];
}

/** 任意区间真实统计（统计页今日/本周/本月与环比基线共用） */
export function fetchStatsRange(from: number, to: number): Promise<StatsRangeData> {
  return http
    .get<StatsRangeData>(`/api/stats/range?from=${from}&to=${to}`)
    .then(res => res.data);
}

export interface StatsSummary {
  today: {
    cryCount: number;
    sleepMs: number;
    monitoredMs: number;
    offlineMs: number;
    hasData: boolean;
    maxRms: number;
    avgRms: number;
    sampleCount: number;
  };
  total: { cryCount: number; sleepMs: number; monitoredMs: number; sampleCount: number };
}

export function fetchStatsSummary(): Promise<StatsSummary> {
  return http.get<StatsSummary>('/api/stats/summary').then(res => res.data);
}

/* ===== 推送 Token 上报（阶段二 HMS 直连，方案-uts-keepalive独立进程 §3.4）===== */

export interface PushTokenBindResult {
  bound: boolean;
}

/** 上报本机 HMS Push Token（绑到当前会话；登出/改密踢会话/移除成员时服务端随会话清掉） */
export function reportPushToken(token: string): Promise<PushTokenBindResult> {
  return http.post<PushTokenBindResult>('/api/baby/push-token', { vendor: 'huawei', token }).then(res => res.data);
}

/** 解绑本机推送 Token（关闭本机推送总闸/登出时主动调用；幂等） */
export function unbindPushToken(): Promise<{ removed: boolean }> {
  return http.delete<{ removed: boolean }>('/api/baby/push-token').then(res => res.data);
}
