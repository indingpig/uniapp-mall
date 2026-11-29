#include "audio_pipeline.h"

#include <Arduino.h>
#include <ESP_I2S.h>
#include <atomic>
#include <math.h>

#include "config.h"
#include "esp_heap_caps.h"

/* 推理窗大小见 config.h INFER_WINDOW_SAMPLES (= EI_CLASSIFIER_RAW_SAMPLE_COUNT)。
 * 注意: 本文件不能 include babyCry_inferencing.h —— EI 模型头文件只允许
 * baby_infer.cpp 一个编译单元包含, 否则链接期重复定义 */

/* ================================================================== */
/*  高通滤波 (去除 DC + 50Hz 工频 + 亚声频隆隆声)                        */
/*  与 audio_app.ino / esp32_microphone.ino 逐位一致的唯一实现           */
/* ================================================================== */

typedef struct {
  float x1, y1, x2, y2, x3, y3;
} HighPassState;

static float hpProcess(HighPassState* st, float x) {
  float y = x - st->x1 + 0.99f * st->y1;
  st->x1 = x;
  st->y1 = y;
  float h1 = 0.9607f * (st->y2 + y - st->x2);
  st->x2 = y;
  st->y2 = h1;
  float h2 = 0.9607f * (st->y3 + h1 - st->x3);
  st->x3 = h1;
  st->y3 = h2;
  return h2;
}

static int16_t hpProcessI16(HighPassState* st, int16_t x) {
  float v = hpProcess(st, (float)x);
  if (v > 32767.0f) v = 32767.0f;
  else if (v < -32768.0f) v = -32768.0f;
  return (int16_t)v;
}

/* ================================================================== */
/*  状态                                                                */
/* ================================================================== */

static const uint32_t WINDOW_SAMPLES = INFER_WINDOW_SAMPLES;

/* 环形缓冲内存策略 (2026-11-19 复盘): 内部堆是配网 WiFi start、推理 32KB
 * 缓冲 + EI arena 的主战场, 大缓冲一律让路 ——
 *   - rmsRing (16KB): 电平表核心 UX, 常驻 (audioPipelineStart 分配)
 *   - wsRing (32KB, WS_RING_SAMPLES): 采集推流缓冲, audioPipelineStart 开机常驻预分配。
 *     曾按需分配 (CollectStart/CollectFree), 但已配网+连服态的暂停推理后
 *     自由堆贴着需求红线, 运行期碎片化下分配必失败 (2026-11-20 真机),
 *     改为开机定位分配 —— 代价是常态少 32KB, 换采集会话确定性可用 */
static int16_t* rmsRing = nullptr;                 // 电平表环形缓冲
/* 回绕修复 (2026-11-29): 原单调自增 rmsHead 在 74.5h (2^32/16kHz) 溢出瞬间,
 * 取模跳变会把电平表历史拉成噪声。改有界游标: rmsWriteIdx 恒在 [0, RING),
 * rmsValidCount 封顶 RING。二者仅采集任务 (Core 0) 写, 消费方经 levelMux
 * 临界区取快照 (audioPipelineRingRms) */
static uint32_t rmsWriteIdx = 0;
static uint32_t rmsValidCount = 0;

#if ENABLE_COLLECT_SERVER
/* 采集推流环形缓冲的无锁 SPSC 协议 (2026-11-29 重构):
 *   - Core 0 (采集任务) 只写 wsRingHead (溢出置 wsLost/wsLostEvents 并**丢弃
 *     当前新样本**, 绝不修改 wsRingTail —— Tail 的写权在消费核)
 *   - loop (Core 1) 只写 wsRingTail
 *   - 跨核可见性: 发布方 release / 观察方 acquire
 * 原 volatile 单调 uint32 既有溢出回绕, 又有双核各写一端的丢更新竞态 */
static int16_t* wsRing = nullptr;                  // 采集推流环形缓冲 (开机常驻, 见上)
static bool s_wsRingPreallocated = false;          // true=开机预分配, CollectFree 只复位不释放
static std::atomic<uint32_t> wsRingHead{0};        // 生产 (采集任务) 独占写
static std::atomic<uint32_t> wsRingTail{0};        // 消费 (loop 推 WS) 独占写
static std::atomic<bool> wsCollecting{false};
static std::atomic<uint32_t> wsSamples{0};
static std::atomic<bool> wsLost{false};
/* 丢样诊断仪表 (2026-11-24): 区分「平均排空不及」vs「瞬时阻塞尖峰」。
 * wsRingHighWater = 会话内最大积压 (贴满 = 排空长期跟不上);
 * wsLostEvents = 环满丢弃事件数 (现语义: 丢当前新样本) */
static std::atomic<uint32_t> wsRingHighWater{0};
static std::atomic<uint32_t> wsLostEvents{0};
#endif /* ENABLE_COLLECT_SERVER */

/* 环形缓冲分配: PSRAM 优先, 失败回落内部堆 (行为兜底, 与 windowRaw 同策略) */
static int16_t* allocRingBuffer(size_t samples, const char* tag) {
  const size_t bytes = samples * sizeof(int16_t);
  int16_t* p = (int16_t*)heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM);
  if (p != nullptr) {
    Serial.printf("[AudioPipe] %s %u B @ PSRAM\n", tag, (unsigned)bytes);
    return p;
  }
  p = (int16_t*)heap_caps_malloc(bytes, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  if (p != nullptr) {
    Serial.printf("[AudioPipe] %s %u B @ INTERNAL (PSRAM 分配失败回落)\n", tag, (unsigned)bytes);
  }
  return p;
}

/* 推理窗状态机: 0=填充中 1=待消费 2=消费中
 *
 * windowRaw 放在 PSRAM（2026-11-16）：32KB 纯数据、不参与 DMA，
 * 每 1 秒才填满一次，对访问速度不敏感，是"让出内部 SRAM"的最佳候选。
 * PSRAM 不可用时自动回落到内部堆（行为与旧版一致，不会因此起不来）。 */
static int16_t* windowRaw = nullptr;
static bool windowRawInPsram = false;
/* 推理窗状态机 0=填充中 1=待消费 2=消费中 (跨核交接用 CAS):
 *   - Core 0: 0->1 (填满), 1->0 (listen 关闭时撤回)
 *   - Core 1: 1->2 (TakeWindow), 2->0 (ReleaseWindow)
 * listenEnabled 跨核开关; windowFill 归 Core 0 **独占写** (2026-11-29 修复:
 * 旧版 SetListenEnabled 在 loopTask 直写 windowFill, 与采集任务并发 = 竞态) */
static std::atomic<uint8_t> windowState{0};
static std::atomic<bool> listenEnabled{false};
static uint32_t windowFill = 0;                    // 仅采集任务 (Core 0) 写
static std::atomic<uint32_t> droppedSamples{0};

/* 最近一个采集块的电平 (临界区保护) */
static portMUX_TYPE levelMux = portMUX_INITIALIZER_UNLOCKED;
static volatile uint32_t chunkRms = 0;
static volatile int32_t chunkPeak = 0;

/* ================================================================== */
/*  采集任务 (Core 0)                                                   */
/* ================================================================== */

static void audioPipeTask(void* param) {
  // arduino-esp32 3.x 新 I2S 驱动 (ESP_I2S.h, 旧 driver/i2s.h 已随 2.0.x 退役)。
  // INMP441 接线: L/R->GND = 左声道; setPins 第 5 参 mclk 显式给 -1 ——
  // 与旧版 mck_io_num 零初始化同坑: 0 是合法引脚, 会把 GPIO0(BOOT 键) 配成
  // MCLK 输出, 按键读数恒低 → 误判长按 (2026-11-14 前科)
  static I2SClass i2s;
  i2s.setPins(AUDIO_PIN_SCK, AUDIO_PIN_WS, -1 /*dout 不用*/, AUDIO_PIN_SD, -1 /*mclk*/);
  // slot_mask 必须显式给 LEFT (INMP441 L/R->GND=左声道): 3.x 迁移首版靠默认值
  // 启动, srcRms 恒 ~12.4K (读到非数据槽位), 显式 LEFT 后恢复真实音频 ——
  // 别省略第 5 参 (2026-11-20 真机教训)
  if (!i2s.begin(I2S_MODE_STD, AUDIO_SAMPLE_RATE, I2S_DATA_BIT_WIDTH_16BIT,
                 I2S_SLOT_MODE_MONO, I2S_STD_SLOT_LEFT)) {
    Serial.println("[AudioPipe] ERR: I2S begin 失败, 音频链未启动");
    vTaskDelete(nullptr);
    return;
  }

  Serial.println("[AudioPipe] task started on Core 0");

  static int16_t buf[AUDIO_CHUNK_SAMPLES];
  HighPassState hp = { 0, 0, 0, 0, 0, 0 };
  // 电平表游标的写端局部副本 (P1 单边加锁修复): 样本循环内只动局部变量,
  // 每块结束在 levelMux 临界区与 chunkRms/chunkPeak 一并写回全局 ——
  // 读端 audioPipelineRingRms 的快照与写端共用同一把锁, 消除「锁未生效」的裸写
  uint32_t wIdx = 0;
  uint32_t wCnt = 0;

  for (;;) {
    size_t bytesRead = i2s.readBytes((char*)buf, sizeof(buf));
    if (bytesRead == 0) {
      vTaskDelay(pdMS_TO_TICKS(10));
      continue;
    }
    int n = bytesRead / 2;

    float squareSum = 0;   // 单精度: ESP32-S3 硬件 FPU, 热路径禁用 double 软模拟
    int32_t peak = 0;
    for (int i = 0; i < n; i++) {
      int16_t sf = hpProcessI16(&hp, buf[i]);
      int32_t a = sf < 0 ? -sf : sf;
      if (a > peak) peak = a;
      squareSum += (float)sf * (float)sf;

      // 电平表: 有界游标写入 (回绕修复, 见变量声明处注释); 只动写端局部副本
      rmsRing[wIdx] = sf;
      if (++wIdx >= RMS_RING_SAMPLES) wIdx = 0;
      if (wCnt < RMS_RING_SAMPLES) wCnt++;

#if ENABLE_COLLECT_SERVER
      if (wsCollecting.load(std::memory_order_relaxed) && wsRing != nullptr) {
        // SPSC: 读 Tail (acquire) 算积压, 满 = 丢当前新样本 (写权不碰 Tail)
        uint32_t depth = wsRingHead.load(std::memory_order_relaxed)
                       - wsRingTail.load(std::memory_order_acquire);
        if (depth >= WS_RING_SAMPLES) {
          wsLost.store(true, std::memory_order_relaxed);   // 消费不及时
          wsLostEvents.fetch_add(1, std::memory_order_relaxed);
        } else {
          wsRing[wsRingHead.load(std::memory_order_relaxed) % WS_RING_SAMPLES] = sf;
          wsRingHead.fetch_add(1, std::memory_order_release);
          wsSamples.fetch_add(1, std::memory_order_relaxed);
          if (depth > wsRingHighWater.load(std::memory_order_relaxed)) {
            wsRingHighWater.store(depth, std::memory_order_relaxed);
          }
        }
      }
#endif

      if (listenEnabled.load(std::memory_order_acquire) && windowRaw != nullptr) {
        uint8_t st = windowState.load(std::memory_order_relaxed);
        if (st == 0) {
          windowRaw[windowFill] = sf;
          if (++windowFill >= WINDOW_SAMPLES) {
            windowState.store(1, std::memory_order_release);   // 待消费
            windowFill = 0;
          }
        } else {
          droppedSamples.fetch_add(1, std::memory_order_relaxed);   // 待消费/消费中: 丢弃
        }
      } else if (!listenEnabled.load(std::memory_order_acquire)) {
        // 监听已关: 清窗由 Core 0 独占完成 (SetListenEnabled 不再跨核写 windowFill)。
        // 只撤「待消费」(1->0); 消费中 (2) 的窗口交由 infer ReleaseWindow 归 0
        uint8_t st = windowState.load(std::memory_order_relaxed);
        if (st == 1) windowState.compare_exchange_strong(st, 0);
        windowFill = 0;
      }
    }

    uint32_t rms = (uint32_t)sqrtf(squareSum / (float)n);
    portENTER_CRITICAL(&levelMux);
    chunkRms = rms;
    chunkPeak = peak;
    rmsWriteIdx = wIdx;      // 游标写回与读端快照同锁 (P1 修复)
    rmsValidCount = wCnt;
    portEXIT_CRITICAL(&levelMux);
  }
}

/* ================================================================== */
/*  公开接口                                                            */
/* ================================================================== */

void audioPipelineStart() {
  // 常驻 rmsRing + wsRing; wsRing 曾按需分配, 但已配网+连服态暂停推理后
  // free≈64K 与旧 64K 需求只差 76B, 碎片下最大连续块仅 13K, 运行期分配必失败
  // (2026-11-20 真机采集会话被拒两连)。开机常驻定位分配 (现 32KB, 见 config.h),
  // 此后采集会话零分配、推理 churn 碎不掉它
  rmsRing = allocRingBuffer(RMS_RING_SAMPLES, "rmsRing");
  if (rmsRing == nullptr) {
    // PSRAM + 内部堆都拿不到 (理论上仅灾难场景): 不起采集任务, 保 BLE 配网可用
    Serial.println("[AudioPipe] ERR: 环形缓冲分配失败, 音频链未启动");
    return;
  }
  memset((void*)rmsRing, 0, (size_t)RMS_RING_SAMPLES * sizeof(int16_t));

#if ENABLE_COLLECT_SERVER
  if (wsRing == nullptr) {
    wsRing = allocRingBuffer(WS_RING_SAMPLES, "wsRing");
    s_wsRingPreallocated = (wsRing != nullptr);
    if (wsRing != nullptr) {
      Serial.printf("[AudioPipe] wsRing 常驻预分配 %u B\n",
                    (unsigned)(WS_RING_SAMPLES * sizeof(int16_t)));
    } else {
      // 预分配失败不阻断音频链: CollectStart 仍有懒分配路径兜底
      Serial.println("[AudioPipe] ERR: wsRing 预分配失败, 采集将走运行期懒分配");
    }
  }
#else
  Serial.println("[AudioPipe] 采集推流已禁用 (ENABLE_COLLECT_SERVER=0), wsRing 不预分配");
#endif

  /* 推理窗优先放 PSRAM；失败则退回内部堆，保证功能可用 */
  if (windowRaw == nullptr) {
    windowRaw = (int16_t*)heap_caps_malloc(
        INFER_WINDOW_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM);
    windowRawInPsram = (windowRaw != nullptr);
    if (windowRaw == nullptr) {
      windowRaw = (int16_t*)heap_caps_malloc(
          INFER_WINDOW_SAMPLES * sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
      Serial.println("[AudioPipe] windowRaw: PSRAM 分配失败, 回落到内部堆");
    }
    if (windowRaw == nullptr) {
      Serial.println("[AudioPipe] ERR: windowRaw 分配失败, 推理不可用");
    } else {
      Serial.printf("[AudioPipe] windowRaw %u B @ %s\n",
                    (unsigned)(INFER_WINDOW_SAMPLES * sizeof(int16_t)),
                    windowRawInPsram ? "PSRAM" : "INTERNAL");
    }
  }
  if (windowRaw != nullptr) {
    memset(windowRaw, 0, INFER_WINDOW_SAMPLES * sizeof(int16_t));
  }
  // stack: 采集任务只做 I2S 读 + 滤波 + 环形写入, 无深层调用, 8KB 足够
  xTaskCreatePinnedToCore(audioPipeTask, "audioPipe", 8192, nullptr, 2, nullptr, 0);
}

void audioPipelineLevel(uint32_t* rms, int32_t* peak) {
  portENTER_CRITICAL(&levelMux);
  *rms = chunkRms;
  *peak = chunkPeak;
  portEXIT_CRITICAL(&levelMux);
}

uint32_t audioPipelineRingRms() {
  // 有界游标快照 (levelMux 临界区), 无回绕; 求和在锁外做
  portENTER_CRITICAL(&levelMux);
  uint32_t idx = rmsWriteIdx;
  uint32_t n = rmsValidCount;
  portEXIT_CRITICAL(&levelMux);
  if (n == 0 || rmsRing == nullptr) return 0;
  float sum = 0;
  for (uint32_t i = 0; i < n; i++) {
    float v = rmsRing[(idx + RMS_RING_SAMPLES - 1 - i) % RMS_RING_SAMPLES];
    sum += v * v;
  }
  return (uint32_t)sqrtf(sum / (float)n);
}

/* ---- 推理窗 ---- */

void audioPipelineSetListenEnabled(bool enabled) {
  if (!enabled) {
    // 关闭监听: 先落开关 (采集任务随后自行清窗), 再撤回「待消费」窗口。
    // windowFill 归 Core 0 独占, 此处绝不写 (竞态修复, 见变量声明处注释);
    // 消费中 (2) 的窗口不受影响, 由 infer ReleaseWindow 归 0
    listenEnabled.store(false, std::memory_order_release);
    uint8_t st = 1;
    windowState.compare_exchange_strong(st, 0);
  } else {
    listenEnabled.store(true, std::memory_order_release);
  }
}

bool audioPipelineWindowReady() {
  return windowState.load(std::memory_order_acquire) == 1;
}

bool audioPipelineTakeWindow(const int16_t** samples, uint32_t* count) {
  uint8_t expected = 1;
  if (!windowState.compare_exchange_strong(expected, 2)) return false;
  if (windowRaw == nullptr) {
    windowState.store(0, std::memory_order_release);
    return false;
  }
  *samples = windowRaw;
  *count = WINDOW_SAMPLES;
  return true;
}

void audioPipelineReleaseWindow() {
  windowState.store(0, std::memory_order_release);
}

uint32_t audioPipelineDroppedWindows() {
  // 样本级丢弃折算成窗口数 (诊断用)
  return droppedSamples.load(std::memory_order_relaxed) / WINDOW_SAMPLES;
}

/* ---- 采集推流 ---- */

#if ENABLE_COLLECT_SERVER

bool audioPipelineCollectStart() {
  if (wsCollecting.load(std::memory_order_relaxed)) return true;
  // 懒分配兜底 (常态已开机预分配, 走不到这里)。失败则拒绝会话 —— 比静默丢样本好
  if (wsRing == nullptr) {
    wsRing = allocRingBuffer(WS_RING_SAMPLES, "wsRing");
    if (wsRing == nullptr) {
      Serial.println("[AudioPipe] ERR: wsRing 分配失败 (内部堆不足), 采集会话拒绝");
      return false;
    }
  }
  // 会话复位: 此时生产者必然静止 (上一会话已 stop + 120ms 静默), 单写者前提成立
  wsRingHead.store(0, std::memory_order_relaxed);
  wsRingTail.store(0, std::memory_order_relaxed);
  wsSamples.store(0, std::memory_order_relaxed);
  wsLost.store(false, std::memory_order_relaxed);
  wsRingHighWater.store(0, std::memory_order_relaxed);
  wsLostEvents.store(0, std::memory_order_relaxed);
  wsCollecting.store(true, std::memory_order_release);
  Serial.println("[REC] start (WS stream)");
  return true;
}

void audioPipelineCollectStop() {
  wsCollecting.store(false, std::memory_order_release);   // 生产者停, ring 剩余数据仍可 pop 排干
}

/**
 * 释放 wsRing 还给堆 (常驻预分配模式下只复位不释放, 见实现)。
 * 必须在 stop + 排干之后调用; 内部等 120ms 再释放 —— 生产任务以 64ms 为周期
 * (1024 样本 @16kHz) 轮询 wsCollecting, 延迟能兜住「flag 已读、写入在途」
 * 的最后一块, 避免释放后写入 (use-after-free)。
 */
void audioPipelineCollectFree() {
  wsCollecting.store(false, std::memory_order_release);
  if (wsRing == nullptr) return;
  // 等 120ms: 生产任务以 64ms 为周期轮询 wsCollecting, 兜住「flag 已读、写入在途」
  // 的最后一块。常驻预分配模式下只复位不释放 (运行期释放/重分配正是碎片化来源)
  vTaskDelay(pdMS_TO_TICKS(120));
  if (!s_wsRingPreallocated) {
    heap_caps_free(wsRing);
    wsRing = nullptr;
    Serial.println("[AudioPipe] wsRing 已释放 (内存还给推理)");
  } else {
    Serial.println("[AudioPipe] wsRing 复位 (常驻模式不释放)");
  }
}

void audioPipelineCollectReset() {
  audioPipelineCollectFree();
  wsRingHead.store(0, std::memory_order_relaxed);
  wsRingTail.store(0, std::memory_order_relaxed);
  wsSamples.store(0, std::memory_order_relaxed);
  wsLost.store(false, std::memory_order_relaxed);
}

bool audioPipelineCollectActive() {
  return wsCollecting.load(std::memory_order_relaxed);
}

size_t audioPipelinePopChunk(int16_t* out) {
  uint32_t head = wsRingHead.load(std::memory_order_acquire);
  uint32_t tail = wsRingTail.load(std::memory_order_relaxed);
  if (wsRing == nullptr || head - tail < AUDIO_CHUNK_SAMPLES) return 0;
  for (int i = 0; i < AUDIO_CHUNK_SAMPLES; i++) {
    out[i] = wsRing[tail % WS_RING_SAMPLES];
    tail++;
  }
  wsRingTail.store(tail, std::memory_order_release);
  return AUDIO_CHUNK_SAMPLES;
}

uint32_t audioPipelineCollectSamples() {
  return wsSamples.load(std::memory_order_relaxed);
}

bool audioPipelineCollectLost() {
  return wsLost.load(std::memory_order_relaxed);
}

uint32_t audioPipelineCollectHighWater() {
  return wsRingHighWater.load(std::memory_order_relaxed);
}

uint32_t audioPipelineCollectLostEvents() {
  return wsLostEvents.load(std::memory_order_relaxed);
}

#else /* !ENABLE_COLLECT_SERVER */

/* 采集推流剔除态: 全部安全空实现/拒绝。collect_server 在 prod 构建同样被
 * 剔除, 这里是双保险 (防止未来误引用) */

bool audioPipelineCollectStart() { return false; }
void audioPipelineCollectStop() {}
void audioPipelineCollectFree() {}
void audioPipelineCollectReset() {}
bool audioPipelineCollectActive() { return false; }
size_t audioPipelinePopChunk(int16_t*) { return 0; }
uint32_t audioPipelineCollectSamples() { return 0; }
bool audioPipelineCollectLost() { return false; }
uint32_t audioPipelineCollectHighWater() { return 0; }
uint32_t audioPipelineCollectLostEvents() { return 0; }

#endif /* ENABLE_COLLECT_SERVER */
