/* ================================================================== */
/*  OTA 远程固件升级契约测试（方案-OTA远程固件升级施工计划.md 阶段 1）    */
/*                                                                     */
/*  覆盖：manifest 校验与路径穿越拦截、compareSemver、GET /device        */
/*        版本比对（有更新/已最新/旧固件无版本号）、POST ota/trigger     */
/*        （owner 成功 / member 403 / 离线 503 / 无更新 404 / 并发 409）、*/
/*        GET /api/ota/firmware.bin（无/错令牌与家人 token 401、正确令牌 */
/*        流式下载 + 字节一致 + WS otaProgress 广播）、新版本 deviceInfo  */
/*        上线收敛 done、两类超时收敛 failed。                           */
/*                                                                     */
/*  测试隔离红线：单元块先设 FIRMWARE_DIR/FAMILY_DATA_FILE 再动态 import */
/*  （单例路径在模块加载时定格）；契约块经子进程 env 隔离。绝不动本地     */
/*  真实 server/firmware 与 data 文件。                                  */
/*  运行：cd server && pnpm test（node --test）                          */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import {
  AUTH_SECRET,
  DEVICE_TOKEN,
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

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ================================================================== */
/*  A. otaStore 单元：manifest 校验 / 版本比对（进程内 + 临时目录隔离）   */
/* ================================================================== */

describe('OTA otaStore 单元 · manifest 校验与版本比对', () => {
  const unitDir = join(tmpdir(), `babycry-ota-unit-${Date.now()}`);
  let otaStore;

  before(async () => {
    mkdirSync(unitDir, { recursive: true });
    // 红线：env 必须先于动态 import —— FIRMWARE_DIR/FAMILY_DATA_FILE 都在
    // 模块加载时定格，晚了就读到开发者真实路径
    process.env.FIRMWARE_DIR = unitDir;
    process.env.FAMILY_DATA_FILE = join(unitDir, 'family.json');
    ({ ...otaStore } = await import('../src/services/otaStore.js'));
  });

  after(() => {
    delete process.env.FIRMWARE_DIR;
    delete process.env.FAMILY_DATA_FILE;
    rmSync(unitDir, { recursive: true, force: true });
  });

  /** 写一组 manifest+bin（bin 大小随 seed 变化，避免同毫秒写入 mtime 缓存键碰撞）。
   *  file 名含穿越/路径时只写 manifest 不落 bin——字段校验在 stat 之前，应报业务码 */
  function writeCase(seed, manifest) {
    const finalManifest = { size: 2048 + seed, ...manifest };
    const safeFile = /^[a-zA-Z0-9._-]+\.bin$/.test(finalManifest.file ?? '')
      ? finalManifest.file
      : null;
    if (safeFile) {
      writeFileSync(join(unitDir, safeFile), Buffer.alloc(2048 + seed, seed & 0xff));
    }
    writeFileSync(join(unitDir, 'manifest.json'), JSON.stringify(finalManifest));
  }

  it('compareSemver：逐段数值比较', () => {
    assert.equal(otaStore.compareSemver('1.0.0', '1.0.0'), 0);
    assert.equal(otaStore.compareSemver('1.0.1', '1.0.0'), 1);
    assert.equal(otaStore.compareSemver('1.1.9', '1.2.0'), -1);
    assert.equal(otaStore.compareSemver('2.0.0', '1.99.99'), 1);
    assert.throws(() => otaStore.compareSemver('1.0', '1.0.0'));
  });

  it('无 manifest.json → getManifest 返回 null（未发过版是正常业务态）', () => {
    assert.equal(otaStore.getManifest(), null);
  });

  it('合法 manifest + bin → 返回归一化清单', () => {
    const bin = Buffer.alloc(4096, 0xab);
    writeFileSync(join(unitDir, 'baby_cry_detector-1.1.0.bin'), bin);
    writeFileSync(join(unitDir, 'manifest.json'), JSON.stringify({
      version: '1.1.0',
      file: 'baby_cry_detector-1.1.0.bin',
      size: bin.length,
      sha256: createHash('sha256').update(bin).digest('hex'),
      notes: '支持远程 OTA 升级',
      publishedAt: 1_764_556_800_000,
    }));
    const m = otaStore.getManifest();
    assert.equal(m.version, '1.1.0');
    assert.equal(m.size, 4096);
    assert.equal(m.notes, '支持远程 OTA 升级');
  });

  const badCases = [
    ['version 非语义化版本', { version: '1.0', file: 'baby_cry_detector-1.1.0.bin', sha256: 'a'.repeat(64) }],
    ['file 路径穿越 ..', { version: '1.1.1', file: '../evil.bin', sha256: 'a'.repeat(64) }],
    ['file 多层路径', { version: '1.1.1', file: 'sub/dir.bin', sha256: 'a'.repeat(64) }],
    ['file 非 .bin 后缀', { version: '1.1.1', file: 'evil.txt', sha256: 'a'.repeat(64) }],
    ['sha256 非 64 位小写 hex', { version: '1.1.1', file: 'baby_cry_detector-1.1.0.bin', sha256: 'ABCDEF'.padEnd(64, '0') }],
    ['size 超过 3MB 槽上限', { version: '1.1.1', file: 'baby_cry_detector-1.1.0.bin', sha256: 'a'.repeat(64), size: 3 * 1024 * 1024 + 1 }],
  ];
  for (const [name, patch] of badCases) {
    it(`manifest 校验拒绝：${name}`, () => {
      writeCase(badCases.findIndex(([n]) => n === name) + 7, patch);
      assert.throws(
        () => otaStore.getManifest(),
        (err) => err.code === 'OTA_MANIFEST_INVALID',
        `expected OTA_MANIFEST_INVALID for ${name}`,
      );
    });
  }

  it('size 与磁盘文件不一致 → 拦截（发版半成品）', () => {
    const bin = Buffer.alloc(4096, 0xcd);
    writeFileSync(join(unitDir, 'mismatch-1.1.1.bin'), bin);
    writeFileSync(join(unitDir, 'manifest.json'), JSON.stringify({
      version: '1.1.1', file: 'mismatch-1.1.1.bin', size: bin.length + 1, sha256: 'a'.repeat(64),
    }));
    assert.throws(
      () => otaStore.getManifest(),
      (err) => err.code === 'OTA_MANIFEST_INVALID',
    );
  });

  it('manifest.json 指向不存在的 bin → 报错（发版脚本半成品被拦截）', () => {
    writeFileSync(join(unitDir, 'manifest.json'), JSON.stringify({
      version: '1.1.2', file: 'ghost-1.1.2.bin', size: 100, sha256: 'a'.repeat(64),
    }));
    assert.throws(
      () => otaStore.getManifest(),
      (err) => err.code === 'ENOENT' || err.code === 'OTA_MANIFEST_INVALID',
    );
  });

  it('getAvailableUpdate：空/非法版本不误报，仅更高版本返回清单', () => {
    // 当前文件里的 manifest 是 ghost（bin 缺失）→ 先写回合法版本
    const bin = Buffer.alloc(4096, 0xab);
    writeFileSync(join(unitDir, 'baby_cry_detector-1.1.0.bin'), bin);
    writeFileSync(join(unitDir, 'manifest.json'), JSON.stringify({
      version: '1.1.0', file: 'baby_cry_detector-1.1.0.bin', size: bin.length, sha256: 'b'.repeat(64),
    }));
    assert.equal(otaStore.getAvailableUpdate(''), null);
    assert.equal(otaStore.getAvailableUpdate('garbage'), null);
    assert.equal(otaStore.getAvailableUpdate('1.0.0').version, '1.1.0');
    assert.equal(otaStore.getAvailableUpdate('1.1.0'), null);
    assert.equal(otaStore.getAvailableUpdate('2.0.0'), null);
  });
});

/* ================================================================== */
/*  B. 契约：trigger / 下载 / 进度广播 / done / 超时（子进程隔离）       */
/* ================================================================== */

describe('OTA 契约 · trigger 与固件下载全链路', () => {
  let server;
  let dataDir;
  let firmwareDir;
  let ownerToken;
  let memberToken;
  let esp32Ws = null;
  let appWs = null;
  const appFrames = [];
  /** 测试固件（96KB 确定性字节流）与其哈希 */
  let fwBin;
  let fwSha256;
  const FW_VERSION_NEW = '1.1.0';
  const FW_VERSION_OLD = '1.0.0';

  before(async () => {
    dataDir = makeDataDir('babycry-ota-');
    firmwareDir = join(dataDir, 'firmware');
    mkdirSync(firmwareDir, { recursive: true });
    fwBin = Buffer.alloc(96 * 1024);
    for (let i = 0; i < fwBin.length; i++) fwBin[i] = i & 0xff;
    fwSha256 = createHash('sha256').update(fwBin).digest('hex');
    writeFileSync(join(firmwareDir, 'baby_cry_detector-1.1.0.bin'), fwBin);
    writeFileSync(join(firmwareDir, 'manifest.json'), JSON.stringify({
      version: FW_VERSION_NEW,
      file: 'baby_cry_detector-1.1.0.bin',
      size: fwBin.length,
      sha256: fwSha256,
      notes: 'OTA 契约测试固件',
      publishedAt: Date.now(),
    }));
    // 超时用小值（子进程 otaStore 模块加载时读取）：响应 2s / 重启 4s
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        FIRMWARE_DIR: firmwareDir,
        OTA_DEVICE_RESPONSE_TIMEOUT_MS: '2000',
        OTA_REBOOT_TIMEOUT_MS: '4000',
      },
    });
    const owner = await registerOwner(server.base, { name: '爸爸' });
    ownerToken = owner.token;
    const jc = await jsonPost(server.base, '/api/family/join-code', {}, authed(ownerToken));
    const member = await jsonPost(server.base, '/api/family/join', { code: jc.body.data.code, name: '奶奶' });
    memberToken = member.body.data.token;
  });

  after(() => {
    esp32Ws?.close();
    appWs?.close();
    server.close();
    removeDataDir(dataDir);
  });

  const port = () => new URL(server.base).port;

  /** 模拟 ESP32 WS（设备令牌经 x-api-key） */
  function connectEsp32() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port()}/ws?client=esp32`, {
        headers: { 'x-api-key': DEVICE_TOKEN },
      });
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('esp32 ws timeout')); }, 5000);
      ws.on('open', () => { clearTimeout(timer); resolve(ws); });
      ws.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
  }

  /** 持家人 token 的 App WS，持续收集广播帧（otaProgress 断言用） */
  function connectApp() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port()}/ws?ftoken=${ownerToken}`);
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('app ws timeout')); }, 5000);
      ws.on('open', () => { clearTimeout(timer); resolve(ws); });
      ws.on('message', (raw) => appFrames.push(JSON.parse(raw.toString())));
      ws.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
  }

  /** 等待 app 广播帧里出现满足条件的 otaProgress */
  async function waitForProgress(pred, timeoutMs = 4000, label = 'otaProgress') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = appFrames.find(f => f.type === 'otaProgress' && pred(f));
      if (hit) return hit;
      await sleep(50);
    }
    assert.fail(`${label} frame not received in ${timeoutMs}ms`);
  }

  /** 设备上报 deviceInfo（可带 fwVersion）并稍候生效 */
  async function sendDeviceInfo(fwVersion) {
    const payload = { type: 'deviceInfo', ssid: '测试网络', ip: '192.0.2.10', rssi: -58 };
    if (fwVersion !== undefined) payload.fwVersion = fwVersion;
    esp32Ws.send(JSON.stringify(payload));
    // 先发一帧 audio 维持确定在线态（15s 离线判据不依赖测试速度）
    esp32Ws.send(JSON.stringify({ type: 'audio', rms: 10, peak: 20 }));
    await sleep(200);
  }

  it('member 调 trigger → 403 FORBIDDEN（角色门控先于一切业务检查）', async () => {
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(memberToken));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'FORBIDDEN');
  });

  it('owner 但设备离线 → 503 DEVICE_OFFLINE', async () => {
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'DEVICE_OFFLINE');
  });

  it('设备在线但未上报 fwVersion → /device 无固件更新对象（旧固件不误报）', async () => {
    esp32Ws = await connectEsp32();
    await sendDeviceInfo();   // 不带 fwVersion：模拟未升级过的存量固件
    const r = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.isOnline, true);
    assert.equal(r.body.data.firmwareUpdate, null);
    assert.equal(r.body.data.otaState.state, 'idle');
    assert.equal('fwVersion' in r.body.data, false);
  });

  it('设备上报 1.0.0 → firmwareUpdate 返回 1.1.0 与 size/notes', async () => {
    await sendDeviceInfo(FW_VERSION_OLD);
    const r = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(r.body.data.fwVersion, FW_VERSION_OLD);
    assert.deepEqual(r.body.data.firmwareUpdate, {
      version: FW_VERSION_NEW,
      notes: 'OTA 契约测试固件',
      size: fwBin.length,
    });
  });

  it('设备已是最新版本 → firmwareUpdate 为 null', async () => {
    await sendDeviceInfo(FW_VERSION_NEW);
    const r = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(r.body.data.firmwareUpdate, null);
  });

  it('已是最新时 owner 触发 → 404 NO_FIRMWARE_UPDATE', async () => {
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 404);
    assert.equal(r.body.code, 'NO_FIRMWARE_UPDATE');
    await sendDeviceInfo(FW_VERSION_OLD);   // 恢复旧版本，供后续触发用
  });

  it('owner 触发成功：设备收到 ota_update（含 version/size/sha256），App 收到 triggered', async () => {
    appWs = await connectApp();
    const cmdReceived = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ota_update cmd not received')), 5000);
      esp32Ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'cmd' && msg.cmd === 'ota_update') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.accepted, true);
    assert.equal(r.body.data.version, FW_VERSION_NEW);

    const cmd = await cmdReceived;
    assert.equal(cmd.version, FW_VERSION_NEW);
    assert.equal(cmd.size, fwBin.length);
    assert.equal(cmd.sha256, fwSha256);

    const frame = await waitForProgress(f => f.state === 'triggered' && f.version === FW_VERSION_NEW);
    assert.equal(frame.percent, 0);
  });

  it('升级中并发触发 → 409 OTA_IN_PROGRESS（防重复）', async () => {
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'OTA_IN_PROGRESS');
  });

  it('固件下载鉴权：无令牌/错令牌/家人 token 一律 401（家人 token 拿不到固件）', async () => {
    const noToken = await fetch(`${server.base}/api/ota/firmware.bin`);
    assert.equal(noToken.status, 401);
    const badToken = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': 'wrong-token-0000000000000000000000000000000' },
    });
    assert.equal(badToken.status, 401);
    const familyToken = await fetch(`${server.base}/api/ota/firmware.bin`, authed(ownerToken));
    assert.equal(familyToken.status, 401);
  });

  it('正确设备令牌流式下载：字节一致、头齐全，进度广播 downloading→rebooting', async () => {
    const res = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(res.headers.get('content-length'), String(fwBin.length));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, fwBin.length);
    assert.ok(body.equals(fwBin), 'downloaded bytes must match firmware file');

    const dl = await waitForProgress(f => f.state === 'downloading' && f.percent > 0, 3000, 'downloading');
    assert.ok(dl.percent <= 100);
    const rb = await waitForProgress(f => f.state === 'rebooting', 3000, 'rebooting');
    assert.equal(rb.percent, 100);
  });

  it('升级中设备以目标版本重连 → 广播 done，/device otaState 收敛 done 且更新条消失', async () => {
    await sendDeviceInfo(FW_VERSION_NEW);
    const frame = await waitForProgress(f => f.state === 'done' && f.version === FW_VERSION_NEW, 3000, 'done');
    assert.equal(frame.percent, 100);
    const r = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(r.body.data.otaState.state, 'done');
    assert.equal(r.body.data.firmwareUpdate, null);
  });

  it('下载发起后设备始终不拉取 → 超时收敛 failed (device_no_response)', async () => {
    await sendDeviceInfo(FW_VERSION_OLD);
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 200);
    // 不发起下载，等 2s 响应看门狗（子进程 env OTA_DEVICE_RESPONSE_TIMEOUT_MS=2000）
    await sleep(2500);
    const st = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(st.body.data.otaState.state, 'failed');
    assert.equal(st.body.data.otaState.error, 'device_no_response');
  });

  it('下载完成后设备迟迟不以新版本重连 → 超时收敛 failed (reboot_timeout)', async () => {
    await sendDeviceInfo(FW_VERSION_OLD);
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 200);
    const res = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN },
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();   // 完整收流 → 服务端 rebooting
    // 不上报新版本，等 4s 重启看门狗（子进程 env OTA_REBOOT_TIMEOUT_MS=4000）
    await sleep(4500);
    const st = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(st.body.data.otaState.state, 'failed');
    assert.equal(st.body.data.otaState.error, 'reboot_timeout');
  });

  it('失败后状态机可再次触发（failed 不阻断后续升级）', async () => {
    await sendDeviceInfo(FW_VERSION_OLD);
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.accepted, true);
    const dl = await waitForProgress(f => f.state === 'triggered', 3000, 're-trigger');
    assert.equal(dl.version, FW_VERSION_NEW);
  });
});
