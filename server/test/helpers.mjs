/* ================================================================== */
/*  测试公共设施：以子进程启动独立 server 实例（随机端口 + 独立数据文件）， */
/*  不碰真实 data/ 与 .env。被 contract / auth / rate-limit 三套用例共用。 */
/* ================================================================== */

import { spawn } from 'node:child_process';
import { mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 测试占位值（AGENTS.md：严禁真实凭据入测试） */
export const DEVICE_TOKEN = 'test-device-token-0123456789abcdef0123456789abcdef';
export const OWNER_PHONE = '13800138000';
export const OWNER_PHONE_2 = '13900139000';
export const OWNER_SETUP_CODE = 'test-setup-code-0123456789abcdef';
export const AUTH_SECRET = 'test-auth-secret-0123456789abcdef0123456789abcdef';
export const OWNER_PASSWORD = 'Passw0rd123';

/** 偶数端口段（避开常用服务段） */
export function randomPort() {
  return 30_000 + Math.floor(Math.random() * 10_000) * 2;
}

export function makeDataDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDataDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

/**
 * 启动一个独立 server 子进程。
 * @param {object} opts
 * @param {number} opts.port 随机端口
 * @param {string} opts.dataDir 本次实例专用的临时数据目录
 * @param {object} [opts.env] 追加/覆盖的环境变量
 * @param {string[]} [opts.nodeArgs] 追加在入口脚本之前的 node 参数（如
 *   ['--import', 预载桩]）：给子进程注入外部依赖的替身（如 HMS 的 fetch 桩），
 *   使契约测试绝不触达真实第三方接口
 * @returns {{ child: import('node:child_process').ChildProcess, base: string, close(): void }}
 */
export function spawnServer({ port, dataDir, env = {}, nodeArgs = [] }) {
  // 子进程 stdout/stderr 落到 dataDir 下（排障可直接看；用完随 dataDir 一起删）
  const out = openSync(join(dataDir, 'server-stdout.log'), 'a');
  const child = spawn(process.execPath, [...nodeArgs, join(ROOT, 'src/index.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      AUTH_MODE: 'enforce',
      DEVICE_TOKEN,
      TZ: 'UTC',
      FAMILY_DATA_FILE: join(dataDir, 'family.json'),
      // 采样历史库同走临时目录，测试绝不写真实 data/babycry.db
      BABYCRY_DB_FILE: join(dataDir, 'babycry.db'),
      // 契约用例默认关限流（限流行为由 rate-limit.test.mjs 用小阈值专项覆盖）
      AUTH_RATE_LIMIT_MAX: '0',
      AUTH_RATE_LIMIT_IP_MAX: '0',
      ...env,
    },
    stdio: ['ignore', out, out],
  });
  child.on('error', (e) => {
    throw new Error(`server spawn failed: ${e.message}`);
  });
  return {
    child,
    base: `http://127.0.0.1:${port}`,
    /**
     * 关闭子进程。
     * @param {NodeJS.Signals|number} [signal] 缺省 SIGTERM（触发服务器的优雅关停：
     *   封口状态段、落盘）。传 'SIGKILL' 模拟**崩溃/断电**——用于验证启动时的
     *   遗留段恢复逻辑。
     */
    close(signal = 'SIGTERM') {
      child?.kill(signal);
    },
  };
}

/** 等待 /api/health 就绪 */
export async function waitHealthy(base, timeoutMs = 15_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy in time');
}

/** 组合：启动 + 等健康 */
export async function startServer(opts) {
  const server = spawnServer(opts);
  await waitHealthy(server.base);
  return server;
}

/** 发请求并收 {status, contentType, body}（body 已 JSON.parse，失败时为原文） */
export async function requestJson(base, path, opts = {}) {
  const res = await fetch(`${base}${path}`, opts);
  const ct = res.headers.get('content-type') || '';
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, contentType: ct, body };
}

/** 家人 token 请求头（owner/member 通用） */
export function authed(token) {
  return { headers: { 'X-Family-Token': token } };
}

/** POST JSON。第 4 参是完整请求选项（可传 authed(token)） */
export function jsonPost(base, path, data, opts = {}) {
  return requestJson(base, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: JSON.stringify(data),
  });
}

/** 注册一个所有者并返回 data（token/name/role/hasDevice） */
export async function registerOwner(base, { phone = OWNER_PHONE, password = OWNER_PASSWORD, name = '测试员' } = {}) {
  const r = await jsonPost(base, '/api/auth/register', { name, phone, password, setupCode: OWNER_SETUP_CODE });
  if (r.status !== 200) {
    throw new Error(`register failed: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  }
  return r.body.data;
}

/** WS 握手结果：成功返回 'open'；被 HTTP 拒绝返回状态码数字 */
export function wsHandshake(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    // ws 包按需动态引入，避免未用 WebSocket 的用例强依赖
    import('ws').then(({ default: WebSocket }) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('handshake timeout'));
      }, 5000);
      ws.on('open', () => {
        clearTimeout(timer);
        ws.close();
        resolve('open');
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        const m = /Unexpected server response: (\d+)/.exec(err.message);
        resolve(m ? Number(m[1]) : err.message);
      });
    });
  });
}
