/**
 * 纯软件 SHA-256（FIPS 180-4, 公域标准实现口径）
 *
 * 为什么不用 mbedtls: 2026-12-01 OTA 真机实测, mbedtls_sha256 增量上下文
 * 跨越整个 1.8MB 下载流（约 30s, 期间 loopTask 的 BLE 栈仍在跑）时 finish
 * 只产出 20 字节正确摘要 + 12 字节零 —— 硬件 SHA 加速器跨任务上下文保存
 * 的坑。OTA 是安全关键路径, 换确定性纯软件实现, 一了百了:
 *   - 性能足够: S3 @240MHz 软算 ≈ 5-10 MB/s, 1.8MB ≈ 0.3s, 相比网络下载忽略不计
 *   - 正确性自证: "abc" → ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
 *     (firmware 构建后可用 ota_selftest 工具函数验一次, 见 sha256_selftest)
 */
#pragma once

#include <Arduino.h>
#include <string.h>

struct Sha256Sw {
  uint32_t state[8];
  uint64_t bitLen;
  uint8_t data[64];
  size_t dataLen;

  void begin() {
    state[0] = 0x6a09e667; state[1] = 0xbb67ae85;
    state[2] = 0x3c6ef372; state[3] = 0xa54ff53a;
    state[4] = 0x510e527f; state[5] = 0x9b05688c;
    state[6] = 0x1f83d9ab; state[7] = 0x5be0cd19;
    bitLen = 0;
    dataLen = 0;
  }

  static uint32_t rotr(uint32_t x, uint32_t n) { return (x >> n) | (x << (32 - n)); }

  void transform(const uint8_t chunk[64]) {
    static const uint32_t K[64] = {
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
      0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
      0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
      0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
      0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
      0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
      0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
      0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
      0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    };
    uint32_t m[64];
    for (size_t i = 0, j = 0; i < 16; i++, j += 4) {
      m[i] = ((uint32_t)chunk[j] << 24) | ((uint32_t)chunk[j + 1] << 16)
           | ((uint32_t)chunk[j + 2] << 8) | (uint32_t)chunk[j + 3];
    }
    for (size_t i = 16; i < 64; i++) {
      const uint32_t s0 = rotr(m[i - 15], 7) ^ rotr(m[i - 15], 18) ^ (m[i - 15] >> 3);
      const uint32_t s1 = rotr(m[i - 2], 17) ^ rotr(m[i - 2], 19) ^ (m[i - 2] >> 10);
      m[i] = m[i - 16] + s0 + m[i - 7] + s1;
    }
    uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
    uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
    for (size_t i = 0; i < 64; i++) {
      const uint32_t S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const uint32_t ch = (e & f) ^ (~e & g);
      const uint32_t t1 = h + S1 + ch + K[i] + m[i];
      const uint32_t S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
      const uint32_t t2 = S0 + maj;
      h = g; g = f; f = e; e = d + t1;
      d = c; c = b; b = a; a = t1 + t2;
    }
    state[0] += a; state[1] += b; state[2] += c; state[3] += d;
    state[4] += e; state[5] += f; state[6] += g; state[7] += h;
  }

  void update(const uint8_t* in, size_t len) {
    bitLen += (uint64_t)len * 8;
    while (len > 0) {
      const size_t take = (64 - dataLen < len) ? (64 - dataLen) : len;
      memcpy(data + dataLen, in, take);
      dataLen += take;
      in += take;
      len -= take;
      if (dataLen == 64) {
        transform(data);
        dataLen = 0;
      }
    }
  }

  void finish(uint8_t out[32]) {
    const size_t keep = dataLen;
    // 必须 128: dataLen ∈ [56,63] 时补齐跨两个块 (keep+1+8 ≤ 72 不够, 会越界
    // 写 56 字节栈内存 —— 2026-12-01 代码审查 P0)
    uint8_t pad[128];
    memcpy(pad, data, keep);
    pad[keep] = 0x80;
    size_t padded = keep + 1;
    while (padded % 64 != 56) pad[padded++] = 0x00;
    const uint64_t bits = bitLen;
    for (int i = 7; i >= 0; i--) pad[padded++] = (uint8_t)((bits >> (i * 8)) & 0xFF);
    // transform 只吃 64 的倍数: 上面补齐后 padded ≡ 0 (mod 64) 恒成立
    for (size_t off = 0; off < padded; off += 64) transform(pad + off);
    for (size_t i = 0; i < 4; i++) {
      out[i]      = (uint8_t)(state[0] >> (24 - i * 8));
      out[4 + i]  = (uint8_t)(state[1] >> (24 - i * 8));
      out[8 + i]  = (uint8_t)(state[2] >> (24 - i * 8));
      out[12 + i] = (uint8_t)(state[3] >> (24 - i * 8));
      out[16 + i] = (uint8_t)(state[4] >> (24 - i * 8));
      out[20 + i] = (uint8_t)(state[5] >> (24 - i * 8));
      out[24 + i] = (uint8_t)(state[6] >> (24 - i * 8));
      out[28 + i] = (uint8_t)(state[7] >> (24 - i * 8));
    }
  }

  /* 便捷: 整段输入一次哈希（小数据用） */
  void calc(const uint8_t* in, size_t len, uint8_t out[32]) {
    begin();
    update(in, len);
    finish(out);
  }
};

/* 构建期自证: "abc" 的标准测试向量。在 OTA 首次使用前跑一次, 失败直接
 * 打印拒绝升级（哈希坏了等于安全门失效） */
inline bool sha256Selftest() {
  Sha256Sw h;
  uint8_t out[32];
  // 向量 1 (FIPS 180-4): "abc" 单块
  h.calc((const uint8_t*)"abc", 3, out);
  static const uint8_t EXPECT1[32] = {
    0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde,
    0x5d, 0xae, 0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c,
    0xb4, 0x10, 0xff, 0x61, 0xf2, 0x00, 0x15, 0xad,
  };
  if (memcmp(out, EXPECT1, 32) != 0) return false;
  // 向量 2 (FIPS 180-4): 56 字节输入, 补齐跨两个 64B 块 —— 正是 pad 容量
  // 回归项 (审查 P0: pad 曾只有 72B, 该向量会越界写栈)
  const uint8_t IN2[] = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
  h.calc(IN2, 56, out);
  static const uint8_t EXPECT2[32] = {
    0x24, 0x8d, 0x6a, 0x61, 0xd2, 0x06, 0x38, 0xb8, 0xe5, 0xc0, 0x26, 0x93,
    0x0c, 0x3e, 0x60, 0x39, 0xa3, 0x3c, 0xe4, 0x59, 0x64, 0xff, 0x21, 0x67,
    0xf6, 0xec, 0xed, 0xd4, 0x19, 0xdb, 0x06, 0xc1,
  };
  return memcmp(out, EXPECT2, 32) == 0;
}
