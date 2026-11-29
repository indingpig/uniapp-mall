/* ================================================================== */
/*  限流（方案-登录注册与手机白名单.md §3.6，express-rate-limit）          */
/*                                                                     */
/*  规则 1（/api/auth/login & /api/auth/register）：双层 15 分钟窗口 ——    */
/*         「IP + 手机号」上限 AUTH_RATE_LIMIT_MAX + 按 IP 上限 IP_MAX     */
/*  规则 2（/api/family/join & /api/family/invites/:code/accept）：        */
/*         按 IP 15 分钟窗口上限 AUTH_RATE_LIMIT_IP_MAX，防暴力刷 6 位码   */
/*  AUTH_RATE_LIMIT_MAX=0 时跳过限流（仅本地测试用）。                     */
/* ================================================================== */

import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { normalizePhone } from './accounts.js';

const WINDOW_MS = 15 * 60_000;

const authMax = Number(process.env.AUTH_RATE_LIMIT_MAX ?? 10);
const ipMax = Number(process.env.AUTH_RATE_LIMIT_IP_MAX ?? 30);

/** 总开关：AUTH_RATE_LIMIT_MAX=0 = 全局限流关闭（仅本地测试用，方案 §3.6）。
 *  联动跳过认证双层与加入限流，路由挂载方式不变 */
const rateLimitEnabled = authMax !== 0;

/** 429 响应体：与错误契约同形（HTTP 状态码 + 业务码 + 中文文案） */
const RATE_LIMIT_ENVELOPE = { code: 'RATE_LIMITED', message: '尝试次数过于频繁，请稍后再试' };

function buildLimiter({ max, keyGenerator }) {
  if (!rateLimitEnabled || max === 0) {
    // 关闭时返回中间件占位，路由挂载方式不变
    return (_req, _res, next) => next();
  }
  return rateLimit({
    windowMs: WINDOW_MS,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: RATE_LIMIT_ENVELOPE,
    ...(keyGenerator ? { keyGenerator } : {}),
  });
}

/** 「IP + 手机号」维度：防单账号被定向爆破；手机号缺失按 unknown 计（仍受限流保护） */
const phoneIpKey = (req) => `${ipKeyGenerator(req.ip)}|${normalizePhone(req.body?.phone) || 'unknown'}`;

/** 认证限流：注册/登录共用一层账号维度 + 一层 IP 维度（独立计数） */
export const authLimiters = {
  phoneIp: buildLimiter({ max: authMax, keyGenerator: phoneIpKey }),
  ip: buildLimiter({ max: ipMax }),
};

/** 家庭加入限流：独立于认证限流计数（扫码/手填加入与登录尝试互不挤占） */
export const joinLimiter = buildLimiter({ max: ipMax });
