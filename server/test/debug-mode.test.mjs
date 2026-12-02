/* ================================================================== */
/*  开发调试台与 Debugger 模式测试（方案-开发自测Web调试台与Debugger模式.md  */
/*  §8 Phase 1 验收清单）                                                */
/*                                                                     */
/*  覆盖：生产硬熔断 / 双 env 总闸 / IP 防线（trust proxy 模拟公网）      */
/*        / 双凭据校验 / 连发压测 debug.seq 递增 / 多状态与 Override 锁   */
/*        / recordHistory 历史库隔离 / 响应脱敏。                        */
/*  隔离：独立端口 + FAMILY_DATA_FILE 临时目录 + 显式 env 覆盖（dotenv    */
/*        不覆盖已存在变量），不碰真实 data/ 与 .env 真实值。            */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { isPrivateIp } from '../src/routes/debug.js';
import {
  OWNER_PASSWORD,
  OWNER_PHONE,
  OWNER_SETUP_CODE,
  AUTH_SECRET,
  authed,
  jsonPost,
  makeDataDir,
  randomPort,
  removeDataDir,
  requestJson,
  startServer,
} from './helpers.mjs';

/** 测试专用调试凭据（AGENTS.md：占位值，非真实密钥） */
const DEBUG_KEY = 'debug-test-key-0123456789abcdef';
const debugHeaders = (token) => ({
  'Content-Type': 'application/json',
  'X-Debug-Key': DEBUG_KEY,
  ...(token ? { 'X-Family-Token': token } : {}),
});

const debugPost = (base, path, data, token) => requestJson(base, path, {
  method: 'POST',
  headers: debugHeaders(token),
  body: JSON.stringify(data ?? {}),
});

/** 打开常驻 App WS 连接并收集消息（联调 statusChange 广播用；extraQuery 追加
 *  mode=alert 等查询参数，验证告警精简通道时传 '&mode=alert'） */
function openAppWs(port, ftoken, extraQuery = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ftoken=${encodeURIComponent(ftoken)}${extraQuery}`);
    const messages = [];
    ws.on('message', (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch {
        // 非 JSON 帧忽略
      }
    });
    ws.on('open', () => resolve({ ws, messages }));
    ws.on('error', reject);
    const guard = setTimeout(() => reject(new Error('ws open timeout')), 5000);
    ws.on('open', () => clearTimeout(guard));
  });
}

async function waitFor(pred, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

/* ---------------- 第 3 层纯函数：IP 判定 ---------------- */

describe('debug isPrivateIp', () => {
  it('回环与 RFC1918 私网放行', () => {
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('::1'), true);
    assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateIp('10.1.2.3'), true);
    assert.equal(isPrivateIp('172.16.0.1'), true);
    assert.equal(isPrivateIp('172.31.255.255'), true);
    assert.equal(isPrivateIp('192.168.1.10'), true);
  });

  it('公网与非私网地址拒绝（含 172.32 边界）', () => {
    assert.equal(isPrivateIp('8.8.8.8'), false);
    assert.equal(isPrivateIp('203.0.113.5'), false);
    assert.equal(isPrivateIp('172.32.0.1'), false);
    assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);
    assert.equal(isPrivateIp(''), false);
    assert.equal(isPrivateIp(undefined), false);
  });
});

/* ---------------- 四重防线 ---------------- */

describe('debug gate (防线 1/2/3)', () => {
  it('NODE_ENV=production 硬熔断：/debug 与 /api/debug/* 均 404', async () => {
    const dataDir = makeDataDir('babycry-dbg-prod-');
    const server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        NODE_ENV: 'production',
        DEBUG_MODE: 'true',
        DEBUG_KEY,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    try {
      const page = await requestJson(server.base, '/debug');
      assert.equal(page.status, 404);
      const api = await requestJson(server.base, '/api/debug/state');
      assert.equal(api.status, 404);
      assert.equal(api.body.code, 'NOT_FOUND');
    } finally {
      server.close();
      removeDataDir(dataDir);
    }
  });

  it('总闸不全（DEBUG_MODE 关 / KEY 过短）→ 404', async () => {
    for (const env of [
      { DEBUG_MODE: 'false', DEBUG_KEY },         // 总闸关
      { DEBUG_MODE: 'true', DEBUG_KEY: 'short' }, // KEY < 16
      { DEBUG_MODE: 'true', DEBUG_KEY: '' },      // 缺 KEY
    ]) {
      const dataDir = makeDataDir('babycry-dbg-gate-');
      const server = await startServer({
        port: randomPort(),
        dataDir,
        env: { OWNER_PHONE_WHITELIST: OWNER_PHONE, OWNER_SETUP_CODE, AUTH_SECRET, ...env },
      });
      try {
        const api = await requestJson(server.base, '/api/debug/state');
        assert.equal(api.status, 404, `env=${JSON.stringify(env)} 应 404`);
      } finally {
        server.close();
        removeDataDir(dataDir);
      }
    }
  });

  it('公网来源 IP（经 trust proxy 的 X-Forwarded-For 模拟）→ /debug 页面与 API 均 404', async () => {
    const dataDir = makeDataDir('babycry-dbg-ip-');
    const server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        DEBUG_MODE: 'true',
        DEBUG_KEY,
        TRUST_PROXY: '1',
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    try {
      const xff = { 'X-Forwarded-For': '8.8.8.8' };
      const api = await jsonPost(server.base, '/api/debug/simulate/status', { status: 'awake' }, {
        headers: { 'X-Debug-Key': DEBUG_KEY, ...xff },
      });
      assert.equal(api.status, 404);
      // P0 回归：/debug 页面同样过第 3 层 IP 防线，公网来源不给页面 HTML
      const page = await requestJson(server.base, '/debug', { headers: xff });
      assert.equal(page.status, 404);
    } finally {
      server.close();
      removeDataDir(dataDir);
    }
  });

  it('DEBUG_ALLOW_CIDR：合法条目放行、/0 与 /33 等非法条目丢弃', async () => {
    const dataDir = makeDataDir('babycry-dbg-cidr-');
    const server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        DEBUG_MODE: 'true',
        DEBUG_KEY,
        TRUST_PROXY: '1',
        // 混入非法条目：/33 位回绕、/0 放行全网——解析层必须丢弃（合法段用 RFC 5737 TEST-NET-3）
        DEBUG_ALLOW_CIDR: '203.0.113.0/24,bad-entry/33,198.51.100.7/0',
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    try {
      // 203.0.113.0/24 命中 → 过了 IP 层，到达凭据层（缺家人 token → 401 而非 IP 层的 404）
      const inCidr = await requestJson(server.base, '/api/debug/state', {
        headers: { 'X-Debug-Key': DEBUG_KEY, 'X-Forwarded-For': '203.0.113.5' },
      });
      assert.equal(inCidr.status, 401, 'CIDR 内来源应通过 IP 层（凭据层 401）');
      // /0 若被错误采纳，5.5.5.5 会放行全网；应仍被 IP 层 404
      const outside = await requestJson(server.base, '/api/debug/state', {
        headers: { 'X-Debug-Key': DEBUG_KEY, 'X-Forwarded-For': '5.5.5.5' },
      });
      assert.equal(outside.status, 404, '非法 /0 条目必须被丢弃');
    } finally {
      server.close();
      removeDataDir(dataDir);
    }
  });
});

/* ---------------- 主流程：挂载 + 凭据 + 引擎行为 ---------------- */

describe('debug console full flow', () => {
  let server;
  let dataDir;
  let ownerToken = '';
  let memberToken = '';

  before(async () => {
    dataDir = makeDataDir('babycry-dbg-main-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        DEBUG_MODE: 'true',
        DEBUG_KEY,
        NO_SIMULATOR: 'true',
        NTFY_ENABLED: 'false',
        // 脱敏断言用标记值（非真实 topic）
        NTFY_TOPIC: 'sensitive-topic-marker-should-not-leak',
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
      },
    });
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(owner.status, 200);
    ownerToken = owner.body.data.token;
    // 建一个 member：生成加入码 → 接受
    const invite = await jsonPost(server.base, '/api/family/invites', { name: '爷爷' }, authed(ownerToken));
    assert.equal(invite.status, 200);
    const accepted = await jsonPost(server.base, `/api/family/invites/${invite.body.data.code}/accept`, {});
    assert.equal(accepted.status, 200);
    memberToken = accepted.body.data.token;
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  it('凭据防线：缺 key / 错 key → 404；member token → 403；owner token → 200', async () => {
    const noKey = await requestJson(server.base, '/api/debug/state');
    assert.equal(noKey.status, 404);

    const badKey = await requestJson(server.base, '/api/debug/state', {
      headers: { 'X-Debug-Key': 'wrong-key-wrong-key-wrong-key!!' },
    });
    assert.equal(badKey.status, 404);

    const member = await requestJson(server.base, '/api/debug/state', {
      headers: debugHeaders(memberToken),
    });
    assert.equal(member.status, 403);
    assert.equal(member.body.code, 'FORBIDDEN');

    const owner = await requestJson(server.base, '/api/debug/state', {
      headers: debugHeaders(ownerToken),
    });
    assert.equal(owner.status, 200);
    assert.equal(owner.body.code, 0);
  });

  it('/debug 页面可达且为 HTML', async () => {
    const page = await requestJson(server.base, '/debug');
    assert.equal(page.status, 200);
    assert.match(String(page.body), /<html/i);
  });

  it('连发压测：3 次哭声 statusChange 带 debug.seq 递增', async () => {
    const { ws, messages } = await openAppWs(new URL(server.base).port, ownerToken);
    try {
      const r = await debugPost(server.base, '/api/debug/simulate/burst', { count: 3, intervalSec: 1 }, ownerToken);
      assert.equal(r.status, 200);

      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const cries = messages.filter(m => m.type === 'statusChange' && m.to === 'crying' && m.debug);
        if (cries.length >= 3) break;
        await new Promise(res => setTimeout(res, 100));
      }
      const cries = messages.filter(m => m.type === 'statusChange' && m.to === 'crying' && m.debug);
      assert.equal(cries.length, 3, `应收到 3 次 crying 广播，实收 ${cries.length}`);
      assert.deepEqual(cries.map(c => c.debug.seq), [1, 2, 3]);
      assert.equal(cries[0].debug.bypassThrottle, true);
      // 每发之间应有回落 awake 的上升沿垫片（最后一发后由释放恢复，不作强断言）
    } finally {
      ws.close();
    }
  });

  it('延迟哭声不被上一轮到期回调取消：立即哭声后马上点延迟 → 两声都触发', async () => {
    const { ws, messages } = await openAppWs(new URL(server.base).port, ownerToken);
    try {
      // 第 1 声立即哭（2s 后自动恢复）；紧接着点「延迟 3s」预设。
      // 未修复时：第 1 声在 t+2s 的到期回调 clearTimers() 会吞掉 t+3s 的定时哭声
      let r = await debugPost(server.base, '/api/debug/simulate/cry', { durationSec: 2 }, ownerToken);
      assert.equal(r.status, 200);
      r = await debugPost(server.base, '/api/debug/simulate/cry', { durationSec: 1, delaySec: 3 }, ownerToken);
      assert.equal(r.status, 200);
      const ok = await waitFor(() => {
        const cries = messages.filter(m => m.type === 'statusChange' && m.to === 'crying' && m.debug);
        return cries.length >= 2;
      }, { timeoutMs: 8000 });
      assert.ok(ok, '延迟哭声应在旧锁到期后仍正常触发');
      const cries = messages.filter(m => m.type === 'statusChange' && m.to === 'crying' && m.debug);
      assert.ok(cries[1].debug.seq > cries[0].debug.seq, '第二声 debug.seq 应递增');
    } finally {
      ws.close();
    }
  });

  it('alert 精简通道：壳连接收 init/statusChange、不收 volume，调试台标记 app-shell', async () => {
    const port = new URL(server.base).port;
    // 壳连接（mode=alert）与常规 App 连接各开一条，对比帧过滤行为
    const shell = await openAppWs(port, ownerToken, '&mode=alert');
    const app = await openAppWs(port, ownerToken);
    try {
      await new Promise(res => setTimeout(res, 300));
      const state = await requestJson(server.base, '/api/debug/state', { headers: debugHeaders(ownerToken) });
      assert.equal(state.status, 200);
      const { clients } = state.body.data;
      assert.ok(clients.some(c => c.clientType === 'app-shell'), '调试台应出现 app-shell 客户端');
      assert.ok(clients.some(c => c.clientType === 'app'), '常规 app 标记不受影响');

      // 高频 volume 帧：壳不收、常规 App 照常收
      const r = await debugPost(server.base, '/api/debug/simulate/volume', { rms: 250 }, ownerToken);
      assert.equal(r.status, 200);
      await new Promise(res => setTimeout(res, 500));
      assert.ok(!shell.messages.some(m => m.type === 'volume'), '壳连接不得收到 volume 高频帧');
      assert.ok(app.messages.some(m => m.type === 'volume'), '常规 App 仍应收到 volume');

      // 哭声 statusChange：壳必收（原生壳秒级告警的唯一数据源）；init 建连即发
      const r2 = await debugPost(server.base, '/api/debug/simulate/cry', { durationSec: 1 }, ownerToken);
      assert.equal(r2.status, 200);
      const ok = await waitFor(() => shell.messages.some(m => m.type === 'statusChange' && m.to === 'crying'));
      assert.ok(ok, '壳连接应收到 statusChange(crying)');
      assert.ok(shell.messages.some(m => m.type === 'init'), '壳连接应收到 init 帧');
    } finally {
      shell.ws.close();
      app.ws.close();
    }
  });

  it('多状态切换 / 噪音 / 音量帧 / 监听态 / 释放接管', async () => {
    const stateOf = async () => (await requestJson(server.base, '/api/debug/state', { headers: debugHeaders(ownerToken) })).body.data;

    // sleeping：进入 Override 接管
    let r = await debugPost(server.base, '/api/debug/simulate/status', { status: 'sleeping' }, ownerToken);
    assert.equal(r.status, 200);
    assert.equal((await stateOf()).detector.status, 'sleeping');
    assert.equal((await stateOf()).override.active, true);

    // playing
    r = await debugPost(server.base, '/api/debug/simulate/status', { status: 'playing' }, ownerToken);
    assert.equal(r.status, 200);
    assert.equal((await stateOf()).detector.status, 'playing');

    // noise 事件（进 recentEvents）
    r = await debugPost(server.base, '/api/debug/simulate/noise', {}, ownerToken);
    assert.equal(r.status, 200);
    let state = await stateOf();
    assert.ok(state.recentEvents.some(e => e.kind === 'noise'), 'recentEvents 应包含 noise 事件');

    // 音量帧
    r = await debugPost(server.base, '/api/debug/simulate/volume', { rms: 250 }, ownerToken);
    assert.equal(r.status, 200);

    // 监听态
    r = await debugPost(server.base, '/api/debug/simulate/listen', { listening: true }, ownerToken);
    assert.equal(r.status, 200);
    state = await stateOf();
    assert.equal(state.esp32.listening, true);

    // 模拟离线（缩短确认窗口）：必须保持 Override 锁（P0 回归——无锁时
    // 真实 ESP32/模拟器的下一个 500ms 采样会立刻把 offline 冲回 awake）
    r = await debugPost(server.base, '/api/debug/simulate/status', { status: 'offline', offlineConfirmSec: 3 }, ownerToken);
    assert.equal(r.status, 200);
    state = await stateOf();
    assert.equal(state.detector.status, 'offline');
    assert.equal(state.override.active, true, '模拟 offline 必须持 Override 锁');
    // 已在 offline 再次点击：先复位再重新进入（重新武装确认窗口），锁仍在
    r = await debugPost(server.base, '/api/debug/simulate/status', { status: 'offline', offlineConfirmSec: 3 }, ownerToken);
    assert.equal(r.status, 200);
    state = await stateOf();
    assert.equal(state.detector.status, 'offline');
    assert.equal(state.override.active, true);
    // 离线确认窗口覆盖应体现在 ntfy 快照
    assert.equal(state.ntfy.offlineConfirmMs, 3000);

    // 释放接管恢复 awake
    r = await debugPost(server.base, '/api/debug/simulate/stop', { restoreStatus: 'awake' }, ownerToken);
    assert.equal(r.status, 200);
    state = await stateOf();
    assert.equal(state.detector.status, 'awake');
    assert.equal(state.override.active, false);
    assert.equal(state.esp32.listening, false, '释放接管后监听态应复位');
  });

  it('recordHistory 隔离：默认不写历史库，显式 true 才写', async () => {
    const totalOf = async () => {
      const r = await requestJson(server.base, '/api/history?page=1&pageSize=1', authed(ownerToken));
      assert.equal(r.status, 200);
      return r.body.data.total;
    };
    const before = await totalOf();

    // 默认：不落库
    let r = await debugPost(server.base, '/api/debug/simulate/cry', { durationSec: 1 }, ownerToken);
    assert.equal(r.status, 200);
    await new Promise(res => setTimeout(res, 300));
    assert.equal(await totalOf(), before, '默认 recordHistory=false 不应写 samples');

    // 显式：落 1 条
    r = await debugPost(server.base, '/api/debug/simulate/cry', { durationSec: 1, recordHistory: true }, ownerToken);
    assert.equal(r.status, 200);
    await new Promise(res => setTimeout(res, 300));
    assert.equal(await totalOf(), before + 1, 'recordHistory=true 应恰好写 1 条');
  });

  it('总闸切换 + 节流复位接口可用', async () => {
    let r = await debugPost(server.base, '/api/debug/settings/cry-alert', { cryAlertEnabled: false }, ownerToken);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.cryAlertEnabled, false);
    r = await debugPost(server.base, '/api/debug/settings/cry-alert', { cryAlertEnabled: true }, ownerToken);
    assert.equal(r.body.data.cryAlertEnabled, true);

    r = await debugPost(server.base, '/api/debug/reset-throttles', {}, ownerToken);
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
  });

  it('SSE 短票：签发可用、无票 404、二次使用作废', async () => {
    const noTicket = await requestJson(server.base, '/api/debug/events');
    assert.equal(noTicket.status, 404);

    const issued = await debugPost(server.base, '/api/debug/sse-ticket', {}, ownerToken);
    assert.equal(issued.status, 200);
    const { ticket } = issued.body.data;

    // 一次性：用 fetch 直读一帧后关闭
    const res = await fetch(`${server.base}/api/debug/events?ticket=${ticket}`);
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const { value } = await reader.read();
    const first = new TextDecoder().decode(value);
    assert.match(first, /hello/);
    await reader.cancel();

    // 二次使用 → 404
    const reuse = await requestJson(server.base, `/api/debug/events?ticket=${ticket}`);
    assert.equal(reuse.status, 404);
  });

  it('脱敏：/api/debug/state 不含 DEBUG_KEY / owner token / topic 真实值', async () => {
    const r = await requestJson(server.base, '/api/debug/state', { headers: debugHeaders(ownerToken) });
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes(DEBUG_KEY), '响应不得包含 DEBUG_KEY');
    assert.ok(!text.includes(ownerToken), '响应不得包含 owner token');
    assert.ok(!text.includes('sensitive-topic-marker-should-not-leak'), '响应不得包含 NTFY_TOPIC');
    // ntfy 快照只含布尔与毫秒数
    assert.equal(typeof r.body.data.ntfy.configured, 'boolean');
  });
});

/* ---------------- 节流与释放语义（P0-2 回归） ---------------- */

describe('debug notify throttle & release semantics', () => {
  let server;
  let dataDir;
  let ownerToken = '';

  before(async () => {
    dataDir = makeDataDir('babycry-dbg-ntfy-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        DEBUG_MODE: 'true',
        DEBUG_KEY,
        NO_SIMULATOR: 'true',
        // 本地黑洞地址：fetch 快速失败，但 pushCry 的节流戳记在 dispatch 前同步完成，
        // 足以验证节流语义；绝不指向公共 ntfy.sh（AGENTS.md）
        NTFY_ENABLED: 'true',
        NTFY_URL: 'http://127.0.0.1:9',
        NTFY_TOPIC: 'throttle-test-topic-not-real',
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
      },
    });
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(owner.status, 200);
    ownerToken = owner.body.data.token;
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  const stateOf = async () => {
    const r = await requestJson(server.base, '/api/debug/state', { headers: debugHeaders(ownerToken) });
    assert.equal(r.status, 200);
    return r.body.data;
  };

  it('关闭 bypassThrottle 连发 2 次哭声：第 2 次必须撞冷却（换锁不得清零）', async () => {
    // push 事件流两类来源：handler 的 dispatch 事件（summary「ntfy 哭声推送 → …」）
    // 与 notify.js 的异步投递结果事件（summary「ntfy 投递…」，2026-12-02 新增）
    const pushEvents = () => stateOf().then(s => s.recentEvents.filter(e => e.kind === 'push'));
    const dispatchEvents = async () =>
      (await pushEvents()).filter(e => e.summary.startsWith('ntfy 哭声推送'));

    // 第 1 次：正常投递（黑洞地址同步返回 sent，节流戳记在 dispatch 前同步完成）
    let r = await debugPost(server.base, '/api/debug/simulate/cry', { durationSec: 1, bypassThrottle: false }, ownerToken);
    assert.equal(r.status, 200);
    let state = await stateOf();
    assert.ok(state.ntfy.throttleRemainingMs > 0, '第 1 次哭声后应进入 60s 节流');
    assert.equal((await dispatchEvents()).at(-1)?.detail?.status, 'sent');
    // 异步投递结果也应写回事件总线（黑洞地址 → error），SSE 日志完整可观测
    let deliveryRecorded = false;
    for (let i = 0; i < 30 && !deliveryRecorded; i++) {
      const pushes = await pushEvents();
      deliveryRecorded = pushes.some(e => e.summary.startsWith('ntfy 投递'));
      if (!deliveryRecorded) await new Promise(res => setTimeout(res, 100));
    }
    assert.ok(deliveryRecorded, '异步投递结果应写回调试事件总线');

    // 第 2 次（此刻换锁路径会经过 releaseOverride）：冷却必须仍在
    r = await debugPost(server.base, '/api/debug/simulate/cry', { durationSec: 1, bypassThrottle: false }, ownerToken);
    assert.equal(r.status, 200);
    await new Promise(res => setTimeout(res, 200));
    const dispatches = await dispatchEvents();
    assert.equal(dispatches.at(-1)?.detail?.status, 'skipped_throttled', '第 2 次哭声应被 60s 节流拦截');
    state = await stateOf();
    assert.ok(state.ntfy.throttleRemainingMs > 0, '节流冷却不得被换锁清零');
  });

  it('releaseOverride 不清零节流：离线速推 → 恢复后冷却依旧；离线持锁且可重新武装', async () => {
    // 前置：冷却仍在（上一用例戳记）
    let state = await stateOf();
    assert.ok(state.ntfy.throttleRemainingMs > 0);

    // 离线速推(3s)：持锁 + 看门狗武装
    let r = await debugPost(server.base, '/api/debug/simulate/status', { status: 'offline', offlineConfirmSec: 3 }, ownerToken);
    assert.equal(r.status, 200);
    state = await stateOf();
    assert.equal(state.detector.status, 'offline');
    assert.equal(state.override.active, true, '模拟 offline 必须持 Override 锁');
    assert.equal(state.ntfy.offlineConfirmPending, true, '离线确认看门狗应已武装');

    // 3s 后仍离线 → 看门狗触发失联推送，pending 收敛为 false
    await new Promise(res => setTimeout(res, 3500));
    state = await stateOf();
    assert.equal(state.detector.status, 'offline');
    assert.equal(state.ntfy.offlineConfirmPending, false, '确认窗口结束应触发推送并收敛');
    assert.ok(state.ntfy.lastPushResult, '失联推送应已投递');

    // 释放接管：恢复在线 + 解锁；冷却不得被释放动作清零
    r = await debugPost(server.base, '/api/debug/simulate/stop', { restoreStatus: 'release' }, ownerToken);
    assert.equal(r.status, 200);
    state = await stateOf();
    assert.equal(state.detector.status, 'awake', '释放接管后应恢复在线');
    assert.equal(state.override.active, false);
    assert.ok(state.ntfy.throttleRemainingMs > 0, 'releaseOverride 不得清零节流（恢复通知依赖 offlinePushed 存活）');
  });
});

/* ---------------- 鉴权失败限流 ---------------- */

describe('debug auth rate limit (防线 4)', () => {
  it('连续鉴权失败超过阈值 → 429', async () => {
    const dataDir = makeDataDir('babycry-dbg-limit-');
    const server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        DEBUG_MODE: 'true',
        DEBUG_KEY,
        DEBUG_RATE_LIMIT_MAX: '5',
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    try {
      let lastStatus = 0;
      for (let i = 0; i < 8; i++) {
        const r = await requestJson(server.base, '/api/debug/state', {
          headers: { 'X-Debug-Key': `bad-key-attempt-${i}` },
        });
        lastStatus = r.status;
      }
      assert.equal(lastStatus, 429, '第 6 次起应触发限流 429');
    } finally {
      server.close();
      removeDataDir(dataDir);
    }
  });
});
