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

export function fetchBabyHistory(): Promise<{ items: HistoryRecord[]; events?: TimelineEvent[] }> {
  return http.get<{ items: HistoryRecord[]; events?: TimelineEvent[] }>('/api/history').then(res => res.data);
}

export interface DailyStat {
  date: string;
  maxRms: number;
  avgRms: number;
  cryCount: number;
  sampleCount: number;
}

export function fetchHistoryRange(from: number, to: number, pageSize = 1000): Promise<{ items: HistoryRecord[]; events: TimelineEvent[] }> {
  return http
    .get<{ items: HistoryRecord[]; events: TimelineEvent[] }>(`/api/history?from=${from}&to=${to}&pageSize=${pageSize}`)
    .then(res => res.data);
}

export function fetchDailyStats(days = 7): Promise<DailyStat[]> {
  return http.get<DailyStat[]>(`/api/stats/daily?days=${days}`).then(res => res.data);
}

export interface StatsSummary {
  today: { cryCount: number; maxRms: number; avgRms: number; sampleCount: number };
  total: { cryCount: number; maxRms: number; sampleCount: number };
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
