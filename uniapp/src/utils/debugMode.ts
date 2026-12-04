/**
 * App 端轻量调试模式（方案-开发自测Web调试台与Debugger模式.md §5.1）
 *
 * 服务端调试台模拟哭声时随 statusChange 广播 debug 字段（含 seq、bypassThrottle），
 * 本模块的开关决定 App 是否「配合演出」：
 *   - 开启且服务端标记 bypassThrottle → 本地通知跳过 60s 节流，连发压测可见多条
 *   - 关闭（默认）→ debug 参数被完全忽略，行为与现网 100% 一致
 *
 * 纯内存态、不持久化：重启 App 自动归零，防止日常监护误留调试态；
 * 顶部诊断条数据也在这里，零存储、零额外请求。
 */

import { ref } from 'vue';
import { setKeepAliveDebugMode } from '@/utils/keepalive';

/** 调试模式总开关（默认关闭，重启自动关闭） */
export const isDebugMode = ref(false);

/** 轻量诊断快照：首页半透明诊断条的数据源 */
export interface DebugDiag {
  wsConnected: boolean;
  /** 最近一次收到 WS 消息的时间戳（0 = 尚未收到） */
  lastMsgAt: number;
  lastStatus: string;
  /** 调试模式下弹出的本地通知条数 */
  debugNotifyCount: number;
}

export const debugDiag = ref<DebugDiag>({
  wsConnected: false,
  lastMsgAt: 0,
  lastStatus: '',
  debugNotifyCount: 0,
});

export function setDebugMode(v: boolean) {
  isDebugMode.value = v;
  // 同步原生壳（方案-原生壳WebSocket秒级推送 §2.3）：放行壳侧前台告警与 60s
  // 节流，/debug 连发压测时 JS 已让权、由壳堆叠 [调试 #N] 通知
  setKeepAliveDebugMode(v);
  if (!v) {
    // 关闭时清零通知计数，诊断条下次出现从 0 开始
    debugDiag.value.debugNotifyCount = 0;
  }
}

/** WS onOpen/onClose 时更新连接态 */
export function setDebugWsConnected(v: boolean) {
  debugDiag.value.wsConnected = v;
}

/** 每条 WS 消息轻量记账（仅赋值，零开销） */
export function recordDebugMessage(status?: string) {
  debugDiag.value.lastMsgAt = Date.now();
  if (status)
    debugDiag.value.lastStatus = status;
}

/** 调试通知计数（notify.ts 弹出后调用） */
export function incrementDebugNotify() {
  debugDiag.value.debugNotifyCount += 1;
}
