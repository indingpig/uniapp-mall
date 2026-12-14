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

    const range = await requestJson(
      server.base,
      `/api/history?from=${Date.now() - 2 * DAY_MS}&to=${Date.now()}`,
      authed(token),
    );
    assert.equal(range.status, 200);
    assert.deepEqual(range.body.data.segments, [], '不应有任何假状态段');
    assert.equal(range.body.data.summary.sleepMs, 0);
    assert.equal(range.body.data.summary.cryCount, 0);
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

describe('真实哭闹次数与长时段查询（不受 1000 条采样上限影响）', () => {
  let server;
  let dataDir;
  let token;
  let dbPath;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'babycry-cry-'));
    dbPath = join(dataDir, 'babycry.db');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        TZ,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
        BABYCRY_DB_FILE: dbPath,
      },
    });
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    token = owner.body.data.token;
  });

  after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('哭 10 秒 = 1 次（不再是 20 个 500ms 采样帧）', async () => {
    // 锚在昨天 10:00（固定过去时刻）：避免把数据造到未来——daily 接口的窗口
    // 上界是 now，未来段会被正确排除，那样测出来的 0 次是测试自身的问题
    const t0 = daysAgoStart(1) + 10 * HOUR_MS;
    // 3 次独立哭闹，每次 10s，中间清醒 60s
    const rows = [];
    let cursor = t0;
    for (let i = 0; i < 3; i++) {
      rows.push({ status: 'awake', startTime: cursor, endTime: cursor + 60_000 });
      cursor += 60_000;
      rows.push({ status: 'crying', startTime: cursor, endTime: cursor + 10_000 });
      cursor += 10_000;
    }
    rows.push({ status: 'awake', startTime: cursor, endTime: cursor + 60_000 });
    seedSegments(dbPath, rows);

    const from = t0;
    const to = cursor + 60_000;
    const r = await requestJson(server.base, `/api/history?from=${from}&to=${to}`, authed(token));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.summary.cryCount, 3, '3 次哭闹必须计 3 次');

    const daily = await requestJson(server.base, '/api/stats/daily?days=3', authed(token));
    assert.equal(daily.status, 200);
    const day = daily.body.data.find(d => d.date === dateKey(t0));
    assert.ok(day, '造数当天必须出现在 daily 里');
    assert.equal(day.cryCount, 3, '统计页当天哭闹次数必须是真实事件次数');

    const range = await requestJson(
      server.base,
      `/api/stats/range?from=${from}&to=${to}`,
      authed(token),
    );
    assert.equal(range.status, 200);
    assert.equal(range.body.data.summary.cryCount, 3);
    assert.equal(range.body.data.cryEpisodes.length, 3);
    // 单次 10s：平均 = 最长 = 10s
    assert.equal(range.body.data.summary.cryAvgMs, 10_000);
    assert.equal(range.body.data.summary.cryMaxMs, 10_000);
  });

  it('3 天长时段：安睡 24h 精确返回，不被截断也不虚增', async () => {
    // 清空上一用例写的段，构造干净的三天场景
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    const start = daysAgoStart(2); // 前天 0 点
    const rows = [
      // 前天：安睡 8h + 清醒 16h
      { status: 'sleeping', startTime: start, endTime: start + 8 * HOUR_MS },
      { status: 'awake', startTime: start + 8 * HOUR_MS, endTime: start + 24 * HOUR_MS },
      // 昨天：安睡 10h + 清醒 14h
      { status: 'sleeping', startTime: start + 24 * HOUR_MS, endTime: start + 34 * HOUR_MS },
      { status: 'awake', startTime: start + 34 * HOUR_MS, endTime: start + 48 * HOUR_MS },
      // 今天：安睡 6h + 清醒 2h
      { status: 'sleeping', startTime: start + 48 * HOUR_MS, endTime: start + 54 * HOUR_MS },
      { status: 'awake', startTime: start + 54 * HOUR_MS, endTime: start + 56 * HOUR_MS },
    ];
    seedSegments(dbPath, rows);

    const from = start;
    const to = start + 56 * HOUR_MS;
    const r = await requestJson(server.base, `/api/history?from=${from}&to=${to}`, authed(token));
    assert.equal(r.status, 200);
    // 8 + 10 + 6 = 24h，精确到毫秒
    assert.equal(r.body.data.summary.sleepMs, 24 * HOUR_MS, '3 天累计安睡必须是 24h 整');
    assert.equal(
      r.body.data.segments.length,
      6,
      '完整状态段必须全部返回（6 段），不能被 pageSize 截断',
    );

    // 段时长的总和必须等于区间跨度（无缝无叠）
    const totalMs = r.body.data.segments.reduce((s, x) => s + x.durationMs, 0);
    assert.equal(totalMs, 56 * HOUR_MS, '段时长之和 == 区间跨度');
  });

  it('每天 500ms 一帧连续 12h 也不影响口径（状态段不看采样条数）', async () => {
    // 这个用例模拟「当天采集了 86400 条 500ms 采样」的规模：
    // 旧实现 pageSize=1000 只能看到 8.3 分钟，新实现完全不受影响
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    const start = dayStart(Date.now());
    const end = Math.min(start + 12 * HOUR_MS, Date.now());
    if (end - start < 60_000) {
      // 凌晨零点附近跑测试时区间过短，退化为跳过（不制造假失败）
      return;
    }
    seedSegments(dbPath, [{ status: 'sleeping', startTime: start, endTime: end }]);

    const r = await requestJson(
      server.base,
      `/api/history?from=${start}&to=${end}`,
      authed(token),
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.data.summary.sleepMs, end - start);
    assert.equal(r.body.data.segments.length, 1);
  });
});

/* ------------------------------------------------------------------ */
/*  3. 跨午夜切分                                                       */
/* ------------------------------------------------------------------ */

describe('跨午夜按本地时区切分每日时长', () => {
  let server;
  let dataDir;
  let token;
  let dbPath;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'babycry-midnight-'));
    dbPath = join(dataDir, 'babycry.db');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        TZ,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
        BABYCRY_DB_FILE: dbPath,
      },
    });
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    token = owner.body.data.token;
  });

  after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('23:00 → 次日 01:00 的睡眠被切成两天各 1h', async () => {
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    const yesterday = daysAgoStart(1);
    const sleepStart = yesterday + 23 * HOUR_MS; // 昨天 23:00
    const sleepEnd = sleepStart + 2 * HOUR_MS;    // 今天 01:00
    seedSegments(dbPath, [
      { status: 'awake', startTime: yesterday, endTime: sleepStart },
      { status: 'sleeping', startTime: sleepStart, endTime: sleepEnd },
      { status: 'awake', startTime: sleepEnd, endTime: sleepEnd + 60_000 },
    ]);

    const from = yesterday;
    const to = sleepEnd + 60_000;
    const r = await requestJson(server.base, `/api/stats/range?from=${from}&to=${to}`, authed(token));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.summary.sleepMs, 2 * HOUR_MS, '区间累计仍是 2h');

    const byDay = r.body.data.sleepByDay;
    const yesterdayKey = dateKey(yesterday);
    const todayKey = dateKey(sleepEnd);
    assert.equal(byDay[yesterdayKey], HOUR_MS, '昨天（23:00–24:00）记 1h');
    assert.equal(byDay[todayKey], HOUR_MS, '今天（00:00–01:00）记 1h');
  });

  it('daily 接口给出同口径的逐日睡眠（两个日期各 1h）', async () => {
    const r = await requestJson(server.base, '/api/stats/daily?days=3', authed(token));
    assert.equal(r.status, 200);
    const yesterday = new Date(daysAgoStart(1));
    const yesterdayKey = dateKey(yesterday.getTime());
    const todayKey = dateKey(Date.now());

    const y = r.body.data.find(d => d.date === yesterdayKey);
    const t = r.body.data.find(d => d.date === todayKey);
    assert.ok(y && t, '两天都应出现在 daily 里');
    assert.equal(y.sleepMs, HOUR_MS);
    assert.equal(t.sleepMs, HOUR_MS);
  });

  it('跨午夜的一次哭闹只计一次（不拆成两次）', async () => {
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    const yesterday = daysAgoStart(1);
    const cryStart = yesterday + 23 * 60 * HOUR_MS / 60 + 59 * 60_000; // 昨天 23:59
    const cryEnd = cryStart + 2 * 60_000;                              // 今天 00:01
    seedSegments(dbPath, [
      { status: 'awake', startTime: cryStart - HOUR_MS, endTime: cryStart },
      { status: 'crying', startTime: cryStart, endTime: cryEnd },
      { status: 'awake', startTime: cryEnd, endTime: cryEnd + HOUR_MS },
    ]);

    const r = await requestJson(
      server.base,
      `/api/stats/range?from=${cryStart - HOUR_MS}&to=${cryEnd + HOUR_MS}`,
      authed(token),
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.data.summary.cryCount, 1, '跨午夜哭闹只算 1 次');
    // 次数记在起点所在日
    const yesterdayKey = dateKey(cryStart);
    const todayKey = dateKey(cryEnd);
    const yDay = r.body.data.days.find(d => d.date === yesterdayKey);
    const tDay = r.body.data.days.find(d => d.date === todayKey);
    assert.equal(yDay.cryCount, 1);
    assert.equal(tDay.cryCount, 0);
  });
});

/* ------------------------------------------------------------------ */
/*  4. 离线 / 重启不误计                                                */
/* ------------------------------------------------------------------ */

describe('设备离线与服务重启不把空窗算成安睡', () => {
  let server;
  let dataDir;
  let token;
  let dbPath;
  let port;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'babycry-offline-'));
    dbPath = join(dataDir, 'babycry.db');
    port = randomPort();
    server = await startServer({
      port,
      dataDir,
      env: {
        TZ,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
        BABYCRY_DB_FILE: dbPath,
      },
    });
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    token = owner.body.data.token;
  });

  after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('设备断开后，离线空窗以 offline 段落库且不计入睡眠', async () => {
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    // 真实链路：连上设备 + 喂帧，让 recorder anchor 一条真实段
    const ws = await openDevice(port);
    for (let i = 0; i < 4; i++) {
      sendAudio(ws, 30); // 低音量 → 安静
      await wait(120);
    }

    // 断线：handler 的 close 分支应在最后一帧时刻封口并开 offline 段
    ws.close();
    await wait(600);

    const db2 = new DatabaseSync(dbPath);
    const rows = db2.prepare('SELECT status, start_time, end_time FROM status_segments ORDER BY start_time').all();
    db2.close();

    const openRows = rows.filter(r => r.end_time == null);
    assert.equal(openRows.length, 1, '断开后应恰好留下一条开放段');
    assert.equal(openRows[0].status, 'offline', '开放段必须转为 offline，而不是继续安睡');

    const r = await requestJson(
      server.base,
      `/api/history?from=${Date.now() - 2 * HOUR_MS}&to=${Date.now()}`,
      authed(token),
    );
    assert.equal(r.status, 200);
    const offlineSegs = r.body.data.segments.filter(s => s.status === 'offline');
    assert.ok(offlineSegs.length > 0, '离线区间必须以 offline 段显式出现');
    assert.ok(r.body.data.summary.offlineMs > 0, '离线时长必须被单独统计');
  });

  it('重启服务后遗留开放段被封口，停机空窗不计入任何在线时长', async () => {
    // 关键：必须模拟**崩溃**（SIGKILL）而不是优雅关闭——优雅关闭会把段就地封口，
    // 测不到「启动时收拾遗留开放段」这条路径。先 SIGKILL 掉当前实例。
    server.close('SIGKILL');
    await wait(400);

    // 造一条「在线 + 开放」的遗留段，模拟断电时正在 sleeping
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    const longAgo = Date.now() - 6 * HOUR_MS; // 6 小时前开始「安睡」
    db.prepare(
      "INSERT INTO status_segments (status, start_time, end_time, source, seal_reason) VALUES ('sleeping', ?, NULL, 'device', 'status_change')",
    ).run(longAgo);
    // 心跳只到 5 小时前 → 其余 5 小时是停机空窗
    db.prepare("INSERT INTO meta (key, value) VALUES ('last_alive_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(longAgo + HOUR_MS));
    db.close();

    // 重启
    server = await startServer({
      port,
      dataDir,
      env: {
        TZ,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
        BABYCRY_DB_FILE: dbPath,
      },
    });

    const dbAfter = new DatabaseSync(dbPath);
    const rows = dbAfter.prepare('SELECT status, start_time, end_time FROM status_segments').all();
    dbAfter.close();

    assert.equal(rows.filter(r => r.end_time == null).length, 0, '启动后不应有遗留开放段');
    const seg = rows[0];
    assert.equal(seg.status, 'sleeping');
    // 只能算到「最后一次确认存活」（1h），绝不能算满 6h
    assert.equal(seg.end_time - seg.start_time, HOUR_MS, '停机空窗不得计入睡眠时长');

    // 接口口径验证
    const r = await requestJson(
      server.base,
      `/api/history?from=${longAgo}&to=${Date.now()}`,
      authed(token),
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.data.summary.sleepMs, HOUR_MS, '安睡只应统计 1h，而非 6h');
  });

  it('整天离线：monitoredMs=0 且 hasData=false（与「在线但没睡」区分开）', async () => {
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    const twoDaysAgo = daysAgoStart(2);
    const threeDaysAgo = daysAgoStart(3);
    seedSegments(dbPath, [
      // 前天整天空白（离线）
      // 昨天：在线 2h 但全程清醒（没睡）
      { status: 'awake', startTime: daysAgoStart(1) + 10 * HOUR_MS, endTime: daysAgoStart(1) + 12 * HOUR_MS },
    ]);

    const r = await requestJson(server.base, '/api/stats/daily?days=4', authed(token));
    assert.equal(r.status, 200);

    const offlineDay = r.body.data.find(d => d.date === dateKey(twoDaysAgo));
    const awakeDay = r.body.data.find(d => d.date === dateKey(daysAgoStart(1)));
    assert.ok(offlineDay && awakeDay);

    // 整天离线：无在线时长 → hasData=false，可用于琥珀空态
    assert.equal(offlineDay.monitoredMs, 0);
    assert.equal(offlineDay.sleepMs, 0);
    assert.equal(offlineDay.hasData, false);

    // 在线但没睡：hasData=true 且 sleepMs=0 —— 两种「0 睡眠」必须能区分
    assert.equal(awakeDay.monitoredMs, 2 * HOUR_MS);
    assert.equal(awakeDay.sleepMs, 0);
    assert.equal(awakeDay.hasData, true);
    assert.equal(offlineDay.date < awakeDay.date, true);
    assert.ok(dateKey(threeDaysAgo) <= offlineDay.date);
  });
});

/* ------------------------------------------------------------------ */
/*  6. 日/周/月口径一致 + 历史页与统计页一致                             */
/* ------------------------------------------------------------------ */

describe('日/周/月统计口径一致', () => {
  let server;
  let dataDir;
  let token;
  let dbPath;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'babycry-consist-'));
    dbPath = join(dataDir, 'babycry.db');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        TZ,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
        BABYCRY_DB_FILE: dbPath,
      },
    });
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    token = owner.body.data.token;

    // 造 5 天数据：每天 安睡 3h + 清醒 1h + 2 次哭闹（各 5 分钟）
    const rows = [];
    for (let i = 4; i >= 0; i--) {
      const base = daysAgoStart(i) + 8 * HOUR_MS;
      rows.push({ status: 'sleeping', startTime: base, endTime: base + 3 * HOUR_MS });
      rows.push({ status: 'awake', startTime: base + 3 * HOUR_MS, endTime: base + 4 * HOUR_MS - 20 * 60_000 });
      rows.push({ status: 'crying', startTime: base + 4 * HOUR_MS - 20 * 60_000, endTime: base + 4 * HOUR_MS - 15 * 60_000 });
      rows.push({ status: 'awake', startTime: base + 4 * HOUR_MS - 15 * 60_000, endTime: base + 4 * HOUR_MS - 10 * 60_000 });
      rows.push({ status: 'crying', startTime: base + 4 * HOUR_MS - 10 * 60_000, endTime: base + 4 * HOUR_MS - 5 * 60_000 });
      rows.push({ status: 'awake', startTime: base + 4 * HOUR_MS - 5 * 60_000, endTime: base + 4 * HOUR_MS });
    }
    seedSegments(dbPath, rows);
  });

  after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('daily 7 天求和 == range summary（同区间）', async () => {
    const weekFrom = daysAgoStart(6);
    const now = Date.now();

    const daily = await requestJson(server.base, '/api/stats/daily?days=7', authed(token));
    assert.equal(daily.status, 200);
    const sumCry = daily.body.data.reduce((s, d) => s + d.cryCount, 0);
    const sumSleep = daily.body.data.reduce((s, d) => s + d.sleepMs, 0);

    const range = await requestJson(
      server.base,
      `/api/stats/range?from=${weekFrom}&to=${now}`,
      authed(token),
    );
    assert.equal(range.status, 200);

    assert.equal(sumCry, range.body.data.summary.cryCount, '一周哭闹次数：daily 求和 == range');
    assert.equal(sumSleep, range.body.data.summary.sleepMs, '一周睡眠时长：daily 求和 == range');
    // 造数：5 天 × 2 次 = 10 次；5 天 × 3h = 15h
    assert.equal(sumCry, 10);
    assert.equal(sumSleep, 15 * HOUR_MS);
  });

  it('历史页区间 == 统计页同一天（哭闹次数与累计安睡完全相同）', async () => {
    const target = daysAgoStart(1); // 昨天
    const targetEnd = target + DAY_MS;

    // 历史页口径：/api/history 区间
    const hist = await requestJson(
      server.base,
      `/api/history?from=${target}&to=${targetEnd}`,
      authed(token),
    );
    assert.equal(hist.status, 200);

    // 统计页口径：daily 里那一天
    const daily = await requestJson(server.base, '/api/stats/daily?days=3', authed(token));
    const day = daily.body.data.find(d => d.date === dateKey(target));
    assert.ok(day, '目标日期必须在 daily 里');

    assert.equal(hist.body.data.summary.cryCount, day.cryCount, '哭闹次数必须两页一致');
    assert.equal(hist.body.data.summary.sleepMs, day.sleepMs, '累计安睡必须两页一致');

    // summary 接口的 today 也应与 daily 今天的数值一致
    const today = dateKey(Date.now());
    const todayDaily = daily.body.data.find(d => d.date === today);
    const summary = await requestJson(server.base, '/api/stats/summary', authed(token));
    assert.equal(summary.status, 200);
    assert.equal(summary.body.data.today.cryCount, todayDaily.cryCount, 'summary.today 与 daily 今天一致');
    assert.equal(summary.body.data.today.sleepMs, todayDaily.sleepMs);
  });

  it('月区间：按月前缀求和的睡眠 == range summary', async () => {
    const monthStart = (() => {
      const d = new Date();
      d.setDate(1);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    })();
    const now = Date.now();

    const range = await requestJson(
      server.base,
      `/api/stats/range?from=${monthStart}&to=${now}`,
      authed(token),
    );
    assert.equal(range.status, 200);

    const prefix = dateKey(now).slice(0, 7);
    const monthSleep = Object.entries(range.body.data.sleepByDay)
      .filter(([k]) => k.startsWith(prefix))
      .reduce((s, [, ms]) => s + ms, 0);
    assert.equal(monthSleep, range.body.data.summary.sleepMs, '本月 sleepByDay 求和 == summary.sleepMs');
  });

  it('分布占比之和为 1（且不含 offline）', async () => {
    const from = daysAgoStart(6);
    const r = await requestJson(server.base, `/api/stats/range?from=${from}&to=${Date.now()}`, authed(token));
    assert.equal(r.status, 200);
    const dist = r.body.data.distribution;
    assert.ok(dist.length > 0);
    const total = dist.reduce((s, d) => s + d.ratio, 0);
    assert.ok(Math.abs(total - 1) < 1e-9, `占比之和应为 1，实际 ${total}`);
    assert.ok(!dist.some(d => d.status === 'offline'), 'offline 不参与状态分布');
  });
});

/* ------------------------------------------------------------------ */
/*  调试态隔离                                                          */
/* ------------------------------------------------------------------ */

describe('调试态默认不污染真实历史库', () => {
  let server;
  let dataDir;
  let token;
  const DEBUG_KEY = 'test-debug-key-0123456789abcdef';

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'babycry-dbgseg-'));
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        TZ,
        DEBUG_MODE: 'true',
        DEBUG_KEY,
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
    token = owner.body.data.token;
  });

  after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const debugOpts = () => ({
    headers: { 'X-Debug-Key': DEBUG_KEY, 'X-Family-Token': token },
  });

  const rangeStats = async () => {
    const r = await requestJson(
      server.base,
      `/api/history?from=${Date.now() - DAY_MS}&to=${Date.now()}`,
      authed(token),
    );
    assert.equal(r.status, 200);
    return r.body.data.summary;
  };

  it('模拟哭闹默认不写状态段（cryCount 不变、sleepMs 不变）', async () => {
    const before = await rangeStats();

    const r = await requestJson(server.base, '/api/debug/simulate/cry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...debugOpts().headers },
      body: JSON.stringify({ durationSec: 2, stackNotify: false }),
    });
    assert.equal(r.status, 200);
    await wait(400);

    const after = await rangeStats();
    assert.equal(after.cryCount, before.cryCount, '调试哭闹不得进入真实哭闹次数');

    // 收尾：释放接管
    await requestJson(server.base, '/api/debug/simulate/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...debugOpts().headers },
      body: JSON.stringify({ restoreStatus: 'awake' }),
    });
  });

  it('调试台切状态后再释放，也不会留下真实段（调试窗口是空洞）', async () => {
    const before = await rangeStats();

    // 连续几次调试切状态（sleeping → crying 连发压测 → awake）
    await requestJson(server.base, '/api/debug/simulate/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...debugOpts().headers },
      body: JSON.stringify({ status: 'sleeping' }),
    });
    await wait(500);
    await requestJson(server.base, '/api/debug/simulate/cry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...debugOpts().headers },
      body: JSON.stringify({ durationSec: 2, stackNotify: false }),
    });
    await wait(700);

    const mid = await rangeStats();
    // 调试期间无论怎么切，真实历史都不能凭空多出睡眠时间
    assert.ok(
      Math.abs(mid.sleepMs - before.sleepMs) < 500,
      `调试切状态不得写真实睡眠段（before=${before.sleepMs}, mid=${mid.sleepMs}）`,
    );

    // 释放接管（restore 动作本身也不是真实测量）
    await requestJson(server.base, '/api/debug/simulate/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...debugOpts().headers },
      body: JSON.stringify({ restoreStatus: 'awake' }),
    });
    await wait(400);

    const after = await rangeStats();
    assert.ok(
      Math.abs(after.sleepMs - before.sleepMs) < 500,
      `释放接管的回归态不得补出真实睡眠段（before=${before.sleepMs}, after=${after.sleepMs}）`,
    );
    assert.ok(after.offlineMs >= 0);
  });

  it('模拟安睡也不会被算成真实睡眠时长', async () => {
    const before = await rangeStats();

    const r = await requestJson(server.base, '/api/debug/simulate/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...debugOpts().headers },
      body: JSON.stringify({ status: 'sleeping' }),
    });
    assert.equal(r.status, 200);
    await wait(800);

    const after = await rangeStats();
    // 允许极小的真实波动，但绝不能凭空多出「调试安睡」的秒数
    assert.ok(
      Math.abs(after.sleepMs - before.sleepMs) < 1000,
      `调试安睡不得进入真实睡眠时长（before=${before.sleepMs}, after=${after.sleepMs}）`,
    );

    await requestJson(server.base, '/api/debug/simulate/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...debugOpts().headers },
      body: JSON.stringify({ restoreStatus: 'awake' }),
    });
  });
});

/* ------------------------------------------------------------------ */
/*  审核修复回归：闪断重连 / 凭空离线段 / 来源过滤 / 契约               */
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

describe('来源过滤与契约一致性（真实 vs 调试段）', () => {
  let server;
  let dataDir;
  let token;
  let dbPath;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'babycry-srcfilter-'));
    dbPath = join(dataDir, 'babycry.db');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        TZ,
        OWNER_PHONE_WHITELIST: OWNER_PHONE,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
        BABYCRY_DB_FILE: dbPath,
      },
    });
    const owner = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员',
      phone: OWNER_PHONE,
      password: OWNER_PASSWORD,
      setupCode: OWNER_SETUP_CODE,
    });
    token = owner.body.data.token;
  });

  after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('库中存在 source=debug 段时，/api/history 仍只统计真实设备段且与 daily 一致', async () => {
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    const yesterday = daysAgoStart(1);
    seedSegments(dbPath, [
      // 真实：昨天 10:00–11:00 安睡 + 11:00-12:00 清醒 + 12:00 一次 5 分钟哭闹
      { status: 'sleeping', startTime: yesterday + 10 * HOUR_MS, endTime: yesterday + 11 * HOUR_MS },
      { status: 'awake', startTime: yesterday + 11 * HOUR_MS, endTime: yesterday + 11 * HOUR_MS + 55 * 60_000 },
      { status: 'crying', startTime: yesterday + 11 * HOUR_MS + 55 * 60_000, endTime: yesterday + 12 * HOUR_MS },
      // 调试段：故意造一条同时段、更长的「安睡」+ 两次哭闹，绝不能计入
      { status: 'sleeping', startTime: yesterday + 10 * HOUR_MS, endTime: yesterday + 14 * HOUR_MS, source: 'debug' },
      { status: 'crying', startTime: yesterday + 13 * HOUR_MS, endTime: yesterday + 13 * HOUR_MS + 60_000, source: 'debug' },
    ]);

    const from = yesterday;
    const to = yesterday + DAY_MS;
    const hist = await requestJson(server.base, `/api/history?from=${from}&to=${to}`, authed(token));
    assert.equal(hist.status, 200);
    assert.equal(hist.body.data.summary.sleepMs, HOUR_MS, 'debug 段不得计入睡眠时长');
    assert.equal(hist.body.data.summary.cryCount, 1, 'debug 段不得计入哭闹次数');

    const daily = await requestJson(server.base, '/api/stats/daily?days=3', authed(token));
    const day = daily.body.data.find(d => d.date === dateKey(yesterday));
    assert.ok(day);
    assert.equal(hist.body.data.summary.sleepMs, day.sleepMs, '两页睡眠必须一致');
    assert.equal(hist.body.data.summary.cryCount, day.cryCount, '两页哭闹必须一致');
  });

  it('整天只有 offline 段时，history/range/daily 的 hasData 统一为 false', async () => {
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    db.close();

    const day = daysAgoStart(2);
    seedSegments(dbPath, [
      { status: 'offline', startTime: day, endTime: day + DAY_MS },
    ]);

    const hist = await requestJson(server.base, `/api/history?from=${day}&to=${day + DAY_MS}`, authed(token));
    assert.equal(hist.status, 200);
    assert.equal(hist.body.data.summary.hasData, false, '只有 offline 段时 history.hasData 必须为 false');
    assert.equal(hist.body.data.summary.sleepMs, 0);
    assert.equal(hist.body.data.summary.monitoredMs, 0);
    assert.equal(hist.body.data.summary.offlineMs, DAY_MS);

    const range = await requestJson(
      server.base,
      `/api/stats/range?from=${day}&to=${day + DAY_MS}`,
      authed(token),
    );
    assert.equal(range.body.data.summary.hasData, false, 'range.hasData 同样必须为 false');

    const daily = await requestJson(server.base, '/api/stats/daily?days=4', authed(token));
    const d = daily.body.data.find(x => x.date === dateKey(day));
    assert.equal(d.hasData, false, 'daily.hasData 必须与两者一致');
    assert.equal(d.monitoredMs, 0);
  });

  it('summary.total.sampleCount 是跨天全量采样数，而非今日采样数', async () => {
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM status_segments');
    // 造跨天采样：昨天 5 条 + 今天 3 条
    db.exec('CREATE TABLE IF NOT EXISTS samples (time INTEGER NOT NULL, rms INTEGER NOT NULL, peak INTEGER NOT NULL, status TEXT NOT NULL)');
    const ins = db.prepare('INSERT INTO samples (time, rms, peak, status) VALUES (?, ?, ?, ?)');
    const yesterday = daysAgoStart(1);
    for (let i = 0; i < 5; i++) ins.run(yesterday + i * 1000, 30, 60, 'sleeping');
    const todayStart = daysAgoStart(0);
    for (let i = 0; i < 3; i++) ins.run(todayStart + i * 1000, 40, 80, 'awake');
    db.close();

    const sum = await requestJson(server.base, '/api/stats/summary', authed(token));
    assert.equal(sum.status, 200);
    assert.equal(sum.body.data.total.sampleCount, 8, 'total.sampleCount 必须是全量 8 条而不是今天的 3 条');
    assert.equal(sum.body.data.today.sampleCount, 3, 'today.sampleCount 仍是今日 3 条');
  });
});
