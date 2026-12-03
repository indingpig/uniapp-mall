/* ================================================================== */
/*  HMS Push 传输层单测（huaweiPush.js，fetch 进程内替身）               */
/*                                                                     */
/*  覆盖：enabled 三要素判定、sendCryNotification 的 sent（含 URL 路径  */
/*        参数 = APP_ID、Bearer 头、payload 结构）/ OAuth 缓存复用 /    */
/*        401 过期自动刷新重试一次 / 80300007 pruned / 其余 failed /    */
/*        未启用 disabled / resetOAuthCache / 测试消息 target_user_type */
/*                                                                     */
/*  隔离：本文件在独立子进程跑（node --test 每文件一进程），env 在      */
/*  动态 import 前设置（模块加载时定格）；fetch 用进程内替身，绝不触达  */
/*  真实华为接口。测试专用占位凭据（AGENTS.md：非真实密钥）。           */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

/* ---- env 先于动态 import（模块顶层读 env 定格）---- */
process.env.HUAWEI_PUSH_ENABLED = 'true';
process.env.HUAWEI_APP_ID = '100000000';
process.env.HUAWEI_CLIENT_ID = 'stub-client-id-00000000';
process.env.HUAWEI_CLIENT_SECRET = 'stub-client-secret-not-real';

const calls = [];

/** fetch 替身：按 URL 分流——OAuth 恒定发票（可注入故障），program 只编排
 *  messages:send 的响应序列（每元素对应一次 send，函数元素按调用求值） */
function installFetchStub(program = [], { oauthFail = false } = {}) {
  calls.length = 0;
  let i = 0;
  globalThis.fetch = async (url, init = {}) => {
    const headers = init.headers || {};
    const entry = {
      url: String(url),
      auth: headers.Authorization ?? '',
      // OAuth 请求的 body 是 URLSearchParams（表单），send 是 JSON 字符串
      body: typeof init.body === 'string'
        ? JSON.parse(init.body)
        : (init.body != null ? String(init.body) : null),
    };
    calls.push(entry);
    if (entry.url.startsWith('https://oauth-login.cloud.huawei.com/')) {
      if (oauthFail) throw new Error('ECONNRESET-oauth');
      return new Response(JSON.stringify({ access_token: 'stub-oauth-access-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const respond = program[Math.min(i, program.length - 1)];
    i += 1;
    const r = typeof respond === 'function' ? respond(entry, i) : respond;
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
}

const OK = () => ({ body: { code: '80000000', msg: 'Request Ok' } });

const { ACTIVE_WINDOW_MS, hmsPushEnabled, resetOAuthCache, selectOfflineTargets, sendCryNotification } =
  await import('../src/services/huaweiPush.js');

after(() => {
  // 还原：避免同进程内其他动态 import 误用替身（防御性，本文件独占进程）
  delete globalThis.fetch;
});

describe('HMS 传输层：enabled 判定', () => {
  it('env 三要素 + 开关齐备 → true', () => {
    assert.equal(hmsPushEnabled(), true);
  });
});

describe('HMS 传输层：sendCryNotification', () => {
  before(() => {
    resetOAuthCache();
    installFetchStub([OK, OK]);
  });

  it('首次发送：OAuth 换票 + 下发，URL 路径参数是 APP_ID，payload 结构完整', async () => {
    const r = await sendCryNotification('TOKEN-AAA-000000000000');
    assert.deepEqual(r, { status: 'sent' });
    assert.equal(calls.length, 2);

    const [oauth, send] = calls;
    assert.ok(oauth.url.startsWith('https://oauth-login.cloud.huawei.com/oauth2/v3/token'));
    assert.match(oauth.body, /grant_type=client_credentials/);

    assert.equal(send.url, 'https://push-api.cloud.huawei.com/v1/100000000/messages:send');
    assert.equal(send.auth, 'Bearer stub-oauth-access-token');
    const msg = send.body.message;
    assert.equal(send.body.validate_only, false);
    assert.equal(msg.android.category, 'DEVICE_REMINDER');
    assert.equal(msg.android.urgency, 'HIGH');
    assert.equal(msg.android.ttl, '60s');
    assert.equal(msg.android.notification.channel_id, 'baby_cry_alert_v2');
    assert.equal(msg.android.notification.click_action.type, 3);
    assert.equal(msg.android.notification.title, '宝宝哭了');
    assert.deepEqual(msg.token, ['TOKEN-AAA-000000000000']);
  });

  it('OAuth 缓存复用：第二次发送不再换票', async () => {
    const before = calls.length;
    const r = await sendCryNotification('TOKEN-BBB-000000000000');
    assert.deepEqual(r, { status: 'sent' });
    assert.equal(calls.length - before, 1); // 只新增 send，无新 oauth
    assert.ok(calls[calls.length - 1].url.includes('/messages:send'));
  });

  it('payload 默认不含 target_user_type（正式模式）', () => {
    const last = calls[calls.length - 1];
    assert.equal(last.body.message.android.target_user_type, undefined);
  });
});

describe('HMS 传输层：失败路径', () => {
  it('80300007 → pruned（调用方应剔除会话 token）', async () => {
    resetOAuthCache();
    installFetchStub([{ body: { code: '80300007', msg: 'invalid token' } }]);
    const r = await sendCryNotification('TOKEN-DEAD-000000000000');
    assert.deepEqual(r, { status: 'pruned', code: '80300007', message: 'invalid token' });
  });

  it('其余业务码 → failed（保留 token 下次再试）', async () => {
    resetOAuthCache();
    installFetchStub([{ body: { code: '80100002', msg: 'Rath limit' } }]);
    const r = await sendCryNotification('TOKEN-ERR-0000000000000');
    assert.equal(r.status, 'failed');
    assert.equal(r.code, '80100002');
  });

  it('网络异常 → failed 不抛出', async () => {
    resetOAuthCache();
    globalThis.fetch = async () => {
      throw new Error('ECONNRESET');
    };
    const r = await sendCryNotification('TOKEN-NET-0000000000000');
    assert.equal(r.status, 'failed');
  });

  it('401 → 自动刷新 OAuth 重试一次成功', async () => {
    resetOAuthCache();
    let sends = 0;
    installFetchStub([
      // 第 1 次 send：旧 token 已被服务端判定过期
      (entry) => {
        sends += 1;
        return sends === 1 ? { status: 401, body: { code: '80200003', msg: 'token expire' } } : OK();
      },
      OK,
    ]);
    const r = await sendCryNotification('TOKEN-RETRY-00000000000');
    assert.deepEqual(r, { status: 'sent' });
    // oauth(旧) → send(401) → oauth(新) → send(成功)
    assert.equal(calls.length, 4);
    assert.equal(calls[2].url.startsWith('https://oauth-login.cloud.huawei.com/'), true);
    assert.equal(calls[3].auth, 'Bearer stub-oauth-access-token');
  });
});

describe('HMS 传输层：测试消息模式（独立模块实例，cache-bust import）', () => {
  it('HUAWEI_PUSH_TEST_MODE=true 时附带 target_user_type=1', async () => {
    process.env.HUAWEI_PUSH_TEST_MODE = 'true';
    const mod = await import('../src/services/huaweiPush.js?test-mode=1');
    resetOAuthCache();
    installFetchStub([OK]);
    const r = await mod.sendCryNotification('TOKEN-TESTMODE-000000000');
    assert.deepEqual(r, { status: 'sent' });
    assert.equal(calls[calls.length - 1].body.message.android.target_user_type, 1);
    delete process.env.HUAWEI_PUSH_TEST_MODE;
  });
});

describe('HMS 传输层：未启用与门控纯函数', () => {
  it('开关关闭 → disabled（不发也不换票）', async () => {
    process.env.HUAWEI_PUSH_ENABLED = 'false';
    const mod = await import('../src/services/huaweiPush.js?disabled=1');
    installFetchStub([OK]);
    const r = await mod.sendCryNotification('TOKEN-X-000000000000000');
    assert.deepEqual(r, { status: 'disabled' });
    assert.equal(calls.length, 0);
    process.env.HUAWEI_PUSH_ENABLED = 'true';
  });

  it('selectOfflineTargets / ACTIVE_WINDOW_MS（门控纯函数冒烟）', () => {
    assert.equal(ACTIVE_WINDOW_MS, 35_000);
    assert.deepEqual(
      selectOfflineTargets([{ familyToken: 'a', hmsToken: 'h' }], ['a']),
      [],
    );
  });
});
