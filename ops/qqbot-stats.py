#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QQ-DSH-bot 运行统计 CLI —— 统计 turns.jsonl / prefilter.jsonl / proactive.jsonl

用法：
  qqbot-stats.py             # 近 7 天汇总
  qqbot-stats.py --all       # 全量汇总
  qqbot-stats.py --days 30   # 近 30 天
  qqbot-stats.py --json      # JSON 输出
"""
import argparse
import json
import os
import sys
import time
from collections import Counter, defaultdict

DEFAULT_ENV_FILE = '/etc/qq-dsh-bot.env'
DEFAULT_BASE_DIR = '/opt/qq-dsh-bot'


def load_env(env_file=None):
    """加载环境文件并叠加进程环境变量（进程环境严格优先）。"""
    cfg = {}
    path = (env_file or os.environ.get('DSH_ENV_FILE') or DEFAULT_ENV_FILE).strip()
    if path and os.path.isfile(path) and os.access(path, os.R_OK):
        try:
            with open(path, encoding='utf-8') as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith('#') or '=' not in line:
                        continue
                    k, v = line.split('=', 1)
                    k = k.strip()
                    if k.startswith('export '):
                        k = k[7:].strip()
                    v = v.strip()
                    if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
                        v = v[1:-1]
                    if k:
                        cfg[k] = v
        except OSError as exc:
            print(f'[stats][warn] 无法读取环境文件 {path}：{exc}', file=sys.stderr)
    for k, v in os.environ.items():
        cfg[k] = v
    return cfg


def resolve_ops_dir(cfg):
    explicit = (cfg.get('QQBOT_TURNLOG_DIR') or '').strip()
    if explicit:
        return explicit
    base_dir = (cfg.get('QQBOT_BASE_DIR') or DEFAULT_BASE_DIR).strip().rstrip('/') or DEFAULT_BASE_DIR
    return os.path.join(base_dir, 'ops-logs')


def load_jsonl(path, cutoff_ms):
    rows = []
    if not os.path.exists(path):
        return rows
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            if cutoff_ms and (rec.get('ts') or 0) < cutoff_ms:
                continue
            rows.append(rec)
    return rows


def percentile(values, p):
    if not values:
        return 0
    s = sorted(values)
    idx = min(len(s) - 1, max(0, int(round((p / 100.0) * (len(s) - 1)))))
    return s[idx]


def main():
    ap = argparse.ArgumentParser(description='QQ-DSH-bot 运行统计 CLI')
    ap.add_argument('--env-file', help=f'环境文件路径（默认读取 DSH_ENV_FILE 或 {DEFAULT_ENV_FILE}）')
    ap.add_argument('--dir', help='ops-logs 目录（默认读取 QQBOT_TURNLOG_DIR 或 $QQBOT_BASE_DIR/ops-logs）')
    ap.add_argument('--days', type=int, default=7, help='统计最近 N 天（默认 7）')
    ap.add_argument('--all', action='store_true', help='全量统计')
    ap.add_argument('--json', action='store_true', help='输出 JSON')
    args = ap.parse_args()

    cfg = load_env(args.env_file)
    ops_dir = args.dir or resolve_ops_dir(cfg)
    bot_name = (cfg.get('BOT_NAME') or 'QQ-DSH-bot').strip() or 'QQ-DSH-bot'

    cutoff_ms = 0 if args.all else int((time.time() - args.days * 86400) * 1000)
    turns = load_jsonl(os.path.join(ops_dir, 'turns.jsonl'), cutoff_ms)
    prefilter = load_jsonl(os.path.join(ops_dir, 'prefilter.jsonl'), cutoff_ms)
    proactive = load_jsonl(os.path.join(ops_dir, 'proactive.jsonl'), cutoff_ms)

    lats = [r['latMs'] for r in turns if isinstance(r.get('latMs'), (int, float))]
    in_tok = sum(r.get('inTok') or 0 for r in turns)
    out_tok = sum(r.get('outTok') or 0 for r in turns)
    cache_tok = sum(r.get('cacheTok') or 0 for r in turns)
    total_tok = sum(r.get('totalTok') or 0 for r in turns)

    def is_silent_row(r):
        return r.get('silent') is True or (r.get('silent') is None and r.get('chat') == 'g' and r.get('outChars') == 8)

    empty_cnt = sum(1 for r in turns if r.get('empty') is True)
    silent_cnt = sum(1 for r in turns if not r.get('empty') and is_silent_row(r))
    replied_cnt = sum(1 for r in turns if not r.get('empty') and not is_silent_row(r))
    img_cnt = sum(r.get('img') or 0 for r in turns)

    by_chat = defaultdict(lambda: {'turns': 0, 'silent': 0, 'tokens': 0})
    for r in turns:
        k = f"{r.get('chat', '?')}:{r.get('chatId', '?')}"
        by_chat[k]['turns'] += 1
        if not r.get('empty') and is_silent_row(r):
            by_chat[k]['silent'] += 1
        by_chat[k]['tokens'] += r.get('totalTok') or 0

    pf_reasons = Counter(r.get('skip', 'unknown') for r in prefilter)
    pf_modes = Counter(r.get('mode', 'unknown') for r in prefilter)
    cache_rate = round((cache_tok / (in_tok + cache_tok)) * 100, 1) if (in_tok + cache_tok) > 0 else 0.0

    summary = {
        'window': 'all' if args.all else f'last_{args.days}d',
        'ops_dir': ops_dir,
        'turns': len(turns),
        'replied': replied_cnt,
        'silent': silent_cnt,
        'empty': empty_cnt,
        'images': img_cnt,
        'latency_ms': {
            'avg': int(sum(lats) / len(lats)) if lats else 0,
            'p50': int(percentile(lats, 50)),
            'p95': int(percentile(lats, 95)),
            'max': int(max(lats)) if lats else 0,
        },
        'tokens': {
            'input_uncached': in_tok,
            'cache_read': cache_tok,
            'output': out_tok,
            'total': total_tok,
            'cache_hit_pct': cache_rate,
        },
        'by_chat': dict(by_chat),
        'prefilter': {'count': len(prefilter), 'modes': dict(pf_modes), 'reasons': dict(pf_reasons)},
        'proactive_sent': sum(1 for r in proactive if r.get('sent') is True),
    }

    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0

    title = '全量' if args.all else f'近 {args.days} 天'
    print(f'=== {bot_name} 运行统计（{title}）===')
    print(f"回合总数：{summary['turns']}  实回：{summary['replied']}  沉默：{summary['silent']}  空回：{summary['empty']}  看图：{summary['images']}")
    lat = summary['latency_ms']
    print(f"响应延迟：avg={lat['avg']}ms  p50={lat['p50']}ms  p95={lat['p95']}ms  max={lat['max']}ms")
    tk = summary['tokens']
    print(f"Token 耗用：total={tk['total']:,}  in={tk['input_uncached']:,}  cache={tk['cache_read']:,} ({tk['cache_hit_pct']}%)  out={tk['output']:,}")
    if by_chat:
        print('按会话分布：')
        for k, v in sorted(by_chat.items(), key=lambda kv: -kv[1]['turns']):
            print(f"  - {k}: {v['turns']} 回合（沉默 {v['silent']}），tokens={v['tokens']:,}")
    if prefilter:
        print(f"前置过滤命中：{len(prefilter)} 次  模式={dict(pf_modes)}  原因={dict(pf_reasons)}")
    if proactive:
        print(f"主动关心记录：{len(proactive)} 次（实际发出 {summary['proactive_sent']} 条）")
    return 0


if __name__ == '__main__':
    sys.exit(main())
