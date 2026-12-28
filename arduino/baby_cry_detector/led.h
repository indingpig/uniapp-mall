#ifndef __LED_H__
#define __LED_H__

#include "Arduino.h"

// DevKitC-1 板载 WS2812: v1.0 为 GPIO48, v1.1 为 GPIO38 (板卡定义 PIN_RGB_LED)。
// 引脚优先级: 编译期 -DLED_PIN > 板卡定义 PIN_RGB_LED > 兜底 GPIO48。
// 不再使用 Arduino 的 neopixelWrite/rgbLedWrite: arduino-esp32 3.x 的 RMT 封装
// 在 WiFi 启动阶段会触发 RMT 互斥量损坏断言 (xQueueSemaphoreTake uxItemSize == 0),
// 改为 led.cc 内直接用 ESP-IDF RMT TX 通道 + bytes encoder (一次性初始化)。
#ifndef LED_PIN
#ifdef PIN_RGB_LED
#define LED_PIN PIN_RGB_LED
#else
#define LED_PIN 48
#endif
#endif
#define LED_COLOR_R 64   // 指示灯颜色: 暗橙 (亮度受 RGB_BRIGHTNESS 量级约束)
#define LED_COLOR_G 16
#define LED_COLOR_B 0

void led_init(void);
void led_toggle(void);
void led_blink(unsigned long interval_ms);  // 非阻塞翻转: 在 loop 中反复调用
void led_on(void);
void led_off(void);
/** 直接写 RGB 三色 (0-255)，不影响闪烁状态机 (BOOT 按键提示/恢复出厂闪灯用) */
void led_set(uint8_t r, uint8_t g, uint8_t b);

#endif
