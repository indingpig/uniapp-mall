#include "local_ota.h"

#include "config.h"

#if ENABLE_COLLECT_SERVER

#include <ctype.h>
#include <esp_task_wdt.h>
#include <Preferences.h>
#include <Update.h>
#include <string.h>
#include <WiFi.h>
/* arduino-esp32 3.x 的 WiFi.h 不再传递包含 WiFiClient.h（2.0.x 时会），
 * 少了这一行只拿到 forward declaration → "invalid use of incomplete type" */
#include <WiFiClient.h>

#include "collect_server.h"   // collectServerIsClientActive（并发互斥门禁）
#include "ota_updater.h"      // otaHasPending / otaIsRunning（与公网 OTA 互斥）
#include "server_link.h"
#include "sha256_sw.h"

/* 主固件提供的推理生命周期（非静态全局，跨 TU 可见） */
extern void stopListening();

/* ================================================================== */
/*  为什么走「分片 POST」而不是一次 1.9MB 流式 POST                      */
/*                                                                     */
/*  App 侧（uni.request）对大 body 的进度回调只能反映「写进 JS 侧缓冲」， */
/*  与板子真实落盘进度无关；而 TCP 发送缓冲会让手机早早报 100%。分片后  */
/*  每个 chunk 的 HTTP 200 就是板子**真的把这段写进 flash** 的 ACK，      */
/*  进度条因此不发虚，且失败可只重传该片，不必整包重来。                  */
/* ================================================================== */

static const size_t   LOCAL_OTA_CHUNK_MAX = 64 * 1024;   // 单片上限（App 用 32KB）
static const uint32_t LOCAL_OTA_READ_TIMEOUT_MS = 15000; // 单片读取总超时
/* 会话空闲超时：App 在 begin/推送中途崩溃、切后台被系统杀掉、或网络直接断掉
 * 而未发 /ota/abort 时，板子会永久卡在 s_active=true 且 WS 挂起 —— 表现为设备
 * 离线且局域网直推入口永远 409。取 45s：单片最多 32KB、局域网传输本应 <1s，
 * 45s 无任何请求即可判定对端已死（同时留足 App 侧单次重试窗口） */
static const uint32_t LOCAL_OTA_SESSION_IDLE_MS = 45000;

static bool     s_active = false;
static size_t   s_expected = 0;
static size_t   s_written = 0;
static uint32_t s_lastActivityMs = 0;   // 最近一次 begin/chunk/end 的时刻
static char     s_ver[16] = { 0 };
static char     s_sha[65] = { 0 };
static char     s_lastErr[32] = { 0 };
static Sha256Sw s_shaCtx;

/* 大对象文件静态（与 ota_updater 同口径）：loopTask 栈 8KB 放不下 4KB 缓冲
 * 再叠加调用链；本模块在 collectServerLoop（loopTask）里跑，必须用静态缓冲 */
static uint8_t s_buf[4096];

/* ================================================================== */
/*  小工具                                                              */
/* ================================================================== */

/* 取请求头值（HTTP/1.1 头名大小写不敏感）。
 *
 * 逐 \r\n 逐行解析，不用 indexOf 找子串：
 *   - 子串匹配会误命中别的头的值里出现的同名片段（如 X-Fw-Size 出现在
 *     某个自定义头的 value 里），返回垃圾
 *   - 头名比较必须大小写不敏感：App 侧 uni.request 会按平台规范化大小写
 *     （Android 常见小写 x-device-token），CaseSensitive 比较会导致鉴权恒失败
 * 首行（请求行）不含 ':' 自然被跳过。 */
static String headerValue(const String& headers, const char* name) {
  int pos = 0;
  const int total = (int)headers.length();
  while (pos < total) {
    // 切出一行（不含 \r\n）
    int eol = headers.indexOf('\n', pos);
    if (eol < 0) eol = total;
    int lineEnd = eol;
    if (lineEnd > pos && headers[lineEnd - 1] == '\r') lineEnd--;

    const int colon = headers.indexOf(':', pos);
    if (colon >= 0 && colon < lineEnd) {
      String key = headers.substring(pos, colon);
      key.trim();
      if (key.equalsIgnoreCase(name)) {
        String v = headers.substring(colon + 1, lineEnd);
        v.trim();                 // 含前后空白与 \r 一并清掉
        return v;
      }
    }
    pos = eol + 1;
    if (eol >= total) break;
  }
  return "";
}

/* 设备令牌校验：与 server 侧同一把 DEVICE_TOKEN，常量时间比对。
 * 设备无令牌（调试态）一律拒绝 —— 未鉴权刷写绝不放行 */
static bool tokenOk(const String& candidate) {
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, true);
  String stored = prefs.getString(NVS_KEY_DEVICE_TOKEN, "");
  prefs.end();
  if (stored.length() == 0) {
    Serial.println("[LocalOTA] 拒绝: 设备未配置 DEVICE_TOKEN");
    return false;
  }
  if (candidate.length() != stored.length()) return false;
  uint8_t diff = 0;
  for (size_t i = 0; i < candidate.length(); i++) {
    diff |= (uint8_t)(candidate[i] ^ stored[i]);
  }
  return diff == 0;
}

static void sendJson(WiFiClient& c, int code, const char* body) {
  const char* reason = (code == 200) ? "OK" : (code == 400 ? "Bad Request"
                     : (code == 401 ? "Unauthorized" : (code == 409 ? "Conflict"
                     : (code == 405 ? "Method Not Allowed" : "Error"))));
  c.print("HTTP/1.1 ");
  c.print(code);
  c.print(" ");
  c.print(reason);
  c.print("\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: ");
  c.print(strlen(body));
  c.print("\r\nConnection: close\r\n\r\n");
  c.print(body);
}

/* 流式读取器：先吐 serveHttp 已读进缓冲的 leftover，再从 socket 续读。
 * 把「首片 leftover」与「后续 socket」两种来源收进一个整流器，避免调用点
 * 到处分叉（原实现把两者混在同一循环里，极易读错边界） */
struct BodyReader {
  WiFiClient& c;
  const uint8_t* left;
  size_t leftLen;
  uint32_t deadlineMs;

  /* 读满 n 字节到 dst；超时/断开返回 false */
  bool read(uint8_t* dst, size_t n) {
    size_t got = 0;
    if (leftLen > 0) {
      const size_t take = (leftLen < n) ? leftLen : n;
      memcpy(dst, left, take);
      left += take;
      leftLen -= take;
      got = take;
    }
    uint32_t lastWdt = millis();
    while (got < n) {
      if (c.available() > 0) {
        size_t want = n - got;
        if (want > 2048) want = 2048;   // 分小段读，每段之间喂狗
        const int r = c.read(dst + got, want);
        if (r > 0) {
          got += (size_t)r;
          esp_task_wdt_reset();
          lastWdt = millis();
          continue;
        }
      }
      /* 对端已断开且缓冲读空：立刻失败，别空转等满 15s（App 中途被杀/
       * 切网时若干等，不仅拖慢失败反馈，还会把 TWDT 逼到临界） */
      if (!c.connected()) return false;
      /* 必须用**有符号**差值：deadline 在未来时 (millis - deadline) 是无符号
       * 巨大值，`>= 0` 恒真 → 每次读立刻超时（2026-12-05 真机实证：首片
       * 读满 4096 字节后立刻 read_error）。与全仓其它回绕安全判定同口径 */
      if ((int32_t)(millis() - deadlineMs) >= 0) return false;
      /* 等待期间也喂狗：慢链路下单片可能要几秒才齐，不喂会被 TWDT 打死
       * （与 ota_updater.cpp 同一口径） */
      if ((uint32_t)(millis() - lastWdt) >= 1000) {
        esp_task_wdt_reset();
        lastWdt = millis();
      }
      delay(1);
    }
    return true;
  }
};

static void resetSession() {
  s_active = false;
  s_expected = 0;
  s_written = 0;
  s_ver[0] = 0;
  s_sha[0] = 0;
}

/* 失败收敛：中止刷写、恢复子系统、记失败码。
 * 注意：局域网直推的发起方是 App 自己，结果直接经 HTTP 响应回传，
 * 不依赖重连后的 otaStatus 补报（那条路是给公网 OTA 用的） */
static void failAndRestore(const char* err) {
  strlcpy(s_lastErr, err, sizeof(s_lastErr));
  Serial.printf("[LocalOTA] ERR: %s (已写 %u/%u)\n", err, (unsigned)s_written, (unsigned)s_expected);
  Update.abort();
  resetSession();
  serverLinkResumeAfterOta();
}

/* ================================================================== */
/*  分片接口                                                            */
/* ================================================================== */

static bool handleBegin(WiFiClient& c, const String& headers) {
  if (s_active) {
    sendJson(c, 409, "{\"ok\":false,\"err\":\"busy\"}");
    return true;
  }
  /* 并发互斥：公网 OTA 在途或采集会话进行中时拒绝直推，绝不在别人写盘/
   * 占音频环形缓冲时抢备用槽（两者共用 Update API 与内部堆预算，硬抢会把
   * 双方都搞死）。返回 409 让 App 明确知道「现在不行」，而不是静默失败。 */
  if (otaHasPending() || otaIsRunning() || collectServerIsClientActive()) {
    Serial.printf("[LocalOTA] busy: pending=%d running=%d collect=%d\n",
                  otaHasPending() ? 1 : 0, otaIsRunning() ? 1 : 0,
                  collectServerIsClientActive() ? 1 : 0);
    sendJson(c, 409, "{\"ok\":false,\"err\":\"busy\"}");
    return true;
  }
  String ver = headerValue(headers, "X-Fw-Version");
  String sizeStr = headerValue(headers, "X-Fw-Size");
  String sha = headerValue(headers, "X-Fw-Sha256");
  ver.trim();
  sha.trim();
  const long size = sizeStr.toInt();

  // 参数护栏与公网 OTA 同口径（下行值一律不信任）
  if (ver.length() < 5 || ver.length() >= sizeof(s_ver)) {
    sendJson(c, 400, "{\"ok\":false,\"err\":\"bad_version\"}");
    return true;
  }
  for (size_t i = 0; i < ver.length(); i++) {
    if (!isdigit((unsigned char)ver[i]) && ver[i] != '.') {
      sendJson(c, 400, "{\"ok\":false,\"err\":\"bad_version\"}");
      return true;
    }
  }
  if (size <= 0 || size > 0x300000L) {   // app0/app1 槽上限 3MB
    sendJson(c, 400, "{\"ok\":false,\"err\":\"bad_size\"}");
    return true;
  }
  if (sha.length() != 64) {
    sendJson(c, 400, "{\"ok\":false,\"err\":\"bad_sha256\"}");
    return true;
  }
  for (size_t i = 0; i < sha.length(); i++) {
    if (!isxdigit((unsigned char)sha[i]) || isupper((unsigned char)sha[i])) {
      sendJson(c, 400, "{\"ok\":false,\"err\":\"bad_sha256\"}");
      return true;
    }
  }
  if (!sha256Selftest()) {
    sendJson(c, 500, "{\"ok\":false,\"err\":\"sha256_selftest\"}");
    return true;
  }

  /* 释放内存再开写：停推理（PSRAM/内部堆）并挂起 WS（TLS 内部堆 ~40KB），
   * 与公网 OTA 同一套预算；失败路径 failAndRestore 负责恢复 */
  Serial.printf("[LocalOTA] begin → %s (%ld bytes), free=%u max=%u\n",
                ver.c_str(), size, ESP.getFreeHeap(), ESP.getMaxAllocHeap());
  stopListening();
  serverLinkSuspendForOta();

  esp_task_wdt_reset();   // 擦备用槽/建句柄可能耗时，前喂一次防 TWDT 误杀
  if (!Update.begin((size_t)size, U_FLASH)) {
    Serial.printf("[LocalOTA] Update.begin 失败 (%s)\n", Update.errorString());
    /* 只恢复 WS，**不在这里直调 startListening()**：推理启动时机全仓只允许
     * 四处（server_connected / listen_on 指令 / 会话结束恢复 / 30s 重试，
     * 见 AGENTS.md），由主固件 loop 的 sessionBusy 下降沿统一拉起。
     * 本函数跑在 collectServer 的 HTTP 处理里，直接调会与门禁打架。 */
    serverLinkResumeAfterOta();
    sendJson(c, 500, "{\"ok\":false,\"err\":\"update_begin\"}");
    return true;
  }
  s_shaCtx.begin();
  strlcpy(s_ver, ver.c_str(), sizeof(s_ver));
  strlcpy(s_sha, sha.c_str(), sizeof(s_sha));
  s_expected = (size_t)size;
  s_written = 0;
  s_lastErr[0] = 0;
  s_lastActivityMs = millis();   // 会话起点：空闲超时从此计时
  s_active = true;

  char body[96];
  snprintf(body, sizeof(body), "{\"ok\":true,\"size\":%u,\"chunkMax\":%u}",
           (unsigned)s_expected, (unsigned)LOCAL_OTA_CHUNK_MAX);
  sendJson(c, 200, body);
  return true;
}

static bool handleChunk(WiFiClient& c, const String& headers,
                        const uint8_t* leftover, size_t leftLen) {
  if (!s_active) {
    sendJson(c, 409, "{\"ok\":false,\"err\":\"not_started\"}");
    return true;
  }
  s_lastActivityMs = millis();   // 续期空闲超时
  const long clen = headerValue(headers, "Content-Length").toInt();
  if (clen <= 0 || (size_t)clen > LOCAL_OTA_CHUNK_MAX) {
    failAndRestore("bad_chunk_len");
    sendJson(c, 400, "{\"ok\":false,\"err\":\"bad_chunk_len\"}");
    return true;
  }
  /* 顺序强校验：offset 必须**存在、纯数字、且严格等于已写字节数**。
   * 原实现写的是 `if (declaredOff >= 0 && ...)`——负数/解析失败时条件整体为假，
   * 校验被**静默跳过**，等于允许任意偏移写入（可把镜像写花）。必须反过来：
   * 不合法即拒。 */
  const String offStr = headerValue(headers, "X-Chunk-Offset");
  if (offStr.length() == 0) {
    Serial.println("[LocalOTA] 缺少 X-Chunk-Offset");
    failAndRestore("offset_missing");
    sendJson(c, 400, "{\"ok\":false,\"err\":\"offset_missing\"}");
    return true;
  }
  for (size_t i = 0; i < offStr.length(); i++) {
    if (!isdigit((unsigned char)offStr[i])) {   // 负号/空白/字母一律拒
      Serial.printf("[LocalOTA] offset 非法: [%s]\n", offStr.c_str());
      failAndRestore("offset_invalid");
      sendJson(c, 400, "{\"ok\":false,\"err\":\"offset_invalid\"}");
      return true;
    }
  }
  const unsigned long declaredOff = strtoul(offStr.c_str(), nullptr, 10);
  if ((size_t)declaredOff != s_written) {
    Serial.printf("[LocalOTA] offset 错位: %lu != %u\n", declaredOff, (unsigned)s_written);
    failAndRestore("offset_mismatch");
    sendJson(c, 409, "{\"ok\":false,\"err\":\"offset_mismatch\"}");
    return true;
  }
  if (s_written + (size_t)clen > s_expected) {
    failAndRestore("overflow");
    sendJson(c, 400, "{\"ok\":false,\"err\":\"overflow\"}");
    return true;
  }

  BodyReader rd = { c, leftover, leftLen, millis() + LOCAL_OTA_READ_TIMEOUT_MS };
  size_t remaining = (size_t)clen;
  bool firstByteOfImage = (s_written == 0);
  while (remaining > 0) {
    const size_t want = remaining < sizeof(s_buf) ? remaining : sizeof(s_buf);
    if (!rd.read(s_buf, want)) {
      failAndRestore("read_error");
      sendJson(c, 500, "{\"ok\":false,\"err\":\"read_error\"}");
      return true;
    }
    // 首字节魔数（ESP32 镜像恒 0xE9）—— 传错文件/被压缩的最早拦截
    if (firstByteOfImage) {
      if (s_buf[0] != 0xE9) {
        failAndRestore("magic_mismatch");
        sendJson(c, 400, "{\"ok\":false,\"err\":\"magic_mismatch\"}");
        return true;
      }
      firstByteOfImage = false;
    }
    s_shaCtx.update(s_buf, want);
    if (Update.write(s_buf, want) != want) {
      failAndRestore("write_failed");
      sendJson(c, 500, "{\"ok\":false,\"err\":\"write_failed\"}");
      return true;
    }
    s_written += want;
    remaining -= want;
    rd.deadlineMs = millis() + LOCAL_OTA_READ_TIMEOUT_MS;   // 有进展就续期
  }

  char body[64];
  snprintf(body, sizeof(body), "{\"ok\":true,\"written\":%u}", (unsigned)s_written);
  sendJson(c, 200, body);
  return true;
}

static bool handleEnd(WiFiClient& c) {
  if (!s_active) {
    sendJson(c, 409, "{\"ok\":false,\"err\":\"not_started\"}");
    return true;
  }
  s_lastActivityMs = millis();   // 续期空闲超时
  if (s_written != s_expected) {
    failAndRestore("size_mismatch");
    sendJson(c, 400, "{\"ok\":false,\"err\":\"size_mismatch\"}");
    return true;
  }
  uint8_t digest[32];
  s_shaCtx.finish(digest);
  volatile uint8_t diff = 0;
  for (size_t i = 0; i < 32; i++) {
    const char chH = s_sha[i * 2], chL = s_sha[i * 2 + 1];
    const uint8_t hi = (chH >= '0' && chH <= '9') ? (uint8_t)(chH - '0') : (uint8_t)(chH - 'a' + 10);
    const uint8_t lo = (chL >= '0' && chL <= '9') ? (uint8_t)(chL - '0') : (uint8_t)(chL - 'a' + 10);
    diff |= digest[i] ^ (uint8_t)((hi << 4) | lo);
  }
  if (diff != 0) {
    failAndRestore("sha256_mismatch");
    sendJson(c, 400, "{\"ok\":false,\"err\":\"sha256_mismatch\"}");
    return true;
  }
  esp_task_wdt_reset();   // 终检/翻 otadata 前喂一次（对齐 ota_updater.cpp）
  if (!Update.end(true)) {
    Serial.printf("[LocalOTA] Update.end 失败 (%s)\n", Update.errorString());
    failAndRestore("end_failed");
    sendJson(c, 500, "{\"ok\":false,\"err\":\"end_failed\"}");
    return true;
  }
  char body[64];
  snprintf(body, sizeof(body), "{\"ok\":true,\"version\":\"%s\"}", s_ver);
  sendJson(c, 200, body);
  c.flush();
  Serial.printf("[LocalOTA] 校验通过, 已翻槽 → %s, 300ms 后重启\n", s_ver);
  delay(300);
  ESP.restart();
  return true;   // 不会走到
}

static bool handleAbort(WiFiClient& c) {
  if (s_active) failAndRestore("aborted_by_app");
  resetSession();
  sendJson(c, 200, "{\"ok\":true}");
  return true;
}

static bool handleState(WiFiClient& c) {
  char body[128];
  snprintf(body, sizeof(body),
           "{\"ok\":true,\"active\":%s,\"written\":%u,\"expected\":%u,\"err\":\"%s\"}",
           s_active ? "true" : "false", (unsigned)s_written, (unsigned)s_expected, s_lastErr);
  sendJson(c, 200, body);
  return true;
}

/* ================================================================== */
/*  入口                                                                */
/* ================================================================== */

bool localOtaHandleUpload(WiFiClient& c, const String& method, const String& path,
                          const String& headers, const uint8_t* leftover, size_t leftLen) {
  // 令牌优先于一切（含方法检查）：未鉴权方不应探测到通道细节
  if (!tokenOk(headerValue(headers, "X-Device-Token"))) {
    sendJson(c, 401, "{\"ok\":false,\"err\":\"unauthorized\"}");
    return true;
  }
  if (path == "/ota/state" && method == "GET") {
    return handleState(c);
  }
  if (method != "POST") {
    sendJson(c, 405, "{\"ok\":false,\"err\":\"method_not_allowed\"}");
    return true;
  }
  if (path == "/ota/begin") return handleBegin(c, headers);
  if (path == "/ota/chunk") return handleChunk(c, headers, leftover, leftLen);
  if (path == "/ota/end") return handleEnd(c);
  if (path == "/ota/abort") return handleAbort(c);
  sendJson(c, 404, "{\"ok\":false,\"err\":\"unknown_path\"}");
  return true;
}

bool localOtaIsRunning() {
  return s_active;
}

const char* localOtaLastError() {
  return s_lastErr;
}

/* 由 collectServerLoop() 周期调用：会话空闲超时自愈。
 * 不做这个的后果是真机级灾难——App 崩了/切后台被杀/断网，都不发 /ota/abort，
 * 板子永久 s_active=true 且 serverLink 处于挂起态：设备在 App 上显示离线、
 * 局域网直推入口永远 409，只能拔电重启。 */
void localOtaLoop() {
  if (!s_active) return;
  if (s_lastActivityMs == 0) {          // 刚 begin 但时间戳未落（保守起见）
    s_lastActivityMs = millis();
    return;
  }
  if ((uint32_t)(millis() - s_lastActivityMs) < LOCAL_OTA_SESSION_IDLE_MS) return;
  Serial.printf("[LocalOTA] 会话空闲 %lus 无请求, 判定对端已断 → 中止并恢复\n",
                (unsigned long)(LOCAL_OTA_SESSION_IDLE_MS / 1000));
  failAndRestore("session_timeout");
}

#else /* !ENABLE_COLLECT_SERVER */

bool localOtaHandleUpload(WiFiClient&, const String&, const String&, const String&,
                          const uint8_t*, size_t) {
  return false;
}
bool localOtaIsRunning() { return false; }
const char* localOtaLastError() { return ""; }
void localOtaLoop() {}

#endif /* ENABLE_COLLECT_SERVER */
