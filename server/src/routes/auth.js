/* ================================================================== */
/*  所有者账号路由（方案-登录注册与手机白名单.md §3.4）                    */
/*                                                                     */
/*  POST /api/auth/register         白名单手机号 + 后台口令注册（开放，限流） */
/*  POST /api/auth/login            手机号 + 密码登录（开放，限流）        */
/*  POST /api/auth/logout           吊销当前设备 token（X-Family-Token）   */
/*  POST /api/auth/change-password  所有者改密码（X-Family-Token，v1.1.38） */
/*                                                                     */
/*  红线：AUTH_FAILED 一律 HTTP 403（绝不用 401，防止触发 App 全局清身份）； */
/*  message 与日志绝不回显手机号、密码、口令、token。                      */
/* ================================================================== */

import { Router } from 'express';
import {
  authSecretConfigured,
  hashPassword,
  isSetupCodeOneTime,
  isWhitelistedPhone,
  isValidPhone,
  maskPhone,
  normalizePhone,
  ownerSetupCodeConfigured,
  phoneKey,
  sanitizeName,
  validatePassword,
  verifyOwnerSetupCode,
  verifyPassword,
} from '../services/accounts.js';
import { authLimiters } from '../services/rateLimit.js';
import { ApiError, ok } from '../services/errors.js';

/** 未注册账号的等耗时假哈希：登录未命中时也跑一次 scrypt，抹平「账号是否存在」的时序差 */
const DUMMY_HASH = hashPassword('timing-parity-dummy-not-a-credential');

export function createAuthRoutes(familyStore, {
  getHasDevice,
  notifyFamilyChanged,
  /** 会话吊销后踢断已建立 WS 连接（ws/handler.js 注入，v1.1.38 审查修复） */
  closeOtherOwnerConnections,
  closeConnectionsByToken,
} = {}) {
  const router = Router();

  router.post('/register', authLimiters.phoneIp, authLimiters.ip, (req, res) => {
    // 1. 服务配置检查（前置拦截，避免无效请求触发 scrypt）
    if (!authSecretConfigured() || !ownerSetupCodeConfigured()) {
      throw new ApiError(503, '登录服务未配置，请联系管理员', 'AUTH_UNAVAILABLE');
    }
    // 2. 入参格式
    const name = sanitizeName(req.body?.name);
    const phone = normalizePhone(req.body?.phone);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const setupCode = typeof req.body?.setupCode === 'string' ? req.body.setupCode : '';
    if (!name) {
      throw new ApiError(400, '请输入称呼');
    }
    if (!isValidPhone(phone)) {
      throw new ApiError(400, '手机号格式不正确');
    }
    if (!validatePassword(password)) {
      throw new ApiError(400, '密码需 8–20 位，含字母和数字');
    }
    if (!setupCode) {
      throw new ApiError(400, '请输入后台口令');
    }
    // 3. 白名单检查
    if (!isWhitelistedPhone(phone)) {
      throw new ApiError(403, '该手机号未在所有者白名单内', 'PHONE_NOT_ALLOWED');
    }
    // 4. 一次性锁检查（生产模式：已有带账号 owner 后禁止再注册，口令对错都不放行）
    const key = phoneKey(phone);
    if (isSetupCodeOneTime() && familyStore.hasAccountOwner()) {
      if (familyStore.getOwnerByKey(key)) {
        throw new ApiError(409, '该手机号已注册，请直接登录', 'PHONE_REGISTERED');
      }
      throw new ApiError(409, '已有所有者账号，无法重复注册');
    }
    // 5. 口令核对
    if (!verifyOwnerSetupCode(setupCode)) {
      throw new ApiError(400, '后台口令不正确', 'SETUP_CODE_INVALID');
    }
    // 6. 建号/接管/测试覆盖 → 签发 token → 落盘返回（phoneMasked 供 29 身份卡展示）
    const phoneMasked = maskPhone(phone);
    const token = familyStore.registerOwner({ name, phoneKey: key, phoneMasked, passwordHash: hashPassword(password) });
    console.log('[Auth] 所有者注册成功，已签发会话');
    ok(res, { token, name, role: 'owner', hasDevice: Boolean(getHasDevice?.()), phoneMasked });
  });

  router.post('/login', authLimiters.phoneIp, authLimiters.ip, (req, res) => {
    if (!authSecretConfigured()) {
      throw new ApiError(503, '登录服务未配置，请联系管理员', 'AUTH_UNAVAILABLE');
    }
    const phone = normalizePhone(req.body?.phone);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!isValidPhone(phone)) {
      throw new ApiError(400, '手机号格式不正确');
    }
    // 密码只拦空串（400），不校验规则：输错格式的密码是「凭据不匹配」，
    // 统一走 403 AUTH_FAILED 标在密码框，避免暴露密码规则（2026-11-29 复审）
    if (!password) {
      throw new ApiError(400, '请输入密码');
    }
    if (!isWhitelistedPhone(phone)) {
      throw new ApiError(403, '该手机号未在所有者白名单内', 'PHONE_NOT_ALLOWED');
    }
    const owner = familyStore.getOwnerByKey(phoneKey(phone));
    const verified = verifyPassword(password, owner?.passwordHash ?? DUMMY_HASH);
    if (!owner || !verified) {
      // 统一 403 AUTH_FAILED：不区分「未注册」与「密码错误」（绝不用 401）
      throw new ApiError(403, '手机号或密码不正确', 'AUTH_FAILED');
    }
    const token = familyStore.loginOwner(owner.phoneKey, maskPhone(phone));
    console.log('[Auth] 所有者登录成功，已签发会话');
    ok(res, {
      token,
      name: owner.name,
      role: 'owner',
      hasDevice: Boolean(getHasDevice?.()),
      phoneMasked: owner.phoneMasked || '',
    });
  });

  router.post('/logout', (req, res) => {
    const token = req.headers['x-family-token'];
    const auth = familyStore.auth(token);
    if (auth.role === 'member') {
      // 成员 token 即成员身份：吊销 = 退出共享（App 内成员走 DELETE /members/:id，此分支兜底）
      const removed = familyStore.removeMember(auth.member.id, auth);
      notifyFamilyChanged?.({ action: 'removed', memberId: removed.id });
    }
    else {
      familyStore.logoutOwner(token);
    }
    // 会话已吊销，主动断开本 token 的 WS 连接（否则被踢设备仍能收广播/下发 cmd）
    closeConnectionsByToken?.(token);
    ok(res, null);
  });

  /** 所有者改密码（弹框 31，设计规范 v1.1.38 §5.9）。
   *  旧密错 → 403 AUTH_FAILED（绝不用 401）；成功保留当前会话、踢其他设备。
   *  日志绝不打印新旧密码。 */
  router.post('/change-password', authLimiters.ip, (req, res) => {
    const token = req.headers['x-family-token'];
    const a = familyStore.auth(token);
    if (a.role !== 'owner') {
      throw new ApiError(403, '仅所有者可修改密码', 'FORBIDDEN');
    }
    const oldPassword = typeof req.body?.oldPassword === 'string' ? req.body.oldPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    if (!oldPassword) {
      throw new ApiError(400, '请输入当前密码');
    }
    if (!validatePassword(newPassword)) {
      throw new ApiError(400, '密码需 8–20 位，含字母和数字');
    }
    if (oldPassword === newPassword) {
      throw new ApiError(400, '新密码不能与当前密码相同');
    }
    // 先验旧密码再哈希新密码（store 内先 verify 后 hashFn）：旧密错误不浪费一次 scrypt
    familyStore.changeOwnerPassword(token, oldPassword, newPassword, hashPassword, verifyPassword);
    // 已建立的 WS 连接不随 token 吊销自动断开，主动踢断其他设备的连接
    closeOtherOwnerConnections?.(token);
    console.log('[Auth] 所有者修改密码成功，已保留当前会话并吊销其他设备');
    ok(res, null);
  });

  return router;
}
