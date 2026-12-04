/* ================================================================== */
/*  华为 Push Kit 直连（阶段二 HMS 离线推送，方案-uts-keepalive独立进程 §3.4） */
/*                                                                     */
/*  纯传输层：OAuth access_token 内存缓存 + REST messages:send 下发。   */
/*  「发给谁/现在该不该发」的防双响门控在 ws/handler.js（它持有在线连接集 */
/*  与心跳时间戳）；本模块只负责对单个 hmsToken 的投递与失效剔除信号。   */
/*                                                                     */
/*  凭据约定（AGENTS.md 强制）：全部只从 env 读，绝无默认值——未配置即   */
/*  HMS 通道整体关闭（enabled() false），行为是「不发」不是「报错」。    */
/* ================================================================== */

const HUAWEI_PUSH_ENABLED = process.env.HUAWEI_PUSH_ENABLED === 'true';
// 下发接口路径参数：AGC 的 APP ID（公开标识，与客户端 manifest meta-data 同值）。
// 注意它与 OAuth 用的 client_id 是两个不同的值，别混填
const HUAWEI_APP_ID = process.env.HUAWEI_APP_ID || '';
// OAuth client_credentials 凭据（AGC 项目设置 → 常规 → 应用；仅放本地 .env）
const HUAWEI_CLIENT_ID = process.env.HUAWEI_CLIENT_ID || '';
const HUAWEI_CLIENT_SECRET = process.env.HUAWEI_CLIENT_SECRET || '';
// 保险：测试消息固定 target_user_type=1（每日 500 条免普通频控），
// DEVICE_REMINDER 自分类权益通过后务必改回 false，否则正式用户收不到
const HUAWEI_PUSH_TEST_MODE = process.env.HUAWEI_PUSH_TEST_MODE === 'true';

const OAUTH_URL = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';
const PUSH_API_BASE = 'https://push-api.cloud.huawei.com/v1';
/** 外网请求超时：告警链路宁可 fast-fail（返回 failed 下次重试）也不吊死在
 *  半开连接上——分发层是 fire-and-forget，挂着只会拖住并发下发批次 */
const REQUEST_TIMEOUT_MS = 8000;

/** HMS 通道是否可用（开关开 + APP_ID/CLIENT_ID/CLIENT_SECRET 三项齐备才启用）。
 *  任一缺失即整体关闭：行为是「不发」不是「报错」（与 auth.js 的 fail-closed 一致） */
export function hmsPushEnabled() {
  return HUAWEI_PUSH_ENABLED && Boolean(HUAWEI_APP_ID && HUAWEI_CLIENT_ID && HUAWEI_CLIENT_SECRET);
}

/* OAuth access_token 内存缓存：expires_in(通常 3600s) - 300s 提前过期 */
let oauthToken = '';
let oauthExpireAt = 0;

/** 清空缓存的 OAuth ticket（401 重试前调用） */
export function resetOAuthCache() {
  oauthToken = '';
  oauthExpireAt = 0;
}

async function fetchAccessToken() {
  const res = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: HUAWEI_CLIENT_ID,
      client_secret: HUAWEI_CLIENT_SECRET,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`oauth 失败: HTTP ${res.status} ${data.error ?? ''} ${data.error_description ?? ''}`);
  }
  oauthToken = data.access_token;
  oauthExpireAt = Date.now() + Math.max(60, (Number(data.expires_in) || 3600) - 300) * 1000;
  return oauthToken;
}

/* in-flight 换票 Promise：并发下发时只发一次真实换票，其余复用同一票据 */
let oauthInflight = null;

async function getAccessToken() {
  if (oauthToken && Date.now() < oauthExpireAt) return oauthToken;
  oauthInflight ??= fetchAccessToken().finally(() => { oauthInflight = null; });
  return oauthInflight;
}

/**
 * 下发一条哭声告警通知到单个设备（HMS token）。
 * 通知体与本地壳告警完全统一（channel baby_cry_alert_v2 高优先级长震动渠道，
 * click_action type=3 点击直达 App 首页），category DEVICE_REMINDER 走
 * 「设备提醒」自分类权益（无单日 2~5 条限制、默认响铃/震动/锁屏）。
 *
 * @returns {{ status: 'sent'|'pruned'|'failed'|'disabled', code?, message? }}
 *   - sent：华为确认受理（code 80000000）
 *   - pruned：token 已失效（80300007），调用方必须从 familyStore 剔除该会话 token
 *   - failed：其余失败（网络/频控/参数），保留 token 下次再试
 *   - disabled：HMS 通道未启用
 */
export async function sendCryNotification(hmsToken) {
  if (!hmsPushEnabled()) {
    return { status: 'disabled' };
  }
  const payload = buildPayload(hmsToken);
  const first = await postSend(payload);
  if (first.status !== 'oauth_expired') {
    return first;
  }
  // OAuth 过期/失效（401/80200003）：刷新缓存重试一次（成功路径不再二次刷新）。
  // 重试的换票也可能遇网络故障：契约是「任何失败都返回 failed，绝不向上抛」
  resetOAuthCache();
  try {
    return await postSend(payload, await fetchAccessToken());
  }
  catch (e) {
    return { status: 'failed', message: String(e) };
  }
}

function buildPayload(hmsToken) {
  return {
    validate_only: false,
    message: {
      android: {
        category: 'DEVICE_REMINDER',
        urgency: 'HIGH',
        ttl: '60s',
        notification: {
          title: '宝宝哭了',
          body: '检测到哭声，点开看看宝宝的状态',
          channel_id: 'baby_cry_alert_v2',
          click_action: { type: 3 },
        },
        ...(HUAWEI_PUSH_TEST_MODE ? { target_user_type: 1 } : {}),
      },
      token: [hmsToken],
    },
  };
}

async function postSend(payload, forceToken = null) {
  const url = `${PUSH_API_BASE}/${HUAWEI_APP_ID}/messages:send`;
  let res;
  let data;
  try {
    // 换票也在 try 内：OAuth 网络故障同样按 failed 返回（契约：绝不向上抛）
    const token = forceToken ?? (await getAccessToken());
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    data = await res.json().catch(() => ({}));
  }
  catch (e) {
    return { status: 'failed', message: String(e) };
  }
  const code = String(data.code ?? '');
  if (res.ok && code === '80000000') {
    return { status: 'sent' };
  }
  // OAuth 过期（HTTP 401 或 80200003）：交由调用方刷新重试一次
  if (res.status === 401 || code === '80200003') {
    return { status: 'oauth_expired', code, message: data.msg };
  }
  // token 失效/已卸载：调用方应剔除该会话的 pushToken，避免持续打失效通道
  if (code === '80300007') {
    return { status: 'pruned', code, message: data.msg };
  }
  return { status: 'failed', code, message: data.msg ?? `HTTP ${res.status}` };
}

/* ================================================================== */
/*  防双响门控（纯函数，便于单测）                                        */
/* ================================================================== */

/** 活跃在线窗口：壳 25s pingInterval + 服务端 30s ping 清扫，最坏半开假在线
 *  ~60s；取 35s 门限压缩黑洞窗口。半开且 <35s 的 crying 瞬间不发 HMS 是
 *  明确接受的边界（方案 §3.4）：网络恢复后壳 WS 重连 init 帧立即补响；
 *  若改走无条件双发，WS 在线时通知栏会双响。 */
export const ACTIVE_WINDOW_MS = 35_000;

/**
 * 从「持有 HMS token 的会话」里挑出当前不活跃在线的（应下发 HMS 的目标）。
 * @param targets familyStore.getPushTokens(vendor) 产物 [{ familyToken, hmsToken }]
 * @param activeTokens 当前活跃在线的会话 token 集合（handler.js 计算：
 *   任一连接 OPEN 且距最近心跳 ≤ ACTIVE_WINDOW_MS）
 */
export function selectOfflineTargets(targets, activeTokens) {
  const active = new Set(activeTokens);
  return targets.filter(t => !active.has(t.familyToken));
}
