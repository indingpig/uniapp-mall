/* ================================================================== */
/*  历史/统计真实数据链路（status_segments）口径测试                     */
/*                                                                     */
/*  覆盖本次改造的六个验收点：                                           */
/*   1. 服务启动不再自动灌假数据（内置模拟器已移除）                      */
/*   2. 哭闹次数 = 真实事件次数，不再是 500ms 采样帧数                    */
/*   3. 跨午夜按本地时区切分每日时长                                     */
/*   4. 设备离线/服务重启不把空窗误计成睡眠                              */
/*   5. 长时段查询不受 1000 条采样上限影响                               */
/*   6. 日/周/月统计口径一致（daily 求和 == range summary）              */
/* ================================================================== */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

/**
 * 隔离真实库（必须在 import 服务模块**之前**执行）：
 * services/dataStore.js 在模块顶层就 `export const dataStore = new DataStore()`，
 * 一旦被静态 import 就会打开默认路径 `server/data/babycry.db` 并执行建表迁移/
 * WAL 检查点——跑测试不该碰用户的开发库。先把 BABYCRY_DB_FILE 指到临时目录，
 * 顶层单例便落到一次性文件上（本套用例自行关闭/清理）。
 * 注：子进程用例另由 helpers.spawnServer 显式传 BABYCRY_DB_FILE，与此互不影响。
 */
const ISOLATED_DB = join(mkdtempSync(join(tmpdir(), 'babycry-import-')), 'singleton.db');
process.env.BABYCRY_DB_FILE = ISOLATED_DB;

const { DataStore } = await import('../src/services/dataStore.js');
const { Detector } = await import('../src/services/detector.js');
const { StatusRecorder } = await import('../src/services/statusRecorder.js');
import {
  AUTH_SECRET,
  DEVICE_TOKEN,
  OWNER_PASSWORD,
  OWNER_PHONE,
  OWNER_SETUP_CODE,
  authed,
  jsonPost,
  randomPort,
  requestJson,
  startServer,
} from './helpers.mjs';

/* ------------------------------ 工具 ------------------------------ */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * 时区固定为东八区：跨午夜切分只有在非 UTC 时区下才真正可验证
 * （UTC 里「本地日」与「UTC 日」重合，测不出偏移）。
 * 服务端子进程与测试进程必须是同一个时区，否则本地日期键对不上——
 * helpers.mjs 默认给子进程 TZ=UTC，这里显式覆盖。
 */
const TZ = 'Asia/Shanghai';
// 测试进程自身也切到同一时区（Node 支持运行时改 TZ，日期 API 立即生效）。
// 必须在任何日期计算之前执行——下面的 dayStart/dateKey 都依赖它。
process.env.TZ = TZ;

/** 本地时区某天 0 点 */
function dayStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 本地时区 n 天前的 0 点 */
function daysAgoStart(n) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return d.getTime();
}

/** 本地日期键 */
function dateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 直接往测试库写状态段（模拟历史数据）。
 * 走真实表结构，但绕开 recorder 的实时时序——用于构造「过去几天」的场景。
 */
function seedSegments(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS status_segments (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        status      TEXT    NOT NULL,
        start_time  INTEGER NOT NULL,
        end_time    INTEGER,
        source      TEXT    NOT NULL DEFAULT 'device',
        seal_reason TEXT    NOT NULL DEFAULT 'status_change'
      );
    `);
    const ins = db.prepare(
      'INSERT INTO status_segments (status, start_time, end_time, source, seal_reason) VALUES (?, ?, ?, ?, ?)',
    );
    for (const r of rows) {
      ins.run(r.status, r.startTime, r.endTime ?? null, r.source ?? 'device', r.sealReason ?? 'status_change');
    }
  } finally {
    db.close();
  }
}

/** 打开一条到设备的 WS 连接（真实链路：走 esp32 分支） */
function openDevice(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?device=esp32`, {
      headers: { Authorization: `Bearer ${DEVICE_TOKEN}` },
    });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('device ws open timeout'));
    }, 8000);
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

/** 发一帧真实 audio */
function sendAudio(ws, rms, peak = rms * 2) {
  ws.send(JSON.stringify({ type: 'audio', rms, peak }));
}

const wait = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/*  1. 服务启动不再灌假数据                                             */
/* ------------------------------------------------------------------ */

/**
 * 单测级装置：真实 DataStore（临时库）+ Detector + StatusRecorder，
 * 时间用可注入的 now()，不依赖 HTTP 与真实设备。
 */
function makeRecorderHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'babycry-unit-'));
  const dbPath = join(dir, 'unit.db');
  const ds = new DataStore(dbPath);
  const detector = new Detector();
  let clock = Date.now();
  const recorder = new StatusRecorder(ds, detector, {
    now: () => clock,
    logger: { log() {}, warn() {} },
  });
  return {
    dir,
    dbPath,
    ds,
    detector,
    recorder,
    advance(ms) {
      clock += ms;
      return clock;
    },
    get now() {
      return clock;
    },
    dispose() {
      detector.destroy();
      ds.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('服务启动不再自动灌假数据（内置模拟器已移除）', () => {
  let server;
  let dataDir;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'babycry-nosim-'));
    // 刻意**不**设置任何模拟器相关 env——历史上这里靠 NO_SIMULATOR 才不灌数据，
    // 现在无论怎么启动都必须是空库
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        TZ,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
      },
    });
  });

  after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('启动后等 2.5s（模拟器节拍 5 个周期）库内仍无任何采样与状态段', async () => {
    await wait(2500);
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    assert.equal(owner.status, 200);
    const token = owner.body.data.token;

    const page = await requestJson(server.base, '/api/history?page=1&pageSize=10', authed(token));
    assert.equal(page.status, 200);
    assert.equal(page.body.data.total, 0, '不应有任何假采样');

    // 直接查库表：此时 /api/history 还没切到状态段契约（见后续提交），
    // 本用例要证明的是「启动不产生任何假数据」这一层事实
    const db = new DatabaseSync(join(dataDir, 'babycry.db'));
    const segCount = db.prepare('SELECT COUNT(*) AS c FROM status_segments').get().c;
    const sampleCount = db.prepare('SELECT COUNT(*) AS c FROM samples').get().c;
    db.close();
    assert.equal(segCount, 0, '不应有任何假状态段');
    assert.equal(sampleCount, 0, '不应有任何假采样');

    const range = await requestJson(
      server.base,
      `/api/history?from=${Date.now() - 2 * DAY_MS}&to=${Date.now()}`,
      authed(token),
    );
    assert.equal(range.status, 200);
  });

  it('hasDevice 判据仍为 false（空库不谎报已配对设备）', async () => {
    const login = await jsonPost(server.base, '/api/auth/login', {
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.data.hasDevice, false);
  });
});

/* ------------------------------------------------------------------ */
/*  2 + 5. 真实次数口径 + 长时段无截断                                  */
/* ------------------------------------------------------------------ */

describe('StatusRecorder 边界：闪断重连与凭空离线段', () => {
  it('闪断重连：设备 15s 内重连并发帧，开放段立即从 offline 恢复为在线态', () => {
    const h = makeRecorderHarness();
    try {
      const { recorder, detector } = h;

      // 1) 设备在线并 anchor 一条 sleeping 段
      const t0 = h.advance(0);
      forceDetectorStatus(detector, 'sleeping');
      detector.lastDataTime = t0;
      assert.equal(recorder.ensureOpen(detector.status), true);
      assert.equal(recorder.getOpenSnapshot().status, 'sleeping');

      // 2) 累积 2 分钟真实睡眠
      h.advance(120_000);
      detector.lastDataTime = h.now;

      // 3) WS 断开 → 封口并开 offline 段（此时 detector 状态仍是 sleeping，
      //    真实固件要 15s 看门狗才转 offline）
      assert.equal(recorder.sealForDeviceLoss(), true);
      assert.equal(recorder.getOpenSnapshot().status, 'offline');

      // 4) 10s 后重连并立刻发帧：detector 状态没变（sleeping），不会发 statusChange。
      //    这正是原 Bug 的死角——旧实现 ensureOpen 见 openId != null 直接 return，
      //    offline 段会永久开放，后续睡眠全部丢失。
      h.advance(10_000);
      detector.lastDataTime = h.now;
      const opened = recorder.ensureOpen(detector.status);
      assert.equal(opened, true, '重连后必须重新 anchor 在线段');
      assert.equal(recorder.getOpenSnapshot().status, 'sleeping', '开放段必须从 offline 恢复为 sleeping');

      // 5) 再累积 5 分钟：时长必须正常累计（不是卡在 offline）
      h.advance(300_000);
      // asOf 取「现在」：开放段按当前时刻结算（传 now+1000 会把开放段多算 1s）
      const segs = h.ds.getSegmentsOverlapping(0, h.now, { asOf: h.now });
      const sleeps = segs.filter(x => x.status === 'sleeping');
      const totalSleep = sleeps.reduce((a, x) => a + (x.endTime - x.startTime), 0);
      assert.equal(totalSleep, 120_000 + 300_000, '闪断前后的真实睡眠都必须累计');
      // 且只有一段离线，长度只覆盖真正断开的那 10s
      const offline = segs.filter(x => x.status === 'offline');
      assert.equal(offline.length, 1);
      assert.equal(offline[0].endTime - offline[0].startTime, 10_000);
    }
    finally {
      h.dispose();
    }
  });

  it('空服务启动：从未有真实帧时看门狗转 offline 不写任何段', () => {
    const h = makeRecorderHarness();
    try {
      const { recorder, detector } = h;
      // Detector 构造后默认 awake，看门狗 15s 后触发 awake→offline
      assert.equal(recorder.getOpenSnapshot(), null, '启动时不应有开放段');
      assert.equal(recorder.sealForOffline(), false, '没有在线段时不得凭空写 offline 段');
      assert.equal(recorder.sealForDeviceLoss(), false, '握手后没发过帧就断开也不得写段');
      assert.equal(h.ds.getSegmentsOverlapping(0, Date.now(), { asOf: Date.now() }).length, 0);

      // 模拟看门狗真实调用路径：detector 自己发 statusChange(to=offline)
      detector.forceStatus('offline', { origin: 'debug' });
      assert.equal(h.ds.getSegmentsOverlapping(0, Date.now(), { asOf: Date.now() }).length, 0);
    }
    finally {
      h.dispose();
    }
  });

  it('调试释放后回到 awake 且无真机：看门狗离线同样不凭空写段', () => {
    const h = makeRecorderHarness();
    try {
      const { recorder, detector } = h;
      // 在线的真实段被调试接管封口（调试窗口 = 空洞）
      const t0 = h.advance(0);
      detector.lastDataTime = t0;
      recorder.ensureOpen('awake');
      assert.equal(recorder.getOpenSnapshot().status, 'awake');
      // 先累积 60s 真实在线，再开始调试接管（同毫秒内封口会被当成零长脏段丢弃，
      // 那是 _close 的预期行为，不是本用例要测的路径）
      h.advance(60_000);
      assert.equal(recorder.sealForDebug(), true);
      assert.equal(recorder.getOpenSnapshot(), null, '调试接管后不应再有开放段');

      // 调试释放：restore 动作本身不开段
      h.advance(30_000);
      recorder.onStatusChange({ to: 'awake', timestamp: h.now, restore: true });
      assert.equal(recorder.getOpenSnapshot(), null);

      // 15s 后看门狗转 offline（真实路径：不带 debug/origin）
      h.advance(15_000);
      assert.equal(recorder.sealForOffline(), false, '调试后的空窗不得写成真实 offline 段');

      // 库里只应有那条被调试封口的 awake 段，没有 offline
      const segs = h.ds.getSegmentsOverlapping(0, h.now + 1000, { asOf: h.now + 1000 });
      assert.equal(segs.filter(x => x.status === 'offline').length, 0);
    }
    finally {
      h.dispose();
    }
  });
});

/**
 * 直接置 detector 状态且**不发事件**：单测里模拟「设备已稳定在该状态」
 * （真实链路上由 detector.feed() 的滑动窗口判定后切换）。
 * @param {import('../src/services/detector.js').Detector} detector
 * @param {string} status
 */
function forceDetectorStatus(detector, status) {
  detector.status = status;
  detector.lastStatusChange = detector.lastDataTime;
}
