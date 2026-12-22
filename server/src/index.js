import 'dotenv/config';
import { createServer } from 'node:http';
import express from 'express';
import cors from 'cors';
import { Detector } from './services/detector.js';
import { dataStore } from './services/dataStore.js';
import { StatusRecorder } from './services/statusRecorder.js';
import { familyStore } from './services/familyStore.js';
import {
  createWSServer,
  getOnlineCount,
  notifyFamilyChanged,
  notifyDeviceSettingsChanged,
  sendCommandToEsp32,
  getDeviceMeta,
  closeOtherOwnerConnections,
  closeConnectionsByToken,
  sendOtaCommandToEsp32,
  isEsp32Connected,
  getDebugClients,
  broadcastDebugVolume,
  broadcastDebugListenState,
  getDeviceListening,
} from './ws/handler.js';
import { initDebugEngine, recordDebugEvent, setDebugSealHook } from './services/debugEngine.js';
import { logNotifyConfig, setNotifyDebugRecorder } from './services/notify.js';
import { createBabyRoutes } from './routes/baby.js';
import { createOtaRoutes } from './routes/ota.js';
import { createHistoryRoutes } from './routes/history.js';
import { createStatsRoutes } from './routes/stats.js';
import { createFamilyRoutes } from './routes/family.js';
import { createAuthRoutes } from './routes/auth.js';
import { createDebugRoutes, debugGateState, debugPageHandler } from './routes/debug.js';
import { requireFamilyToken, logAuthConfig } from './services/auth.js';
import { logAccountConfig } from './services/accounts.js';
import { ApiError } from './services/errors.js';

const PORT = process.env.PORT || 8080;
// 监听地址：默认 0.0.0.0 保持本机开发体验（手机真机调试要连局域网 IP）。
// 生产环境（服务器 .env）必须设 HOST=127.0.0.1，让 Node 只绑回环，
// 外部只能经 Caddy 反代进来 —— 即便安全组误开 3001，公网也物理不可达。
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
// 可信反代层数（方案 §3.6）：生产 Caddy 同机 = 1，本机直连 = 0。
// 必须在路由前设置：影响 req.ip，进而影响限流与访问日志的客户端 IP 判定
app.set('trust proxy', Number(process.env.TRUST_PROXY || 0));
app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
app.use(express.json());

const detector = new Detector();

// 状态段记录器：历史页/统计页的唯一真值源（见 services/statusRecorder.js）。
// 构造时顺手封口上次进程遗留的开放段——停机空窗绝不被算成在线状态。
const statusRecorder = new StatusRecorder(dataStore, detector);

detector.on('statusChange', ({ from, to }) => {
  console.log(`[Detector] ${from} → ${to}`);
});

// 存活心跳：供下次启动把遗留开放段封到「最后一次确认存活」。
// 没有它，断电重启后那段会被当成一直在线到现在（几小时假安睡）。
// 周期取 30s：崩溃时最多丢 30s 存活信息（宁少算不多算），首次启动立即写一次。
statusRecorder.touchAlive();
const aliveTimer = setInterval(() => statusRecorder.touchAlive(), 30_000);
aliveTimer.unref?.();
// 调试接管开始时把真实段就地封口（调试窗口不进真实历史、也不算在线时间）
setDebugSealHook(() => statusRecorder.sealForDebug());

/** hasDevice（方案 §3.4）：ESP32 在线（本进程收到过数据）或库里已有采样记录，
 *  供多端登录的新手机决定直接进仪表盘还是停在「去配对设备」空态。
 *  samples 表保留原定位（实时/诊断数据源），故本判据继续沿用 samples 计数。 */
const getHasDevice = () =>
  detector.rmsHistory.length > 0
  || dataStore.getPage({ page: 1, pageSize: 1 }).total > 0;

// ===== 鉴权分层（2026-11-26 上公网加固）=====
// /api/health 刻意豁免：负载均衡/监控探活不该需要凭据，且它不暴露任何隐私数据。
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, onlineClients: getOnlineCount() });
});

// 业务端点一律要求有效家人 token（owner 或 member 均可读）；
// 板子拉取配置类接口额外允许设备令牌通过。
const familyGuard = requireFamilyToken(familyStore);

app.use('/api/baby', familyGuard, createBabyRoutes(detector, dataStore, familyStore, {
  sendCommandToEsp32,
  getDeviceMeta,
  notifyDeviceSettingsChanged,
  sendOtaCommandToEsp32,
  isEsp32Connected,
}));
// OTA 固件下载：独立设备令牌鉴权（内部自校验），刻意不走 familyGuard——
// 板子拿不到家人 token，家人 token 也拿不到固件（方案 §3.2）
app.use('/api/ota', createOtaRoutes());
app.use('/api/history', familyGuard, createHistoryRoutes(dataStore));
app.use('/api/stats', familyGuard, createStatsRoutes());
// family 路由内部自带更细的角色校验（owner/member 分支），此处只挡匿名
app.use('/api/family', createFamilyRoutes(familyStore, notifyFamilyChanged));
// 所有者账号（白名单注册/登录/登出）：开放接口，内部挂双层限流
app.use('/api/auth', createAuthRoutes(familyStore, {
  getHasDevice,
  notifyFamilyChanged,
  closeOtherOwnerConnections,
  closeConnectionsByToken,
}));

// ===== 开发调试台（方案-开发自测Web调试台与Debugger模式.md）=====
// 四重防线：①NODE_ENV=production 硬熔断 ②DEBUG_MODE + DEBUG_KEY≥16 双 env 总闸
// ③来源 IP 限内网 ④X-Debug-Key + owner token + 失败限流。详见 routes/debug.js。
// 挂载必须在 /api 404 兜底之前；未挂载时 /debug 与 /api/debug/* 物理不存在。
const debugGate = debugGateState();
if (debugGate.enabled) {
  initDebugEngine({
    detector,
    dataStore,
    statusRecorder,
    volumeBroadcaster: broadcastDebugVolume,
    listenBroadcaster: broadcastDebugListenState,
  });
  // 推送链路（ntfy 异步结果/离线/恢复）回写调试事件总线，SSE 日志完整可观测
  setNotifyDebugRecorder(recordDebugEvent);
  app.get('/debug', debugPageHandler);
  app.use('/api/debug', createDebugRoutes({
    detector,
    familyStore,
    getDebugClients,
    isEsp32Connected,
    getDeviceListening,
    notifyDeviceSettingsChanged,
  }));
  console.log(`[Debug] 调试台已挂载: http://localhost:${PORT}/debug （仅本机/内网，凭 X-Debug-Key + owner token）`);
} else {
  if (process.env.NODE_ENV === 'production' && (process.env.DEBUG_MODE === 'true' || process.env.DEBUG_KEY)) {
    console.warn('[Debug] ⚠️ NODE_ENV=production：调试台被硬熔断，忽略 DEBUG_MODE/DEBUG_KEY 配置');
  } else if (process.env.DEBUG_MODE === 'true' || process.env.DEBUG_KEY) {
    console.warn(`[Debug] 调试台未挂载：${debugGate.reason}`);
  }
}

// ===== 错误契约（方案-接口状态码与业务码设计.md）=====
// 未知 /api/* 一律 JSON 404（旧默认是 HTML 的 "Cannot GET /x"，还会在
// NODE_ENV 未设为 production 时把 err.stack 原文返回给客户端）。
// 注意挂载顺序：必须在全部 /api 路由之后。
app.use('/api', (_req, res) => {
  res.status(404).json({ code: 'NOT_FOUND', message: '接口不存在' });
});

// 统一错误中间件：ApiError（含 FamilyError）按 status/code/message 渲染；
// 其它异常一律 500 + INTERNAL，堆栈只进日志不进响应体。
app.use((err, _req, res, next) => {
  if (res.headersSent) {
    next(err);   // 响应头已发出只能交给 Express 默认处理（销毁连接），避免二次写头
    return;
  }
  if (err instanceof ApiError) {
    res.status(err.status).json({ code: err.code, message: err.message });
    return;
  }
  console.error('[Api] 未处理异常:', err);
  res.status(500).json({ code: 'INTERNAL', message: '服务暂时不可用，请稍后再试' });
});

const server = createServer(app);

// WebSocket
const wss = createWSServer(server, detector, dataStore, familyStore, { statusRecorder });

// ntfy 兜底推送配置状态（未启用时不打印）
logNotifyConfig();
// 鉴权配置状态（不打印密钥本体）
logAuthConfig();
// 所有者账号配置状态（白名单数/口令/一次性开关/限流，均不打印真实值）
logAccountConfig();

server.listen(PORT, HOST, () => {
  console.log(`[Server] Baby Cry Monitor API listening on http://${HOST}:${PORT}`);
  console.log(`[Server] WebSocket: ws://${HOST}:${PORT}/ws`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[Server] ❌ 端口 ${PORT} 已被占用，请先关闭占用进程或修改 .env 中的 PORT`);
  } else {
    console.error(`[Server] ❌ 启动失败:`, err.message);
  }
  process.exit(1);
});

// 进程退出时清理
function shutdown() {
  console.log('\n[Server] Shutting down...');
  // 退出前封口：否则这段会一直开着，下次启动只能靠心跳粗算终点
  try {
    statusRecorder.sealOnShutdown();
  } catch (e) {
    console.warn('[Server] 状态段封口失败:', e?.message ?? e);
  }
  wss.close();
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
