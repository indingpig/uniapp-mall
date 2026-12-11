import { WebSocketServer, WebSocket } from 'ws';
import { STATUS } from '../services/detector.js';
import { deviceCameBack, deviceWentOffline, pushCry } from '../services/notify.js';
import { isDebugOverrideActive, recordDebugEvent } from '../services/debugEngine.js';
import {
  ACTIVE_WINDOW_MS,
  hmsPushEnabled,
  sendCryNotification,
  selectOfflineTargets,
} from '../services/huaweiPush.js';
import {
  AUTH_MODE,
  extractDeviceTokenFromRequest,
  verifyDeviceToken,
} from '../services/auth.js';
import * as otaStore from '../services/otaStore.js';

const clients = new Set();
let esp32Client = null;           // 设备连接 (单设备)
let deviceListening = false;      // 设备真实监听状态 (listenState 回执驱动)
let lastInference = null;         // { label, ts } 设备最新识别结果, 附到 audio 上喂 detector
let clientSeq = 0;                // 连接自增 id（调试台在线列表展示用）

// 设备指令白名单 (2026-11-30): cmd 透传前校验，拒绝任意指令注入设备。
// 红线：ota_update 绝不入此白名单——升级只认 /api/baby/ota/trigger（owner +
// 版本/哈希校验后由 sendOtaCommandToEsp32 直发），防 App 侧绕过校验注入假参数
const ALLOWED_DEVICE_CMDS = new Set(['listen_on', 'listen_off', 'open_provision']);

// 设备网络元数据 (deviceInfo 建连上报): App 设备详情页 SSID/IP/RSSI 的真数据源。
// 单设备系统，模块级单份即可；设备断开即清，离线后 App 回退占位显示
let deviceMeta = { ssid: '', ip: '', rssi: null, fwVersion: '', updatedAt: 0 };

// 模型 label 的有效期: 推理 1s 一窗, 取 1.5s 覆盖两次 audio 间隔
const LABEL_FRESH_MS = 1500;

/** 握手期拒绝：直接回 HTTP 状态 + JSON 错误体再断开。
 *  不能在 101 之后再 close(1008)——固件只判断状态行（server_link.cpp 期待 "HTTP/1.1 101"），
 *  101-然后-拒绝会被它当成「已连接」，上报 server_connected 造成配网假成功（2026-11-28 实证）。
 *  握手期回 401 让固件现成的 `handshake rejected` 分支命中，不再上报成功。 */
function denyHandshake(socket, status, statusText, code, message, logPrefix) {
  console.warn(`${logPrefix}`);
  const body = JSON.stringify({ code, message });
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\n`
    + 'Content-Type: application/json; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + 'Connection: close\r\n'
    + '\r\n'
    + body,
  );
  socket.destroy();
}

export function createWSServer(server, detector, dataStore, familyStore, { statusRecorder = null } = {}) {
  // noServer 模式：升级请求先过鉴权，通过才 handleUpgrade（方案 §2 第 5 项）
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    let url = null;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      denyHandshake(socket, 404, 'Not Found', 'NOT_FOUND', '接口不存在', `[WS] 拒绝非 /ws 升级请求: ${url.pathname}`);
      return;
    }

    const clientType = req.url.includes('esp32') ? 'esp32' : 'app';
    let familyRole = null;
    /** app 客户端的家庭 token（仅作内存标记用于按会话踢断，绝不打印/落盘） */
    let authToken = null;

    if (AUTH_MODE === 'off') {
      // 过渡模式：仅当显式配置 AUTH_MODE=off 时放行，用于固件未升级的空窗期
      familyRole = clientType === 'esp32' ? 'device' : 'guest';
      console.warn(`[WS] AUTH_MODE=off，放行 ${clientType} 连接（不安全，仅过渡用）`);
    } else if (clientType === 'esp32') {
      if (!verifyDeviceToken(extractDeviceTokenFromRequest(req))) {
        denyHandshake(
          socket, 401, 'Unauthorized', 'UNAUTHORIZED',
          '设备令牌无效，请重新配网写入',
          `[WS] 拒绝 esp32：设备令牌无效或缺失 (${rejectReason(req)})`,
        );
        return;
      }
      familyRole = 'device';
    } else {
      // app：必须持有 familyStore 签发的有效 token
      try {
        authToken = url.searchParams.get('ftoken');
      } catch {
        authToken = null;
      }
      try {
        familyRole = familyStore.auth(authToken).role;
      } catch {
        // 无 token / token 失效 → 握手期拒绝。App 侧需引导用户先配对认领或扫码加入。
        denyHandshake(
          socket, 401, 'Unauthorized', 'UNAUTHORIZED',
          '身份已失效，请重新认领或扫码加入',
          '[WS] 拒绝 app：缺少或无效的 ftoken',
        );
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, familyRole, authToken);
    });
  });

  wss.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') {
      console.error('[WS] Server error:', err.message);
    }
  });

  /* ===== HMS 离线推送分发（阶段二，方案-uts-keepalive独立进程 §3.4）===== */

  // 每会话 60s 节流基准（familyToken → 上次成功下发时刻）；壳侧本地节流独立，
  // 这里的节流只在「离线推送」路径生效，与在线壳 WS 告警互不影响
  const hmsThrottleAt = new Map();
  const HMS_THROTTLE_MS = 60_000;

  /** 当前「活跃在线」的会话 token 集合（防双响门控）：任一连接 OPEN 且距最近
   *  心跳 ≤ ACTIVE_WINDOW_MS。会话 = familyToken（App UI 与壳 mode=alert 连接
   *  都带 ftoken，ws.authToken 均有值；esp32 连接 authToken 为 null 天然排除） */
  function activeFamilyTokens() {
    const now = Date.now();
    const actives = new Set();
    for (const ws of clients) {
      if (ws.authToken && ws.readyState === WebSocket.OPEN
        && now - (ws.lastAliveAt || 0) <= ACTIVE_WINDOW_MS) {
        actives.add(ws.authToken);
      }
    }
    return actives;
  }

  /**
   * crying 时的 HMS 离线推送：仅对「无活跃在线 WS」的会话下发（检测时刻二选一，
   * 天然不双响）。遵守设备级 cryAlertEnabled 总闸 + 每会话 60s 节流（调试
   * bypassThrottle 放行）。80300007 失效 token 自动从 familyStore 剔除。
   * 全程 fire-and-forget：任何失败只记日志/调试事件，绝不影响主广播链路。
   */
  async function dispatchHmsCry(bypassThrottle, debug) {
    if (!hmsPushEnabled()) return;
    const cryAlertOn = familyStore.getDeviceSettings?.().cryAlertEnabled !== false;
    if (!cryAlertOn) return;
    const targets = selectOfflineTargets(familyStore.getPushTokens('huawei'), [...activeFamilyTokens()]);
    if (targets.length === 0) return;
    const now = Date.now();
    // 并发下发（allSettled）：单个成员的慢/挂请求（8s 超时封顶）不得串行拖死
    // 其他目标；OAuth 换票经模块内缓存天然复用，并发只会触发一次真实换票
    const results = await Promise.allSettled(targets.map(async (t) => {
      const masked = `${t.familyToken.slice(0, 6)}…`; // 日志/调试事件只露前 6 位
      const last = hmsThrottleAt.get(t.familyToken) ?? 0;
      if (!bypassThrottle && now - last < HMS_THROTTLE_MS) {
        return { familyToken: masked, status: 'skipped_throttled' };
      }
      const r = await sendCryNotification(t.hmsToken);
      if (r.status === 'sent') hmsThrottleAt.set(t.familyToken, now);
      if (r.status === 'pruned') familyStore.clearPushToken(t.familyToken, 'huawei');
      return { familyToken: masked, status: r.status, code: r.code };
    }));
    const settled = results.map((x, i) => {
      if (x.status === 'fulfilled') return x.value;
      // sendCryNotification 契约是不抛（返回 failed）；这里防御非契约异常
      console.error(`[HMS] 目标 ${targets[i]?.familyToken.slice(0, 6)}… 下发异常:`, x.reason?.message ?? x.reason);
      return { familyToken: `${(targets[i]?.familyToken ?? '').slice(0, 6)}…`, status: 'failed', message: String(x.reason) };
    });
    const summary = settled.map(r => `${r.familyToken}:${r.status}${r.code ? `(${r.code})` : ''}`).join(' ');
    console.log(`[HMS] 离线推送 → ${summary}`);
    if (debug) {
      recordDebugEvent('hms', `HMS 离线推送 ${summary}`, settled);
    }
  }

  detector.on('statusChange', ({ from, to, timestamp, debug, restore, origin }) => {
    // 状态段落库（历史/统计的唯一真值源）：调试态（debug/origin='debug'）与
    // 释放接管的回归态（restore）都不进真实段序列
    statusRecorder?.onStatusChange({ from, to, timestamp, debug, restore, origin });
    // debug 字段仅调试链路携带，正常业务广播结构保持向后兼容（方案 §4.1）
    broadcast({ type: 'statusChange', from, to, timestamp, ...(debug ? { debug } : {}) });
    // ntfy 兜底推送（App 被杀后仍能收到系统通知）；App 内本地通知由 App 进程
    // 自己在收到广播后触发，两条链路互不依赖。
    // 调试链路 bypassThrottle=true 时跳过 60s 节流（连发压测用）
    if (to === STATUS.CRYING) {
      const result = pushCry({ bypassThrottle: !!debug?.bypassThrottle });
      if (debug) {
        recordDebugEvent('push', `ntfy 哭声推送 → ${result.status}${result.throttleRemainingMs != null && result.status === 'skipped_throttled' ? `（冷却剩余 ${Math.ceil(result.throttleRemainingMs / 1000)}s）` : ''}`, result);
      }
      // HMS 离线推送兜底（阶段二）：App 被华为强停（stopped=true）时由系统
      // HMS Core 通道弹锁屏告警；与在线壳 WS 检测时刻二选一，天然不双响。
      // fire-and-forget 必须兜住拒绝：离线推送任何异常都不得波及主广播链路
      dispatchHmsCry(!!debug?.bypassThrottle, debug)
        .catch(e => console.error('[HMS] 离线推送异常:', e?.message ?? e));
    }
    // 失联看门狗: 持续离线超过确认窗口才推（瞬断不打扰），恢复补发一次
    if (to === STATUS.OFFLINE) {
      deviceWentOffline(() => detector.status === STATUS.OFFLINE);
    } else if (from === STATUS.OFFLINE) {
      deviceCameBack();
    }
  });

  // 事件层「有动静」(规范 6/T-07): 睡眠中的短暂声响, 不改主状态——
  // 落库存为独立事件, /api/history 随 records 一并返回, 时间线单条呈现。
  // 真实路径（feed 判定）恒落库；调试模拟路径默认与历史库隔离，显式声明才写
  detector.on('noise', ({ timestamp, recordHistory }) => {
    if (recordHistory !== false) {
      dataStore.addEvent('noise', timestamp);
    }
  });

  wss.on('connection', (ws, req, familyRole, authToken) => {
    const clientType = req.url?.includes('esp32') ? 'esp32' : 'app';

    // ===== 鉴权已上移到 server 'upgrade' 事件（握手期拒绝）=====
    // 旧实现先完成 101 握手再 ws.close(1008)：固件把状态行当连接成功的唯一判据，
    // 导致「配对成功但设备未连上」的假成功。历史教训见方案 §2 第 5 项。
    // AUTH_MODE=off 时 familyRole = 'device' | 'guest'，其余为 familyStore 角色。

    clients.add(ws);
    // 调试台在线列表标识（内存自增 id + 接入时刻，不落盘）
    ws.clientId = ++clientSeq;
    ws.connectedAt = Date.now();
    // 会话内存标记（v1.1.38 审查修复）：改密/登出吊销 familyStore 里的 token 后，
    // 据此把已建立的连接一并踢断。仅存本进程内存，绝不打印到日志或落盘
    ws.authToken = clientType === 'app' ? authToken : null;
    ws.authRole = familyRole;
    // 原生壳告警精简通道（方案 §2.1）：?mode=alert 的连接只收低频状态/设置帧，
    // 高频波形帧（volume/inference/listenState）对其跳过——壳侧只负责秒级告警，
    // 不渲染波形，省流量省电。req.url 在 upgrade 阶段已成功解析过，此处不会抛
    ws.alertOnly = new URL(req.url, 'http://localhost').searchParams.get('mode') === 'alert';
    // 心跳存活标记：ws 库协议层自动回 pong（ESP32 固件 server_link.cpp 手写了
    // ping→pong 回执），清扫循环据此识别死连接。lastAliveAt 另记应用层心跳
    // 时刻（协议 pong + 应用层 ping 都刷新），防双响门控据此判「活跃在线」
    ws.isAlive = true;
    ws.lastAliveAt = Date.now();
    ws.on('pong', () => { ws.isAlive = true; ws.lastAliveAt = Date.now(); });
    if (clientType === 'esp32') {
      esp32Client = ws;
      // 监听偏好持久化 (2026-11-19 语义调整): 设备 (重)连后自行补发当前
      // listenState (server_link.cpp), 两侧都以设备回执为准
    }
    console.log(`[WS] ${clientType} connected (total: ${clients.size})`);

    // 新客户端连接后发送当前状态 (含监听状态, 避免晚入的 App 显示过期开关；
    // 设备级哭声提醒总闸一并下发, App 端本地偏好据此对齐服务端真值, v1.1.38；
    // OTA 阶段 1 附带当前升级状态——正在升级时新打开的 App 立即可见进度)
    ws.send(JSON.stringify({
      type: 'init',
      status: detector.status,
      durationSec: detector.getDurationSec(),
      listening: deviceListening,
      cryAlertEnabled: familyStore?.getDeviceSettings?.().cryAlertEnabled !== false,
      otaState: otaStore.getOtaState(),
    }));

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());

        if (msg.type === 'ping') {
          ws.lastAliveAt = Date.now();
          ws.send(JSON.stringify({ type: 'pong' }));
          return;
        }

        if (msg.type === 'audio' && clientType === 'esp32') {
          // 调试接管期间暂停真实帧喂入：真实低音量样本 0.5s 内就会把模拟状态
          // 冲掉（滑动窗口判定），接管解除后自动恢复（方案 §4.1）
          if (isDebugOverrideActive()) {
            return;
          }
          // ESP32 发来的数据: { type: 'audio', rms: number, peak: number }
          // 附带最近一次设备端模型识别结果 (有监听才产生, 过期视为无)
          const label = lastInference && Date.now() - lastInference.ts < LABEL_FRESH_MS
            ? lastInference.label
            : null;
          // 先喂状态机，再按 feed() 之后的**最终状态** anchor 状态段：
          // feed() 可能当场切状态（offline→awake、安静阈值→sleeping 等），
          // 若先 anchor 会多留一条 0ms 的中间脏段，且闪断重连时可能锚在旧状态上。
          detector.feed(msg.rms, msg.peak, label);
          // 首帧真实数据 / 闪断重连后的首帧：确保开放段反映当前真实状态
          // （重连时这里会把残留的 offline 段封口并转回在线态，见 statusRecorder）
          statusRecorder?.ensureOpen(detector.status);
          // 采样表只作实时/诊断数据源（音量、hasDevice 判据），不参与时长/次数口径
          dataStore.addRecord(msg.rms, msg.peak, detector.status);

          // 广播音量数据给所有 app 客户端（告警壳连接跳过，见 ws.alertOnly）
          broadcastToApps({
            type: 'volume',
            rms: msg.rms,
            peak: msg.peak,
            status: detector.status,
            durationSec: detector.getDurationSec(),
          }, { skipAlert: true });
          return;
        }

        if (msg.type === 'inference' && clientType === 'esp32') {
          // 设备端模型识别结果: { type:'inference', label, score, rms }
          lastInference = { label: msg.label, ts: Date.now() };
          broadcastToApps({
            type: 'inference',
            label: msg.label,
            score: msg.score,
            rms: msg.rms,
          }, { skipAlert: true });
          return;
        }

        if (msg.type === 'listenState' && clientType === 'esp32') {
          // 设备监听状态回执: { type:'listenState', listening }
          deviceListening = !!msg.listening;
          broadcastToApps({ type: 'listenState', listening: deviceListening }, { skipAlert: true });
          return;
        }

        if (msg.type === 'deviceInfo' && clientType === 'esp32') {
          // 设备网络遥测 (server_link.cpp 建连上报一次): 字段收紧长度防滥用
          const ssid = typeof msg.ssid === 'string' ? msg.ssid.slice(0, 64) : '';
          const ip = typeof msg.ip === 'string' ? msg.ip.slice(0, 45) : '';
          const rssi = typeof msg.rssi === 'number' && Number.isFinite(msg.rssi)
            ? Math.round(msg.rssi)
            : null;
          const fwVersion = typeof msg.fwVersion === 'string' ? msg.fwVersion.slice(0, 24) : '';
          deviceMeta = { ssid, ip, rssi, fwVersion, updatedAt: Date.now() };
          // OTA 阶段 1: 升级中设备以目标版本重连 → 状态机收敛 done
          if (fwVersion) otaStore.onDeviceConnected(fwVersion);
          console.log(`[WS] deviceInfo updated (fw ${fwVersion || 'unknown'})`);
          return;
        }

        if (msg.type === 'otaStatus' && clientType === 'esp32') {
          // OTA 阶段 2: 设备刷写失败自恢复后上报 { ok:false, error }
          otaStore.onDeviceOtaStatus(msg);
          return;
        }

        if (msg.type === 'cmd' && clientType === 'app') {
          if (familyRole === 'member') {
            // P-02 成员只读：监听开关等指令都是设备控制，成员端只收广播。
            // 权限检查前置 —— 授权判定先于参数校验，成员探测指令名也不泄露白名单内容
            ws.send(JSON.stringify({ type: 'error', code: 'FORBIDDEN', message: '成员仅可查看，无法控制设备' }));
            return;
          }
          // 白名单校验: 未知指令直接拒绝, 不透传设备
          if (!ALLOWED_DEVICE_CMDS.has(msg.cmd)) {
            ws.send(JSON.stringify({ type: 'error', code: 'BAD_REQUEST', message: '不支持的设备指令' }));
            return;
          }
          // listen_on/off = 监听偏好开关（设备端 NVS 持久化, 不随 App 在线启停,
          // 2026-11-19 语义调整）, 与其他指令一样原样透传, 以设备回执为准。
          // 设备离线时明确回执错误, 别让 App 开关静默无效
          if (esp32Client && esp32Client.readyState === esp32Client.OPEN) {
            sendToEsp32({ type: 'cmd', cmd: msg.cmd });
          } else {
            ws.send(JSON.stringify({ type: 'error', code: 'DEVICE_OFFLINE', message: '设备离线，指令未送达' }));
          }
          return;
        }
      } catch (e) {
        console.error('[WS] Invalid message:', raw.toString().slice(0, 50));
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
      if (clientType === 'esp32' && esp32Client === ws) {
        esp32Client = null;
        deviceListening = false;
        lastInference = null;
        deviceMeta = { ssid: '', ip: '', rssi: null, fwVersion: '', updatedAt: 0 };
        // 设备断开即封口：在最后一帧数据时刻结束在线段并转入 offline，
        // 之后的空窗绝不算成安睡（看门狗 15s 后也会调用，幂等）
        statusRecorder?.sealForDeviceLoss();
      }
      // 监听是设备端持久偏好, App 离开不改变设备状态（旧逻辑在此向设备发 listen_off）
      console.log(`[WS] ${clientType} disconnected (total: ${clients.size})`);
    });

    ws.on('error', (err) => {
      console.error('[WS] Error:', err.message);
    });
  });

  // 死连接清扫：30s 一轮协议层 ping，下一轮仍无 pong 即 terminate。
  // doze/NAT 造成的半开连接不发 FIN，客户端永远收不到 close 事件，
  // App 侧既有的 3s 重连逻辑无从触发——主动清扫让双方尽快感知断线。
  // App 自身另有 25s 应用层 ping（useBabyMonitor），两层互为补充。
  const HEARTBEAT_SWEEP_MS = 30_000;
  const heartbeatTimer = setInterval(() => {
    for (const ws of clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_SWEEP_MS);
  wss.on('close', () => clearInterval(heartbeatTimer));

  return wss;
}

/* 拒绝原因归类（只用于日志，不把令牌本体写进日志） */
function rejectReason(req) {
  const hasAuthz = typeof req.headers?.authorization === 'string';
  const hasApiKey = typeof req.headers?.['x-api-key'] === 'string';
  const hasQuery = typeof req.url === 'string' && req.url.includes('dtoken=');
  if (!hasAuthz && !hasApiKey && !hasQuery) return '固件未携带任何令牌，需重新配网写入';
  return '令牌与 server/.env 的 DEVICE_TOKEN 不一致';
}

function broadcast(data) {
  const json = JSON.stringify(data);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(json);
    }
  }
}

/* 只发给 App 客户端 (设备不需要 volume/inference 回声)。
 * skipAlert: true = 高频波形帧，对 mode=alert 壳连接跳过（方案 §2.1）；
 * 低频状态/设置帧（statusChange/deviceSettings/familyChanged）不传，壳必收 */
function broadcastToApps(data, { skipAlert = false } = {}) {
  const json = JSON.stringify(data);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN && ws !== esp32Client && !(skipAlert && ws.alertOnly)) {
      ws.send(json);
    }
  }
}

/* 转发给设备 (App 下发的指令) */
function sendToEsp32(data) {
  if (esp32Client && esp32Client.readyState === esp32Client.OPEN) {
    esp32Client.send(JSON.stringify(data));
  } else {
    console.log('[WS] cmd dropped: esp32 not connected');
  }
}

export function getOnlineCount() {
  return clients.size;
}

/** 设备 WS 是否在线（OTA 触发等「必须可达设备」的判据）。
 *  不用 detector.status——后者有开机 15s 假在线窗口（无数据 15s 才判离线），
 *  而 OTA 指令只能经 WS 下发，以连接为准才不会对着空气发指令 */
export function isEsp32Connected() {
  return !!(esp32Client && esp32Client.readyState === esp32Client.OPEN);
}

/* ===== 调试台辅助（方案 §4.1，仅调试链路调用，返回值均脱敏）===== */

/** 当前连接摘要列表（不含 token 等任何凭据） */
export function getDebugClients() {
  const list = [];
  for (const ws of clients) {
    list.push({
      id: ws.clientId,
      // mode=alert 壳连接单独标记，调试台「在线客户端」表一眼确认原生壳是否在线
      clientType: ws === esp32Client ? 'esp32' : (ws.alertOnly ? 'app-shell' : 'app'),
      role: ws.authRole,
      connectedAt: ws.connectedAt,
      isAlive: ws.isAlive,
    });
  }
  return list;
}

/** 调试引擎心跳帧广播（只发 App 客户端，结构与真实 volume 帧一致；壳连接跳过） */
export function broadcastDebugVolume(frame) {
  broadcastToApps({ type: 'volume', ...frame }, { skipAlert: true });
}

/** 调试监听态广播：同步模块级真值（晚入 App 的 init 才不会拿到过期开关），
 *  设备真实 listenState 回执到达时自动覆盖回真值（壳连接跳过） */
export function broadcastDebugListenState(listening) {
  deviceListening = !!listening;
  broadcastToApps({ type: 'listenState', listening: deviceListening }, { skipAlert: true });
}

/** 当前监听态（调试台快照用） */
export function getDeviceListening() {
  return deviceListening;
}

/** 供 REST 接口向在线设备下发控制指令（仅白名单内）；返回是否发送成功 */
export function sendCommandToEsp32(cmd) {
  if (!ALLOWED_DEVICE_CMDS.has(cmd)) return false;
  if (esp32Client && esp32Client.readyState === esp32Client.OPEN) {
    esp32Client.send(JSON.stringify({ type: 'cmd', cmd }));
    return true;
  }
  return false;
}

/** 供 GET /api/baby/device 返回设备实时网络信息（ssid/ip/rssi） */
export function getDeviceMeta() {
  return { ...deviceMeta };
}

/** 家庭变更广播（成员加入/移除/解散）：在线成员端据此实时收敛本地共享态（E-13） */
export function notifyFamilyChanged(payload) {
  broadcastToApps({ type: 'familyChanged', ...payload });
}

/** 设备级设置变更广播（哭声提醒总闸，v1.1.38）：所有者改 /api/baby/settings 后调用，
 *  在线 App 端据此即时同步本地偏好，后台本地通知门控（maybeNotifyCry）立即生效 */
export function notifyDeviceSettingsChanged(payload) {
  broadcastToApps({ type: 'deviceSettings', ...payload });
}

/** OTA 进度广播（阶段 1）：otaStore 状态机每次对外发布经此推给在线 App
 *  （纯 UI 帧，告警壳连接不需要，跳过） */
export function notifyOtaProgress(payload) {
  broadcastToApps({ type: 'otaProgress', ...payload }, { skipAlert: true });
}

// 注入进度广播回调（otaStore 不反向 import handler，避免循环依赖）。
// broadcastToApps 用模块级 clients，本文件加载完成前不会被调用（有升级才有帧）
otaStore.setProgressNotifier((payload) => notifyOtaProgress(payload));

/**
 * OTA 升级指令直发（阶段 1，仅 /api/baby/ota/trigger 经版本/哈希校验后调用）。
 * 刻意不走 ALLOWED_DEVICE_CMDS 白名单透传：那条路是 App 可用的，而 ota_update
 * 携带 version/size/sha256，必须只由服务端校验后的 trigger 路径下发。
 * @returns {boolean} 设备在线且已发送
 */
export function sendOtaCommandToEsp32({ version, size, sha256 }) {
  if (esp32Client && esp32Client.readyState === esp32Client.OPEN) {
    esp32Client.send(JSON.stringify({ type: 'cmd', cmd: 'ota_update', version, size, sha256 }));
    return true;
  }
  return false;
}

/* 会话吊销踢断（v1.1.38 审查修复）：只吊销 familyStore 里的 token 管不住已建立的
 * WS 连接——被踢设备仍能继续收实时广播、向 ESP32 下发 cmd。4001 为自定义
 * 「会话已吊销」，App 端 onClose 后走既有重连链，下次握手被 upgrade 期 401 拒绝 */
const WS_REVOKED_CODE = 4001;
const WS_REVOKED_REASON = 'Session revoked';

function closeWithRevoked(ws) {
  try {
    ws.close(WS_REVOKED_CODE, WS_REVOKED_REASON);
  } catch {
    // 连接已在关闭流程中：忽略
  }
}

/** 改密成功后踢断其他设备的 owner WS 连接（保留当前 currentToken 的连接）。
 *  只匹配 owner 角色：改密不吊销成员 token，成员连接不受影响 */
export function closeOtherOwnerConnections(currentToken) {
  for (const ws of clients) {
    if (ws.authRole === 'owner' && ws.authToken && ws.authToken !== currentToken) {
      closeWithRevoked(ws);
    }
  }
}

/** 登出 / 成员退出共享后踢断被吊销 token 对应的 WS 连接 */
export function closeConnectionsByToken(token) {
  if (!token) return;
  for (const ws of clients) {
    if (ws.authToken && ws.authToken === token) {
      closeWithRevoked(ws);
    }
  }
}
