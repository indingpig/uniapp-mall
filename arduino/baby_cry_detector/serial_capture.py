#!/usr/bin/env python3
"""串口日志抓取（真机验证用）

pio device monitor 需要交互终端，脚本里跑不了；直接用 pyserial 读。
用法: serial_capture.py <port> <seconds> [baud]
"""
import sys
import time

import serial

port = sys.argv[1] if len(sys.argv) > 1 else '/dev/cu.usbmodem142201'
secs = float(sys.argv[2]) if len(sys.argv) > 2 else 15.0
baud = int(sys.argv[3]) if len(sys.argv) > 3 else 115200

ser = serial.Serial(port, baud, timeout=0.2)
ser.setDTR(False)
ser.setRTS(False)
time.sleep(0.3)
ser.reset_input_buffer()

t0 = time.time()
buf = b''
while time.time() - t0 < secs:
    chunk = ser.read(4096)
    if chunk:
        buf += chunk
ser.close()

sys.stdout.write(buf.decode('utf-8', errors='replace'))
sys.stdout.write('\n--- EOF (%d bytes, %.1fs) ---\n' % (len(buf), secs))
