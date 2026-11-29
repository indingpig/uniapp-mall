/* ================================================================== */
/*  接口契约测试（方案-接口状态码与业务码设计.md §2 第 6 项）             */
/*                                                                     */
/*  覆盖：状态码类别、`2xx ⟺ code === 0` 不变量、错误体恒为 JSON、        */
/*        业务码映射、WS 握手期鉴权（401 在升级前返回，不再 101 后关闭）。 */
/*  2026-11-29 白名单方案：owner token 改经 /api/auth/register 获得，     */
/*  /api/family/claim 已下线（其 404 行为由 auth.test.mjs 专项覆盖）。    */
/*  运行：cd server && pnpm test（node --test，无需额外依赖）            */
/*  隔离：服务以随机端口 + 独立 FAMILY_DATA_FILE 启动，不碰真实 data/     */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_SECRET,
  DEVICE_TOKEN,
  OWNER_PASSWORD,
  OWNER_PHONE,
  OWNER_SETUP_CODE,
  authed,
  jsonPost,
  makeDataDir,
  randomPort,
  removeDataDir,
  requestJson,
  startServer,
  wsHandshake,
} from './helpers.mjs';

let server;
let dataDir;
let ownerToken = '';

before(async () => {
  dataDir = makeDataDir('babycry-contract-');
  server = await startServer({
    port: randomPort(),
    dataDir,
    env: {
      OWNER_PHONE_WHITELIST: OWNER_PHONE,
      OWNER_SETUP_CODE,
      AUTH_SECRET,
      OWNER_SETUP_CODE_ONETIME: 'false',
    },
  });
  const r = await jsonPost(server.base, '/api/auth/register', {
    name: '测试员',
    phone: OWNER_PHONE,
    password: OWNER_PASSWORD,
    setupCode: OWNER_SETUP_CODE,
  });
  assert.equal(r.status, 200, `owner 注册失败: ${JSON.stringify(r.body)}`);
  ownerToken = r.body.data.token;
});

after(() => {
  server.close();
  removeDataDir(dataDir);
});

/* ------------------------------------------------------------------ */
/*  REST 契约                                                          */
/* ------------------------------------------------------------------ */

describe('REST 契约', () => {
  it('health 探活：信封豁免的唯一接口', async () => {
    const r = await requestJson(server.base, '/api/health');
    assert.equal(r.status, 200);
    assert.match(r.contentType, /application\/json/);
    assert.deepEqual(r.body, { ok: true, onlineClients: r.body.onlineClients });
  });

  it('未携带家人 token 的业务接口 → 401 UNAUTHORIZED + JSON + 中文文案', async () => {
    const r = await requestJson(server.base, '/api/baby/status');
    assert.equal(r.status, 401);
    assert.match(r.contentType, /application\/json/);
    assert.equal(r.body.code, 'UNAUTHORIZED');
    assert.ok(r.body.message, 'message 必须非空');
  });

  it('owner 注册（白名单 + 后台口令）→ 200 code:0', async () => {
    // owner 在 before 钩子注册；这里复核响应契约本身
    const r = await requestJson(server.base, '/api/family/overview', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
    assert.equal(r.body.data.role, 'owner');
  });

  it('带有效 token 的业务接口 → 200 code:0', async () => {
    const r = await requestJson(server.base, '/api/baby/status', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
    assert.ok(typeof r.body.data.isOnline === 'boolean');
  });

  it('无效加入码 → 400 JOIN_CODE_EXPIRED（状态码保持历史口径，码区分原因）', async () => {
    const r = await jsonPost(server.base, '/api/family/join', { code: 'ZZZZZZ', name: '家人' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'JOIN_CODE_EXPIRED');
    assert.ok(r.body.message);
  });

  it('member 加入 → 只读权限成立（写操作 403 FORBIDDEN）', async () => {
    const jc = await jsonPost(server.base, '/api/family/join-code', {}, authed(ownerToken));
    assert.equal(jc.status, 200);
    assert.equal(jc.body.code, 0);

    const join = await jsonPost(server.base, '/api/family/join', { code: jc.body.data.code, name: '奶奶' });
    assert.equal(join.status, 200);
    assert.equal(join.body.code, 0);
    const memberToken = join.body.data.token;

    const read = await requestJson(server.base, '/api/baby/status', authed(memberToken));
    assert.equal(read.status, 200);
    assert.equal(read.body.code, 0);

    const write = await jsonPost(server.base, '/api/family/join-code', {}, authed(memberToken));
    assert.equal(write.status, 403);
    assert.equal(write.body.code, 'FORBIDDEN');
    assert.ok(write.body.message);
  });

  it('未知 /api/* 路由 → 404 JSON（不再是 HTML 的 Cannot GET）', async () => {
    const r = await requestJson(server.base, '/api/does-not-exist');
    assert.equal(r.status, 404);
    assert.match(r.contentType, /application\/json/);
    assert.equal(r.body.code, 'NOT_FOUND');
    assert.ok(r.body.message);
  });

  it('不变量抽查：2xx ⟺ code === 0，错误体必带非空 message', async () => {
    // 注意 /api/health 是信封豁免接口（{ok,...}），不在本抽查内，其形态在专属用例断言
    const cases = [
      await requestJson(server.base, '/api/baby/status', authed(ownerToken)),
      await requestJson(server.base, '/api/baby/volume', authed(ownerToken)),
      await requestJson(server.base, '/api/baby/device', authed(ownerToken)),
      await requestJson(server.base, '/api/history', authed(ownerToken)),
      await requestJson(server.base, '/api/stats/summary', authed(ownerToken)),
      await requestJson(server.base, '/api/baby/status'),
      await jsonPost(server.base, '/api/family/join', {}),
    ];
    for (const r of cases) {
      const is2xx = r.status >= 200 && r.status < 300;
      assert.match(r.contentType, /application\/json/, `非 JSON 响应: ${r.status}`);
      if (is2xx) {
        assert.equal(r.body.code, 0, `2xx 必须 code:0，实际 ${JSON.stringify(r.body)}`);
        assert.ok('data' in r.body, '2xx 必须带 data');
      } else {
        assert.notEqual(r.body.code, 0, `非 2xx 不得 code:0`);
        assert.ok(r.body.message, '错误体必须带非空 message');
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/*  WS 握手契约                                                        */
/* ------------------------------------------------------------------ */

describe('WS 握手契约', () => {
  it('app 无 ftoken → 握手期 401（不再 101 后关闭）', async () => {
    assert.equal(await wsHandshake(portOf(server.base), '/ws'), 401);
  });

  it('esp32 无设备令牌 → 握手期 401', async () => {
    assert.equal(await wsHandshake(portOf(server.base), '/ws?device=esp32'), 401);
  });

  it('esp32 令牌错误 → 握手期 401', async () => {
    assert.equal(await wsHandshake(portOf(server.base), '/ws?device=esp32', { Authorization: 'Bearer wrong-token' }), 401);
  });

  it('esp32 令牌正确 → 101 建立连接', async () => {
    assert.equal(await wsHandshake(portOf(server.base), '/ws?device=esp32', { Authorization: `Bearer ${DEVICE_TOKEN}` }), 'open');
  });

  it('app 有效 ftoken（owner 注册会话）→ 101 建立连接', async () => {
    assert.equal(await wsHandshake(portOf(server.base), `/ws?ftoken=${ownerToken}`), 'open');
  });

  it('非 /ws 的升级请求 → 握手期 404', async () => {
    assert.equal(await wsHandshake(portOf(server.base), '/other', { Upgrade: 'websocket', Connection: 'Upgrade' }), 404);
  });
});

/** 从 base URL 提取端口（helpers 的 wsHandshake 按端口连接） */
function portOf(base) {
  return Number(new URL(base).port);
}
