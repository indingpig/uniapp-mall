#include "ota_updater.h"

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Update.h>
#include <Preferences.h>
#include <esp_ota_ops.h>
#include <esp_task_wdt.h>
#include <string.h>

#include "collect_server.h"
#include "config.h"
#include "sha256_sw.h"
#include "led.h"
#include "wifi_connect.h"
#include "server_link.h"
#include "server_url.h"
#include "tls_roots.h"   // static 数组: 本 TU 独立一份副本 (~8KB flash), 换取不动公共头

/* ================================================================== */
/*  状态                                                                */
/* ================================================================== */

static volatile bool s_taskRunning = false;
static bool   s_pending = false;
static char   s_ver[16] = { 0 };
static size_t s_size = 0;
static char   s_sha[65] = { 0 };
static bool   s_bootPrinted = false;

/* 升级期大对象一律文件静态 (2026-12-01 真机教训: buf[4096] 放 loopTask 栈上
 * (约 8KB) 叠加 HTTPClient→TLS 握手深调用链直接栈溢出崩溃, backtrace CORRUPTED)。
 * 与 server_link 的静态双客户端同一防碎片口径: 开机一次性定位, 运行期不 malloc */
static WiFiClientSecure s_otaTlsClient;
static WiFiClient       s_otaPlainClient;
static uint8_t          s_otaBuf[4096];
static Sha256Sw s_otaSha;

/* ================================================================== */
/*  参数校验与任务置位                                                  */
/* ================================================================== */

void otaRequestUpdate(const char* version, size_t size, const char* sha256) {
  // 参数合法性 (server 侧 trigger 已校验过, 这里再兜一道: 下行 JSON 理论上
  // 可被伪造 WS 帧注入, 绝不信任)
  if (version == nullptr || strlen(version) < 5 || strlen(version) >= sizeof(s_ver)) {
    Serial.println("[OTA] ERR: version 非法, 忽略升级指令");
    return;
  }
  for (const char* p = version; *p; p++) {
    if (!isdigit((unsigned char)*p) && *p != '.') {
      Serial.println("[OTA] ERR: version 含非法字符, 忽略升级指令");
      return;
    }
  }
  if (size == 0 || size > 0x300000UL) {   // app0/app1 槽上限 3MB
    Serial.printf("[OTA] ERR: size=%u 越界, 忽略升级指令\n", (unsigned)size);
    return;
  }
  if (sha256 == nullptr || strlen(sha256) != 64) {
    Serial.println("[OTA] ERR: sha256 长度非法, 忽略升级指令");
    return;
  }
  for (const char* p = sha256; *p; p++) {
    if (!isxdigit((unsigned char)*p) || isupper((unsigned char)*p)) {
      Serial.println("[OTA] ERR: sha256 含非法字符, 忽略升级指令");
      return;
    }
  }

  strlcpy(s_ver, version, sizeof(s_ver));
  s_size = size;
  strlcpy(s_sha, sha256, sizeof(s_sha));
  s_pending = true;
  Serial.printf("[OTA] 收到升级任务: → %s (%u bytes), loop 异步执行\n",
                s_ver, (unsigned)s_size);
}

bool otaHasPending() {
  return s_pending;
}

bool otaIsRunning() {
  return s_taskRunning;
}

/* ================================================================== */
/*  启动健康确认 (rollback)                                             */
/* ================================================================== */

void otaConfirmBootIfPending() {
  const esp_partition_t* part = esp_ota_get_running_partition();
  esp_ota_img_states_t st;
  const esp_err_t qerr = esp_ota_get_state_partition(part, &st);
  // wss 能建连 = WiFi/TLS/固件主链路全活, 此刻无条件归一化为 VALID:
  // - 回滚开启时: PENDING → VALID 锁定新槽（本次开机内崩溃/联网失效没走到
  //   这里的话, bootloader 计数重启后自动回滚旧槽）
  // - 回滚关闭/状态异常时: 清掉 UNKNOWN/INVALID 残留（2026-12-01 真机实证:
  //   第二次 OTA 后状态会是 INVALID(2), 不归一化会在下次复位时引入歧途）
  // mark_app_valid 幂等且廉价, 每次建连调用无害
  esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
  if (!s_bootPrinted) {
    Serial.printf("[OTA] running fw %s @ %s (img state: %d, qerr=%d, confirm=%s)\n",
                  FW_VERSION, part->label, (qerr == ESP_OK ? (int)st : -1), (int)qerr,
                  err == ESP_OK ? "OK" : "FAIL");
  }
  s_bootPrinted = true;   // 幂等: WS 闪断重连不重复打印/确认
}

/* ================================================================== */
/*  升级执行                                                            */
/* ================================================================== */

/* 失败码入队交给 server_link 重连后补报 otaStatus（帧格式由 server_link
 * 统一处理, 本模块不碰 WS 帧原语）。普通返回: 调用方清理后回到 loop，
 * 推理由 onServerLinkState(true) / 30s 重试按既有路径恢复 —— 零人工介入 */
static void otaFail(const char* err) {
  Serial.printf("[OTA] ERR: %s, 恢复 WS 并上报\n", err);
  serverLinkQueueOtaError(err);
  serverLinkResumeAfterOta();
}

static void otaExecute();

/* 任务入口: 16KB 专属栈 (loopTask 8KB 扛不动 HTTPClient→TLS 握手深度,
 * Stack canary 真机崩过一次)。TWDT 顺手把本任务也纳入看护 */
static void otaTaskEntry(void* arg) {
  (void)arg;
  if (esp_task_wdt_add(nullptr) == ESP_OK) {
    Serial.println("[OTA] 任务栈 16KB 就位, 已纳入 TWDT 看护");
  }
  otaExecute();
  esp_task_wdt_delete(nullptr);
  s_taskRunning = false;
  vTaskDelete(nullptr);
}

void otaRunPending() {
  if (s_taskRunning) return;
  s_pending = false;   // one-shot 交棒给任务
  s_taskRunning = true;
  if (xTaskCreate(&otaTaskEntry, "otaTask", 16 * 1024, nullptr, 1, nullptr) != pdPASS) {
    // 任务栈分配失败 (内部堆吃紧): otaFail 立即上报, 不等服务端 15s 超时
    s_taskRunning = false;
    Serial.println("[OTA] ERR: 任务创建失败 (内存不足), 任务作废");
    otaFail("task_create_failed");
    return;
  }
  Serial.println("[OTA] 升级任务已拉起 (16KB 栈)");
}

static void otaExecute() {
  s_pending = false;   // one-shot: 无论成败, 本次任务到此为止

  /* --- 前置检查 --- */
  if (!wifiIsConnected()) {
    Serial.println("[OTA] ERR: WiFi 未连接, 任务作废");
    return;
  }
  if (collectServerIsClientActive()) {
    // 采集会话占着音频环形缓冲与 TLS 无关的堆, 硬抢会撕碎升级期内存预算;
    // OTA 只由 owner 触发, 与采集并发属异常使用。otaFail 立即上报, 不等服务
    // 端 15s 超时误报成 device_no_response
    Serial.println("[OTA] ERR: 局域网采集会话进行中, 任务作废");
    otaFail("collect_busy");
    return;
  }
  Serial.printf("[OTA] 开始升级 → %s (%u bytes), free=%u max=%u\n",
                s_ver, (unsigned)s_size, ESP.getFreeHeap(), ESP.getMaxAllocHeap());

  /* --- 释放资源: 停 WS 释放静态 WiFiClientSecure 的 TLS 内部堆 ---
   * 推理/采集已由主固件 loop 包装层停掉, 这里只管 WS */
  serverLinkSuspendForOta();

  /* --- 从 NVS 读 server_url / DEVICE_TOKEN, 拼固定下载路径 --- */
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, true);
  String base = prefs.getString(NVS_KEY_SERVER_URL, "");
  String token = prefs.getString(NVS_KEY_DEVICE_TOKEN, "");
  prefs.end();
  if (!serverUrlValid(base)) {
    otaFail("server_url_invalid");
    return;
  }
  if (token.length() == 0) {
    otaFail("no_device_token");
    return;
  }
  String httpBase = base;
  httpBase.replace("wss://", "https://");
  httpBase.replace("ws://", "http://");
  // 配网口径的 server_url 常带 /ws 路径后缀 (2026-12-01 真机: 拼出 /ws/api/ota/
  // firmware.bin → 404): 去掉尾部 /ws 与斜杠再拼 OTA 固定路径。
  // 教训: 别用「endsWith 三选一 ? 4 : 1」式三元——/ws 结尾会只剥 1 个字符
  // 剩下 /w (第二轮真机实测), 每种后缀显式剥各自长度
  bool stripped = true;
  while (stripped) {
    if (httpBase.endsWith("/ws/")) {
      httpBase.remove(httpBase.length() - 4);
    } else if (httpBase.endsWith("/ws")) {
      httpBase.remove(httpBase.length() - 3);
    } else if (httpBase.endsWith("/")) {
      httpBase.remove(httpBase.length() - 1);
    } else {
      stripped = false;
    }
  }
  // 红线: 固定路径, 绝不接受下行 JSON 里的任意 URL (防 SSRF/劫持到外部服务器)
  String url = httpBase + "/api/ota/firmware.bin";
  Serial.printf("[OTA] 下载: %s\n", url.c_str());

  /* --- 建连 (与 server_link 同一套 TLS 口径, 严禁 setInsecure) --- */
  // 判 httpBase 而非 base: 兼容 wss:// 与配网直接写 https:// 两种口径
  const bool useTls = httpBase.startsWith("https://");
  WiFiClient* client = nullptr;
  if (useTls) {
    s_otaTlsClient.setCACert(TLS_ROOT_CA_BUNDLE);   // 只存指针, 字面量 Flash 常驻
    client = &s_otaTlsClient;
  } else {
    client = &s_otaPlainClient;
  }
  s_otaTlsClient.stop();
  s_otaPlainClient.stop();

  HTTPClient http;
  if (!http.begin(*client, url)) {
    otaFail("url_parse_failed");
    return;
  }
  http.setConnectTimeout(10000);
  http.setTimeout(10000);
  http.addHeader("Authorization", "Bearer " + token);
  http.addHeader("Accept-Encoding", "identity");   // 防 gzip: Content-Length 必须是原始字节数
  http.addHeader("Connection", "close");
  esp_task_wdt_reset();   // GET 含 TCP+TLS 握手, 前后各喂一次防 TWDT 误杀
  const int httpCode = http.GET();
  esp_task_wdt_reset();
  if (httpCode != HTTP_CODE_OK) {
    Serial.printf("[OTA] ERR: HTTP %d\n", httpCode);
    http.end();
    otaFail("http_error");
    return;
  }
  const int contentLen = http.getSize();
  if (contentLen != (int)s_size) {
    // 代理/CDN 压缩或缓冲会破坏 Content-Length, 这是强校验红线
    Serial.printf("[OTA] ERR: Content-Length=%d != expected=%u\n", contentLen, (unsigned)s_size);
    http.end();
    otaFail("content_length_mismatch");
    return;
  }

  /* --- 软件 SHA-256 自检: 安全门前置, 必须在 Update.begin 之前 ---
   * (审查 P0: 自检失败路径未调 Update.abort() 会泄露 OTA 句柄) */
  if (!sha256Selftest()) {
    Serial.println("[OTA] ERR: 软件 SHA-256 自检失败, 任务作废");
    http.end();
    otaFail("sha256_selftest");
    return;
  }
  s_otaSha.begin();

  /* --- begin 写备用槽 --- */
  esp_task_wdt_reset();
  if (!Update.begin(s_size, U_FLASH)) {
    Serial.printf("[OTA] ERR: Update.begin 失败 (%s)\n", Update.errorString());
    http.end();
    otaFail("update_begin");
    return;
  }
  esp_task_wdt_reset();

  WiFiClient* stream = http.getStreamPtr();
  uint8_t* buf = s_otaBuf;   // 文件静态缓冲 (防栈溢出, 见文件头注释)
  size_t written = 0;
  uint32_t lastByteMs = millis();
  uint32_t lastProgressPrint = written;
  const uint32_t STALL_TIMEOUT_MS = 15000;
  bool failed = false;
  const char* failErr = nullptr;
  const esp_partition_t* targetPart = esp_ota_get_next_update_partition(nullptr);

  Serial.printf("[OTA] 下载刷写中 (备用分区 %s)...\n", targetPart ? targetPart->label : "?");
  while (written < s_size && !failed) {
    esp_task_wdt_reset();   // 4KB 块节奏喂 TWDT (30s 看门狗, 慢网也不误杀)
    const int avail = stream->available();
    if (avail > 0) {
      // 红线 (审查 P0): buf 是指针, sizeof(buf)==4 曾致 4 字节碎读碎写;
      // 用静态数组的真容量, 且与剩余字节取小, 防读超把缓冲外当流尾
      const int want = (int)sizeof(s_otaBuf) < avail ? (int)sizeof(s_otaBuf) : avail;
      const size_t remain = s_size - written;
      const int cap = (size_t)want < remain ? (int)want : (int)remain;
      const int n = stream->read(buf, cap);
      if (n <= 0) {
        failed = true;
        failErr = "read_error";
        break;
      }
      lastByteMs = millis();
      // 首块魔数校验: ESP32 镜像第一个字节恒为 0xE9 (附checksum头之外的基础校验)
      if (written == 0 && buf[0] != 0xE9) {
        failed = true;
        failErr = "magic_mismatch";
        break;
      }
      s_otaSha.update(buf, (size_t)n);
      if (Update.write(buf, (size_t)n) != (size_t)n) {
        failed = true;
        failErr = "write_failed";
        break;
      }
      written += (size_t)n;
      // 每 ~128KB: 蓝灯翻一次 + 进度日志 (肉眼可见 + 串口可查)
      if (written - lastProgressPrint >= 131072UL) {
        lastProgressPrint = written;
        led_toggle();
        Serial.printf("[OTA] %u / %u (%u%%)\n",
                      (unsigned)written, (unsigned)s_size, (unsigned)(written * 100UL / s_size));
      }
    } else {
      if (millis() - lastByteMs >= STALL_TIMEOUT_MS) {
        failed = true;
        failErr = "download_timeout";
        break;
      }
      delay(2);   // 无数据: 小步等待, 保持循环喂狗
    }
  }

  if (failed) {
    Serial.printf("[OTA] ERR: 下载/刷写失败 (%s) @ %u/%u\n", failErr, (unsigned)written, (unsigned)s_size);
    // (软件实现无资源需释放)
    Update.abort();
    http.end();
    otaFail(failErr);
    return;
  }
  if (written != s_size) {
    Serial.printf("[OTA] ERR: 字节数不符 (%u != %u)\n", (unsigned)written, (unsigned)s_size);
    // (软件实现无资源需释放)
    Update.abort();
    http.end();
    otaFail("size_mismatch");
    return;
  }

  /* --- 终检: SHA-256 比对 (hex 解码后常量时间异或累积, 不提前 return) --- */
  uint8_t shaBin[32];
  s_otaSha.finish(shaBin);
  volatile uint8_t diff = 0;
  for (size_t i = 0; i < 32; i++) {
    const char chH = s_sha[i * 2], chL = s_sha[i * 2 + 1];
    const uint8_t hi = (chH >= '0' && chH <= '9') ? (uint8_t)(chH - '0') : (uint8_t)(chH - 'a' + 10);
    const uint8_t lo = (chL >= '0' && chL <= '9') ? (uint8_t)(chL - '0') : (uint8_t)(chL - 'a' + 10);
    diff |= shaBin[i] ^ (uint8_t)((hi << 4) | lo);
  }
  if (diff != 0) {
    char computedHex[65] = { 0 };
    static const char HEX_TBL[] = "0123456789abcdef";
    for (size_t i = 0; i < 32; i++) {
      computedHex[i * 2] = HEX_TBL[shaBin[i] >> 4];
      computedHex[i * 2 + 1] = HEX_TBL[shaBin[i] & 0x0F];
    }
    Serial.printf("[OTA] ERR: SHA-256 不匹配, 拒绝翻槽\n  computed: %s\n  expected: %s\n",
                  computedHex, s_sha);
    Update.abort();
    http.end();
    otaFail("sha256_mismatch");
    return;
  }

  /* --- 翻槽重启 --- */
  http.end();
  if (!Update.end(true)) {
    Serial.printf("[OTA] ERR: Update.end 失败 (%s)\n", Update.errorString());
    otaFail("end_failed");
    return;
  }
  led_on();
  Serial.printf("[OTA] 校验通过, 已翻槽 (otadata → 备用分区), 300ms 后重启进新固件 %s\n", s_ver);
  delay(300);
  ESP.restart();   // 新固件启动后 onServerLinkState(true) → otaConfirmBootIfPending() 锁槽
}
