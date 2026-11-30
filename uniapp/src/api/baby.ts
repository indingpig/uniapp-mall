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

export interface DeviceData {
  name: string;
  connectionText: string;
  signalStrength: number;
  isOnline: boolean;
  /** 设备网络遥测（deviceInfo 建连上报），离线/旧固件缺失 */
  ssid?: string;
  ip?: string;
  rssi?: number;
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
