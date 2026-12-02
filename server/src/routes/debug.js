/* ================================================================== */
/*  开发调试台路由（方案-开发自测Web调试台与Debugger模式.md）             */
/*                                                                     */
/*  四重安全防线（任一层不满足即回 404，不给扫描者任何指纹）：            */
/*    1. NODE_ENV=production 硬熔断（挂载层面直接不装，见 index.js）     */
/*    2. DEBUG_MODE=true 且 DEBUG_KEY 长度 ≥ 16（无默认值双 env 总闸）   */
/*    3. 来源 IP 限制：默认仅回环 + RFC1918 私网；DEBUG_ALLOW_PUBLIC     */
/*       或 DEBUG_ALLOW_CIDR 显式放行额外网段                           */
/*    4. X-Debug-Key 定长比较 + owner 家人 token + 鉴权失败限流          */
/*                                                                     */
/*  脱敏红线：本文件所有响应与事件流绝不返回 DEBUG_KEY / DEVICE_TOKEN /  */
/*  NTFY_TOPIC / NTFY_TOKEN / AUTH_SECRET / 完整 familyToken。          */
/* ================================================================== */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Router } from 'express';
import { ApiError, ok } from '../services/errors.js';
import { requireFamilyToken } from '../services/auth.js';
import { STATUS } from '../services/detector.js';
import {
  forceCry,
  forceBurst,
  forceStatusNow,
  simulateNoise,
  pushVolumeFrame,
  setListenState,
  stopAllSimulations,
  getDebugEngineState,
  recordDebugEvent,
  subscribeDebugEvents,
} from '../services/debugEngine.js';
import {
  getNotifyDebugState,
  resetNotifyThrottles,
} from '../services/notify.js';
import * as otaStore from '../services/otaStore.js';

/* ------------------------- 第 2 层：总闸判定 ------------------------- */

/** 挂载判定（index.js 与测试共用）：生产环境硬熔断优先 */
export function debugGateState() {
  if (process.env.NODE_ENV === 'production') {
    return { enabled: false, reason: 'NODE_ENV=production，调试台硬熔断' };
  }
  if (process.env.DEBUG_MODE !== 'true') {
    return { enabled: false, reason: '未开启 DEBUG_MODE=true' };
  }
  if ((process.env.DEBUG_KEY || '').length < 16) {
    return { enabled: false, reason: 'DEBUG_KEY 缺失或长度不足 16' };
  }
  return { enabled: true, reason: '' };
}

/* ------------------------- 第 3 层：来源 IP ------------------------- */

/** IPv4 严格格式校验（每段 0~255），CIDR 解析前过滤非法条目 */
function isValidIpv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  return Boolean(m) && m.slice(1).every(o => Number(o) <= 255);
}

/** 解析 DEBUG_ALLOW_CIDR（逗号分隔 IPv4 CIDR，如 "203.0.113.0/24,100.64.0.0/10"）。
 *  面向使用非 RFC1918 网段的自定义内网，显式配置才放行。
 *  严格校验：bits 必须为 1~32 的整数（拒绝 /0 放行全网、/33 位移回绕），
 *  地址段必须 0~255；非法条目直接丢弃，不让坏配置静默放大放行面 */
const extraCidrs = (process.env.DEBUG_ALLOW_CIDR || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean)
  .map((cidr) => {
    const [base, bitsRaw] = cidr.split('/');
    const bits = Number(bitsRaw ?? 32);
    if (!isValidIpv4(base) || !Number.isInteger(bits) || bits < 1 || bits > 32) {
      return null;
    }
    return { base, bits };
  })
  .filter(Boolean);

const ipv4ToInt = (ip) => {
  const [a, b, c, d] = ip.split('.').map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
};

function matchesCidr(ip, { base, bits }) {
  if (!isValidIpv4(ip) || !isValidIpv4(base)) return false;
  const mask = (0xFFFFFFFF << (32 - bits)) >>> 0;
  return ((ipv4ToInt(ip) ^ ipv4ToInt(base)) & mask) === 0;
}

/** 回环 + RFC1918 私网判定（::ffff: 映射形式先归一化）。导出供单测 */
export function isPrivateIp(rawIp) {
  if (!rawIp) return false;
  const ip = String(rawIp).replace(/^::ffff:/, '');
  if (ip === '::1' || ip === '127.0.0.1') return true;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return extraCidrs.some(cidr => matchesCidr(ip, cidr));
}

function ipGuard(req, _res, next) {
  const allowPublic = process.env.DEBUG_ALLOW_PUBLIC === 'true';
  if (!allowPublic && !isPrivateIp(req.ip)) {
    // 与不存在接口同形：标准 404，不暴露调试台存在
    throw new ApiError(404, '接口不存在');
  }
  next();
}

/* ------------------------- 第 4 层：凭据 + 防爆破 ------------------------- */

const DEBUG_KEY = process.env.DEBUG_KEY || '';

/** 定长逐字节异或比较（同 auth.js verifyDeviceToken，避免时序侧信道） */
function verifyDebugKey(candidate) {
  if (!DEBUG_KEY) return false;
  if (typeof candidate !== 'string' || candidate.length !== DEBUG_KEY.length) return false;
  let diff = 0;
  for (let i = 0; i < DEBUG_KEY.length; i++) {
    diff |= candidate.charCodeAt(i) ^ DEBUG_KEY.charCodeAt(i);
  }
  return diff === 0;
}

/** 鉴权失败限流（仅失败计数；成功即清零，不影响正常高频压测）。
 *  FAIL_MAX 只认正整数：空串（Number('')===0 会导致首次失败即锁定）或
 *  非数字（NaN 会让限流失效）一律安全兜底 30 */
const FAIL_WINDOW_MS = 15 * 60_000;
const FAIL_MAX_RAW = Number(process.env.DEBUG_RATE_LIMIT_MAX ?? 30);
const FAIL_MAX = Number.isInteger(FAIL_MAX_RAW) && FAIL_MAX_RAW >= 1 ? FAIL_MAX_RAW : 30;
const failCounts = new Map(); // ip -> { count, resetAt }

function noteAuthFailure(ip) {
  const now = Date.now();
  let entry = failCounts.get(ip);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + FAIL_WINDOW_MS };
    failCounts.set(ip, entry);
  }
  entry.count += 1;
}

function isAuthBlocked(ip) {
  const entry = failCounts.get(ip);
  return Boolean(entry && entry.resetAt > Date.now() && entry.count >= FAIL_MAX);
}

/* ------------------------- SSE 一次性短票 ------------------------- */

const TICKET_TTL_MS = 30_000;
const tickets = new Map(); // ticket -> { expiresAt, ip }

function issueSseTicket(ip) {
  const ticket = randomBytes(16).toString('hex');
  tickets.set(ticket, { expiresAt: Date.now() + TICKET_TTL_MS, ip });
  for (const [k, v] of tickets) {
    if (v.expiresAt <= Date.now()) tickets.delete(k);
  }
  return { ticket, expiresInSeconds: TICKET_TTL_MS / 1000 };
}

function consumeSseTicket(ticket, ip) {
  const entry = tickets.get(ticket);
  tickets.delete(ticket); // 一次性：无论成败即作废
  if (!entry || entry.expiresAt <= Date.now()) return false;
  // 绑定签发时 IP，防 30s 窗口内被同网段抢用
  return entry.ip === ip;
}

/* ------------------------- 工具 ------------------------- */

let htmlCache = null;
function debugHtml() {
  if (!htmlCache) {
    htmlCache = readFileSync(join(import.meta.dirname, '../public/debug.html'), 'utf8');
  }
  return htmlCache;
}

const intBetween = (v, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

/* ------------------------- 路由工厂 ------------------------- */

/**
 * @param {object} deps
 * @param {import('../services/detector.js').Detector} deps.detector
 * @param {object} deps.familyStore
 * @param {() => Array} deps.getDebugClients ws/handler.js 注入
 * @param {() => boolean} deps.isEsp32Connected
 * @param {() => boolean} deps.getDeviceListening
 * @param {(payload: object) => void} deps.notifyDeviceSettingsChanged
 */
export function createDebugRoutes({
  detector,
  familyStore,
  getDebugClients,
  isEsp32Connected,
  getDeviceListening,
  notifyDeviceSettingsChanged,
}) {
  const router = Router();
  const familyAuth = requireFamilyToken(familyStore, { requireOwner: true });

  /** 第 4 层：X-Debug-Key + owner 家人 token + 鉴权失败限流 */
  function debugAuth(req, res, next) {
    if (isAuthBlocked(req.ip)) {
      throw new ApiError(429, '尝试次数过于频繁，请稍后再试');
    }
    const key = req.headers['x-debug-key'];
    if (!verifyDebugKey(typeof key === 'string' ? key : '')) {
      noteAuthFailure(req.ip);
      // 错误/缺失 key 与不存在接口同形 404，不给指纹
      throw new ApiError(404, '接口不存在');
    }
    // key 正确：家人 token 校验（owner 语义，FamilyError 由全局错误中间件渲染）
    familyAuth(req, res, (err) => {
      if (err) {
        noteAuthFailure(req.ip);
        return next(err);
      }
      failCounts.delete(req.ip);
      next();
    });
  }

  /** 组合第 3 + 4 层防线（挂载已保证第 1、2 层） */
  const guarded = [ipGuard, debugAuth];

  /* ---- 快照 ---- */
  router.get('/state', ...guarded, (_req, res) => {
    const engine = getDebugEngineState();
    ok(res, {
      detector: {
        status: detector.status,
        durationSec: detector.getDurationSec(),
        lastDataAgeMs: Date.now() - detector.lastDataTime,
      },
      override: engine.override,
      seq: engine.seq,
      clients: getDebugClients(),
      deviceSettings: familyStore.getDeviceSettings(),
      esp32: {
        connected: isEsp32Connected(),
        listening: getDeviceListening(),
        meta: null, // ssid/ip 属网络隐私，调试台不展示
      },
      ntfy: getNotifyDebugState(),
      ota: otaStore.getOtaState(),
      recentEvents: engine.recentEvents.slice(-30),
    });
  });

  /* ---- SSE 事件流：EventSource 带不了自定义 Header，用一次性短票建连 ---- */
  router.post('/sse-ticket', ...guarded, (req, res) => {
    ok(res, issueSseTicket(req.ip));
  });

  router.get('/events', ipGuard, (req, res) => {
    const ticket = String(req.query.ticket || '');
    if (!consumeSseTicket(ticket, req.ip)) {
      throw new ApiError(404, '接口不存在');
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ time: Date.now(), kind: 'hello', summary: 'SSE 已连接' })}\n\n`);
    const off = subscribeDebugEvents((evt) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': hb\n\n'), 15_000);
    heartbeat.unref?.();
    req.on('close', () => {
      off();
      clearInterval(heartbeat);
    });
  });

  /* ---- 哭声模拟 ---- */
  router.post('/simulate/cry', ...guarded, (req, res) => {
    const body = req.body || {};
    const durationSec = body.durationSec != null ? intBetween(body.durationSec, 1, 600) : 10;
    const delaySec = body.delaySec != null ? intBetween(body.delaySec, 0, 60) : 0;
    const rms = body.rms != null ? intBetween(body.rms, 0, 5000) : 320;
    if (body.durationSec != null && durationSec == null) throw new ApiError(400, 'durationSec 需在 1~600 之间');
    if (body.delaySec != null && delaySec == null) throw new ApiError(400, 'delaySec 需在 0~60 之间');
    if (body.rms != null && rms == null) throw new ApiError(400, 'rms 需在 0~5000 之间');
    const result = forceCry({
      durationSec,
      delaySec,
      rms,
      recordHistory: body.recordHistory === true,
      bypassThrottle: body.bypassThrottle !== false,
      allowForeground: body.allowForeground === true,
      stackNotify: body.stackNotify !== false,
    });
    ok(res, result);
  });

  router.post('/simulate/burst', ...guarded, (req, res) => {
    const body = req.body || {};
    const count = body.count != null ? intBetween(body.count, 1, 20) : 5;
    const intervalSec = body.intervalSec != null ? intBetween(body.intervalSec, 1, 30) : 2;
    if (count == null) throw new ApiError(400, 'count 需在 1~20 之间');
    if (intervalSec == null) throw new ApiError(400, 'intervalSec 需在 1~30 之间');
    const result = forceBurst({
      count,
      intervalSec,
      rms: body.rms != null ? intBetween(body.rms, 0, 5000) ?? 320 : 320,
      recordHistory: body.recordHistory === true,
      bypassThrottle: body.bypassThrottle !== false,
      allowForeground: body.allowForeground === true,
      stackNotify: body.stackNotify !== false,
    });
    ok(res, result);
  });

  /* ---- 快捷状态 ---- */
  router.post('/simulate/status', ...guarded, (req, res) => {
    const body = req.body || {};
    const valid = [STATUS.SLEEPING, STATUS.AWAKE, STATUS.PLAYING, STATUS.OFFLINE];
    if (!valid.includes(body.status)) {
      throw new ApiError(400, `status 需为 ${valid.join(' / ')}`);
    }
    const result = forceStatusNow({
      status: body.status,
      durationSec: body.durationSec != null ? intBetween(body.durationSec, 0, 600) ?? 0 : 0,
      rms: body.rms != null ? intBetween(body.rms, 0, 5000) : null,
      recordHistory: body.recordHistory === true,
      offlineConfirmSec: body.offlineConfirmSec != null ? intBetween(body.offlineConfirmSec, 0, 300) : null,
    });
    ok(res, result);
  });

  router.post('/simulate/noise', ...guarded, (req, res) => {
    const body = req.body || {};
    ok(res, simulateNoise({
      rms: body.rms != null ? intBetween(body.rms, 0, 5000) ?? 130 : 130,
      recordHistory: body.recordHistory === true,
    }));
  });

  router.post('/simulate/volume', ...guarded, (req, res) => {
    const rms = intBetween(req.body?.rms, 0, 5000);
    if (rms == null) throw new ApiError(400, 'rms 需在 0~5000 之间');
    const peak = req.body?.peak != null ? intBetween(req.body.peak, 0, 5000) : null;
    ok(res, pushVolumeFrame({ rms, peak }));
  });

  router.post('/simulate/listen', ...guarded, (req, res) => {
    if (typeof req.body?.listening !== 'boolean') {
      throw new ApiError(400, 'listening 需为 boolean');
    }
    ok(res, setListenState(req.body.listening));
  });

  router.post('/simulate/stop', ...guarded, (req, res) => {
    const restore = req.body?.restoreStatus;
    if (restore != null && restore !== 'release' && restore !== STATUS.SLEEPING && restore !== STATUS.AWAKE) {
      throw new ApiError(400, "restoreStatus 需为 'sleeping' / 'awake' / 'release'");
    }
    stopAllSimulations(restore === 'release' ? undefined : restore);
    ok(res, { stopped: true });
  });

  /* ---- 设置快捷键 ---- */
  router.post('/settings/cry-alert', ...guarded, (req, res) => {
    if (typeof req.body?.cryAlertEnabled !== 'boolean') {
      throw new ApiError(400, 'cryAlertEnabled 需为 boolean');
    }
    const next = familyStore.updateDeviceSettings({ cryAlertEnabled: req.body.cryAlertEnabled });
    notifyDeviceSettingsChanged?.(next);
    recordDebugEvent('settings', `哭声提醒总闸 → ${next.cryAlertEnabled ? '开' : '关'}`);
    ok(res, next);
  });

  router.post('/reset-throttles', ...guarded, (_req, res) => {
    resetNotifyThrottles();
    recordDebugEvent('settings', '已清零 ntfy 节流与离线看门狗状态');
    ok(res, { reset: true });
  });

  return router;
}

/** GET /debug 静态页处理器：与 API 同样过第 3 层 IP 防线（页面加载无凭据，
 *  第 4 层在页内 API 调用时校验）。公网来源一律标准 404，不暴露页面存在 */
export function debugPageHandler(req, res, next) {
  ipGuard(req, res, () => {
    res.type('html').send(debugHtml());
  });
}
