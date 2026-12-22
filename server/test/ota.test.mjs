/* ================================================================== */
/*  OTA 远程固件升级契约测试 */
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

  // 语义（2026-12-01 修订）：校验失败一律安全降级为 null「视为未部署固件」
  // 而非上抛——发版半成品绝不能带瘫 /device 等只读接口；负缓存防警告刷屏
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
      assert.equal(otaStore.getManifest(), null, `expect null for ${name}`);
    });
  }

  it('size 与磁盘文件不一致 → 安全降级 null（发版半成品）', () => {
    const bin = Buffer.alloc(4096, 0xcd);
    writeFileSync(join(unitDir, 'mismatch-1.1.1.bin'), bin);
    writeFileSync(join(unitDir, 'manifest.json'), JSON.stringify({
      version: '1.1.1', file: 'mismatch-1.1.1.bin', size: bin.length + 1, sha256: 'a'.repeat(64),
    }));
    assert.equal(otaStore.getManifest(), null);
  });

  it('manifest.json 指向不存在的 bin → 安全降级 null（发版脚本半成品）', () => {
    writeFileSync(join(unitDir, 'manifest.json'), JSON.stringify({
      version: '1.1.2', file: 'ghost-1.1.2.bin', size: 100, sha256: 'a'.repeat(64),
    }));
    assert.equal(otaStore.getManifest(), null);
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
  let fwPublishedAt;
  const FW_VERSION_NEW = '1.1.0';
  const FW_VERSION_OLD = '1.0.0';

  before(async () => {
    dataDir = makeDataDir('babycry-ota-');
    firmwareDir = join(dataDir, 'firmware');
    mkdirSync(firmwareDir, { recursive: true });
    fwBin = Buffer.alloc(96 * 1024);
    for (let i = 0; i < fwBin.length; i++) fwBin[i] = i & 0xff;
    fwSha256 = createHash('sha256').update(fwBin).digest('hex');
    fwPublishedAt = Date.now();
    writeFileSync(join(firmwareDir, 'baby_cry_detector-1.1.0.bin'), fwBin);
    writeFileSync(join(firmwareDir, 'manifest.json'), JSON.stringify({
      version: FW_VERSION_NEW,
      file: 'baby_cry_detector-1.1.0.bin',
      size: fwBin.length,
      sha256: fwSha256,
      notes: 'OTA 契约测试固件',
      publishedAt: fwPublishedAt,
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

  it('设备上报 1.0.0 → firmwareUpdate 返回 1.1.0 与 size/notes/publishedAt', async () => {
    await sendDeviceInfo(FW_VERSION_OLD);
    const r = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(r.body.data.fwVersion, FW_VERSION_OLD);
    assert.deepEqual(r.body.data.firmwareUpdate, {
      version: FW_VERSION_NEW,
      notes: 'OTA 契约测试固件',
      size: fwBin.length,
      publishedAt: fwPublishedAt,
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

  /* 陈旧 failed 自动收敛（2026-12-05 真机 bug 的回归测试）：
   * 局域网直推不经过本状态机，直推完成时状态机可能还停在上一轮的 failed。
   * 若只在 isBusy() 时收敛，failed 会永久卡住，让 App 每次读到陈旧失败态、
   * 在设备已经升级成功的情况下误报「升级未能完成」。 */
  it('陈旧 failed 遇设备带「达到或超过目标」的版本重连 → 静默复位 idle（不伪造 done）', async () => {
    // 造一个 failed：触发后不等下载，等 2s 无响应看门狗（子进程 env 2000ms）
    await sendDeviceInfo(FW_VERSION_OLD);
    const r = await jsonPost(server.base, '/api/baby/ota/trigger', {}, authed(ownerToken));
    assert.equal(r.status, 200);
    await sleep(2500);
    let st = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(st.body.data.otaState.state, 'failed');
    assert.equal(st.body.data.otaState.targetVersion, FW_VERSION_NEW);

    // 设备用「比目标更高」的版本重连（直推把版本推过了目标的情形）
    await sendDeviceInfo('1.2.0');
    st = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    /* 非进行中的陈旧态必须复位成 idle，而不是 done：
     * 广播 done 会带着过时的 targetVersion 发给 App，等于伪造一次成功升级。 */
    assert.equal(st.body.data.otaState.state, 'idle', '陈旧 failed 必须被复位，不得卡住');
    assert.equal(st.body.data.otaState.targetVersion, null, 'targetVersion 必须清空');
    assert.equal(st.body.data.otaState.error, null);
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

  /* ---------------- 局域网直推通道的服务端支撑（2026-12-05） ----------------
   * 直推本身跑在板子侧（/ota/* 端点），服务端只提供两件事：
   *   1. Range 分段拉取固件 —— 手机下到本地时能报真实进度/速度
   *   2. manifest（含 sha256）—— 板子终检的入参，App 不能靠猜
   * 二者都必须只读、不推进 OTA 状态机（状态机语义只属于设备下载）。 */

  it('Range 分段拉取：206 + Content-Range，字节切片正确', async () => {
    const res = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': 'bytes=1000-1999' },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-length'), '1000');
    assert.equal(res.headers.get('content-range'), `bytes 1000-1999/${fwBin.length}`);
    const part = Buffer.from(await res.arrayBuffer());
    assert.equal(part.length, 1000);
    assert.ok(part.equals(fwBin.subarray(1000, 2000)), 'Range 切片必须与原文件逐字节一致');
  });

  it('Range 尾段（末字节）与越界请求', async () => {
    const tail = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': `bytes=${fwBin.length - 10}-` },
    });
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get('content-length'), '10');
    const buf = Buffer.from(await tail.arrayBuffer());
    assert.ok(buf.equals(fwBin.subarray(fwBin.length - 10)));

    // 起址超出文件长度 → 416（不能让 App 拿到空 200 误判成功）
    const bad = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': `bytes=${fwBin.length + 5}-` },
    });
    assert.equal(bad.status, 416);
  });

  it('Range 越界 416 必须带 Content-Range: bytes */<size>', async () => {
    const bad = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': `bytes=${fwBin.length + 5}-` },
    });
    assert.equal(bad.status, 416);
    // 没有这个头，客户端无从得知真实长度，重试策略会一路错下去
    assert.equal(bad.headers.get('content-range'), `bytes */${fwBin.length}`);
  });

  it('Range 响应带 ETag（= 镜像 sha256），整包与分段一致', async () => {
    const part = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': 'bytes=0-99' },
    });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('etag'), `"${fwSha256}"`);
    await part.arrayBuffer();

    const whole = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN },
    });
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('etag'), `"${fwSha256}"`);
    await whole.arrayBuffer();
  });

  it('Range 头带前导空白也能识别（trim 后判断）', async () => {
    const res = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': ' bytes=0-99' },
    });
    assert.equal(res.status, 206);
    await res.arrayBuffer();
  });

  it('Range 请求不推进 OTA 状态机（只读语义）', async () => {
    // 先复位到一个确定态：触发一次但不等下载
    await sendDeviceInfo(FW_VERSION_OLD);
    const before = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    const stateBefore = before.body.data.otaState.state;
    await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': 'bytes=0-999' },
    }).then(r => r.arrayBuffer());
    const after = await requestJson(server.base, '/api/baby/device', authed(ownerToken));
    assert.equal(after.body.data.otaState.state, stateBefore, 'Range 拉取不得改变 otaState');
  });

  it('Range 拉取不占用设备下载的防重入标志（可与设备下载并存）', async () => {
    // 首次 Range 不占 downloadInFlight：连续两次都应成功（设备整包下载才独占）
    const a = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': 'bytes=0-99' },
    });
    const b = await fetch(`${server.base}/api/ota/firmware.bin`, {
      headers: { 'x-api-key': DEVICE_TOKEN, 'Range': 'bytes=100-199' },
    });
    assert.equal(a.status, 206);
    assert.equal(b.status, 206);
    await a.arrayBuffer();
    await b.arrayBuffer();
  });

  it('GET /api/baby/ota/manifest：owner 可读且 sha256 与镜像一致', async () => {
    const r = await requestJson(server.base, '/api/baby/ota/manifest', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.version, FW_VERSION_NEW);
    assert.equal(r.body.data.size, fwBin.length);
    assert.equal(r.body.data.sha256, fwSha256);
  });

  it('GET /api/baby/ota/manifest：匿名/member 拿不到（ownerGuard）', async () => {
    const anon = await requestJson(server.base, '/api/baby/ota/manifest');
    assert.equal(anon.status, 401);
    const member = await requestJson(server.base, '/api/baby/ota/manifest', authed(memberToken));
    assert.equal(member.status, 403);
  });

  /* 设备令牌下发（2026-12-05）：直推需要它做板侧鉴权，而已配网手机的本机
   * 缓存可能压根没有这个键（真机实证：直推恒被「本机无设备令牌」跳过）。
   * 端点只对 owner 开放 —— member 同住也不给，最小权限。 */

  it('GET /api/baby/device-token：owner 可取回与 env 一致的令牌', async () => {
    const r = await requestJson(server.base, '/api/baby/device-token', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.token, DEVICE_TOKEN);
  });

  it('GET /api/baby/device-token：响应带 Cache-Control: no-store（主密钥不得被缓存）', async () => {
    // 用原生 fetch：requestJson 只回 {status, body}，取不到响应头
    // authed() 返回的是 {headers:{...}}，这里要直接展开成 fetch 的 options
    const res = await fetch(`${server.base}/api/baby/device-token`, authed(ownerToken));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    await res.arrayBuffer();
  });

  it('GET /api/baby/device-token：匿名 401 / member 403', async () => {
    const anon = await requestJson(server.base, '/api/baby/device-token');
    assert.equal(anon.status, 401);
    const member = await requestJson(server.base, '/api/baby/device-token', authed(memberToken));
    assert.equal(member.status, 403);
  });

  it('GET /api/baby/device-token 不泄露其它 env（只回 token 一个字段）', async () => {
    const r = await requestJson(server.base, '/api/baby/device-token', authed(ownerToken));
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body.data), ['token']);
  });
});
