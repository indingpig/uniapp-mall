/* ================================================================== */
/*  所有者账号契约测试（方案-登录注册与手机白名单.md §6.1 第 3 条）          */
/*                                                                     */
/*  覆盖：非白名单/错误口令拒注、首次注册、测试模式覆盖重注册、生产模式      */
/*        一次性锁 409、多端共存 + 超 5 台淘汰、logout 仅吊销当前设备、     */
/*        CLI 重置密码清空全会话、/claim 下线 404、家庭共享接口完好、       */
/*        dissolve 保留 owner。                                           */
/*  运行：cd server && pnpm test（node --test）                           */
/* ================================================================== */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_SECRET,
  OWNER_PASSWORD,
  OWNER_PHONE,
  OWNER_PHONE_2,
  OWNER_SETUP_CODE,
  ROOT,
  authed,
  jsonPost,
  makeDataDir,
  randomPort,
  registerOwner,
  removeDataDir,
  requestJson,
  startServer,
} from './helpers.mjs';

const WHITELIST = `${OWNER_PHONE},${OWNER_PHONE_2}`;

/* ------------------------------------------------------------------ */
/*  测试模式（OWNER_SETUP_CODE_ONETIME=false）：覆盖重注册               */
/* ------------------------------------------------------------------ */

describe('auth 契约 · 测试模式（ONETIME=false）', () => {
  let server;
  let dataDir;
  let ownerToken;
  let memberToken;

  before(async () => {
    dataDir = makeDataDir('babycry-auth-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: WHITELIST,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
      },
    });
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  it('非白名单手机号拒注 → 403 PHONE_NOT_ALLOWED', async () => {
    const r = await jsonPost(server.base, '/api/auth/register', {
      name: '路人', phone: '13700137000', password: OWNER_PASSWORD, setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'PHONE_NOT_ALLOWED');
    assert.ok(r.body.message);
  });

  it('错误后台口令拒注 → 400 SETUP_CODE_INVALID', async () => {
    const r = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: OWNER_PHONE, password: OWNER_PASSWORD, setupCode: 'wrong-code',
    });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'SETUP_CODE_INVALID');
  });

  it('入参格式不合法 → 400 BAD_REQUEST（不触发 scrypt 之前先拦）', async () => {
    const badPhone = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: '12345', password: OWNER_PASSWORD, setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(badPhone.status, 400);
    const badPassword = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: OWNER_PHONE, password: 'short', setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(badPassword.status, 400);
    assert.equal(badPhone.body.code, 'BAD_REQUEST');
    assert.equal(badPassword.body.code, 'BAD_REQUEST');
  });

  it('未注册的白名单号码登录 → 403 AUTH_FAILED（绝不用 401）', async () => {
    const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: OWNER_PASSWORD });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'AUTH_FAILED');
    assert.notEqual(r.status, 401);
  });

  it('首次注册成功 → 200 code:0，返回 token/name/role/hasDevice', async () => {
    const r = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: OWNER_PHONE, password: OWNER_PASSWORD, setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
    assert.equal(r.body.data.role, 'owner');
    assert.equal(r.body.data.name, '测试员');
    assert.match(r.body.data.token, /^[0-9a-f]{32}$/);
    assert.equal(typeof r.body.data.hasDevice, 'boolean');
    ownerToken = r.body.data.token;
  });

  it('注册签发的 token 立即可用（受保护接口 200）', async () => {
    const r = await requestJson(server.base, '/api/baby/status', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
  });

  it('家庭共享完好：owner 出码 → 家人免确认加入（member 只读）', async () => {
    const jc = await jsonPost(server.base, '/api/family/join-code', {}, authed(ownerToken));
    assert.equal(jc.status, 200);
    assert.equal(jc.body.code, 0);
    assert.match(jc.body.data.code, /^[A-HJ-NP-Z2-9]{6}$/);

    const member = await jsonPost(server.base, '/api/family/join', { code: jc.body.data.code, name: '奶奶' });
    assert.equal(member.status, 200);
    memberToken = member.body.data.token;

    const memberWrite = await jsonPost(server.base, '/api/family/join-code', {}, authed(memberToken));
    assert.equal(memberWrite.status, 403);
    assert.equal(memberWrite.body.code, 'FORBIDDEN');
  });

  it('邀请完好：owner 发起 → 撤销 → 受邀方凭码加入', async () => {
    const invite = await jsonPost(server.base, '/api/family/invites', { name: '爷爷' }, authed(ownerToken));
    assert.equal(invite.status, 200);
    const accepted = await jsonPost(server.base, `/api/family/invites/${invite.body.data.code}/accept`, {});
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.data.member.name, '爷爷');

    const second = await jsonPost(server.base, '/api/family/invites', { name: '外婆' }, authed(ownerToken));
    assert.equal(second.status, 200);
    const revoked = await requestJson(server.base, `/api/family/invites/${second.body.data.id}`, {
      method: 'DELETE',
      ...authed(ownerToken),
    });
    assert.equal(revoked.status, 200);
    const expired = await jsonPost(server.base, `/api/family/invites/${second.body.data.code}/accept`, {});
    assert.equal(expired.status, 404);
    assert.equal(expired.body.code, 'JOIN_CODE_EXPIRED');
  });

  it('claim 已下线 → 404 NOT_FOUND（JSON）', async () => {
    const r = await jsonPost(server.base, '/api/family/claim', { token: 'legacy-token', name: '旧用户' });
    assert.equal(r.status, 404);
    assert.equal(r.body.code, 'NOT_FOUND');
    assert.match(r.contentType, /application\/json/);
  });

  it('测试模式覆盖重注册（同号）→ 200 新 token，旧会话作废，成员保留', async () => {
    const r = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员二号', phone: OWNER_PHONE, password: 'NewPass0rd456', setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.name, '测试员二号');
    const newToken = r.body.data.token;
    assert.notEqual(newToken, ownerToken);

    // 旧 owner token 立即作废
    const oldSelf = await requestJson(server.base, '/api/family/overview', authed(ownerToken));
    assert.equal(oldSelf.status, 401);
    // 测试期覆盖不清空成员
    const memberSelf = await requestJson(server.base, '/api/family/overview', authed(memberToken));
    assert.equal(memberSelf.status, 200);
    assert.equal(memberSelf.body.data.role, 'member');

    ownerToken = newToken;
  });

  it('多端登录共存：两次登录拿到两个独立有效 token', async () => {
    const first = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'NewPass0rd456' });
    const second = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'NewPass0rd456' });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.notEqual(first.body.data.token, second.body.data.token);
    for (const t of [first.body.data.token, second.body.data.token]) {
      const r = await requestJson(server.base, '/api/baby/status', authed(t));
      assert.equal(r.status, 200);
    }
    ownerToken = second.body.data.token; // 后续用例持有一个始终有效的会话
  });

  it('超过 5 台淘汰最早会话：超限后最早的登录会话 401，最新仍 200', async () => {
    // 进入本用例时已有 3 个会话（重注册 1 + 上个用例 2 次登录）。
    // 本用例共登录 6 次：前 3 次后共 6 条 → 淘汰最早的重注册会话；再 3 次后共 9 条
    // 累计淘汰 4 条 → 本用例第 1 次登录（tokens[0]）恰好被淘汰
    const tokens = [];
    for (let i = 0; i < 6; i++) {
      const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'NewPass0rd456' });
      assert.equal(r.status, 200);
      tokens.push(r.body.data.token);
      if (i === 2) {
        const stillAlive = await requestJson(server.base, '/api/baby/status', authed(tokens[0]));
        assert.equal(stillAlive.status, 200, '第 4 条会话在仅淘汰 1 条后仍应有效');
      }
    }
    const oldest = await requestJson(server.base, '/api/baby/status', authed(tokens[0]));
    const newest = await requestJson(server.base, '/api/baby/status', authed(tokens[5]));
    assert.equal(oldest.status, 401, '超限后最早会话应被淘汰');
    assert.equal(newest.status, 200);
    ownerToken = tokens[5];
  });

  it('logout 仅吊销当前设备 token，其余会话不受影响', async () => {
    const a = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'NewPass0rd456' });
    const b = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'NewPass0rd456' });
    const logout = await jsonPost(server.base, '/api/auth/logout', {}, authed(a.body.data.token));
    assert.equal(logout.status, 200);
    assert.equal(logout.body.code, 0);

    const aAfter = await requestJson(server.base, '/api/baby/status', authed(a.body.data.token));
    const bAfter = await requestJson(server.base, '/api/baby/status', authed(b.body.data.token));
    assert.equal(aAfter.status, 401, '被吊销的当前设备应 401');
    assert.equal(bAfter.status, 200, '其他设备不应被登出');
    ownerToken = b.body.data.token;
  });

  it('dissolve 保留 owner 账号：成员清空，owner 会话仍有效且可继续出码', async () => {
    const dissolve = await requestJson(server.base, '/api/family', { method: 'DELETE', ...authed(ownerToken) });
    assert.equal(dissolve.status, 200);

    const overview = await requestJson(server.base, '/api/family/overview', authed(ownerToken));
    assert.equal(overview.status, 200);
    assert.equal(overview.body.data.role, 'owner');
    assert.deepEqual(overview.body.data.members, []);
    assert.equal(overview.body.data.quota.used, 0);

    const memberAfter = await requestJson(server.base, '/api/family/overview', authed(memberToken));
    assert.equal(memberAfter.status, 401, '解散后成员身份应失效');

    const jc = await jsonPost(server.base, '/api/family/join-code', {}, authed(ownerToken));
    assert.equal(jc.status, 200, 'owner 无需重新注册即可继续出码');

    const login = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'NewPass0rd456' });
    assert.equal(login.status, 200, 'owner 无需重新注册即可重新登录');
  });

  it('测试模式异号覆盖重注册 → 200，账号切换到新号码', async () => {
    const r = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员三号', phone: OWNER_PHONE_2, password: OWNER_PASSWORD, setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(r.status, 200);
    const login = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE_2, password: OWNER_PASSWORD });
    assert.equal(login.status, 200);
    // 旧号码已不再持有账号
    const oldPhoneLogin = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: OWNER_PASSWORD });
    assert.equal(oldPhoneLogin.status, 403);
    assert.equal(oldPhoneLogin.body.code, 'AUTH_FAILED');
  });

  it('密码错误登录 → 403 AUTH_FAILED（HTTP 403，不是 401）', async () => {
    const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE_2, password: 'WrongPass0rd' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'AUTH_FAILED');
  });

  it('登录传 6 位短密码 → 403 AUTH_FAILED（不再 400，不暴露密码规则）', async () => {
    const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE_2, password: 'short6' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'AUTH_FAILED');
    assert.notEqual(r.body.message, '密码需 8–20 位，含字母和数字');
  });

  it('登录空密码 → 400 BAD_REQUEST（唯一保留格式拦截的形态）', async () => {
    const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE_2, password: '' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'BAD_REQUEST');
  });
});

/* ------------------------------------------------------------------ */
/*  生产模式（OWNER_SETUP_CODE_ONETIME=true，默认）：一次性锁            */
/* ------------------------------------------------------------------ */

describe('auth 契约 · 生产模式（ONETIME=true）', () => {
  let server;
  let dataDir;

  before(async () => {
    dataDir = makeDataDir('babycry-auth-onetime-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: WHITELIST,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'true',
      },
    });
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  it('注册成功后，同号再注 → 409 PHONE_REGISTERED（口令正确也一样）', async () => {
    const first = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: OWNER_PHONE, password: OWNER_PASSWORD, setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(first.status, 200);

    const again = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: OWNER_PHONE, password: 'Another1pass', setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'PHONE_REGISTERED');
  });

  it('异号再注 → 409 CONFLICT', async () => {
    const r = await jsonPost(server.base, '/api/auth/register', {
      name: '别人', phone: OWNER_PHONE_2, password: OWNER_PASSWORD, setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'CONFLICT');
  });

  it('一次性锁不影响已有 owner 登录 → 200', async () => {
    const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: OWNER_PASSWORD });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.role, 'owner');
  });
});

/* ------------------------------------------------------------------ */
/*  服务未配置：注册/登录整体关闭                                       */
/* ------------------------------------------------------------------ */

describe('auth 契约 · 服务未配置', () => {
  let server;
  let dataDir;

  before(async () => {
    dataDir = makeDataDir('babycry-auth-unset-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: { AUTH_SECRET: '', OWNER_SETUP_CODE: '' },
    });
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  it('AUTH_SECRET / OWNER_SETUP_CODE 未配置：注册 → 503 AUTH_UNAVAILABLE', async () => {
    const r = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: OWNER_PHONE, password: OWNER_PASSWORD, setupCode: 'any',
    });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'AUTH_UNAVAILABLE');
  });

  it('AUTH_SECRET 未配置：登录 → 503 AUTH_UNAVAILABLE', async () => {
    const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: OWNER_PASSWORD });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'AUTH_UNAVAILABLE');
  });
});

/* ------------------------------------------------------------------ */
/*  CLI 重置密码：清空全会话 + 新密码可登录                             */
/* ------------------------------------------------------------------ */

describe('CLI reset-password', () => {
  it('重置后旧会话全部失效，新密码可登录', async () => {
    const dataDir = makeDataDir('babycry-cli-');
    const port = randomPort();
    const env = {
      OWNER_PHONE_WHITELIST: WHITELIST,
      OWNER_SETUP_CODE,
      AUTH_SECRET,
      OWNER_SETUP_CODE_ONETIME: 'false',
      FAMILY_DATA_FILE: join(dataDir, 'family.json'),
    };
    const server = await startServer({ port, dataDir, env });
    const { token: oldToken } = await registerOwner(server.base);
    server.close();
    await new Promise(r => setTimeout(r, 300)); // 等子进程退出释放文件

    // 跑 CLI：生成一次性密码打印到 stdout（绝对路径 + 显式 env，不依赖测试进程 cwd）
    const cli = spawn(process.execPath, [join(ROOT, 'src/cli/reset-password.js'), OWNER_PHONE], {
      env: { ...process.env, ...env, PORT: String(randomPort()) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    cli.stdout.on('data', d => {
      stdout += d;
    });
    cli.stderr.on('data', d => {
      stderr += d;
    });
    const cliCode = await new Promise((resolve) => {
      cli.on('close', resolve);
    });
    assert.equal(cliCode, 0, `CLI 应成功退出，stderr: ${stderr}`);
    const match = /新密码：([A-Za-z0-9]{12})/.exec(stdout);
    assert.ok(match, `stdout 应包含 12 位一次性密码，实际: ${stdout.replace(/[A-Za-z0-9]{12}/g, '<redacted>')}`);
    const newPassword = match[1];

    // 同一数据文件重启 server：旧 token 全部失效，新密码可登录
    const revived = await startServer({ port, dataDir, env });
    try {
      const oldSelf = await requestJson(revived.base, '/api/baby/status', authed(oldToken));
      assert.equal(oldSelf.status, 401, '重置密码后旧会话应全部吊销');
      const login = await jsonPost(revived.base, '/api/auth/login', { phone: OWNER_PHONE, password: newPassword });
      assert.equal(login.status, 200);
      assert.equal(login.body.data.role, 'owner');
    } finally {
      revived.close();
      removeDataDir(dataDir);
    }
  });

  it('未注册号码重置 → 非零退出且不打印密码', async () => {
    const dataDir = makeDataDir('babycry-cli-miss-');
    const cli = spawn(process.execPath, [join(ROOT, 'src/cli/reset-password.js'), OWNER_PHONE_2], {
      env: {
        ...process.env,
        OWNER_PHONE_WHITELIST: WHITELIST,
        AUTH_SECRET,
        FAMILY_DATA_FILE: join(dataDir, 'family.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    cli.stdout.on('data', d => {
      stdout += d;
    });
    const code = await new Promise((resolve) => {
      cli.on('close', resolve);
    });
    assert.notEqual(code, 0);
    assert.doesNotMatch(stdout, /^[A-Za-z0-9]{12}$/m);
    removeDataDir(dataDir);
  });
});
