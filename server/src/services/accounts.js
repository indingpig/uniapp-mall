/* ================================================================== */
/*  所有者账号支撑（方案-登录注册与手机白名单.md §3.7）                    */
/*                                                                     */
/*  职责：白名单解析、手机号清洗与指纹、密码哈希校验、后台口令核对。        */
/*  真实值只进 server/.env（AGENTS.md 强制）：                           */
/*    - 手机号明文只存在于白名单 env，落盘只存 HMAC-SHA256 指纹           */
/*    - 本模块绝不打印手机号 / 密码 / 口令 / token 本体                   */
/* ================================================================== */

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** 手机号格式：与方案 §3.4 一致（去空白与横线后 1 开头 11 位） */
const PHONE_RE = /^1[3-9]\d{9}$/;

/* scrypt 参数（方案 §3.2：N=16384, r=8, p=1, salt 16 字节） */
const SCRYPT_COST = 16384;
const SCRYPT_BLOCK = 8;
const SCRYPT_PARALLEL = 1;
const SALT_LEN = 16;
const KEY_LEN = 32;

/** 手机号清洗：去空格与横线（App 端同步清洗，server 再兜一道） */
export function normalizePhone(raw) {
  return String(raw ?? '').replace(/[\s-]/g, '');
}

export function isValidPhone(phone) {
  return PHONE_RE.test(phone);
}

/** 手机号脱敏展示：`138****8000`（前 3 后 4）。仅作不可逆展示，绝不落明文；
 *  空 / 非法号码返回空串（设计规范 v1.1.38 §5.9） */
export function maskPhone(phone) {
  const p = normalizePhone(phone);
  return isValidPhone(p) ? `${p.slice(0, 3)}****${p.slice(-4)}` : '';
}

/** 称呼收敛：去首尾空白、限 12 字；空串 = 无效（注册侧 400），与家庭路由的「兜底家人」不同 */
export function sanitizeName(raw) {
  return String(raw ?? '').trim().slice(0, 12);
}

/** 手机号 → HMAC-SHA256(AUTH_SECRET, 手机号) hex 指纹。AUTH_SECRET 未配置时
 *  路由层已在前面用 503 拦截，这里只做纯计算 */
export function phoneKey(phone) {
  return createHmac('sha256', process.env.AUTH_SECRET || '')
    .update(normalizePhone(phone))
    .digest('hex');
}

/** 解析 OWNER_PHONE_WHITELIST：逗号分隔，兼容 `号码:owner` 写法；返回指纹集合。
 *  结果按「白名单原文 + AUTH_SECRET」缓存——auth() 对每次 owner 会话校验都要跑
 *  白名单核对，HMAC 不便宜，env 只在启动时读、值不变可直接复用 */
let whitelistCache = { key: '', keys: new Set() };

function parseWhitelistKeys() {
  const cacheKey = `${process.env.OWNER_PHONE_WHITELIST || ''}|${process.env.AUTH_SECRET || ''}`;
  if (whitelistCache.key === cacheKey) {
    return whitelistCache.keys;
  }
  const keys = new Set();
  const raw = process.env.OWNER_PHONE_WHITELIST || '';
  for (const entry of raw.split(',')) {
    const [phonePart, role = 'owner'] = entry.split(':');
    const phone = normalizePhone(phonePart);
    if (!isValidPhone(phone) || role.trim() !== 'owner') {
      continue;
    }
    keys.add(phoneKey(phone));
  }
  whitelistCache = { key: cacheKey, keys };
  return keys;
}

/** 白名单检查（明文手机号入口，注册/登录前置校验用） */
export function isWhitelistedPhone(phone) {
  return parseWhitelistKeys().has(phoneKey(phone));
}

/** 白名单检查（指纹入口，auth() 会话持续校验用） */
export function isWhitelistedKey(key) {
  return parseWhitelistKeys().has(key);
}

/** 密码规则：8–20 位且同时含字母和数字（方案 §3.4） */
export function validatePassword(password) {
  return typeof password === 'string'
    && password.length >= 8
    && password.length <= 20
    && /[a-z]/i.test(password)
    && /\d/.test(password);
}

/** scrypt 哈希：`scrypt$16384$8$1$<salt b64>$<hash b64>`（方案 §3.2 存储格式） */
export function hashPassword(password) {
  const salt = randomBytes(SALT_LEN);
  const hash = scryptSync(password, salt, KEY_LEN, {
    N: SCRYPT_COST,
    r: SCRYPT_BLOCK,
    p: SCRYPT_PARALLEL,
  });
  return `scrypt$${SCRYPT_COST}$${SCRYPT_BLOCK}$${SCRYPT_PARALLEL}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/** 定长比对校验密码；存储格式非法一律 false（视为不匹配） */
export function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  let salt;
  let expected;
  try {
    salt = Buffer.from(saltB64, 'base64');
    expected = Buffer.from(hashB64, 'base64');
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = scryptSync(password, salt, expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 后台口令核对：定长比较防时序侧信道 */
export function verifyOwnerSetupCode(setupCode) {
  const expected = process.env.OWNER_SETUP_CODE || '';
  const candidate = Buffer.from(String(setupCode ?? ''));
  const target = Buffer.from(expected);
  return candidate.length === target.length && timingSafeEqual(candidate, target);
}

/** 后台口令是否一次性：默认 true（安全默认值），显式设 false 才进入测试覆盖模式 */
export function isSetupCodeOneTime() {
  return process.env.OWNER_SETUP_CODE_ONETIME !== 'false';
}

export function authSecretConfigured() {
  return Boolean(process.env.AUTH_SECRET);
}

export function ownerSetupCodeConfigured() {
  return Boolean(process.env.OWNER_SETUP_CODE);
}

/** 所有者最大同时在线设备数（超限淘汰最旧会话） */
export function ownerMaxSessions() {
  return Math.max(1, Number(process.env.OWNER_MAX_SESSIONS) || 5);
}

/** 启动时打印账号配置状态（不打印任何真实值） */
export function logAccountConfig() {
  const whitelistCount = parseWhitelistKeys().size;
  if (whitelistCount === 0) {
    console.warn('[Auth] ⚠️ 未配置 OWNER_PHONE_WHITELIST：无人可注册/登录（403）');
  } else {
    console.log(`[Auth] 所有者白名单：${whitelistCount} 个号码`);
  }
  if (!authSecretConfigured()) {
    console.warn('[Auth] ⚠️ 未配置 AUTH_SECRET：注册/登录整体关闭（503）');
  }
  if (!ownerSetupCodeConfigured()) {
    console.warn('[Auth] ⚠️ 未配置 OWNER_SETUP_CODE：注册关闭（503）');
  }
  if (!isSetupCodeOneTime()) {
    console.warn('[Auth] ⚠️ OWNER_SETUP_CODE_ONETIME=false：注册允许覆盖重置（仅限开发/测试，上线务必改回 true）');
  }
  console.log(`[Auth] 所有者最大同时在线设备数：${ownerMaxSessions()}`);
  if ((process.env.HOST || '') === '127.0.0.1' && Number(process.env.TRUST_PROXY || 0) === 0) {
    console.warn('[Auth] ⚠️ HOST=127.0.0.1 且 TRUST_PROXY=0：生产若经 Caddy 反代部署，请设 TRUST_PROXY=1，否则 req.ip 取到的是反代地址，限流会把所有家人算成同一客户端');
  }
  if (Number(process.env.AUTH_RATE_LIMIT_MAX ?? 10) === 0) {
    console.warn('[Auth] ⚠️ AUTH_RATE_LIMIT_MAX=0：认证与加入限流整体关闭（仅限本地测试）');
  }
}
