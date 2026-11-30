import { Router } from 'express';
import { sanitizeName as sanitizeAccountName } from '../services/accounts.js';
import { FamilyError } from '../services/familyStore.js';
import { joinLimiter } from '../services/rateLimit.js';
import { ok } from '../services/errors.js';

/** 称呼统一收敛：去空白、限 12 字、兜底「家人」 */
const sanitizeName = (raw) => {
  const name = String(raw ?? '').trim().slice(0, 12);
  return name || '家人';
};

/**
 * 家庭共享路由（设计定义补全 P-08 / S-07）：
 * 所有者出码/邀请 → 家人扫码免确认加入 / 受邀确认加入 → 成员管理（移除/撤销/退出）→ 解散
 * 认领（POST /claim）已下线（2026-11-29 白名单方案）：所有者身份改由 /api/auth 注册签发。
 * 错误契约见《方案-接口状态码与业务码设计.md》：业务失败一律 throw FamilyError
 * （ApiError 子类）→ 错误中间件按 status/code/message 渲染 JSON；成功一律 ok()
 */
export function createFamilyRoutes(familyStore, notifyFamilyChanged) {
  const router = Router();

  // 同步 handler 异常统一交给错误中间件（FamilyError → 业务 JSON，其它 → 500）
  const h = fn => (req, res, next) => {
    try {
      fn(req, res);
    } catch (err) {
      next(err);
    }
  };

  const auth = (req) => familyStore.auth(req.headers['x-family-token']);

  /** 成员总览：owner 含待确认邀请；member 含 self，不含邀请 */
  router.get('/overview', h((req, res) => {
    ok(res, familyStore.overview(auth(req)));
  }));

  /** 改称呼（29/30 页「修改称呼」弹框 32，owner 与 member 通用）。
   *  与 join/invite 的兜底「家人」不同：这是用户主动改身份称呼，空值必须 400 退回 */
  router.post('/profile', h((req, res) => {
    const a = auth(req);
    const name = sanitizeAccountName(req.body?.name);
    if (!name) {
      throw new FamilyError(400, '请输入称呼');
    }
    const result = familyStore.updateProfileName(a, name);
    notifyFamilyChanged?.({ action: 'renamed', role: result.role, memberId: result.memberId, name: result.name });
    ok(res, { role: result.role, name: result.name });
  }));

  /** 生成/取当前扫码加入码（5 分钟内复用同一码） */
  router.post('/join-code', h((req, res) => {
    if (auth(req).role !== 'owner') {
      throw new FamilyError(403, '仅所有者可生成加入二维码');
    }
    const { code, expiresAt } = familyStore.getOrCreateJoinCode();
    ok(res, { code, expiresAt });
  }));

  /** 免确认扫码加入（开放接口，挂 IP 限流防暴力刷 6 位码） */
  router.post('/join', joinLimiter, h((req, res) => {
    const { code, name } = req.body || {};
    if (!code) {
      throw new FamilyError(400, '缺少加入码');
    }
    const member = familyStore.joinByCode(String(code).toUpperCase(), sanitizeName(name));
    notifyFamilyChanged?.({ action: 'added', memberId: member.id });
    ok(res, { token: member.token, member: { id: member.id, name: member.name, joinedAt: member.joinedAt } });
  }));

  /** 所有者发起邀请（需对方确认） */
  router.post('/invites', h((req, res) => {
    if (auth(req).role !== 'owner') {
      throw new FamilyError(403, '仅所有者可邀请成员');
    }
    const { name } = req.body || {};
    const invite = familyStore.createInvite(sanitizeName(name));
    ok(res, { id: invite.id, code: invite.code, name: invite.name, expiresAt: invite.expiresAt });
  }));

  /** 撤销待确认邀请 */
  router.delete('/invites/:id', h((req, res) => {
    if (auth(req).role !== 'owner') {
      throw new FamilyError(403, '仅所有者可撤销邀请');
    }
    familyStore.revokeInvite(req.params.id);
    ok(res, null);
  }));

  /** 被邀请方凭码接受邀请（码即鉴权，开放接口挂 IP 限流） */
  router.post('/invites/:code/accept', joinLimiter, h((req, res) => {
    const { member } = familyStore.acceptInvite(String(req.params.code).toUpperCase());
    notifyFamilyChanged?.({ action: 'added', memberId: member.id });
    ok(res, { token: member.token, member: { id: member.id, name: member.name, joinedAt: member.joinedAt } });
  }));

  /** 移除成员：owner 移除任意成员；member 移除自己 = 退出共享（E-13） */
  router.delete('/members/:id', h((req, res) => {
    const a = auth(req);
    const removed = familyStore.removeMember(req.params.id, a);
    notifyFamilyChanged?.({ action: 'removed', memberId: removed.id });
    ok(res, null);
  }));

  /** 解散家庭共享（解除配对联动，E-14） */
  router.delete('/', h((req, res) => {
    if (auth(req).role !== 'owner') {
      throw new FamilyError(403, '仅所有者可解散家庭共享');
    }
    familyStore.dissolve();
    notifyFamilyChanged?.({ action: 'dissolved' });
    ok(res, null);
  }));

  return router;
}
