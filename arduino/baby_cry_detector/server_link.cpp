#include "server_link.h"

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <Preferences.h>
#include <mbedtls/md.h>
#include <esp_task_wdt.h>
#include <string.h>
#include <time.h>

#include "audio_pipeline.h"
#include "config.h"
#include "ota_updater.h"
#include "tls_roots.h"
#include "wifi_connect.h"

/* ================================================================== */
/*  状态                                                                */
/* ================================================================== */

static ServerCmdCallback     s_cmdCb   = nullptr;
static ServerLinkStateCallback s_stateCb = nullptr;

static bool     s_started = false;
static bool     s_connected = false;
static bool     s_listening = false;
static String   s_host;
static uint16_t s_port = 80;
static bool     s_useTls = false;     // wss:// / https:// 为 true
// 设备令牌（2026-11-26 鉴权）：由 BLE 配网写入 NVS，握手时放 Authorization 头。
// 不在固件里写死任何字面量 —— 公开仓库里等于公开密钥（AGENTS.md）。
static String   s_deviceToken;

/* 双客户端 + 统一收发口: 静态持有避免运行期 new/delete 堆碎片化。
 * ws:// 走 s_plainClient, wss:// 走 s_tlsClient, 收发统一经基类指针 s_conn */
static WiFiClient        s_plainClient;
static WiFiClientSecure  s_tlsClient;
static WiFiClient*       s_conn = nullptr;
static bool     s_tlsCertSet = false;   // 根证书只在首次 wss 会话前配置一次

static uint32_t s_lastAttempt = 0;
static uint32_t s_backoffMs = SERVER_BACKOFF_MIN_MS;   // 指数退避: 3→6→12→24→30s 封顶
static bool s_authRejected = false;   // 握手期 401 锁定: true 时停止重连（serverLinkStart 复位）
static bool s_suspendedForOta = false;  // OTA 升级中挂起: 断开且不重连（ota_updater 专用, 阶段 2）
static char s_otaErr[32] = { 0 };       // 待补报的 OTA 失败码（重连成功后发一帧 otaStatus）
static bool s_otaErrPending = false;
static uint32_t s_lastAudioSend = 0;
static uint32_t s_lastPingMs = 0;    // 上次 WS 心跳 ping
static uint32_t s_lastRxMs = 0;      // 上次收到服务端任何字节 (死链检测用)
static bool     s_inferDirty = false;
static char     s_inferLabel[24] = { 0 };
static float    s_inferScore = 0;
static uint32_t s_inferRms = 0;

static uint8_t  s_rxPayload[512];   // 下行帧解析缓冲

/* ================================================================== */
/*  base64 / SHA1 (与 audio_app.ino 的握手实现一致)                      */
/* ================================================================== */

static String base64Encode(const uint8_t* data, size_t len) {
  static const char tbl[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  String out;
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = (uint32_t)data[i] << 16;
    if (i + 1 < len) v |= (uint32_t)data[i + 1] << 8;
    if (i + 2 < len) v |= data[i + 2];
    out += tbl[(v >> 18) & 63];
    out += tbl[(v >> 12) & 63];
    out += (i + 1 < len) ? tbl[(v >> 6) & 63] : '=';
    out += (i + 2 < len) ? tbl[v & 63] : '=';
  }
  return out;
}

static String wsAcceptKey(const String& key) {
  String s = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  uint8_t hash[20];
  const mbedtls_md_info_t* md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA1);
  mbedtls_md(md, (const uint8_t*)s.c_str(), s.length(), hash);
  return base64Encode(hash, 20);
}

/* ================================================================== */
/*  帧: 客户端发送 (必须带掩码)                                          */
/* ================================================================== */

static bool wsSendMasked(uint8_t opcode, const uint8_t* payload, size_t len) {
  if (s_conn == nullptr || !s_conn->connected()) return false;
  static uint8_t masked[256];
  if (len > sizeof(masked)) return false;

  uint8_t maskKey[4];
  uint32_t r = (uint32_t)esp_random();
  memcpy(maskKey, &r, 4);

  uint8_t hdr[14];
  size_t h = 0;
  hdr[h++] = 0x80 | opcode;                 // FIN + opcode
  if (len < 126) {
    hdr[h++] = 0x80 | (uint8_t)len;
  } else if (len <= 0xFFFF) {
    hdr[h++] = 0x80 | 126;
    hdr[h++] = (uint8_t)(len >> 8);
    hdr[h++] = (uint8_t)(len & 0xFF);
  } else {
    hdr[h++] = 0x80 | 127;
    for (int i = 7; i >= 0; i--) hdr[h++] = (uint8_t)((uint64_t)len >> (i * 8));
  }
  memcpy(hdr + h, maskKey, 4);
  h += 4;

  for (size_t i = 0; i < len; i++) masked[i] = payload[i] ^ maskKey[i & 3];
  if (s_conn->write(hdr, h) != h) return false;
  if (len == 0) return true;   // write(buf, 0) 的返回值实现有差异, 空载荷不依赖它
  return s_conn->write(masked, len) == len;
}

static bool wsSendText(const char* text) {
  return wsSendMasked(0x1, (const uint8_t*)text, strlen(text));
}

/* ================================================================== */
/*  帧: 接收 (服务端下行不带掩码)                                        */
/* ================================================================== */

/* 从 {"type":"cmd","cmd":"listen_on"} 里取字符串值 (不处理转义, 够用) */
static String extractJsonString(const char* json, const char* key) {
  String pattern = String("\"") + key + "\"";
  const char* p = strstr(json, pattern.c_str());
  if (p == nullptr) return "";
  p += pattern.length();
  while (*p && *p != ':') p++;
  if (*p != ':') return "";
  p++;
  while (*p == ' ') p++;
  if (*p != '"') return "";
  p++;
  String out;
  while (*p && *p != '"') out += *p++;
  return out;
}

/* 处理一帧下行; 返回 false 表示连接应关闭 (close 帧或协议错误) */
static bool handleFrame(uint8_t opcode, const uint8_t* payload, size_t len) {
  if (opcode == 0x8) {                       // close → 回应 close 并断开
    wsSendMasked(0x8, nullptr, 0);
    return false;
  }
  if (opcode == 0x9) {                       // ping → pong
    wsSendMasked(0xA, payload, len);
    return true;
  }
  if (opcode == 0x1 && len > 0 && len < sizeof(s_rxPayload)) {
    char text[513];
    memcpy(text, payload, len);
    text[len] = '\0';
    String cmd = extractJsonString(text, "cmd");
    if (cmd == "ota_update") {
      // OTA 阶段 2: ota_update 携带 version/size/sha256, 直接交 ota_updater
      // 校验置任务（不进通用 cmd 回调——那条路没有参数通道，且升级指令不该
      // 与监听开关同权）。loop 异步执行, 此处绝不阻塞刷写
      String ver = extractJsonString(text, "version");
      String sha = extractJsonString(text, "sha256");
      size_t size = 0;
      const char* sp = strstr(text, "\"size\"");
      if (sp != nullptr) {
        sp = strchr(sp + 6, ':');
        if (sp != nullptr) size = (size_t)strtoul(sp + 1, nullptr, 10);
      }
      Serial.printf("[ServerLink] cmd: ota_update → %s (%u bytes)\n", ver.c_str(), (unsigned)size);
      otaRequestUpdate(ver.c_str(), size, sha.c_str());
      return true;
    }
    if (cmd.length() > 0 && s_cmdCb) {
      Serial.printf("[ServerLink] cmd: %s\n", cmd.c_str());
      s_cmdCb(cmd.c_str());
    }
  }
  return true;   // 其他 opcode (0x2 binary / 0xA pong) 忽略
}

/* 解析所有已到达的帧; 返回 false 表示连接应关闭。
 *
 * 帧错位 (Desync) 修复 (2026-11-29): 帧头/扩展长度字节一旦被 read() 消费,
 * 后续字节若超时未到齐绝不能 return true 继续下轮 —— 下轮会把帧体当帧头解析,
 * 从此永久错位。所有「消费了帧头但数据不齐/协议非法」的分支一律 return false
 * 强制断线重连 (指数退避护住重连成本)。 */
static bool wsProcessIncoming() {
  while (s_conn->available() >= 2) {
    uint8_t b0 = s_conn->read();
    uint8_t b1 = s_conn->read();
    uint8_t opcode = b0 & 0x0F;
    bool masked = b1 & 0x80;
    uint64_t len = b1 & 0x7F;
    if (len == 126) {
      uint32_t t0 = millis();
      while (s_conn->available() < 2 && millis() - t0 < 500) delay(1);
      if (s_conn->available() < 2) return false;   // 帧头已消费, 数据不齐 = 断线重连
      len = (uint16_t)s_conn->read() << 8 | s_conn->read();
    } else if (len == 127) {
      uint32_t t0 = millis();
      while (s_conn->available() < 8 && millis() - t0 < 500) delay(1);
      if (s_conn->available() < 8) return false;
      len = 0;
      for (int i = 0; i < 8; i++) len = (len << 8) | s_conn->read();
    }
    if (masked) {
      // RFC6455 §5.1: 服务端→客户端帧不得带掩码。真收到 = 对端不是预期服务器,
      // 旧版「丢掩码字节继续」会把掩码后的密文当 payload 解析, 必然错位 —— 直接断
      Serial.println("[ServerLink] ERR: 服务端下行帧带掩码 (协议非法), 断开重连");
      return false;
    }
    if (len >= sizeof(s_rxPayload)) return false;   // 超长 (>= 512), 异常连接

    size_t got = 0;
    uint32_t t0 = millis();
    while (got < len && millis() - t0 < 1000) {
      if (s_conn->available() > 0) {
        got += s_conn->read(s_rxPayload + got, (size_t)(len - got));
      } else {
        delay(1);
      }
    }
    if (got < len) return false;                    // payload 超时: 同样不能续, 断线重连
    if (!handleFrame(opcode, s_rxPayload, (size_t)len)) return false;
  }
  return true;
}

/* ================================================================== */
/*  连接                                                                */
/* ================================================================== */

/* 解析 ws(s):// 或 http(s):// 前缀的 host[:port] (path 固定 /ws?device=esp32, 忽略传入路径)。
 * wss:// / https:// → TLS 模式 (默认端口 443); ws:// / http:// → 明文 (默认 80)。
 * 服务器地址由 App 配网下发, server_url.h 的写入口校验第一天就放行 wss:// */
static bool parseServerUrl(const String& url) {
  String u = url;
  u.trim();
  if (u.startsWith("wss://")) {
    s_useTls = true;
    u = u.substring(6);
    s_port = 443;
  } else if (u.startsWith("https://")) {
    s_useTls = true;
    u = u.substring(8);
    s_port = 443;
  } else if (u.startsWith("ws://")) {
    s_useTls = false;
    u = u.substring(5);
    s_port = 80;
  } else if (u.startsWith("http://")) {
    s_useTls = false;
    u = u.substring(7);
    s_port = 80;
  } else {
    Serial.println("[ServerLink] ERR: URL 需以 ws:// 或 wss:// 开头");
    return false;
  }
  int slash = u.indexOf('/');
  if (slash >= 0) u = u.substring(0, slash);       // 忽略 URL 里的路径
  int colon = u.indexOf(':');
  if (colon >= 0) {
    s_host = u.substring(0, colon);
    s_port = (uint16_t)u.substring(colon + 1).toInt();
  } else {
    s_host = u;   // 端口保持协议默认值
  }
  if (s_host.length() == 0 || s_port == 0) return false;
  return true;
}

static void setConnected(bool on) {
  if (s_connected == on) return;
  s_connected = on;
  if (s_stateCb) s_stateCb(on);
}

static bool tryConnect() {
  if (s_host.length() == 0) return false;

  if (s_useTls) {
    if (!s_tlsCertSet) {
      // 根证书集合 (tls_roots.h, 本机证书库提取并逐张校验) 只配置一次:
      // setCACert 仅存指针不拷贝, const 字面量在 Flash 常驻、生命周期安全。
      // 严禁 setInsecure() —— CF 边缘证书会轮换, 但都在这批公网根的签名链上
      s_tlsClient.setCACert(TLS_ROOT_CA_BUNDLE);
      // 3.x 超时口径 (2026-11-29 核对框架源码): setConnectionTimeout=毫秒
      // (旧 seconds 口径的 setTimeout 在 3.x 已不存在, 传 3 会变 3ms);
      // setHandshakeTimeout=秒 (库内部 ×1000)
      s_tlsClient.setConnectionTimeout(3000);
      s_tlsClient.setHandshakeTimeout(5);   // TLS 握手上限 5s
      s_tlsCertSet = true;
    }
    Serial.printf("[ServerLink] TLS connect %s:%u ...\n", s_host.c_str(), s_port);
    s_plainClient.stop();
    s_tlsClient.stop();
    // TCP + TLS 握手一体, 3s 上限; 期间阻塞 loop, 靠下面的等待循环喂看门狗兜底
    if (s_tlsClient.connect(s_host.c_str(), s_port, 3000) != 1) {
      Serial.println("[ServerLink] TLS connect failed");
      return false;
    }
    s_conn = static_cast<WiFiClient*>(&s_tlsClient);
  } else {
    Serial.printf("[ServerLink] connect %s:%u ...\n", s_host.c_str(), s_port);
    s_plainClient.stop();
    s_tlsClient.stop();
    if (!s_plainClient.connect(s_host.c_str(), s_port, 3000)) {
      Serial.println("[ServerLink] connect failed");
      return false;
    }
    s_conn = &s_plainClient;
  }

  /* --- 握手 --- */
  uint8_t rawKey[16];
  for (size_t i = 0; i < sizeof(rawKey); i++) rawKey[i] = (uint8_t)(esp_random() & 0xFF);
  String key = base64Encode(rawKey, sizeof(rawKey));

  /* Host 头: 默认端口不带 :port —— Cloudflare 边缘按 SNI/Host 路由,
   * 非标端口的 Host 会造成路由/日志口径不一致 */
  String hostHdr = s_host;
  if ((s_useTls && s_port != 443) || (!s_useTls && s_port != 80)) {
    hostHdr += ":" + String(s_port);
  }

  String req = String("GET /ws?device=esp32 HTTP/1.1\r\n") +
               "Host: " + hostHdr + "\r\n" +
               "Upgrade: websocket\r\n" +
               "Connection: Upgrade\r\n" +
               "Sec-WebSocket-Key: " + key + "\r\n" +
               "Sec-WebSocket-Version: 13\r\n";
  // 鉴权头：未配令牌时不发（服务端会拒绝，日志会提示去配网写入）
  if (s_deviceToken.length() > 0) {
    req += "Authorization: Bearer " + s_deviceToken + "\r\n";
  }
  req += "\r\n";
  s_conn->print(req);

  static char respBuf[1024];
  size_t respLen = 0;
  uint32_t t0 = millis();
  bool done = false;
  while (millis() - t0 < 3000) {
    esp_task_wdt_reset();   // 握手等待期喂任务看门狗 (30s TWDT 兜底, 正常等响应别误杀)
    while (s_conn->available()) {
      if (respLen >= sizeof(respBuf) - 1) { done = true; break; }
      respBuf[respLen++] = (char)s_conn->read();
      if (respLen >= 4 && memcmp(respBuf + respLen - 4, "\r\n\r\n", 4) == 0) { done = true; break; }
    }
    if (done) break;
    delay(1);
  }
  respBuf[respLen] = '\0';
  if (respLen == 0 || !done) {
    Serial.println("[ServerLink] handshake timeout");
    return false;
  }

  String resp(respBuf);
  // 握手期 401 = 设备令牌被 server 拒绝（方案 §2 第 5 项）。服务端已改为在
  // 升级前直接回 401 JSON（旧版是 101 后再 close(1008)，固件会误判「已连接」
  // 上报 server_connected，造成配网假成功）。锁定并停止重连——恢复途径 =
  // 重新配网（serverLinkStart 复位）或重启。
  if (resp.startsWith("HTTP/1.1 401")) {
    s_authRejected = true;
    Serial.println("[ServerLink] 401 Unauthorized: 设备令牌无效或缺失, 已停止重连");
    Serial.println("[ServerLink]   恢复: App 配对页高级设置重填 DEVICE_TOKEN 后重连/重启");
    return false;
  }
  if (!resp.startsWith("HTTP/1.1 101")) {
    Serial.printf("[ServerLink] handshake rejected: %.32s\n", respBuf);
    return false;
  }
  String expect = wsAcceptKey(key);
  // Node ws 库响应头为全小写, 查找用大写副本 (toUpperCase 不改变偏移),
  // 值比较仍用原文 (base64 区分大小写)
  String respUpper = resp;
  respUpper.toUpperCase();
  int accIdx = respUpper.indexOf("SEC-WEBSOCKET-ACCEPT:");
  String accVal = (accIdx >= 0) ? resp.substring(accIdx + 21) : String();
  accVal.trim();   // 冒号后有一个空格, 必须去掉再比较
  if (accIdx < 0 || !accVal.startsWith(expect)) {
    Serial.printf("[ServerLink] accept key mismatch (found=%d)\n", accIdx >= 0);
    return false;
  }

  s_lastAudioSend = 0;   // 连上立即发一帧心跳
  s_lastPingMs = 0;      // 连上立即发一帧 ping
  s_lastRxMs = millis();
  setConnected(true);
  Serial.printf("[ServerLink] connected %s://%s:%u/ws (free heap=%u)\n",
                s_useTls ? "wss" : "ws", s_host.c_str(), s_port, ESP.getFreeHeap());
  return true;
}

static void disconnect() {
  s_plainClient.stop();
  s_tlsClient.stop();
  s_conn = nullptr;
  setConnected(false);
  Serial.println("[ServerLink] disconnected");
}

/* ================================================================== */
/*  上报                                                                */
/* ================================================================== */

static void sendAudio() {
  uint32_t rms;
  int32_t peak;
  audioPipelineLevel(&rms, &peak);
  char msg[96];
  snprintf(msg, sizeof(msg), "{\"type\":\"audio\",\"rms\":%u,\"peak\":%d}",
           rms, peak);
  if (!wsSendText(msg)) disconnect();
}

static void sendInference() {
  char msg[160];
  snprintf(msg, sizeof(msg),
           "{\"type\":\"inference\",\"label\":\"%s\",\"score\":%.3f,\"rms\":%u}",
           s_inferLabel, s_inferScore, s_inferRms);
  if (wsSendText(msg)) {
    s_inferDirty = false;
  } else {
    disconnect();
  }
}

static void sendListenState() {
  char msg[64];
  snprintf(msg, sizeof(msg), "{\"type\":\"listenState\",\"listening\":%s}",
           s_listening ? "true" : "false");
  wsSendText(msg);
}

// 设备网络遥测 (2026-11-30 无感切换): SSID/IP/RSSI 随建连上报一次,
// 后端转发到 App 设备详情页 (改进点 8 遥测)。SSID 来自设备自己的 NVS,
// 非敏感凭据本体, 但仍按日志规范走 JSON 转义防注入
static void sendDeviceInfo() {
  // 最坏情形: 32 字节 SSID 中引号/反斜杠全转义翻倍 (64) + IP/RSSI/外壳 ≈ 150
  // (OTA 阶段 1 起 appends "fwVersion":"x.y.z" ≈ 22), msg[240] < wsSendMasked
  // 缓冲 256, 安全
  char msg[240];
  String ssid = wifiGetCurrentSSID();
  String esc;
  esc.reserve(ssid.length() + 4);
  for (size_t i = 0; i < ssid.length(); i++) {
    char ch = ssid[i];
    if (ch == '"' || ch == '\\') {
      esc += '\\';
      esc += ch;
    }
    else if ((uint8_t)ch < 0x20) {
      esc += ' ';   // 控制字符不可进 JSON, 降级为空格
    }
    else {
      esc += ch;
    }
  }
  snprintf(msg, sizeof(msg),
           "{\"type\":\"deviceInfo\",\"ssid\":\"%s\",\"ip\":\"%s\",\"rssi\":%d,\"fwVersion\":\"%s\"}",
           esc.c_str(), wifiGetIP().c_str(), (int)wifiGetRSSI(), FW_VERSION);
  wsSendText(msg);
}

/* ================================================================== */
/*  公开接口                                                            */
/* ================================================================== */

void serverLinkStart(ServerCmdCallback cmdCb, ServerLinkStateCallback stateCb) {
  s_cmdCb = cmdCb;
  s_stateCb = stateCb;
  /* P0 空指针修复 (2026-11-29 复审): 已建连时重新配网/WiFi 闪断重连会重跑这里,
   * 若只置 s_conn = nullptr 而不断开, 下轮 serverLinkLoop() 对 s_conn->available()
   * 的解引用直接崩溃。已建连/在拨时走 disconnect() 统一断开 + 通知 App；
   * 首启静默态只做无日志清理 —— 每次 WiFi 重连都刷一行 disconnected 是噪音
   * (真机联调实证, 2026-11-29) */
  if (s_conn != nullptr || s_connected) {
    disconnect();
  } else {
    s_plainClient.stop();
    s_tlsClient.stop();
    s_conn = nullptr;
  }
  s_authRejected = false;                 // 按最新的 NVS 令牌重新尝试
  s_backoffMs = SERVER_BACKOFF_MIN_MS;    // 退避复位
  s_lastAttempt = 0;                      // 新目标立即拨号, 不吃上轮退避的残余等待
  s_tlsCertSet = false;                   // 服务器可能换了 (ws↔wss), 重配证书口径

  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, true);
  String url = prefs.getString(NVS_KEY_SERVER_URL, "");
  s_deviceToken = prefs.getString(NVS_KEY_DEVICE_TOKEN, "");
  prefs.end();

  if (s_deviceToken.length() > 0) {
    Serial.printf("[ServerLink] device token loaded (len=%u)\n", (unsigned)s_deviceToken.length());
  } else {
    Serial.println("[ServerLink] ⚠️ 未配置设备令牌，server 开启鉴权后将拒绝连接（需 BLE 配网写入）");
  }

  if (url.length() == 0) {
    Serial.println("[ServerLink] 未配置服务器地址 (BLE 配网时写入, 或 /setserver?url=)");
    s_started = true;   // 仍然启动循环, 期间 /setserver 写入后重启生效
    return;
  }
  if (!parseServerUrl(url)) {
    Serial.printf("[ServerLink] ERR: 服务器地址无效: %s\n", url.c_str());
    return;
  }
  s_started = true;
  Serial.printf("[ServerLink] target: %s://%s:%u (from NVS)\n",
                s_useTls ? "wss" : "ws", s_host.c_str(), s_port);
}

void serverLinkSetListening(bool on) {
  if (s_listening == on) return;
  s_listening = on;
  if (s_connected) sendListenState();
}

void serverLinkSetInference(const char* label, float score, uint32_t srcRms) {
  strlcpy(s_inferLabel, label, sizeof(s_inferLabel));
  s_inferScore = score;
  s_inferRms = srcRms;
  s_inferDirty = true;
}

bool serverLinkIsConnected() {
  return s_connected;
}

bool serverLinkAuthRejected() {
  return s_authRejected;
}

void serverLinkSuspendForOta() {
  s_suspendedForOta = true;
  disconnect();   // 主动断开 (释放 TLS 内部堆); loop 短路保证不重连不收发
  Serial.println("[ServerLink] OTA 挂起: WS 已断开, 暂停重连 (单 TLS 会话内存预算)");
}

void serverLinkResumeAfterOta() {
  if (!s_suspendedForOta) return;
  s_suspendedForOta = false;
  s_lastAttempt = 0;   // 清退避, loop 下轮立即重连
  s_backoffMs = SERVER_BACKOFF_MIN_MS;
  Serial.println("[ServerLink] OTA 恢复: 解除挂起, 立即重连");
}

void serverLinkQueueOtaError(const char* err) {
  if (err == nullptr) return;
  strlcpy(s_otaErr, err, sizeof(s_otaErr));
  s_otaErrPending = true;
  // 连接在位时立即补报（升级前置检查失败的场景: WS 尚未挂起, 也不会触发
  // 重连——只入队的话服务端要干等 15s 超时误报 device_no_response）;
  // 连接不在位（下载中挂起）则等 resume 后的重连再发
  if (s_connected) {
    char otaMsg[96];
    snprintf(otaMsg, sizeof(otaMsg),
             "{\"type\":\"otaStatus\",\"ok\":false,\"error\":\"%s\"}", s_otaErr);
    if (wsSendText(otaMsg)) {
      s_otaErrPending = false;
      Serial.printf("[ServerLink] OTA 失败码已补报: %s\n", s_otaErr);
    }
  }
}

void serverLinkLoop() {
  if (!s_started) return;
  if (s_suspendedForOta) return;   // OTA 升级中: 完全短路 (断开态, 不重连不收发)
  if (s_authRejected) return;   // 令牌被拒: 停止重连, 等重新配网或重启

  /* WiFi 断网感知: 断网时立即收敛连接状态, 不空撞 DNS (DNS 解析在断网卡上
   * 会拖满超时)。WiFi 恢复后 wifiConnectBegin → serverLinkStart 重启本链 */
  if (!wifiIsConnected()) {
    if (s_connected) disconnect();
    return;
  }

  /* TLS 时钟门槛: 1970 年盲拨 TLS 必因证书 notBefore 校验失败 (BADCERT_FUTURE)。
   * SNTP 由主固件在 wifi_connected 时 configTime 发起, 非阻塞; 未就绪前暂缓拨号,
   * 每 5s 一行诊断日志, 不阻塞主循环 */
  if (s_useTls && !s_connected && time(nullptr) < SERVER_TLS_MIN_EPOCH) {
    static uint32_t s_lastTimeWarn = 0;
    uint32_t nowMs = millis();
    if (nowMs - s_lastTimeWarn >= 5000) {
      s_lastTimeWarn = nowMs;
      Serial.printf("[ServerLink] TLS 等待 SNTP 校时 (time < %u), 暂缓拨号\n",
                    (unsigned)SERVER_TLS_MIN_EPOCH);
    }
    return;
  }

  if (!s_connected) {
    uint32_t now = millis();
    if (now - s_lastAttempt >= s_backoffMs) {
      s_lastAttempt = now;
      if (tryConnect()) {
        s_backoffMs = SERVER_BACKOFF_MIN_MS;          // 成功复位退避
        if (s_listening) sendListenState();           // 重连补发监听状态
        sendDeviceInfo();                             // 建连上报 SSID/IP/RSSI 遥测
        if (s_otaErrPending) {
          // OTA 刷写失败后的补报（阶段 2）: 失败码已由 serverLinkQueueOtaError
          // 入队, 此刻连接已恢复, 发完即清（只报一次）
          s_otaErrPending = false;
          char otaMsg[96];
          snprintf(otaMsg, sizeof(otaMsg),
                   "{\"type\":\"otaStatus\",\"ok\":false,\"error\":\"%s\"}", s_otaErr);
          wsSendText(otaMsg);
          Serial.printf("[ServerLink] OTA 失败码已补报: %s\n", s_otaErr);
        }
      } else {
        s_backoffMs = s_backoffMs * 2 >= SERVER_BACKOFF_MAX_MS
                          ? SERVER_BACKOFF_MAX_MS
                          : s_backoffMs * 2;          // 3→6→12→24→30s 封顶
        Serial.printf("[ServerLink] 下次重连退避 %lus\n",
                      (unsigned long)(s_backoffMs / 1000));
      }
    }
    return;
  }

  /* 活性刷新必须在 wsProcessIncoming 之前: 后者会消费掉所有到齐的帧,
   * 放在之后 available() 恒为 0, pong 到达也刷新不到 */
  uint32_t now = millis();
  if (s_conn->available() > 0) s_lastRxMs = now;

  if (!wsProcessIncoming()) {
    disconnect();
    return;
  }
  if (!s_conn->connected()) {
    disconnect();
    return;
  }

  if (now - s_lastRxMs >= SERVER_DEAD_LINK_MS) {
    Serial.printf("[ServerLink] 死链: %lus 未收到服务端任何数据, 主动重连\n",
                  (unsigned long)((now - s_lastRxMs) / 1000));
    disconnect();
    return;
  }
  if (now - s_lastPingMs >= SERVER_PING_MS) {
    s_lastPingMs = now;
    if (!wsSendMasked(0x9, nullptr, 0)) {   // WS 心跳 ping (服务端 ws 库自动回 pong)。
      disconnect();                          // 写失败 = 连接已死, 立即收敛走重连,
      return;                                // 别再往断开的 socket 上继续发帧
    }
  }

  uint32_t interval = s_listening ? SERVER_REPORT_MS_ACTIVE : SERVER_REPORT_MS_IDLE;
  if (now - s_lastAudioSend >= interval) {
    s_lastAudioSend = now;
    sendAudio();
  }
  // sendAudio() 内部失败会 disconnect() —— 已断开就不再触发推理上报
  // (否则 sendInference 对死连接再发一次失败, 重复走一遍 disconnect)
  if (s_connected && s_inferDirty) sendInference();
}
