/* ================================================================== */
/*  设备远程换网契约测试（wifi-switching-optimization-plan.md §4.7.3）     */
/*                                                                      */
/*  覆盖：open-provision 无 token 401、member 403、设备离线 503、         */
/*        owner 在线 200 且模拟 ESP32 收到 open_provision 指令、          */
/*        deviceInfo 遥测上报后 GET /device 返回 ssid/ip/rssi。           */
/*  运行：cd server && pnpm test（node --test）                          */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import {
  AUTH_SECRET,
  DEVICE_TOKEN,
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

describe('设备远程换网 · open-provision 与 deviceInfo 遥测', () => {
  let server;
  let dataDir;
  let ownerToken;
  let memberToken;
  let esp32Ws = null;

  before(async () => {
    dataDir = makeDataDir('babycry-provision-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: '13800138000',
        OWNER_SETUP_CODE,
        AUTH_SECRET,
      },
    });
    const owner = await registerOwner(server.base);
    ownerToken = owner.token;

    // 建一个 member（owner 出码 → 家人加入）
    const jc = await jsonPost(server.base, '/api/family/join-code', {}, authed(ownerToken));
    const member = await jsonPost(server.base, '/api/family/join', { code: jc.body.data.code, name: '奶奶' });
    assert.equal(member.status, 200);
    memberToken = member.body.data.token;
  });

  after(() => {
    esp32Ws?.close();
    server.close();
    removeDataDir(dataDir);
  });

  /** 建立一个持设备令牌的模拟 ESP32 WS 连接（保持打开） */
  function connectEsp32() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${new URL(server.base).port}/ws?client=esp32`, {
        headers: { 'x-api-key': DEVICE_TOKEN },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('esp32 ws connect timeout'));
      }, 5000);
      ws.on('open', () => {
        clearTimeout(timer);
        resolve(ws);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  it('无 token 调 open-provision → 401 UNAUTHORIZED', async () => {
    const r = await jsonPost(server.base, '/api/baby/device/open-provision', {});
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 'UNAUTHORIZED');
  });

  it('member 调 open-provision → 403 FORBIDDEN', async () => {
    const r = await jsonPost(server.base, '/api/baby/device/open-provision', {}, authed(memberToken));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'FORBIDDEN');
  });

  it('owner 但设备未连 WS → 503 DEVICE_OFFLINE', async () => {
    const r = await jsonPost(server.base, '/api/baby/device/open-provision', {}, authed(ownerToken));
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'DEVICE_OFFLINE');
  });

  it('owner + 模拟 ESP32 在线 → 200 且设备收到 open_provision', async () => {
    esp32Ws = await connectEsp32();

    // 收指令的 Promise: 过滤 init 等握手消息, 只认 type === 'cmd'
    const cmdReceived = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('cmd not received in time')), 5000);
      esp32Ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'cmd') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    const r = await jsonPost(server.base, '/api/baby/device/open-provision', {}, authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
    assert.equal(r.body.data.sent, true);
    assert.equal(r.body.data.windowSec, 300);

    const cmd = await cmdReceived;
    assert.equal(cmd.cmd, 'open_provision');
  });

  it('设备上报 deviceInfo 后 GET /device 返回 ssid/ip/rssi', async () => {
    // 先发一帧 audio 把 detector 从「初始假在线 15s 窗口」拉成确定的在线态,
    // 不依赖测试执行速度 (OFFLINE_TIMEOUT_MS = 15s 后设备会被判离线)
    esp32Ws.send(JSON.stringify({ type: 'audio', rms: 10, peak: 20 }));
    esp32Ws.send(JSON.stringify({
      type: 'deviceInfo',
      ssid: '测试网络',
      ip: '192.0.2.10',   // RFC 5737 文档占位段, 不用私网真实地址
      rssi: -58,
    }));
    // 小缓冲: 消息处理是同步的, 但走一轮事件循环更稳
    await new Promise(r => setTimeout(r, 200));

    const r = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.isOnline, true);
    assert.equal(r.body.data.ssid, '测试网络');
    assert.equal(r.body.data.ip, '192.0.2.10');
    assert.equal(r.body.data.rssi, -58);
    // rssiToBars: -58 >= -60 → 4 格
    assert.equal(r.body.data.signalStrength, 4);
  });

  it('ESP32 断开后 GET /device 清空网络元数据 (不残留旧 ssid/ip/rssi)', async () => {
    esp32Ws.close();
    esp32Ws = null;
    // 等 server 侧 close 事件清掉 deviceMeta (close 是异步触发的)
    await new Promise(r => setTimeout(r, 300));

    const r = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal('ssid' in r.body.data, false);
    assert.equal('ip' in r.body.data, false);
    assert.equal('rssi' in r.body.data, false);
  });
});
