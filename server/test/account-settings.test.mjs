/* ================================================================== */
/*  账号设置契约测试（设计规范 v1.1.38：改密码 / 改称呼 / 设备级哭声总闸）  */
/*                                                                     */
/*  覆盖：phoneMasked 脱敏与回落、change-password（403 AUTH_FAILED 红线、  */
/*        保留当前会话踢其他设备）、profile 改称呼（owner/member 双形态、  */
/*        空值 400、超 12 字截断）、baby/settings 默认值/owner 可写/       */
/*        member 403/重启持久化。                                        */
/*  运行：cd server && pnpm test（node --test）                           */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  AUTH_SECRET,
  OWNER_PASSWORD,
  OWNER_PHONE,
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

describe('账号设置契约 · v1.1.38（改密 / 改称呼 / 设备级设置）', () => {
  let server;
  let dataDir;
  let port;
  /** 设备 A（改密发起端，改密后仍有效） */
  let ownerToken;
  /** 设备 B（改密后被踢） */
  let ownerToken2;
  let memberToken;
  let registerData;
  let login2Data;

  before(async () => {
    dataDir = makeDataDir('babycry-account-');
    port = randomPort();
    server = await startServer({
      port,
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    registerData = await registerOwner(server.base, { name: '爸爸' });
    ownerToken = registerData.token;
    // 第二台"设备"登录（用于改密后被踢验证）
    const login2 = await jsonPost(server.base, '/api/auth/login', {
      phone: OWNER_PHONE, password: OWNER_PASSWORD,
    });
    login2Data = login2.body.data;
    ownerToken2 = login2Data.token;
    // 成员经扫码加入码进入
    const jc = await jsonPost(server.base, '/api/family/join-code', {}, authed(ownerToken));
    const join = await jsonPost(server.base, '/api/family/join', {
      code: jc.body.data.code, name: '奶奶',
    });
    memberToken = join.body.data.token;
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  /* ---------------- phoneMasked 脱敏（29 身份卡） ---------------- */

  it('register 返回 owner 脱敏手机号（前 3 后 4）', () => {
    assert.equal(registerData.phoneMasked, '138****8000');
  });

  it('login 返回脱敏手机号', () => {
    assert.equal(login2Data.phoneMasked, '138****8000');
  });

  it('owner overview 含脱敏手机号', async () => {
    const r = await requestJson(server.base, '/api/family/overview', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.phoneMasked, '138****8000');
  });

  it('member overview 不含 phoneMasked', async () => {
    const r = await requestJson(server.base, '/api/family/overview', authed(memberToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.phoneMasked, undefined);
  });

  /* ---------------- change-password（弹框 31） ---------------- */

  it('成员 token 调改密 → 403 FORBIDDEN', async () => {
    const r = await jsonPost(server.base, '/api/auth/change-password', {
      oldPassword: OWNER_PASSWORD, newPassword: 'NewPass456',
    }, authed(memberToken));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'FORBIDDEN');
  });

  it('旧密码错误 → 403 AUTH_FAILED（绝不用 401）', async () => {
    const r = await jsonPost(server.base, '/api/auth/change-password', {
      oldPassword: 'WrongOld999', newPassword: 'NewPass456',
    }, authed(ownerToken));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'AUTH_FAILED');
  });

  it('新密码不满足 8–20 位字母+数字 → 400', async () => {
    for (const bad of ['short1a', '123456789012345678901a', 'onlyletters', '12345678']) {
      const r = await jsonPost(server.base, '/api/auth/change-password', {
        oldPassword: OWNER_PASSWORD, newPassword: bad,
      }, authed(ownerToken));
      assert.equal(r.status, 400, `expect 400 for ${bad}`);
    }
  });

  it('新旧密码相同 → 400', async () => {
    const r = await jsonPost(server.base, '/api/auth/change-password', {
      oldPassword: OWNER_PASSWORD, newPassword: OWNER_PASSWORD,
    }, authed(ownerToken));
    assert.equal(r.status, 400);
  });

  it('改密成功：当前设备 token 仍可用，其他设备 token 被踢 401', async () => {
    const r = await jsonPost(server.base, '/api/auth/change-password', {
      oldPassword: OWNER_PASSWORD, newPassword: 'NewPass456',
    }, authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
    // 当前设备（发起改密的这台）保留
    const self = await requestJson(server.base, '/api/family/overview', authed(ownerToken));
    assert.equal(self.status, 200);
    // 其他设备吊销
    const other = await requestJson(server.base, '/api/family/overview', authed(ownerToken2));
    assert.equal(other.status, 401);
  });

  it('改密后旧密码登录失败 403、新密码登录成功', async () => {
    const oldLogin = await jsonPost(server.base, '/api/auth/login', {
      phone: OWNER_PHONE, password: OWNER_PASSWORD,
    });
    assert.equal(oldLogin.status, 403);
    assert.equal(oldLogin.body.code, 'AUTH_FAILED');
    const newLogin = await jsonPost(server.base, '/api/auth/login', {
      phone: OWNER_PHONE, password: 'NewPass456',
    });
    assert.equal(newLogin.status, 200);
    assert.ok(newLogin.body.data.token);
  });

  /* ---------------- profile 改称呼（弹框 32） ---------------- */

  it('owner 改称呼 → overview.ownerName 更新', async () => {
    const r = await jsonPost(server.base, '/api/family/profile', { name: '老爸' }, authed(ownerToken));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { role: 'owner', name: '老爸' });
    const ov = await requestJson(server.base, '/api/family/overview', authed(ownerToken));
    assert.equal(ov.body.data.ownerName, '老爸');
  });

  it('member 改称呼 → overview.members 与 self.name 更新', async () => {
    const r = await jsonPost(server.base, '/api/family/profile', { name: '奶奶 ' }, authed(memberToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.role, 'member');
    assert.equal(r.body.data.name, '奶奶');
    const ov = await requestJson(server.base, '/api/family/overview', authed(memberToken));
    assert.equal(ov.body.data.self.name, '奶奶');
    assert.ok(ov.body.data.members.some(m => m.name === '奶奶'));
  });

  it('空串 / 纯空白 → 400', async () => {
    for (const bad of ['', '   ']) {
      const r = await jsonPost(server.base, '/api/family/profile', { name: bad }, authed(ownerToken));
      assert.equal(r.status, 400);
    }
  });

  it('超 12 字被 sanitizeName 截断（不报错）', async () => {
    const r = await jsonPost(server.base, '/api/family/profile', { name: '一二三四五六七八九十百千万' }, authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.name.length, 12);
    assert.equal(r.body.data.name, '一二三四五六七八九十百千');
  });

  /* ---------------- 设备级设置（05 哭声提醒总闸） ---------------- */

  it('默认 cryAlertEnabled === true（owner 可读）', async () => {
    const r = await requestJson(server.base, '/api/baby/settings', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { cryAlertEnabled: true });
  });

  it('member 可读设置', async () => {
    const r = await requestJson(server.base, '/api/baby/settings', authed(memberToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.cryAlertEnabled, true);
  });

  it('member 写设置 → 403 FORBIDDEN', async () => {
    const r = await jsonPost(server.base, '/api/baby/settings', { cryAlertEnabled: false }, authed(memberToken));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'FORBIDDEN');
    // 值未被改动
    const get = await requestJson(server.base, '/api/baby/settings', authed(ownerToken));
    assert.equal(get.body.data.cryAlertEnabled, true);
  });

  it('非布尔值 → 400', async () => {
    for (const bad of ['false', 1, null]) {
      const r = await jsonPost(server.base, '/api/baby/settings', { cryAlertEnabled: bad }, authed(ownerToken));
      assert.equal(r.status, 400, `expect 400 for ${JSON.stringify(bad)}`);
    }
  });

  it('owner 关闭 → 返回并持久化 false', async () => {
    const r = await jsonPost(server.base, '/api/baby/settings', { cryAlertEnabled: false }, authed(ownerToken));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { cryAlertEnabled: false });
    const get = await requestJson(server.base, '/api/baby/settings', authed(ownerToken));
    assert.equal(get.body.data.cryAlertEnabled, false);
  });

  it('重启 server 后设置持久化（family.json 落盘）', async () => {
    server.close();
    await new Promise(r => setTimeout(r, 300));
    server = await startServer({
      port,
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    const get = await requestJson(server.base, '/api/baby/settings', authed(ownerToken));
    assert.equal(get.status, 200);
    assert.equal(get.body.data.cryAlertEnabled, false);
    // 改密后的新密码登录仍有效（owner 持久化未破坏）
    const login = await jsonPost(server.base, '/api/auth/login', {
      phone: OWNER_PHONE, password: 'NewPass456',
    });
    assert.equal(login.status, 200);
  });

  it('WS init 帧携带 cryAlertEnabled；POST settings 触发 deviceSettings 广播', async () => {
    const { default: WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ftoken=${ownerToken}`);
    const frames = [];
    const opened = new Promise(resolve => ws.once('open', resolve));
    // POST 等 open 之后再发且必须 await：node:test 对「测试结束后仍未决的异步」
    // 会报 unhandledRejection 连带判失败（fire-and-forget 的 fetch 踩过一轮）
    const posted = (async () => {
      await opened;
      // 上一用例落盘 false，这里翻回 true 应触发广播
      await jsonPost(server.base, '/api/baby/settings', { cryAlertEnabled: true }, authed(ownerToken));
    })();
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ws frames timeout')), 5000);
        ws.on('message', (raw) => {
          frames.push(JSON.parse(raw.toString()));
          // 等 deviceSettings 广播帧即完成（init 必先于它到达，同连接有序）
          if (frames.some(f => f.type === 'deviceSettings')) {
            clearTimeout(timer);
            resolve(undefined);
          }
        });
        ws.on('error', reject);
      });
      await posted;
    }
    finally {
      ws.close();
    }
    const init = frames.find(f => f.type === 'init');
    assert.ok(init, 'should receive init frame');
    assert.equal(init.cryAlertEnabled, false);
    const ds = frames.find(f => f.type === 'deviceSettings');
    assert.ok(ds, 'should receive deviceSettings broadcast');
    assert.equal(ds.cryAlertEnabled, true);
  });
});

/* ================================================================== */
/*  改密踢 WS 连接（v1.1.38 审查修复补充）：只吊销 token 管不住已建立的    */
/*  WS 连接，服务端必须主动断开，否则被踢设备仍能收广播、向设备下发 cmd。  */
/*  独立 server 实例：改密会再翻一次密码，不污染上方主流程的密码状态。     */
/* ================================================================== */

describe('改密踢 WS 连接 · v1.1.38 审查修复', () => {
  let server;
  let dataDir;
  let port;
  /** 设备 A（发起改密，WS 连接保留） */
  let tokenA;
  /** 设备 B（改密后 owner WS 被服务端踢断） */
  let tokenB;
  /** 成员连接：改密不吊销成员 token，用于守护「只踢 owner」的边界 */
  let memberToken;

  before(async () => {
    dataDir = makeDataDir('babycry-ws-kick-');
    port = randomPort();
    server = await startServer({
      port,
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    tokenA = (await registerOwner(server.base, { name: '爸爸' })).token;
    const login = await jsonPost(server.base, '/api/auth/login', {
      phone: OWNER_PHONE, password: OWNER_PASSWORD,
    });
    tokenB = login.body.data.token;
    const jc = await jsonPost(server.base, '/api/family/join-code', {}, authed(tokenA));
    const join = await jsonPost(server.base, '/api/family/join', {
      code: jc.body.data.code, name: '奶奶',
    });
    memberToken = join.body.data.token;
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  /** 开一条 app WS 并返回 open/close 兑现器 */
  function openWs(token) {
    return import('ws').then(({ default: WebSocket }) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ftoken=${token}`);
      const opened = new Promise(resolve => ws.once('open', resolve));
      const closed = new Promise(resolve =>
        ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
      return { ws, opened, closed };
    });
  }

  it('设备 A 改密后：设备 B 的 owner WS 被 4001 主动断开，A 与成员连接保持存活', async () => {
    const connA = await openWs(tokenA);
    const connB = await openWs(tokenB);
    const connM = await openWs(memberToken);
    await Promise.all([connA.opened, connB.opened, connM.opened]);

    const r = await jsonPost(server.base, '/api/auth/change-password', {
      oldPassword: OWNER_PASSWORD, newPassword: 'WsKick321a',
    }, authed(tokenA));
    assert.equal(r.status, 200);

    // 设备 B：被服务端主动关闭（4001 / Session revoked），而非等心跳清扫
    const closedB = await Promise.race([
      connB.closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('device B ws not closed in 3s')), 3000)),
    ]);
    assert.equal(closedB.code, 4001);
    assert.equal(closedB.reason, 'Session revoked');

    // 设备 A 与成员连接：仍存活，应用层 ping → pong 往返即证
    for (const conn of [connA, connM]) {
      assert.equal(conn.ws.readyState, conn.ws.OPEN, 'connection should stay open');
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('pong timeout')), 3000);
        // 用 on 而非 once：建连 init 帧可能晚于本监听注册到达，先吃掉一帧不认输
        conn.ws.on('message', (raw) => {
          if (JSON.parse(raw.toString()).type === 'pong') {
            clearTimeout(timer);
            resolve(undefined);
          }
        });
        conn.ws.send(JSON.stringify({ type: 'ping' }));
      });
      conn.ws.close();
    }
    connB.ws.terminate();
  });
});

/* ================================================================== */
/*  pushCry 设备级哭声总闸（v1.1.38 审查修复补充）：cryAlertEnabled ===    */
/*  false 时必须跳过 ntfy 推送。单元级验证：进程内 stub 全局 fetch 计数。  */
/*  notify.js 模块加载时读 env，须先置 env 再动态 import；familyStore 的  */
/*  DATA_FILE 同在模块加载时定格，FAMILY_DATA_FILE 指到临时目录，          */
/*  不读写开发者本地 data/family.json。                                   */
/* ================================================================== */

describe('pushCry 设备级哭声总闸 · v1.1.38 审查修复', () => {
  let pushCry;
  let familyStore;
  let realFetch;
  let fetchCalls;
  /** 进程内 familyStore 单例专用的临时数据目录 */
  let tmpDir;

  before(async () => {
    tmpDir = makeDataDir('babycry-notify-');
    // env 必须先于动态 import：两个模块的文件路径/开关都在加载时定格
    process.env.FAMILY_DATA_FILE = join(tmpDir, 'family.json');
    process.env.NTFY_ENABLED = 'true';
    process.env.NTFY_TOPIC = 'babycry-test-topic';
    ({ pushCry } = await import('../src/services/notify.js'));
    ({ familyStore } = await import('../src/services/familyStore.js'));
    realFetch = globalThis.fetch;
  });

  after(() => {
    globalThis.fetch = realFetch;
    delete process.env.NTFY_ENABLED;
    delete process.env.NTFY_TOPIC;
    delete process.env.FAMILY_DATA_FILE;
    removeDataDir(tmpDir);
  });

  function stubFetch() {
    fetchCalls = [];
    globalThis.fetch = (...args) => {
      fetchCalls.push(args);
      return Promise.resolve({ ok: true });
    };
  }

  it('cryAlertEnabled === false 时 pushCry 跳过推送（不发起 ntfy 请求）', async () => {
    stubFetch();
    familyStore.updateDeviceSettings({ cryAlertEnabled: false });
    pushCry();
    // sendNtfy 是 fire-and-forget，让微任务与 setTimeout(0) 跑完再断言
    await new Promise(r => setTimeout(r, 20));
    assert.equal(fetchCalls.length, 0, '总闸关闭时不得发起 ntfy 请求');
  });

  it('cryAlertEnabled === true 时 pushCry 正常发起推送（对照组，证明确因总闸跳过）', async () => {
    stubFetch();
    familyStore.updateDeviceSettings({ cryAlertEnabled: true });
    pushCry();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(fetchCalls.length, 1, '总闸开启时应发起一次 ntfy 请求');
  });
});
