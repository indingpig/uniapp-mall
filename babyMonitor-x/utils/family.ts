import { ref } from 'vue';
import { CACHE_KEY } from '@/constants/cache';
import { clearHistoryCache } from '@/utils/historyCache';
import { isValidServerUrl } from '@/utils/server';
import { hasLocalPairing, readStorageObject, storage } from '@/utils/storage';
import { joinURL } from '@/utils/tools';

/* ------------------------------------------------------------------ */
/*  家庭共享本机身份：所有者=白名单注册/登录签发，成员=扫码加入签发      */
/*  （2026-11-29 白名单方案：先到先得认领已下线）                        */
/* ------------------------------------------------------------------ */

export interface FamilyOwnerInfo {
  token: string;
  name: string;
  /** 脱敏手机号 `138****8000`（前 3 后 4，v1.1.38 29 身份卡；仅展示不参与鉴权） */
  phoneMasked?: string;
}

export interface FamilyMemberInfo {
  token: string;
  id: string;
  name: string;
  joinedAt: number;
}

export type FamilyRole = 'owner' | 'member' | 'none';

/**
 * 家庭角色的响应式镜像。storage 读取不响应，TabBar 显隐等 UI 门控读它；
 * 三个写入口（saveFamilyOwner / saveFamilyMember / clearFamilyIdentity）内联
 * 调用 syncFamilyRole() 收口——任何路径改身份（含 createRequest 全局 401 清身份、
 * 成员退出、登录登出）后响应式状态立即跟上，不再依赖各页面记得手动同步
 */
const familyRoleRef = ref<FamilyRole>(getFamilyRole());

export function syncFamilyRole(): void {
  familyRoleRef.value = getFamilyRole();
}

export function useFamilyRole() {
  return familyRoleRef;
}

export function getFamilyOwner(): FamilyOwnerInfo | null {
  const raw = readStorageObject(CACHE_KEY.FAMILY_OWNER);
  if (!raw || typeof raw.token !== 'string' || raw.token.length === 0 || typeof raw.name !== 'string')
    return null;
  return {
    token: raw.token,
    name: raw.name,
    phoneMasked: typeof raw.phoneMasked === 'string' ? raw.phoneMasked : undefined,
  };
}

export function saveFamilyOwner(owner: FamilyOwnerInfo): void {
  storage.set(CACHE_KEY.FAMILY_OWNER, owner);
  syncFamilyRole();
}

export function getFamilyMember(): FamilyMemberInfo | null {
  const raw = readStorageObject(CACHE_KEY.FAMILY_MEMBER);
  if (
    !raw
    || typeof raw.token !== 'string'
    || raw.token.length === 0
    || typeof raw.id !== 'string'
    || typeof raw.name !== 'string'
  ) {
    return null;
  }
  return {
    token: raw.token,
    id: raw.id,
    name: raw.name,
    joinedAt: typeof raw.joinedAt === 'number' ? raw.joinedAt : 0,
  };
}

export function saveFamilyMember(member: FamilyMemberInfo): void {
  storage.set(CACHE_KEY.FAMILY_MEMBER, member);
  syncFamilyRole();
}

/** 成员身份优先：既是 owner 又存有 member 记录时（罕见），按 member 收敛 */
export function getFamilyRole(): FamilyRole {
  if (getFamilyMember())
    return 'member';
  if (getFamilyOwner())
    return 'owner';
  return 'none';
}

/** 清空本机家庭身份（被移除/解散/退出共享/登出时） */
export function clearFamilyIdentity(): void {
  storage.remove(CACHE_KEY.FAMILY_OWNER);
  storage.remove(CACHE_KEY.FAMILY_MEMBER);
  // HMS 推送上报指纹绑定会话（阶段二）：身份清除后指纹必须失效——同一台手机
  // 重新登录拿到新 familyToken 时，即使 hmsToken 未变也要重新上报新会话
  storage.remove(CACHE_KEY.HMS_LAST_TOKEN);
  /* 设备令牌一并清除：它是设备所有权凭证，局域网直推端点只认它、不校验
   * 家庭角色。身份一旦失效（登出/换号/被踢），残留令牌就等于把设备刷写
   * 权限留给了下一个登录者（哪怕只是只读 member）。 */
  storage.remove(CACHE_KEY.DEVICE_TOKEN);
  /* 跨账号 / 换服隔离：历史缓存驻留内存不落盘、过去日期永不过期，
   * 身份一旦清除必须一并清空，避免下一个账号/服务器读到旧数据 */
  clearHistoryCache();
  syncFamilyRole();
}

/* ------------------------------------------------------------------ */
/*  改称呼 / 脱敏（设计规范 v1.1.38 §5.9，弹框 32 与 29 身份卡）          */
/* ------------------------------------------------------------------ */

/** 本地缓存的 owner 称呼更新（改称呼弹框 32 成功后调用，触发响应式同步） */
export function updateLocalOwnerName(name: string): void {
  const owner = getFamilyOwner();
  if (owner) {
    saveFamilyOwner({ ...owner, name });
  }
}

/** 本地缓存的 member 称呼更新（改称呼弹框 32 成功后调用） */
export function updateLocalMemberName(name: string): void {
  const member = getFamilyMember();
  if (member) {
    saveFamilyMember({ ...member, name });
  }
}

/**
 * 手机号脱敏展示：`138****8000`（前 3 后 4）；空或非法返回空串。
 *  与 server accounts.js maskPhone 同规则——本地兜底用，真值以 overview 响应为准
 */
export function maskPhone(phone: string): string {
  const p = String(phone ?? '').replace(/[\s-]/g, '');
  return /^1[3-9]\d{9}$/.test(p) ? `${p.slice(0, 3)}****${p.slice(-4)}` : '';
}

/** 家庭 token 请求头（owner/member 通用，server 据此鉴权与判角色） */
export function familyTokenHeader(): Record<string, string> {
  const token = getFamilyMember()?.token || getFamilyOwner()?.token;
  return token ? { 'X-Family-Token': token } : {};
}

/* ------------------------------------------------------------------ */
/*  所有者登录/注册后的落盘（方案 §4：applyOwnerAuth）                   */
/* ------------------------------------------------------------------ */

export interface OwnerAuthData {
  token: string;
  name: string;
  role?: 'owner';
  /** 服务端已有设备在线或历史采样 */
  hasDevice?: boolean;
  /** 脱敏手机号 `138****8000`（v1.1.38，登录/注册响应带回） */
  phoneMasked?: string;
}

/**
 * 写入 Owner 身份；若服务端已有设备/历史且本机无配对记录，补写配对占位
 *  （多端登录的新手机直接进仪表盘，无需重走蓝牙配对，方案 §2.3）
 *  角色同步由 saveFamilyOwner 内联完成
 */
export function applyOwnerAuth(data: OwnerAuthData): void {
  saveFamilyOwner({
    token: data.token,
    name: data.name,
    ...(data.phoneMasked ? { phoneMasked: data.phoneMasked } : {}),
  });
  if (data.hasDevice && !hasLocalPairing()) {
    // 设备真名待 server 设备注册表（v1.2）落地后由 /api/device 回填
    storage.set(CACHE_KEY.PAIRED_DEVICE, { name: '宝宝监护器' });
  }
}

/* ------------------------------------------------------------------ */
/*  加入二维码 / 邀请码 payload                                        */
/* ------------------------------------------------------------------ */

interface JoinQrPayload {
  app: 'babymonitor';
  kind: 'join' | 'invite';
  server: string;
  code: string;
  /** 邀请码附带被邀请人称呼，仅用于加入方确认弹框展示，server 以下发的为准 */
  name?: string;
}

export type ParsedJoinQr
  = | { kind: 'join' | 'invite'; server: string; code: string; name?: string }
  /** 旧版纯服务器地址二维码 */
    | { kind: 'legacy' }
    | { kind: 'invalid' };

/** 构建分享二维码内容（owner 端出码用） */
export function buildJoinQrPayload(options: { kind: 'join' | 'invite'; server: string; code: string; name?: string }): string {
  const payload: JoinQrPayload = {
    app: 'babymonitor',
    kind: options.kind,
    server: options.server,
    code: options.code,
  };
  if (options.name)
    payload.name = options.name;
  return JSON.stringify(payload);
}

/** 解析扫码结果：新 payload / 旧地址码 / 无效 */
export function parseJoinQr(text: string): ParsedJoinQr {
  const trimmed = text.trim();
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return { kind: 'legacy' };
  }
  try {
    const obj = JSON.parse(trimmed) as Partial<JoinQrPayload>;
    if (
      obj?.app === 'babymonitor'
      && (obj.kind === 'join' || obj.kind === 'invite')
      && typeof obj.server === 'string'
      && isValidServerUrl(obj.server)
      && typeof obj.code === 'string'
      && obj.code.length > 0
    ) {
      return { kind: obj.kind, server: obj.server, code: obj.code.toUpperCase(), name: obj.name };
    }
  }
  catch {
    // 非 JSON：按无效码处理
  }
  return { kind: 'invalid' };
}

/** ws(s) 服务器地址 → REST 同源 base（与 resolveApiBaseUrl 同规则，但针对任意扫码来的地址） */
export function toApiBase(wsUrl: string): string {
  return wsUrl.replace(/^ws(s)?:\/\//i, 'http$1://').replace(/\/ws\/?$/i, '');
}

/** 拼出指向目标 server 的绝对 API 地址（加入方尚未持有服务器地址，必须显式指向） */
export function familyApiUrl(wsUrl: string, path: string): string {
  return joinURL(toApiBase(wsUrl), path);
}

/* ------------------------------------------------------------------ */
/*  剪贴板加入码提取（手动加入弹框「检测到分享码」条用，方案 §5.5 弹框 B） */
/* ------------------------------------------------------------------ */

/** 与 server familyStore 的 CODE_ALPHABET 对齐：6 位、排除易混淆的 I/L/O/0/1 */
const JOIN_CODE_RE = /[A-HJ-NP-Z2-9]{6}/;

/**
 * 从分享文案中提取 6 位加入码/邀请码：优先取「加入码/邀请码/分享码：」标签后的码，
 *  兜底取文案中的首个独立 6 位码；无匹配返回空串
 */
export function extractJoinCode(text: string): string {
  const upper = String(text || '').toUpperCase();
  const labeled = /(?:加入码|邀请码|分享码)[：:]\s*([A-HJ-NP-Z2-9]{6})/.exec(upper);
  if (labeled?.[1])
    return labeled[1];
  const bare = new RegExp(`\\b${JOIN_CODE_RE.source}\\b`).exec(upper);
  return bare?.[0] || '';
}

/* ------------------------------------------------------------------ */
/*  展示辅助                                                            */
/* ------------------------------------------------------------------ */

/** 相对加入时间（设计稿 19：「只读 · 2 天前加入」） */
export function formatJoinedAt(joinedAt: number): string {
  const diffDays = Math.floor((Date.now() - joinedAt) / 86_400_000);
  if (diffDays < 1)
    return '今天加入';
  if (diffDays === 1)
    return '1 天前加入';
  return `${diffDays} 天前加入`;
}

/** 头像字母：称呼首字符（设计稿 19 的圆形首字母头像） */
export function avatarInitial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() || '家';
}

/** 统一取可展示的错误文案（server 业务 message 优先，网络失败兜底） */
export function familyErrorMessage(err: unknown): string {
  const msg = (err as { message?: string; errMsg?: string })?.message;
  return msg || '网络异常，请稍后再试';
}
