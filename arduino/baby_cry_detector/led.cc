#include "led.h"

#include "driver/rmt_encoder.h"
#include "driver/rmt_tx.h"

// WS2812 单线时序由 IDF RMT TX 通道 + bytes encoder 生成 (10MHz => 1 tick = 0.1us)
static rmt_channel_handle_t s_chan = nullptr;
static rmt_encoder_handle_t s_encoder = nullptr;
static bool s_ready = false;
// 发送缓冲必须是文件作用域静态量: rmt_transmit 为异步接口, 若用栈上局部数组,
// OTA 写 Flash 等禁缓存场景下 wait 超时返回后函数退栈, RMT 驱动会访问悬空地址
static uint8_t s_grb[3] = { 0, 0, 0 };
// 上一次 rmt_transmit 是否尚未收口 (等待超时后留到下次重试, 绝不覆盖在途缓冲)
static bool s_tx_pending = false;

static unsigned long led_last_toggle = 0;
static bool led_state = false;

static bool led_ensure_init(void) {
  if (s_ready) return true;

  rmt_tx_channel_config_t chan_cfg = {};
  chan_cfg.gpio_num = (gpio_num_t)LED_PIN;
  chan_cfg.clk_src = RMT_CLK_SRC_DEFAULT;
  chan_cfg.resolution_hz = 10000000;   // 0.1us / tick
  chan_cfg.mem_block_symbols = 64;
  // 单槽队列: 发送缓冲是静态复用的 s_grb, 队列深度 >1 会让上一笔传输仍在途时
  // 就能排入下一笔并覆盖缓冲
  chan_cfg.trans_queue_depth = 1;
  if (rmt_new_tx_channel(&chan_cfg, &s_chan) != ESP_OK) {
    s_chan = nullptr;
    return false;
  }

  rmt_bytes_encoder_config_t bytes_cfg = {};
  bytes_cfg.bit0.level0 = 1;
  bytes_cfg.bit0.duration0 = 4;        // T0H 0.4us
  bytes_cfg.bit0.level1 = 0;
  bytes_cfg.bit0.duration1 = 8;        // T0L 0.8us
  bytes_cfg.bit1.level0 = 1;
  bytes_cfg.bit1.duration0 = 8;        // T1H 0.8us
  bytes_cfg.bit1.level1 = 0;
  bytes_cfg.bit1.duration1 = 4;        // T1L 0.4us
  bytes_cfg.flags.msb_first = 1;
  if (rmt_new_bytes_encoder(&bytes_cfg, &s_encoder) != ESP_OK) {
    rmt_del_channel(s_chan);
    s_chan = nullptr;
    s_encoder = nullptr;
    return false;
  }

  if (rmt_enable(s_chan) != ESP_OK) {
    rmt_del_encoder(s_encoder);
    rmt_del_channel(s_chan);
    s_chan = nullptr;
    s_encoder = nullptr;
    return false;
  }

  s_ready = true;
  return true;
}

static void led_write_raw(uint8_t r, uint8_t g, uint8_t b) {
  if (!led_ensure_init()) return;

  // 上一笔传输尚未完成 (例如 OTA 写 Flash 禁缓存期间 wait 超时): 先等它收口;
  // 仍超时则跳过本次刷新, 避免覆盖在途缓冲或访问悬空地址
  if (s_tx_pending) {
    if (rmt_tx_wait_all_done(s_chan, 20) != ESP_OK) return;
    s_tx_pending = false;
  }

  // WS2812 数据顺序 GRB, 高位先发
  s_grb[0] = g;
  s_grb[1] = r;
  s_grb[2] = b;
  rmt_transmit_config_t tx_cfg = {};
  tx_cfg.loop_count = 0;
  if (rmt_transmit(s_chan, s_encoder, s_grb, sizeof(s_grb), &tx_cfg) != ESP_OK) return;
  s_tx_pending = true;
  if (rmt_tx_wait_all_done(s_chan, 20) != ESP_OK) return;
  s_tx_pending = false;
  // WS2812B-V5 / SK68XX-mini 要求 ≥280µs 低电平复位锁存间隔: 24bit 发送完立刻
  // 返回的话, 同轮 loop 里紧随其后的熄灭帧会被灯珠当作级联数据透传丢弃
  // (配网完成后橙灯常亮不灭); 留 300µs 余量
  delayMicroseconds(300);
}

void led_init(void) {
  led_off();
}

void led_toggle(void) {
  led_state = !led_state;
  led_write_raw(led_state ? LED_COLOR_R : 0,
                led_state ? LED_COLOR_G : 0,
                led_state ? LED_COLOR_B : 0);
}

void led_blink(unsigned long interval_ms) {
  unsigned long now = millis();
  if (now - led_last_toggle >= interval_ms) {
    led_toggle();
    led_last_toggle = now;
  }
}

void led_on(void) {
  led_state = true;
  led_write_raw(LED_COLOR_R, LED_COLOR_G, LED_COLOR_B);
}

void led_off(void) {
  led_state = false;
  led_write_raw(0, 0, 0);
}

void led_set(uint8_t r, uint8_t g, uint8_t b) {
  led_write_raw(r, g, b);
}
