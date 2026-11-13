#!/usr/bin/env python3
"""WS 下行帧续收状态机 —— 协议级单元测试

背景：server_link.cpp 原实现在"帧头已消费但载荷未到齐"时直接 return，
下一轮把半截 payload 当帧头解析，之后所有帧永久错位且不自愈。

本测试把修复后的状态机按相同逻辑在 Python 中复刻，用各种分片方式喂字节，
断言每帧都能被正确还原。覆盖：
  1. 整帧一次到达（基线）
  2. 逐字节喂（最极端分片）
  3. 在帧头/扩展长度/掩码/payload 各处切断
  4. 多帧连续 + 混合分片
  5. 空载荷帧 / ping / pong / close
  6. 128-65535 长度（16 位扩展长度分支）
  7. 掩码帧

用法: python3 test_rx_state_machine.py
"""
import random
import sys

RX_BASE, RX_LEN16, RX_LEN64, RX_MASK, RX_PAYLOAD, RX_DISPATCH = range(6)
RX_PAYLOAD_CAP = 512  # 与固件 s_rxPayload 一致


def build_frame(opcode, payload, mask=None, fin=True):
    """按 RFC 6455 生成一帧（mask 为 None 表示服务端帧）"""
    b0 = (0x80 if fin else 0) | opcode
    n = len(payload)
    if n < 126:
        hdr = bytes([b0, (0x80 if mask else 0) | n])
    elif n <= 0xFFFF:
        hdr = bytes([b0, (0x80 if mask else 0) | 126, n >> 8, n & 0xFF])
    else:
        hdr = bytes([b0, (0x80 if mask else 0) | 127]) + n.to_bytes(8, 'big')
    body = payload
    if mask:
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return hdr + mask + body
    return hdr + body


class RxMachine:
    """与 server_link.cpp 的 wsProcessIncoming 状态机一一对应"""

    def __init__(self):
        self.stage = RX_BASE
        self.opcode = 0
        self.masked = False
        self.mask = b'\x00\x00\x00\x00'
        self.length = 0
        self.got = 0
        self.hdr = bytearray()   # 基础头暂存：允许逐字节到达
        self.payload = bytearray()
        self.closed = False
        self.frames = []       # 已派发的 (opcode, payload)
        self.resets = 0

    def reset(self):
        self.stage = RX_BASE
        self.opcode = 0
        self.masked = False
        self.length = 0
        self.got = 0
        self.hdr = bytearray()
        self.resets += 1

    def feed(self, data):
        """喂一段字节；返回本段消耗的字节数。
        与 server_link.cpp 的 wsProcessIncoming 逐段对应：头部各段统一按
        need 长度逐字节攒入 hdr，不足就保留进度。"""
        buf = bytearray(data)
        pos = 0
        while True:
            st = self.stage
            if st in (RX_BASE, RX_LEN16, RX_LEN64, RX_MASK):
                if st in (RX_BASE, RX_LEN16):
                    need = 2
                elif st == RX_LEN64:
                    need = 8
                else:
                    need = 4
                while len(self.hdr) < need and pos < len(buf):
                    self.hdr.append(buf[pos])
                    pos += 1
                if len(self.hdr) < need:
                    break                      # 头部未凑齐，保留进度
                if st == RX_BASE:
                    b0, b1 = self.hdr[0], self.hdr[1]
                    self.opcode = b0 & 0x0F
                    self.masked = bool(b1 & 0x80)
                    base = b1 & 0x7F
                    self.hdr = bytearray()
                    self.got = 0
                    self.payload = bytearray()
                    if base == 126:
                        self.length = 0
                        self.stage = RX_LEN16
                    elif base == 127:
                        self.length = 0
                        self.stage = RX_LEN64
                    else:
                        self.length = base
                        self.stage = RX_MASK if self.masked else RX_PAYLOAD
                elif st == RX_LEN16:
                    self.length = (self.hdr[0] << 8) | self.hdr[1]
                    self.hdr = bytearray()
                    self.stage = RX_MASK if self.masked else RX_PAYLOAD
                elif st == RX_LEN64:
                    self.length = int.from_bytes(bytes(self.hdr), 'big')
                    self.hdr = bytearray()
                    self.stage = RX_MASK if self.masked else RX_PAYLOAD
                else:
                    self.mask = bytes(self.hdr)
                    self.hdr = bytearray()
                    self.stage = RX_PAYLOAD
            elif st == RX_PAYLOAD:
                if self.length > RX_PAYLOAD_CAP:
                    self.closed = True
                    return pos
                while self.got < self.length and pos < len(buf):
                    take = min(self.length - self.got, len(buf) - pos)
                    self.payload += buf[pos:pos + take]
                    self.got += take
                    pos += take
                if self.got < self.length:
                    break                      # 半包：保留已收字节，下轮续收
                if self.masked:
                    self.payload = bytearray(
                        b ^ self.mask[i % 4] for i, b in enumerate(self.payload))
                self.stage = RX_DISPATCH
            elif st == RX_DISPATCH:
                self.frames.append((self.opcode, bytes(self.payload)))
                self.stage = RX_BASE
                self.got = 0
                if self.opcode == 0x8:
                    self.closed = True
                    return pos
            else:
                break
        return pos


def feed_chunks(m, chunks):
    for c in chunks:
        m.feed(c)


def case(name, chunks, expect_frames):
    m = RxMachine()
    feed_chunks(m, chunks)
    ok = (m.frames == expect_frames) and not m.closed
    status = 'PASS' if ok else 'FAIL'
    print(f'  [{status}] {name}')
    if not ok:
        print(f'         期望 {[(o, p) for o, p in expect_frames]}')
        print(f'         实得 {[(o, p) for o, p in m.frames]}')
        print(f'         closed={m.closed}')
    return ok


def main():
    print('WS 下行帧续收状态机测试\n')
    results = []

    # --- 1. 整帧一次到达 ---
    print('1) 基线：整帧一次到达')
    f = build_frame(0x1, b'{"cmd":"listen_on"}')
    results.append(case('单帧整包', [f], [(0x1, b'{"cmd":"listen_on"}')]))

    # --- 2. 逐字节 ---
    print('2) 逐字节分片（最极端）')
    results.append(case('单帧逐字节', [bytes([b]) for b in f],
                        [(0x1, b'{"cmd":"listen_on"}')]))

    # --- 3. 各处切断 ---
    print('3) 在各种位置切断')
    for cut in range(1, len(f)):
        results.append(case(f'在第 {cut} 字节后切断',
                            [f[:cut], f[cut:]],
                            [(0x1, b'{"cmd":"listen_on"}')]))

    # --- 4. 多帧 + 混合分片 ---
    print('4) 多帧连续、混合分片')
    f2 = build_frame(0x1, b'{"cmd":"listen_off"}')
    f3 = build_frame(0x9, b'ping-payload')
    big = b'A' * 300
    f4 = build_frame(0x1, big)
    all_bytes = f + f2 + f[:-3] + f3 + f4
    # 注意 f 多送了一次不完整帧, 只验证前三帧完整
    m = RxMachine()
    feed_chunks(m, [f, f2, f3, f4])
    ok = (m.frames == [(0x1, b'{"cmd":"listen_on"}'),
                       (0x1, b'{"cmd":"listen_off"}'),
                       (0x9, b'ping-payload'),
                       (0x1, big)])
    print(f'  [{"PASS" if ok else "FAIL"}] 四帧顺序派发')
    results.append(ok)

    # 随机分片
    data = f + f2 + f3 + f4
    random.seed(42)
    ok_all = True
    for trial in range(200):
        cuts = sorted(random.sample(range(1, len(data)), random.randint(1, 30)))
        chunks = []
        prev = 0
        for c in cuts:
            chunks.append(data[prev:c])
            prev = c
        chunks.append(data[prev:])
        mm = RxMachine()
        feed_chunks(mm, chunks)
        if mm.frames != [(0x1, b'{"cmd":"listen_on"}'),
                         (0x1, b'{"cmd":"listen_off"}'),
                         (0x9, b'ping-payload'),
                         (0x1, big)] or mm.closed:
            ok_all = False
            print(f'         随机分片 trial {trial} 失败')
            break
    print(f'  [{"PASS" if ok_all else "FAIL"}] 200 次随机分片')
    results.append(ok_all)

    # --- 5. 空载荷 / close ---
    print('5) 空载荷与控制帧')
    results.append(case('空载荷 ping', [build_frame(0x9, b'')], [(0x9, b'')]))
    results.append(case('空载荷 pong', [build_frame(0xA, b'')], [(0xA, b'')]))
    m = RxMachine()
    m.feed(build_frame(0x8, b''))
    ok = m.closed and m.frames == [(0x8, b'')]
    print(f'  [{"PASS" if ok else "FAIL"}] close 帧置 closed')
    results.append(ok)

    # --- 6. 16 位扩展长度 ---
    print('6) 16 位扩展长度分支（126..512 字节）')
    for size in (126, 127, 200, 511, 512):
        payload = bytes([(i * 7) & 0xFF for i in range(size)])
        fr = build_frame(0x1, payload)
        m1 = RxMachine()
        m1.feed(fr)
        ok1 = m1.frames == [(0x1, payload)]
        # 再逐字节
        m2 = RxMachine()
        for b in fr:
            m2.feed(bytes([b]))
        ok2 = m2.frames == [(0x1, payload)]
        print(f'  [{"PASS" if ok1 and ok2 else "FAIL"}] {size} 字节（整包 + 逐字节）')
        results.append(ok1 and ok2)

    # --- 7. 掩码帧 ---
    print('7) 掩码帧（客户端风格）')
    payload = b'{"cmd":"start"}'
    mk = b'\xde\xad\xbe\xef'
    fr = build_frame(0x1, payload, mask=mk)
    m = RxMachine()
    m.feed(fr)
    ok = m.frames == [(0x1, payload)]
    print(f'  [{"PASS" if ok else "FAIL"}] 掩码整包')
    results.append(ok)
    m2 = RxMachine()
    for b in fr:
        m2.feed(bytes([b]))
    ok2 = m2.frames == [(0x1, payload)]
    print(f'  [{"PASS" if ok2 else "FAIL"}] 掩码逐字节')
    results.append(ok2)

    # --- 8. 超长帧拒绝 ---
    print('8) 超过缓冲上限的帧')
    m = RxMachine()
    m.feed(build_frame(0x1, b'X' * (RX_PAYLOAD_CAP + 1)))
    ok = m.closed and m.frames == []
    print(f'  [{"PASS" if ok else "FAIL"}] 513 字节被拒绝（不派发、置 closed）')
    results.append(ok)

    # --- 9. 复位语义 ---
    print('9) reset 后能从帧头重新开始')
    m = RxMachine()
    m.feed(f[:5])           # 半包
    m.reset()
    m.feed(f)               # 复位后完整帧
    ok = m.frames == [(0x1, b'{"cmd":"listen_on"}')]
    print(f'  [{"PASS" if ok else "FAIL"}] reset 丢弃半帧、后续正常')
    results.append(ok)

    print()
    passed = sum(1 for r in results if r)
    print(f'== {passed}/{len(results)} 通过 ==')
    return 0 if passed == len(results) else 1


if __name__ == '__main__':
    sys.exit(main())
