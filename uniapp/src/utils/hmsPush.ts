/**
 * HMS Push Token 业务层（阶段二华为离线推送，方案-uts-keepalive独立进程 §3.3）
 *
 * 分层：Token 获取在 uts-hms-push UTS 插件（改插件需重打自定义基座）；本文件
 * 是业务封装——时机调度、状态轮询、变化比对与上报/解绑，全部只在 APP 端生效，
 * H5/小程序端为无副作用空实现。
 *
 * 链路：登录/认领/启动且有有效家庭身份 → syncHmsPushToken() → 插件取 Token
 * （轮询读状态）→ 与上次上报值不同才 POST /api/baby/push-token。服务端把
 * pushTokens 挂在会话上，登出/改密踢会话/移除成员/解散家庭自动清——本机主动
 * 解绑只发生在「关闭本机推送总闸」与 stopKeepAlive（用户显式退出后台监护）。
 *
 * 非华为机：插件上报 state=unavailable，本模块静默跳过，零打扰。
 */

import { reportPushToken, unbindPushToken } from '@/api/baby';
import { CACHE_KEY } from '@/constants/cache';
/* 条件编译块独占分组：自动排序会穿越 #ifdef/#endif 边界把跨平台 import
   卷进/挤出条件块，H5/小程序构建即缺符号（2026-12-03 lint:fix 实证，
   AGENTS.md 排障速查同款坑）。规则：块内只允许 @/uni_modules/*，且块必须
   处在字母序的天然位置（uni_modules < utils，恰在 constants 之后），
   排序器无事可做才不会越界重排；跨平台 import 放块外保持字母序。 */
// #ifdef APP-PLUS
import { getPushTokenState, initAndFetchToken } from '@/uni_modules/uts-hms-push';
// #endif
import { getFamilyMember, getFamilyOwner } from '@/utils/family';
import { loadMonitorSettings } from '@/utils/monitorSettings';
import { storage } from '@/utils/storage';

/**
 * AGC 应用 ID（公开标识，与插件 manifest meta-data 同值；来源 AGC services.json
 * app_info.app_id）。公开值可入库；client_secret/api_key 只在本地 services.json
 * 与 server/.env，绝不进仓库（agconnect-services.json 已 .gitignore）
 */
const HMS_APP_ID: string = '120100525';

/** 轮询取 Token 的节奏：getToken 阻塞调用通常 1~3s 返回，2s×15 次覆盖慢网 */
const POLL_INTERVAL_MS = 2000;
const POLL_MAX_TRIES = 15;

/** 上次已上报的 token（持久化：重启后不重复上报未变化的值） */
const LAST_TOKEN_KEY = CACHE_KEY.HMS_LAST_TOKEN;

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollTries = 0;

/** 是否满足取 Token 前置：App 端 + 已配置 appId + 本机推送总闸开 + 有家庭身份 */
function shouldFetch(): boolean {
  if (HMS_APP_ID === '' || HMS_APP_ID.startsWith('__'))
    return false;
  if (!loadMonitorSettings().pushNotify)
    return false;
  const hasIdentity = Boolean(getFamilyMember()?.token || getFamilyOwner()?.token);
  return hasIdentity;
}

/**
 * 统一入口（幂等、可重复调）：登录/认领/启动等身份落盘时机调用。
 * 内部按插件当前状态分流：未启动→发起取 Token 并轮询；在取→继续等；
 * 已成功→直接比对上报；unavailable（非华为机）→静默跳过。
 */
export function syncHmsPushToken(): void {
  // #ifdef APP-PLUS
  try {
    if (!shouldFetch())
      return;
    const st = getPushTokenState();
    if (st.state === 4) {
      return; // 非 HMS 设备：静默降级，零打扰
    }
    // idle(0) 与 error(3) 都重新发起拉取：弱网首取失败后，下次登录/切前台
    // 时机再调本函数即可自愈（插件侧幂等，fetching 中重复调用直接忽略）
    if (st.state === 0 || st.state === 3) {
      if (st.state === 3) {
        console.warn('[hmsPush] 上次取 Token 失败，本次重试:', st.error);
      }
      initAndFetchToken(HMS_APP_ID);
      startPolling();
      return;
    }
    if (st.state === 1) {
      startPolling();
      return;
    }
    if (st.state === 2) {
      void reportIfChanged(st.token);
    }
  }
  catch (e) {
    console.warn('[hmsPush] 同步异常:', e);
  }
  // #endif
}

/** 关闭本机推送总闸 / 停止后台保活时主动解绑（服务端不再对本机下发 HMS） */
export function unbindHmsPushToken(): void {
  // #ifdef APP-PLUS
  stopPolling();
  const last = storage.get<string>(LAST_TOKEN_KEY) ?? '';
  if (last === '')
    return;
  storage.remove(LAST_TOKEN_KEY);
  unbindPushToken().catch((e) => {
    console.warn('[hmsPush] 解绑失败（服务端随会话清理兜底）:', e);
  });
  // #endif
}

function startPolling(): void {
  // #ifdef APP-PLUS
  if (pollTimer != null)
    return;
  pollTries = 0;
  const tick = () => {
    pollTries += 1;
    const st = getPushTokenState();
    if (st.state === 2) {
      stopPolling();
      void reportIfChanged(st.token);
      return;
    }
    if (st.state === 3 || st.state === 4 || pollTries >= POLL_MAX_TRIES) {
      stopPolling();
      if (st.state === 3) {
        console.warn('[hmsPush] 取 Token 失败:', st.error);
      }
      return;
    }
    pollTimer = setTimeout(tick, POLL_INTERVAL_MS);
  };
  pollTimer = setTimeout(tick, POLL_INTERVAL_MS);
  // #endif
}

function stopPolling(): void {
  // #ifdef APP-PLUS
  if (pollTimer != null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  // #endif
}

/**
 * 与上次上报值不同才调接口（华为 Token 周期性轮换，变化即上报新值）。
 * 缓存指纹绑定当前会话（familyToken:token）：服务端 pushTokens 挂在会话上，
 * 重登/被踢/切账号拿到新 familyToken 后，旧绑定已随吊销消失——同一台手机
 * hmsToken 未变也必须重新上报，否则新会话收不到离线推送
 */
async function reportIfChanged(token: string): Promise<void> {
  // #ifdef APP-PLUS
  if (token === '')
    return;
  const familyToken = getFamilyMember()?.token || getFamilyOwner()?.token;
  if (familyToken == null || familyToken === '')
    return;
  const fingerprint = `${familyToken}:${token}`;
  const last = storage.get<string>(LAST_TOKEN_KEY) ?? '';
  if (fingerprint === last)
    return;
  await reportPushToken(token);
  storage.set(LAST_TOKEN_KEY, fingerprint);
  console.warn(`[hmsPush] Token 已上报（长度 ${token.length}）`);
  // #endif
}
