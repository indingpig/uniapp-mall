/* ================================================================== */
/*  HMS Push 直连（阶段二，方案-uts-keepalive独立进程 §3.4）             */
/*                                                                     */
/*  覆盖：familyStore 会话级 pushTokens（owner 多会话/member 绑定、变化  */
/*        覆盖、解绑幂等、随登出/移除成员消失）、selectOfflineTargets    */
/*        防双响门控（活跃在线剔除）、契约路由 POST/DELETE              */
/*        /api/baby/push-token（成功/坏 vendor/坏 token/401 匿名）。     */
/*                                                                     */
/*  测试隔离红线：单元块先设 FAMILY_DATA_FILE 再动态 import（单例路径在  */
/*  模块加载时定格）；契约块经子进程 env 隔离。绝不动真实 data 文件。    */
/*  运行：cd server && pnpm test（node --test）                          */
/* ================================================================== */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTH_SECRET,
  DEVICE_TOKEN,
  OWNER_PHONE,
  OWNER_PASSWORD,
  OWNER_SETUP_CODE,
  authed,
  jsonPost,
  makeDataDir,
  randomPort,
  registerOwner,
  removeDataDir,
  requestJson,
  startServer,
} from './helpers.mjs';

/* ---------------------- 单元：familyStore + 门控 ---------------------- */

describe('HMS push: familyStore 会话级 pushTokens', () => {
  let dataDir;
  let familyStore;

  /** loginOwner 每次产生新会话、registry 跨用例共享（单例）——每个用例前
   *  清空全部 pushTokens，保证断言只关心本用例的绑定（白盒仅限测试） */
  function clearAllPushTokens() {
    const { owner, members } = familyStore.registry;
    if (owner) {
      if (Array.isArray(owner.tokens)) owner.tokens.forEach(t => { delete t.pushTokens; });
      else delete owner.pushTokens;
    }
    members.forEach(m => { delete m.pushTokens; });
  }

  before(async () => {
    dataDir = join(tmpdir(), `hms-push-unit-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    process.env.FAMILY_DATA_FILE = join(dataDir, 'family.json');
    process.env.ACCOUNTS_FILE = join(dataDir, 'accounts.json');
    process.env.AUTH_SECRET = AUTH_SECRET;
    // 动态 import：单例的数据文件路径必须在加载前定格
    const m = await import('../src/services/familyStore.js');
    familyStore = m.familyStore;
    familyStore.registerOwner({
      name: '测试员',
      phoneKey: OWNER_PHONE,
      phoneMasked: '138****0000',
      passwordHash: 'test-hash-not-real',
    });
  });

  beforeEach(() => {
    clearAllPushTokens();
  });

  after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    delete process.env.FAMILY_DATA_FILE;
    delete process.env.ACCOUNTS_FILE;
  });

  it('owner 会话可绑定并读出 HMS token', () => {
    const t1 = familyStore.loginOwner(OWNER_PHONE, '138****0000');
    familyStore.setPushToken(t1, 'huawei', 'AAA111bbb222CCC333-ddd_eee:fff');
    const list = familyStore.getPushTokens('huawei');
    assert.equal(list.length, 1);
    assert.equal(list[0].familyToken, t1);
    assert.equal(list[0].hmsToken, 'AAA111bbb222CCC333-ddd_eee:fff');
  });

  it('同会话重复绑定覆盖旧值（华为 token 周期性轮换）', () => {
    const t1 = familyStore.loginOwner(OWNER_PHONE, '138****0000');
    familyStore.setPushToken(t1, 'huawei', 'OLD-TOKEN-VALUE-0123456789');
    familyStore.setPushToken(t1, 'huawei', 'NEW-TOKEN-VALUE-9876543210');
    const list = familyStore.getPushTokens('huawei');
    assert.equal(list.length, 1);
    assert.equal(list[0].hmsToken, 'NEW-TOKEN-VALUE-9876543210');
  });

  it('多会话/多成员互不干扰；解绑幂等；随登出/移除成员消失', () => {
    const t1 = familyStore.loginOwner(OWNER_PHONE, '138****0000');
    const t2 = familyStore.loginOwner(OWNER_PHONE, '138****0000');
    familyStore.setPushToken(t1, 'huawei', 'TOKEN-A-AAAAAAAAAAAAAAAA');
    familyStore.setPushToken(t2, 'huawei', 'TOKEN-B-BBBBBBBBBBBBBBBB');
    const member = familyStore._addMember('家人B');
    familyStore.setPushToken(member.token, 'huawei', 'TOKEN-C-CCCCCCCCCCCCCCCC');
    let list = familyStore.getPushTokens('huawei');
    assert.equal(list.length, 3);

    assert.equal(familyStore.clearPushToken(t2, 'huawei'), true);
    assert.equal(familyStore.clearPushToken(t2, 'huawei'), false); // 幂等
    list = familyStore.getPushTokens('huawei');
    assert.equal(list.length, 2);
    assert.ok(list.every(x => x.hmsToken !== 'TOKEN-B-BBBBBBBBBBBBBBBB'));

    // 登出吊销会话 → pushTokens 随会话一并消失（生命周期核心断言）
    familyStore.logoutOwner(t1);
    list = familyStore.getPushTokens('huawei');
    assert.equal(list.length, 1);
    assert.equal(list[0].familyToken, member.token);

    // 移除成员 → 同样消失
    familyStore.removeMember(member.id, { role: 'owner' });
    assert.equal(familyStore.getPushTokens('huawei').length, 0);
  });

  it('不存在的会话绑定报 404', () => {
    assert.throws(() => familyStore.setPushToken('no-such-session-token', 'huawei', 'X'.repeat(32)), /会话不存在/);
  });
});

describe('HMS push: selectOfflineTargets 防双响门控', async () => {
  const { ACTIVE_WINDOW_MS, selectOfflineTargets } = await import('../src/services/huaweiPush.js');

  it('活跃在线的会话被剔除，离线的保留', () => {
    const targets = [
      { familyToken: 'tok-online', hmsToken: 'h1' },
      { familyToken: 'tok-offline', hmsToken: 'h2' },
    ];
    const picked = selectOfflineTargets(targets, ['tok-online']);
    assert.deepEqual(picked, [{ familyToken: 'tok-offline', hmsToken: 'h2' }]);
  });

  it('全员在线 → 空目标（零双响）；全员离线 → 全保留', () => {
    const targets = [
      { familyToken: 'a', hmsToken: 'h-a' },
      { familyToken: 'b', hmsToken: 'h-b' },
    ];
    assert.deepEqual(selectOfflineTargets(targets, ['a', 'b']), []);
    assert.equal(selectOfflineTargets(targets, []).length, 2);
  });

  it('ACTIVE_WINDOW_MS = 35s（压缩半开假在线窗口的设计值）', () => {
    assert.equal(ACTIVE_WINDOW_MS, 35_000);
  });
});

/* ------------------ 契约：POST/DELETE /api/baby/push-token ------------------ */

describe('HMS push: /api/baby/push-token 契约', () => {
  let server;
  let base;
  let dataDir;
  let ownerToken;

  before(async () => {
    dataDir = makeDataDir('hms-push-contract-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        AUTH_SECRET,
        DEVICE_TOKEN,
        ONETIME: 'false',
        OWNER_SETUP_CODE,
        // HMS 通道保持未配置（enabled=false）：契约只测路由与存储，不打华为 API
      },
    });
    base = server.base;
    const reg = await registerOwner(base);
    ownerToken = reg.token;
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  it('匿名上报 401', async () => {
    const res = await jsonPost(base, '/api/baby/push-token', { vendor: 'huawei', token: 'X'.repeat(40) });
    assert.equal(res.status, 401);
  });

  it('owner 绑定成功；坏 vendor / 坏 token 400（业务码 BAD_VENDOR / BAD_TOKEN）', async () => {
    const ok = await jsonPost(base, '/api/baby/push-token', { vendor: 'huawei', token: 'GOOD-TOKEN-0123456789abcdef' }, authed(ownerToken));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.bound, true);

    const badVendor = await jsonPost(base, '/api/baby/push-token', { vendor: 'xiaomi', token: 'X'.repeat(40) }, authed(ownerToken));
    assert.equal(badVendor.status, 400);
    assert.equal(badVendor.body.code, 'BAD_VENDOR');

    const badToken = await jsonPost(base, '/api/baby/push-token', { vendor: 'huawei', token: '不合法串 with space <script>' }, authed(ownerToken));
    assert.equal(badToken.status, 400);
    assert.equal(badToken.body.code, 'BAD_TOKEN');
  });

  it('DELETE 解绑：首次 true（上一用例绑过），再次 false（幂等）', async () => {
    const del1 = await requestJson(base, '/api/baby/push-token', { method: 'DELETE', ...authed(ownerToken) });
    assert.equal(del1.status, 200);
    assert.equal(del1.body.data.removed, true);

    const del2 = await requestJson(base, '/api/baby/push-token', { method: 'DELETE', ...authed(ownerToken) });
    assert.equal(del2.status, 200);
    assert.equal(del2.body.data.removed, false);
  });
});
