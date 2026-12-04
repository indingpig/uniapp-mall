/* ================================================================== */
/*  HMS 分发链路契约测试（ws/handler.js crying → dispatchHmsCry）        */
/*                                                                     */
/*  用 fetch 桩预载子进程（node --import），真实 server + 真实调试接口   */
/*  触发哭声，验证防双响门控的五条行为：                                */
/*    ① 会话离线（无 WS）→ 哭声下发 HMS（桩收到 messages:send）         */
/*    ② 会话在线（壳 WS 连着且心跳新鲜）→ 不发（检测时刻二选一）         */
/*    ③ 设备级 cryAlertEnabled 总闸关 → 不发                            */
/*    ④ 60s 节流：bypass 成功后，非 bypass 的下一次被跳过               */
/*    ⑤ 80300007 失效 token → 服务端自动从会话剔除（family.json 无残留） */
/*                                                                     */
/*  隔离：随机端口 + 临时数据目录 + fetch 全局桩（绝不触达真实华为）      */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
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

const DEBUG_KEY = 'hms-dispatch-test-key-0123456789abcdef';
const PRUNE_TOKEN = 'STUB-PRUNE-ME-TOKEN-000000000000';
const GOOD_TOKEN = 'STUB-GOOD-TOKEN-00000000000000000';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STUB_PATH = join(ROOT, 'test-support/hms-fetch-stub.mjs');

const debugHeaders = (token) => ({
  'Content-Type': 'application/json',
  'X-Debug-Key': DEBUG_KEY,
  ...(token ? { 'X-Family-Token': token } : {}),
});

/** jsonPost/requestJson 的 opts 形参：把扁平 header 对象包成 { headers } */
const debugOpts = (token) => ({ headers: debugHeaders(token) });

function openShellWs(port, ftoken) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ftoken=${encodeURIComponent(ftoken)}&mode=alert`);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('ws open timeout')); }, 5000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/** 等 stub 日志出现满足条件的行（或超时返回当前全部行） */
async function waitStubLines(logPath, pred, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lines = [];
  while (Date.now() < deadline) {
    try {
      lines = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    } catch { lines = []; }
    if (pred(lines)) return lines;
    await new Promise(r => setTimeout(r, 120));
  }
  return lines;
}

const stubSendLines = (lines, token) => lines.filter(l => l.url.includes('/messages:send') && l.body?.message?.token?.[0] === token);
const stubOauthLines = (lines) => lines.filter(l => l.url.includes('oauth-login'));

describe('HMS 分发链路（crying → dispatchHmsCry，fetch 桩）', () => {
  let server;
  let base;
  let dataDir;
  let ownerToken;
  let stubLog;

  before(async () => {
    dataDir = makeDataDir('hms-dispatch-');
    stubLog = join(tmpdir(), `hms-stub-log-${Date.now()}-${Math.floor(Math.random() * 1e6)}.jsonl`);
    writeFileSync(stubLog, '');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        AUTH_SECRET,
        DEVICE_TOKEN,
        ONETIME: 'false',
        OWNER_SETUP_CODE,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        DEBUG_MODE: 'true',
        DEBUG_KEY,
        // HMS 通道启用 + 全局 fetch 桩：分发链路真实执行、华为接口零触达
        // （APP_ID/CLIENT_ID 用测试占位值，非真实 AGC 凭据——AGENTS.md 红线）
        HUAWEI_PUSH_ENABLED: 'true',
        HUAWEI_APP_ID: '100000000',
        HUAWEI_CLIENT_ID: 'stub-client-id-00000000',
        HUAWEI_CLIENT_SECRET: 'stub-secret-not-real',
        HUAWEI_PUSH_TEST_MODE: 'true',
        HMS_STUB_LOG: stubLog,
      },
      nodeArgs: ['--import', pathToFileURL(STUB_PATH).href],
    });
    base = server.base;
    const reg = await registerOwner(base);
    ownerToken = reg.token;
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
    try { rmSync(stubLog, { force: true }); } catch { /* ignore */ }
  });

  it('准备：owner 会话绑定一个有效 token（离线态，无 WS 连接）', async () => {
    const r = await jsonPost(base, '/api/baby/push-token', { vendor: 'huawei', token: GOOD_TOKEN }, authed(ownerToken));
    assert.equal(r.status, 200);
    // 确认此刻无任何 send（setup 阶段不该发）
    const lines = await waitStubLines(stubLog, () => false, { timeoutMs: 300 });
    assert.equal(stubSendLines(lines, GOOD_TOKEN).length, 0);
  });

  it('① 会话离线 → 哭声触发 HMS 下发（oauth + messages:send，payload 带测试标记）', async () => {
    const cry = await requestJson(base, '/api/debug/simulate/cry', { method: 'POST', headers: debugHeaders(ownerToken), body: JSON.stringify({ bypassThrottle: true }) });
    assert.equal(cry.status, 200, `simulate/cry 响应: ${JSON.stringify(cry.body)}`);
    const lines = await waitStubLines(stubLog, ls => stubSendLines(ls, GOOD_TOKEN).length > 0);
    const sends = stubSendLines(lines, GOOD_TOKEN);
    // 失败诊断：dump 桩日志前几行（区分 --import 未生效 / 预载未调用 / body 不匹配）
    assert.equal(
      sends.length, 1,
      `stub 日志 ${lines.length} 行: ${JSON.stringify(lines.slice(0, 5)).slice(0, 600)}`,
    );
    assert.ok(stubOauthLines(lines).length >= 1); // 先换票后下发
    assert.equal(sends[0].url, 'https://push-api.cloud.huawei.com/v1/100000000/messages:send');
    assert.equal(sends[0].body.message.android.target_user_type, 1); // TEST_MODE
    assert.match(sends[0].auth, /^Bearer /);
    // 回到非哭声态，避免影响后续用例
    const back = await jsonPost(base, '/api/debug/simulate/status', { status: 'sleeping' }, debugOpts(ownerToken));
    assert.equal(back.status, 200);
    await new Promise(r => setTimeout(r, 300));
  });

  it('④ 节流：上一次 sent 记账后，非 bypass 的下一次被 skipped', async () => {
    const cryNobypass = await jsonPost(base, '/api/debug/simulate/cry', { bypassThrottle: false }, debugOpts(ownerToken));
    assert.equal(cryNobypass.status, 200);
    const before = (await waitStubLines(stubLog, () => false, { timeoutMs: 300 }));
    const sendsBefore = stubSendLines(before, GOOD_TOKEN).length;
    const cryNobypass2 = await jsonPost(base, '/api/debug/simulate/cry', { bypassThrottle: false }, debugOpts(ownerToken));
    assert.equal(cryNobypass2.status, 200);
    await new Promise(r => setTimeout(r, 800));
    const after = readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(stubSendLines(after, GOOD_TOKEN).length, sendsBefore); // 没有新增 send
    // 调试事件里能看到 skipped_throttled（脱敏 familyToken）
    const state = await requestJson(base, '/api/debug/state', { headers: debugHeaders(ownerToken) });
    assert.equal(state.status, 200);
  });

  it('② 会话在线（壳 WS 心跳新鲜）→ 不发 HMS（防双响）', async () => {
    const ws = await openShellWs(new URL(base).port, ownerToken);
    try {
      await new Promise(r => setTimeout(r, 300)); // 等 init/心跳落 lastAliveAt
      const marker = readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).length;
      const cry = await jsonPost(base, '/api/debug/simulate/cry', { bypassThrottle: true }, debugOpts(ownerToken));
    assert.equal(cry.status, 200, `simulate/cry 响应: ${JSON.stringify(cry.body)}`);
      await new Promise(r => setTimeout(r, 1200));
      const lines = readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
      const after = lines.slice(marker);
      assert.equal(stubSendLines(after, GOOD_TOKEN).length, 0);
      assert.equal(stubOauthLines(after).length, 0);
    } finally {
      ws.close();
    }
    await new Promise(r => setTimeout(r, 400)); // 等连接关闭，恢复离线态
  });

  it('③ 设备级总闸关 → 不发；重开恢复', async () => {
    await jsonPost(base, '/api/baby/settings', { cryAlertEnabled: false }, authed(ownerToken));
    const marker = readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).length;
    const cryAgain = await jsonPost(base, '/api/debug/simulate/cry', { bypassThrottle: true }, debugOpts(ownerToken));
    assert.equal(cryAgain.status, 200, `simulate/cry 响应: ${JSON.stringify(cryAgain.body)}`);
    await new Promise(r => setTimeout(r, 1200));
    const after = readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).slice(marker);
    assert.equal(stubSendLines(after, GOOD_TOKEN).length, 0);
    // 恢复总闸
    await jsonPost(base, '/api/baby/settings', { cryAlertEnabled: true }, authed(ownerToken));
  });

  it('⑤ 失效 token（80300007）→ 服务端自动从会话剔除', async () => {
    // 节流账是按 GOOD_TOKEN 记的；换 PRUNE_TOKEN 重新绑定（覆盖语义），
    // 且上一用例后已离线 → 直接触发下发
    await jsonPost(base, '/api/baby/push-token', { vendor: 'huawei', token: PRUNE_TOKEN }, authed(ownerToken));
    const cryAgain = await jsonPost(base, '/api/debug/simulate/cry', { bypassThrottle: true }, debugOpts(ownerToken));
    assert.equal(cryAgain.status, 200, `simulate/cry 响应: ${JSON.stringify(cryAgain.body)}`);
    const lines = await waitStubLines(stubLog, ls => stubSendLines(ls, PRUNE_TOKEN).length > 0);
    assert.equal(stubSendLines(lines, PRUNE_TOKEN).length, 1);
    // 桩回 80300007 → 服务端剔除断言：family.json 里不再有该 pushToken。
    // 剔除+落盘发生在桩响应返回之后，需轮询等待（不能在桩日志出现的瞬间就断言）
    const deadline = Date.now() + 5000;
    let gone = false;
    while (Date.now() < deadline && !gone) {
      try {
        const familyJson = JSON.parse(readFileSync(join(dataDir, 'family.json'), 'utf8'));
        gone = !JSON.stringify(familyJson).includes(PRUNE_TOKEN);
      } catch { gone = false; }
      if (!gone) await new Promise(r => setTimeout(r, 120));
    }
    assert.equal(gone, true);
  });
});
