import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSetupCodeOneTime, isWhitelistedKey, ownerMaxSessions } from './accounts.js';
import { ApiError } from './errors.js';

// ===== 有效期与上限（env 覆盖仅用于联调时缩短等待）=====
/** 扫码加入码有效期，设计稿 19：「二维码 5 分钟内有效」 */
const JOIN_CODE_TTL_MS = Number(process.env.FAMILY_JOIN_CODE_TTL_MS) || 5 * 60_000;
/** 所有者邀请有效期（规格未定义，取 24 小时） */
const INVITE_TTL_MS = Number(process.env.FAMILY_INVITE_TTL_MS) || 24 * 60 * 60_000;
/** 成员上限不含所有者（设计定义补全 P-02 / Q-02） */
const MEMBER_CAP = 6;

// 6 位加入码字母表：去掉易混淆的 I/L/O/0/1
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

// 与其余纯内存数据不同：所有权若不落盘，server 重启后任意先打开分享页的手机
// 都会抢到 owner，成员也被清空，故注册表单独持久化为一个小 JSON。
// FAMILY_DATA_FILE 仅供契约测试隔离数据用（缺省为仓库内 data/family.json）
const DATA_FILE = process.env.FAMILY_DATA_FILE
  || join(dirname(fileURLToPath(import.meta.url)), '../../data/family.json');

/** 业务错误：错误中间件统一渲染为 `{ code, message }` + 对应 HTTP 状态。
 *  code 缺省时按状态码取默认映射；跨状态码的原因（加入码/邀请码失效）显式传参 */
export class FamilyError extends ApiError {}

const genToken = () => randomUUID().replace(/-/g, '');
const genCode = () => {
  let code = '';
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
};
const isExpired = (item) => Date.now() >= item.expiresAt;

/** 是否带账号字段的 owner（区分存量 claim 时代的 { token, name, claimedAt } 记录） */
const hasAccount = (owner) => Boolean(owner && owner.phoneKey && owner.passwordHash);

class FamilyStore {
  constructor() {
    /** 家庭注册表：owner(含账号与多会话 tokens) + members(≤6，不含 owner) + 待确认 invites
     *  + 当前扫码加入码 + 设备级设置（v1.1.38：cryAlertEnabled 哭声提醒总闸） */
    this.registry = {
      owner: null,
      members: [],
      invites: [],
      joinCode: null,
      deviceSettings: { cryAlertEnabled: true },
    };
    this._load();
  }

  /* ------------------------------------------------------------------ */
  /*  所有者账号（方案-登录注册与手机白名单.md §3.3）                       */
  /* ------------------------------------------------------------------ */

  /** 所有者注册。路由层已完成白名单/口令校验，这里负责分支与落盘：
   *  - 无 owner 或存量 claim 记录 → 新建/接管，旧 token 立即作废
   *  - 已有带账号 owner：一次性模式拒绝（409）；测试模式（ONETIME=false）覆盖更新
   *    （保留现有 members 不被误清空）
   *  @returns {string} 新签发的会话 token
   */
  registerOwner({ name, phoneKey, phoneMasked, passwordHash }) {
    const now = Date.now();
    const { owner } = this.registry;
    if (hasAccount(owner)) {
      if (isSetupCodeOneTime()) {
        // 生产默认：口令一次性，注册成功即锁死（同号已注册 / 异号冲突）
        if (owner.phoneKey === phoneKey) {
          throw new FamilyError(409, '该手机号已注册，请直接登录', 'PHONE_REGISTERED');
        }
        throw new FamilyError(409, '已有所有者账号，无法重复注册');
      }
      // 开发/测试：白名单号码凭口令覆盖重注册，全部旧会话作废
      owner.name = name;
      owner.phoneKey = phoneKey;
      owner.phoneMasked = phoneMasked;
      owner.passwordHash = passwordHash;
      owner.registeredAt = now;
      owner.tokens = [];
      const token = genToken();
      owner.tokens.push({ token, createdAt: now });
      this._persist();
      return token;
    }
    const token = genToken();
    this.registry.owner = {
      name,
      phoneKey,
      phoneMasked,
      passwordHash,
      registeredAt: now,
      tokens: [{ token, createdAt: now }],
    };
    this._persist();
    return token;
  }

  /** 按手机号指纹查带账号的 owner；无账号的存量 claim 记录视为「未注册」 */
  getOwnerByKey(key) {
    const { owner } = this.registry;
    return hasAccount(owner) && owner.phoneKey === key ? owner : null;
  }

  /** 是否存在带账号的 owner（注册一次性锁判断用） */
  hasAccountOwner() {
    return hasAccount(this.registry.owner);
  }

  /** 登录：追加新会话；超过上限淘汰最早的一条（方案 §3.3.1）。
   *  tokens 恒按时间追加、createdAt 单调不减，队首即最旧，直接 shift 无需排序。
   *  phoneMasked 兼容补齐：存量记录无此字段时随本次登录落盘（v1.1.38） */
  loginOwner(key, phoneMasked) {
    const owner = this.getOwnerByKey(key);
    if (!owner) {
      throw new FamilyError(401, '请先登录');
    }
    if (phoneMasked && !owner.phoneMasked) {
      owner.phoneMasked = phoneMasked;
    }
    const token = genToken();
    owner.tokens.push({ token, createdAt: Date.now() });
    const max = ownerMaxSessions();
    while (owner.tokens.length > max) {
      owner.tokens.shift();
    }
    this._persist();
    return token;
  }

  /** 登出：仅吊销匹配当前请求头 token 的会话，不影响其他已登录设备 */
  logoutOwner(token) {
    const owner = this.registry.owner;
    if (!owner || !Array.isArray(owner.tokens)) return false;
    const before = owner.tokens.length;
    owner.tokens = owner.tokens.filter(t => t.token !== token);
    if (owner.tokens.length === before) return false;
    this._persist();
    return true;
  }

  /** 运维命令重置密码：更新哈希并清空全部会话（方案 §3.7 cli/reset-password.js） */
  resetOwnerPassword(key, passwordHash) {
    const owner = this.getOwnerByKey(key);
    if (!owner) {
      throw new FamilyError(404, '该手机号尚未注册所有者账号');
    }
    owner.passwordHash = passwordHash;
    owner.tokens = [];
    this._persist();
    return owner;
  }

  /** 所有者自助改密码（设计规范 v1.1.38 §5.9 / 弹框 31）。
   *  旧密不匹配 → 403 AUTH_FAILED（绝不用 401，防止触发客户端全局清身份）；
   *  **先校验旧密码、通过后才对 newPassword 执行 hashFn**（旧密错误不浪费 scrypt）；
   *  成功后**保留当前设备会话 currentToken、吊销其余全部**（改密踢其他设备） */
  changeOwnerPassword(currentToken, oldPassword, newPassword, hashFn, verifyFn) {
    const { owner } = this.registry;
    if (!hasAccount(owner)) {
      throw new FamilyError(404, '所有者账号不存在');
    }
    if (!verifyFn(oldPassword, owner.passwordHash)) {
      throw new FamilyError(403, '当前密码不正确', 'AUTH_FAILED');
    }
    owner.passwordHash = hashFn(newPassword);
    if (Array.isArray(owner.tokens)) {
      owner.tokens = owner.tokens.filter(t => t.token === currentToken);
    }
    this._persist();
  }

  /** 改称呼（owner 改自己 / member 改自己，29/30 页「修改称呼」弹框 32）。
   *  路由层已做 sanitizeName 非空校验，这里再兜一道并统一收敛 ≤12 字 */
  updateProfileName(auth, name) {
    const clean = String(name ?? '').trim().slice(0, 12);
    if (!clean) {
      throw new FamilyError(400, '请输入称呼');
    }
    if (auth.role === 'owner') {
      const { owner } = this.registry;
      if (!owner) {
        throw new FamilyError(404, '所有者不存在');
      }
      owner.name = clean;
      this._persist();
      return { role: 'owner', name: clean };
    }
    const member = this.registry.members.find(m => m.id === auth.member.id);
    if (!member) {
      throw new FamilyError(404, '成员不存在');
    }
    member.name = clean;
    this._persist();
    return { role: 'member', name: clean, memberId: member.id };
  }

  /* ------------------------------------------------------------------ */
  /*  设备级设置（family.json 的 deviceSettings，设计规范 v1.1.38）        */
  /* ------------------------------------------------------------------ */

  /** 哭声提醒总闸（05 页）：缺省/损坏数据一律视为开启（安全默认 = 提醒送达） */
  getDeviceSettings() {
    const v = this.registry.deviceSettings?.cryAlertEnabled;
    return { cryAlertEnabled: v !== false };
  }

  updateDeviceSettings(patch) {
    const next = this.getDeviceSettings();
    if (typeof patch?.cryAlertEnabled === 'boolean') {
      next.cryAlertEnabled = patch.cryAlertEnabled;
    }
    this.registry.deviceSettings = next;
    this._persist();
    return next;
  }

  /** 按 token 鉴权 → { role:'owner' } | { role:'member', member }
   *  命中带 phoneKey 的 owner 时同步校验白名单：号码被移出 .env → 所有会话立即 401 */
  auth(token) {
    const { owner } = this.registry;
    if (owner && token) {
      if (hasAccount(owner) && Array.isArray(owner.tokens)) {
        if (owner.tokens.some(t => t.token === token)) {
          if (!isWhitelistedKey(owner.phoneKey)) {
            throw new FamilyError(401, '登录已失效，请重新登录');
          }
          return { role: 'owner' };
        }
      }
      else if (owner.token === token) {
        // 存量 claim 时代记录（无账号字段）：旧 token 过渡可用，注册后自动作废
        return { role: 'owner' };
      }
    }
    const member = this.registry.members.find(m => m.token === token);
    if (member) {
      return { role: 'member', member };
    }
    throw new FamilyError(401, '请先登录或扫码加入家庭共享');
  }

  /** ===== 会话级推送 Token（阶段二 HMS 直连，方案-uts-keepalive独立进程 §3.4）=====
   *  pushTokens 挂在会话记录（owner.tokens[] 项 / member 项）上：登出、改密踢旧
   *  会话、移除成员、解散家庭时随会话一并消失，绝不给已吊销身份继续推送。 */

  /** 绑定本机当前会话的推送 Token（vendor 目前仅 'huawei'） */
  setPushToken(familyToken, vendor, token) {
    const target = this._findSession(familyToken);
    if (!target) {
      throw new FamilyError(404, '会话不存在，请重新登录');
    }
    if (!target.pushTokens) {
      target.pushTokens = {};
    }
    target.pushTokens[vendor] = { token, updatedAt: Date.now() };
    this._persist();
  }

  /** 解绑本机当前会话的推送 Token；原本就没有时返回 false（幂等） */
  clearPushToken(familyToken, vendor) {
    const target = this._findSession(familyToken);
    if (!target?.pushTokens?.[vendor]) return false;
    delete target.pushTokens[vendor];
    this._persist();
    return true;
  }

  /** 按通道枚举全部会话的推送 Token（下发离线推送用）：
   *  [{ familyToken, hmsToken }]——familyToken 供防双响门控与会话剔除用 */
  getPushTokens(vendor) {
    const out = [];
    const { owner, members } = this.registry;
    if (owner && Array.isArray(owner.tokens)) {
      for (const t of owner.tokens) {
        const hms = t.pushTokens?.[vendor]?.token;
        if (hms) out.push({ familyToken: t.token, hmsToken: hms });
      }
    }
    for (const m of members) {
      const hms = m.pushTokens?.[vendor]?.token;
      if (hms) out.push({ familyToken: m.token, hmsToken: hms });
    }
    return out;
  }

  /** 按会话 token 定位记录：owner.tokens[] 项（带账号）→ 存量 claim 的 owner → member */
  _findSession(familyToken) {
    const { owner } = this.registry;
    if (owner) {
      if (hasAccount(owner) && Array.isArray(owner.tokens)) {
        const t = owner.tokens.find(t => t.token === familyToken);
        if (t) return t;
      }
      else if (owner.token === familyToken) {
        return owner;
      }
    }
    return this.registry.members.find(m => m.token === familyToken) ?? null;
  }

  /** 角色感知的成员总览；member 不可见待确认邀请（P-02 只读，管理是 owner 的事） */
  overview(auth) {
    this._pruneInvites();
    const { owner, members, invites } = this.registry;
    const base = {
      role: auth.role,
      ownerName: owner?.name || '',
      members: members.map(({ id, name, joinedAt }) => ({ id, name, joinedAt })),
      quota: { used: members.length, max: MEMBER_CAP },
    };
    if (auth.role === 'owner') {
      return {
        ...base,
        // 脱敏手机号（29 身份卡）：owner 专属，member 响应不含（v1.1.38）
        phoneMasked: owner?.phoneMasked || '',
        invites: invites.map(({ id, name, createdAt, expiresAt }) => ({ id, name, createdAt, expiresAt })),
      };
    }
    return {
      ...base,
      self: { id: auth.member.id, name: auth.member.name, joinedAt: auth.member.joinedAt },
    };
  }

  /** 取当前扫码加入码：有效期内复用同一个码，过期才换新（避免家人正扫着码失效） */
  getOrCreateJoinCode() {
    this._pruneInvites();
    const { joinCode } = this.registry;
    if (joinCode && !isExpired(joinCode)) {
      return joinCode;
    }
    const fresh = { code: genCode(), expiresAt: Date.now() + JOIN_CODE_TTL_MS };
    this.registry.joinCode = fresh;
    this._persist();
    return fresh;
  }

  /** 免确认扫码加入（设计稿 19：家人主动扫码视为主动加入） */
  joinByCode(code, name) {
    this._pruneInvites();
    const { joinCode } = this.registry;
    if (!joinCode || joinCode.code !== code || isExpired(joinCode)) {
      // 状态码不变（历史口径），由业务码区分「码失效」：与 404 的邀请失效同因不同径
      throw new FamilyError(400, '二维码已失效，请让家人重新生成', 'JOIN_CODE_EXPIRED');
    }
    return this._addMember(name);
  }

  /** 所有者发起邀请（需对方确认），返回 pending 记录 */
  createInvite(name) {
    this._pruneInvites();
    const { members, invites } = this.registry;
    if (members.length + invites.length >= MEMBER_CAP) {
      throw new FamilyError(409, '成员已满（最多 6 位家人）');
    }
    const invite = {
      id: genToken().slice(0, 8),
      code: genCode(),
      name,
      createdAt: Date.now(),
      expiresAt: Date.now() + INVITE_TTL_MS,
    };
    this.registry.invites.push(invite);
    this._persist();
    return invite;
  }

  /** 撤销待确认邀请（设计稿 19：「待确认邀请可点击成员行撤销」） */
  revokeInvite(id) {
    const idx = this.registry.invites.findIndex(i => i.id === id);
    if (idx === -1) {
      throw new FamilyError(404, '邀请不存在或已处理');
    }
    this.registry.invites.splice(idx, 1);
    this._persist();
  }

  /** 被邀请方凭邀请码接受（码即鉴权），转正为成员 */
  acceptInvite(code) {
    this._pruneInvites();
    const invite = this.registry.invites.find(i => i.code === code);
    if (!invite) {
      // 状态码不变（历史口径），由业务码区分「码失效」：与 400 的二维码失效同因不同径
      throw new FamilyError(404, '邀请已失效，请联系家人重新邀请', 'JOIN_CODE_EXPIRED');
    }
    this.registry.invites = this.registry.invites.filter(i => i !== invite);
    const member = this._addMember(invite.name);
    return { member, inviteName: invite.name };
  }

  /** 移除成员。owner 可移除任意成员；member 仅可移除自己（退出共享，E-13） */
  removeMember(id, auth) {
    if (auth.role === 'member' && auth.member.id !== id) {
      throw new FamilyError(403, '成员仅可退出自己的共享');
    }
    const member = this.registry.members.find(m => m.id === id);
    if (!member) {
      throw new FamilyError(404, '成员不存在');
    }
    this.registry.members = this.registry.members.filter(m => m !== member);
    this._persist();
    return member;
  }

  /** 解散家庭注册表（解除配对联动，E-14：所有分享关系同步失效）。
   *  保留 owner 账号与会话与设备级设置：所有者解除配对后无需重新注册或重新登录
   *  （方案 §3.3.4；哭声提醒总闸不随解散重置） */
  dissolve() {
    this.registry = {
      owner: this.registry.owner,
      members: [],
      invites: [],
      joinCode: null,
      deviceSettings: this.registry.deviceSettings,
    };
    this._persist();
  }

  _addMember(name) {
    if (this.registry.members.length >= MEMBER_CAP) {
      throw new FamilyError(409, '成员已满（最多 6 位家人）');
    }
    const member = {
      id: genToken().slice(0, 8),
      token: genToken(),
      name,
      joinedAt: Date.now(),
    };
    this.registry.members.push(member);
    this._persist();
    return member;
  }

  _pruneInvites() {
    const before = this.registry.invites.length;
    this.registry.invites = this.registry.invites.filter(i => !isExpired(i));
    if (this.registry.invites.length !== before) {
      this._persist();
    }
  }

  _persist() {
    try {
      mkdirSync(dirname(DATA_FILE), { recursive: true });
      const tmp = `${DATA_FILE}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.registry, null, 2));
      renameSync(tmp, DATA_FILE);
    } catch (err) {
      console.error('[FamilyStore] persist failed:', err.message);
    }
  }

  _load() {
    try {
      const raw = readFileSync(DATA_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') {
        this.registry = {
          owner: data.owner ?? null,
          members: Array.isArray(data.members) ? data.members : [],
          invites: Array.isArray(data.invites) ? data.invites : [],
          joinCode: data.joinCode ?? null,
          deviceSettings: data.deviceSettings ?? { cryAlertEnabled: true },
        };
      }
    } catch {
      // 首次运行或文件损坏：从空注册表开始
    }
  }
}

export const familyStore = new FamilyStore();
