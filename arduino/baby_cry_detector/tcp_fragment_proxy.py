#!/usr/bin/env python3
"""TCP 代理 —— 在设备与 server 之间人为制造下行分片

作用：板子连代理(本地端口)，代理转给真 server；server 下行的每个字节
都按指定策略切片后转发给板子，从而真实触发固件的帧续收逻辑。

用法:
  1. 代理:   python3 tcp_fragment_proxy.py --listen 3002 --target 127.0.0.1:3001 --mode bybyte
  2. 设备配网时把服务器地址写成 ws://<Mac IP>:3002/ws
  3. 观察板子串口：cmd 是否仍能正确解析
"""
import argparse
import socket
import threading
import time


def pump(src, dst, fragment, gap, label):
    """src → dst 单向搬运；fragment>0 时按该字节数切片"""
    try:
        while True:
            data = src.recv(4096)
            if not data:
                break
            if fragment <= 0:
                dst.sendall(data)
            else:
                for i in range(0, len(data), fragment):
                    dst.sendall(data[i:i + fragment])
                    if gap:
                        time.sleep(gap)
    except (OSError, ConnectionResetError):
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def handle(client, addr, args):
    try:
        upstream = socket.create_connection((args.target_host, args.target_port), timeout=5)
    except OSError as e:
        _flushprint(f'[proxy] 连上游失败: {e}')
        client.close()
        return

    _flushprint(f'[proxy] {addr} 已连接 → {args.target_host}:{args.target_port}  '
          f'(下行分片={args.mode})')

    # 下行 = server → 设备（我们想切碎的方向）；上行 = 设备 → server（原样透传）
    up_t = threading.Thread(target=pump,
                            args=(client, upstream, 0, 0, 'up'), daemon=True)
    # 下行按策略分片
    frag = 1 if args.mode == 'bybyte' else (2 if args.mode == 'split2' else 0)
    down_t = threading.Thread(target=pump,
                              args=(upstream, client, frag, args.gap, 'down'), daemon=True)
    up_t.start()
    down_t.start()
    up_t.join()
    down_t.join()
    client.close()
    upstream.close()
    _flushprint(f'[proxy] {addr} 断开')


def _flushprint(*a, **k):
    k.setdefault("flush", True)
    print(*a, **k)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--listen', type=int, default=3002)
    ap.add_argument('--target-host', default='127.0.0.1')
    ap.add_argument('--target-port', type=int, default=3001)
    ap.add_argument('--mode', default='bybyte', choices=['none', 'bybyte', 'split2'])
    ap.add_argument('--gap', type=float, default=0.005)
    args = ap.parse_args()

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('0.0.0.0', args.listen))
    srv.listen(5)
    _flushprint(f'[proxy] 监听 0.0.0.0:{args.listen} → {args.target_host}:{args.target_port}  '
          f'下行分片模式={args.mode} gap={args.gap}s')
    try:
        while True:
            c, a = srv.accept()
            threading.Thread(target=handle, args=(c, a, args), daemon=True).start()
    except KeyboardInterrupt:
        _flushprint('\n[proxy] 退出')
    finally:
        srv.close()


if __name__ == '__main__':
    main()
