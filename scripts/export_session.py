#!/usr/bin/env python3
"""DSH 会话导出 —— 生成可交接的 Markdown

把 DSH 的 session.v4.jsonl(.zstd) 转成人/模型可读的对话记录，
便于换机器续做（另一台电脑不再持有原会话状态）。

用法:
  python3 export_session.py <session.v4.jsonl.zstd 或 .jsonl> [-o 输出.md]
  python3 export_session.py --list            # 列出当前 cwd 的会话

产出 Markdown 包含：
  - 会话元信息（id/cwd/时间）
  - 逐轮对话：用户消息 / 助手回复 / 工具调用（折叠为一行摘要）/ 工具结果（截断）
  - 末尾附「交接摘要」占位，供接手方快速定位
"""
import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys

TOOL_ARG_LIMIT = 400        # 工具参数截断长度
TOOL_RESULT_LIMIT = 1500    # 工具结果截断长度
SYSTEM_REMINDER_RE = re.compile(r'^\s*<system-reminder>.*?</system-reminder>\s*', re.S)


def _fmt_time(ms):
    if not ms:
        return ''
    return dt.datetime.fromtimestamp(ms / 1000).strftime('%Y-%m-%d %H:%M:%S')


def _decompress(path):
    """返回逐行 JSON 文本流"""
    if path.endswith('.zstd'):
        # 优先用系统 zstd（macOS 上通常已装）
        try:
            out = subprocess.run(['zstd', '-dc', path],
                                 capture_output=True, check=True)
            return out.stdout.decode('utf-8', errors='replace').splitlines()
        except (FileNotFoundError, subprocess.CalledProcessError) as e:
            sys.exit(f'解压失败（需要 zstd 命令）: {e}')
    with open(path, encoding='utf-8') as f:
        return f.read().splitlines()


def _text_of(content):
    """把 content 数组里的文本拼起来"""
    if isinstance(content, str):
        return content
    parts = []
    for c in content or []:
        if not isinstance(c, dict):
            continue
        if c.get('type') == 'text':
            parts.append(c.get('text', ''))
        elif c.get('type') == 'image':
            parts.append('[图片]')
    return ''.join(parts)


def _strip_system_reminder(text):
    """去掉注入的 workspace 指令块（对交接读者是噪音）"""
    return SYSTEM_REMINDER_RE.sub('', text).strip()


def _clip(s, n):
    s = s or ''
    if len(s) <= n:
        return s
    return s[:n].rstrip() + f'\n…（截断，原长 {len(s)} 字符）'


def _summarize_tool_call(d):
    data = d.get('data') or {}
    name = data.get('name') or data.get('toolName') or '?'
    args = data.get('arguments') or data.get('input') or {}
    if isinstance(args, dict):
        # 取最有信息量的键
        for k in ('command', 'path', 'file_path', 'pattern', 'query', 'url'):
            if k in args:
                val = str(args[k])
                return f'{name} — {k}: {_clip(val, TOOL_ARG_LIMIT)}'
        arg_s = json.dumps(args, ensure_ascii=False)
    else:
        arg_s = str(args)
    return f'{name} — {_clip(arg_s, TOOL_ARG_LIMIT)}'


def _summarize_tool_result(d):
    data = d.get('data') or {}
    out = data.get('output') or data.get('result') or data.get('content') or ''
    if isinstance(out, list):
        out = _text_of(out)
    elif isinstance(out, dict):
        out = json.dumps(out, ensure_ascii=False)
    return _clip(str(out).strip(), TOOL_RESULT_LIMIT)


def _git(cwd, *args):
    """跑一条 git 命令，失败返回空串"""
    try:
        r = subprocess.run(['git', *args], cwd=cwd, capture_output=True,
                           text=True, timeout=10)
        return r.stdout.strip() if r.returncode == 0 else ''
    except (OSError, subprocess.SubprocessError):
        return ''


def _handoff_section(cwd):
    """抓仓库实时状态做交接摘要 —— 比手写可靠"""
    md = ['## 交接摘要（自动生成）\n']
    md.append('> 以下内容在导出时从仓库实时读取，接手方开工前先核对。\n')

    branch = _git(cwd, 'branch', '--show-current')
    head = _git(cwd, 'log', '--oneline', '-1')
    stat = _git(cwd, 'status', '--short')
    ahead = _git(cwd, 'log', '--oneline', 'origin/master..HEAD')

    md.append('### 仓库状态\n')
    md.append(f'- 分支: `{branch or "?"}`')
    md.append(f'- HEAD: `{head or "?"}`')
    md.append(f'- 领先 origin/master: {len(ahead.splitlines()) if ahead else 0} 个提交')
    if ahead:
        md.append('')
        md.append('```')
        md.append(ahead)
        md.append('```')
    if stat:
        md.append(f'- **未提交改动 {len(stat.splitlines())} 个文件**:')
        md.append('')
        md.append('```')
        md.append(stat)
        md.append('```')
    else:
        md.append('- 工作区干净')
    md.append('')

    # 待办：抽 todolist 里未勾选的项
    todo_path = os.path.join(cwd, 'todolist.md')
    if os.path.isfile(todo_path):
        md.append('### 未完成待办（摘自 todolist.md）\n')
        keep = []
        keep_sub = False       # 只有紧跟在「未勾选」主项后的子条目才收
        for line in open(todo_path, encoding='utf-8'):
            ls = line.rstrip()
            if ls.startswith('- ['):
                keep_sub = ls.startswith('- [ ]')
                if keep_sub:
                    keep.append(ls)
            elif ls.startswith('  -') and keep_sub:
                keep.append(ls)
            elif not ls.startswith(' '):
                keep_sub = False
        md.append('```')
        md.extend(keep[:60] if keep else ['(无)'])
        md.append('```')
        md.append('')

    md.append('---\n')
    return md


def export(path, out_path=None, cwd=None):
    lines = _decompress(path)
    events = []
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue

    meta = next((e for e in events if e.get('type') == 'session'), {})
    title = next((e.get('data', {}).get('title') for e in events
                  if e.get('type') == 'session/title' and e.get('data', {}).get('title')), '')

    md = []
    md.append(f'# DSH 会话导出{("：" + title) if title else ""}\n')
    md.append('| 项 | 值 |')
    md.append('|---|---|')
    md.append(f"| 会话 ID | `{meta.get('id', '?')}` |")
    md.append(f"| 工作目录 | `{meta.get('cwd', '?')}` |")
    md.append(f"| 创建时间 | {_fmt_time(meta.get('createdAt'))} |")
    md.append(f"| 事件数 | {len(events)} |")
    md.append(f"| 导出时间 | {dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')} |")
    md.append('')
    md.append('> 本文档由 `export_session.py` 从 DSH 会话文件生成，用于跨机交接。')
    md.append('> 工具调用/结果做了截断，完整内容请在原仓库核对。')
    md.append('')
    md.append('---\n')

    if cwd:
        md.extend(_handoff_section(cwd))

    turn = 0
    for e in events:
        t = e.get('type')
        if t == 'turn/start':
            turn += 1
            md.append(f'\n## 第 {turn} 轮\n')
        elif t == 'user/message':
            data = e.get('data') or {}
            src = (data.get('source') or {}).get('kind')
            text = _strip_system_reminder(_text_of(data.get('content')))
            if not text:
                continue
            if src == 'runtime-context':
                continue   # 运行时快照对交接读者是噪音
            label = '用户' if src == 'user' else f'用户({src})'
            md.append(f'### {label}\n')
            md.append(text + '\n')
        elif t == 'assistant/message':
            data = e.get('data') or {}
            text = _strip_system_reminder(_text_of(data.get('content')))
            if not text:
                continue
            md.append('### 助手\n')
            md.append(text + '\n')
        elif t == 'tool/call':
            md.append(f'<details><summary>🔧 {_summarize_tool_call(e).splitlines()[0]}</summary>\n')
            md.append('```')
            md.append(_summarize_tool_call(e))
            md.append('```')
            md.append('</details>\n')
        elif t == 'tool/result':
            body = _summarize_tool_result(e)
            if not body:
                continue
            md.append('<details><summary>📤 工具结果</summary>\n')
            md.append('```')
            md.append(body)
            md.append('```')
            md.append('</details>\n')
        elif t == 'todo/write':
            todos = (e.get('data') or {}).get('todos') or []
            if todos:
                md.append('<details><summary>📋 待办清单</summary>\n')
                for it in todos:
                    mark = {'completed': 'x', 'in_progress': '~', 'pending': ' '}.get(it.get('status'), ' ')
                    md.append(f'- [{mark}] {it.get("content", "")}')
                md.append('\n</details>\n')

    if out_path is None:
        base = os.path.basename(path).split('.')[0]
        out_path = f'{base}.md'
    with open(out_path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(md))
    size = os.path.getsize(out_path)
    print(f'已导出: {out_path}  ({size/1024:.0f} KB, {turn} 轮对话)')
    return out_path


def list_sessions(cwd):
    """列出 ~/.dsh/sessions 下与 cwd 对应的会话"""
    home = os.path.expanduser('~')
    sess_root = os.path.join(home, '.dsh', 'sessions')
    if not os.path.isdir(sess_root):
        print('未找到 ~/.dsh/sessions')
        return
    # 目录名把 / 换成 -，两端补 --
    key = '--' + cwd.strip('/').replace('/', '-') + '--'
    d = os.path.join(sess_root, key)
    if not os.path.isdir(d):
        print(f'未找到当前目录的会话: {d}')
        return
    for name in sorted(os.listdir(d)):
        p = os.path.join(d, name)
        if not os.path.isdir(p):
            continue
        for fn in os.listdir(p):
            if fn.startswith('session.') and ('.jsonl' in fn):
                fp = os.path.join(p, fn)
                print(f'{_fmt_time(os.path.getmtime(fp)*1000)}  '
                      f'{os.path.getsize(fp)/1024/1024:.1f} MB  {fp}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('session', nargs='?', help='session.v4.jsonl(.zstd) 路径')
    ap.add_argument('-o', '--output', help='输出 Markdown 路径')
    ap.add_argument('--list', action='store_true', help='列出当前目录的会话')
    ap.add_argument('--cwd', default=os.getcwd(), help='--list 用的工作目录')
    args = ap.parse_args()

    if args.list:
        list_sessions(args.cwd)
        return 0
    if not args.session:
        ap.error('需要会话文件路径，或用 --list')
    # 用会话自身的 cwd（而非当前 shell 的），保证摘要对应正确仓库
    sess_cwd = None
    try:
        for line in _decompress(args.session):
            d = json.loads(line)
            if d.get('type') == 'session':
                sess_cwd = d.get('cwd')
                break
    except Exception:
        pass
    export(args.session, args.output, cwd=sess_cwd or os.getcwd())
    return 0


if __name__ == '__main__':
    sys.exit(main())
