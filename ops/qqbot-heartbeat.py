#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QQ-DSH-bot 主动关心心跳（零常驻内存，systemd timer 驱动）

设计约束：
  - 安静时段绝不打扰（默认 23:00–09:00，可配 PROACTIVE_START_HOUR / PROACTIVE_END_HOUR）
  - 每日上限（默认最多 2 次）+ 距上次主动发言间隔（默认 3 小时）+ 距上次私聊空闲（默认 5 小时）
  - 先探 NapCat 在线（强制直连本地，不受 HTTP_PROXY 干扰），不在线直接 0 token 退出
  - 让模型结合当前时间、人格与心情便条自主决定「发一句」还是 `[SILENT]`
  - 开关：环境文件中 PROACTIVE_ENABLED=1（=0 立即静音）
"""
import argparse
import datetime
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

DEFAULT_ENV_FILE = '/etc/qq-dsh-bot.env'
DEFAULT_BASE_DIR = '/opt/qq-dsh-bot'
DEFAULT_STATE_DIR = '/var/lib/qq-dsh-bot'

NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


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
            print(f'[heartbeat][warn] 无法读取环境文件 {path}：{exc}', file=sys.stderr)
    for k, v in os.environ.items():
        cfg[k] = v
    return cfg


def resolve_base_dir(cfg):
    return (cfg.get('QQBOT_BASE_DIR') or DEFAULT_BASE_DIR).strip().rstrip('/') or DEFAULT_BASE_DIR


def resolve_room_subdir(cfg):
    return (cfg.get('QQBOT_ROOM_SUBDIR') or 'room').strip().strip('/') or 'room'


def resolve_persona_path(cfg):
    return (cfg.get('QQBOT_PERSONA') or '').strip() or os.path.join(resolve_base_dir(cfg), 'workspace', 'AGENTS.md')


def resolve_mood_path(cfg):
    return (
        (cfg.get('QQBOT_STATE_MOOD_FILE') or cfg.get('QQBOT_MOOD_FILE') or '').strip()
        or os.path.join(resolve_base_dir(cfg), 'workspace', resolve_room_subdir(cfg), 'mood.md')
    )


def resolve_turnlog_dir(cfg):
    return (cfg.get('QQBOT_TURNLOG_DIR') or '').strip() or os.path.join(resolve_base_dir(cfg), 'ops-logs')


def resolve_turns_log(cfg):
    return (cfg.get('QQBOT_TURNLOG') or '').strip() or os.path.join(resolve_turnlog_dir(cfg), 'turns.jsonl')


def resolve_proactive_dir(cfg):
    return (cfg.get('QQBOT_PROACTIVE_DIR') or '').strip() or resolve_turnlog_dir(cfg)


def resolve_proactive_log(cfg):
    return (cfg.get('QQBOT_PROACTIVE_LOG') or '').strip() or os.path.join(resolve_proactive_dir(cfg), 'proactive.jsonl')


def resolve_pending_file(cfg):
    return (cfg.get('QQBOT_PROACTIVE_PENDING') or '').strip() or os.path.join(
        resolve_proactive_dir(cfg), 'proactive-pending.json'
    )


def resolve_state_file(cfg):
    explicit = (cfg.get('QQBOT_PROACTIVE_STATE') or '').strip()
    if explicit:
        return explicit
    state_dir = (cfg.get('QQBOT_STATE_DIR') or DEFAULT_STATE_DIR).strip().rstrip('/') or DEFAULT_STATE_DIR
    return os.path.join(state_dir, 'proactive-state.json')


def resolve_owner_title(cfg):
    return (cfg.get('QQBOT_OWNER_TITLE') or cfg.get('OWNER_TITLE') or '主人').strip() or '主人'


def resolve_proactive_ttl_ms(cfg):
    raw = (cfg.get('QQBOT_PROACTIVE_TTL_MS') or str(12 * 3600 * 1000)).strip()
    try:
        v = int(float(raw))
        if v > 0:
            return v
    except (TypeError, ValueError) as exc:
        print(f'[heartbeat][warn] 无效 QQBOT_PROACTIVE_TTL_MS={raw!r}，回退默认值：{exc}', file=sys.stderr)
    return 12 * 3600 * 1000


def resolve_dsh_ids(cfg, fallback_dir=None):
    """root 运行时解析 DSH 运行用户 uid/gid，确保写给 dsh 消费的文件归属正确。"""
    if os.name != 'posix' or not hasattr(os, 'geteuid') or os.geteuid() != 0:
        return None
    target_user = (cfg.get('DSH_RUN_USER') or 'dsh').strip() or 'dsh'
    target_group = (cfg.get('DSH_RUN_GROUP') or '').strip()
    try:
        import pwd
        pw = pwd.getpwnam(target_user)
        gid = pw.pw_gid
        if target_group:
            try:
                import grp
                gid = grp.getgrnam(target_group).gr_gid
            except (ImportError, KeyError, OSError) as exc:
                print(f'[heartbeat][warn] 无法解析运行组 {target_group}，沿用用户主组：{exc}', file=sys.stderr)
        return (pw.pw_uid, gid)
    except (ImportError, KeyError, OSError) as exc:
        print(f'[heartbeat][warn] 无法解析运行用户 {target_user}，尝试从目录推断归属：{exc}', file=sys.stderr)
    if fallback_dir and os.path.exists(fallback_dir):
        try:
            st = os.stat(fallback_dir)
            if st.st_uid != 0:
                return (st.st_uid, st.st_gid)
        except OSError as exc:
            print(f'[heartbeat][warn] 无法读取目录归属 {fallback_dir}：{exc}', file=sys.stderr)
    return None


def ensure_dsh_dir(parent, cfg):
    """确保父目录存在；root 运行且新创建（或 ops-logs 误归属 root）时归属运行用户，避免 unlink 报 EACCES。"""
    if not parent:
        return resolve_dsh_ids(cfg, None)
    created = not os.path.exists(parent)
    if created:
        os.makedirs(parent, exist_ok=True)
    ids = resolve_dsh_ids(cfg, parent)
    if ids is not None and os.name == 'posix':
        try:
            st = os.stat(parent)
            if created or (os.path.basename(os.path.normpath(parent)) == 'ops-logs' and st.st_uid == 0):
                os.chown(parent, ids[0], ids[1])
                os.chmod(parent, 0o755)
        except OSError as exc:
            print(f'[heartbeat][warn] 调整目录权限/归属失败 {parent}：{exc}', file=sys.stderr)
    return ids


def save_pending(cfg, owner_qq, text, ts_ms=None, owner_title=None):
    """原子落盘未消费的主动私聊队列（保留同接收人 TTL 内最近 5 条），供 dsh 下一回合一次性消费衔接上下文。"""
    pending_path = resolve_pending_file(cfg)
    parent = os.path.dirname(pending_path)
    ids = ensure_dsh_dir(parent, cfg)
    now_ms = int(ts_ms if ts_ms is not None else time.time() * 1000)
    ttl_ms = resolve_proactive_ttl_ms(cfg)
    uid_str = str(owner_qq).strip()
    title_str = (owner_title or resolve_owner_title(cfg)).strip() or '主人'
    items = []
    try:
        if os.path.exists(pending_path):
            with open(pending_path, encoding='utf-8') as f:
                existing = json.load(f)
            if isinstance(existing, dict) and str(existing.get('user_id', '')).strip() == uid_str:
                raw_items = existing.get('items')
                if not isinstance(raw_items, list) or not raw_items:
                    raw_items = [{'ts': existing.get('ts'), 'text': existing.get('text')}]
                for it in raw_items:
                    if not isinstance(it, dict):
                        continue
                    try:
                        its = int(it.get('ts'))
                    except (TypeError, ValueError):
                        continue
                    itxt = str(it.get('text') or '').strip()
                    age = now_ms - its
                    if itxt and -60000 <= age <= ttl_ms:
                        items.append({'ts': its, 'text': itxt})
    except Exception:
        items = []

    new_text = str(text).strip()
    if not items or items[-1]['ts'] != now_ms or items[-1]['text'] != new_text:
        items.append({'ts': now_ms, 'text': new_text})
    items = items[-5:]

    payload = {
        'user_id': uid_str,
        'owner_title': title_str,
        'ts': now_ms,
        'text': new_text,
        'items': items,
    }
    tmp_path = f'{pending_path}.tmp.{os.getpid()}.{time.time_ns()}'
    try:
        with open(tmp_path, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False)
            f.write('\n')
        if os.name == 'posix':
            os.chmod(tmp_path, 0o640 if ids is not None else 0o644)
            if ids is not None:
                os.chown(tmp_path, ids[0], ids[1])
        os.replace(tmp_path, pending_path)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError as cleanup_exc:
            print(f'[heartbeat][warn] 清理临时文件失败 {tmp_path}：{cleanup_exc}', file=sys.stderr)
        raise


def load_state(cfg):
    state_file = resolve_state_file(cfg)
    try:
        with open(state_file, encoding='utf-8') as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_state(cfg, st):
    state_file = resolve_state_file(cfg)
    parent = os.path.dirname(state_file)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(state_file, 'w', encoding='utf-8') as f:
        json.dump(st, f, ensure_ascii=False, indent=2)


def log_event(rec, cfg):
    try:
        log_path = resolve_proactive_log(cfg)
        parent = os.path.dirname(log_path)
        ids = ensure_dsh_dir(parent, cfg)
        existed = os.path.exists(log_path)
        with open(log_path, 'a', encoding='utf-8') as f:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')
        if not existed and os.name == 'posix' and ids is not None:
            try:
                os.chown(log_path, ids[0], ids[1])
                os.chmod(log_path, 0o644)
            except OSError as exc:
                print(f'[heartbeat][warn] 调整日志权限/归属失败 {log_path}：{exc}', file=sys.stderr)
    except OSError as exc:
        print(f'[heartbeat][warn] 写入主动日志失败：{exc}', file=sys.stderr)


def last_private_ts(cfg):
    turns_path = resolve_turns_log(cfg)
    if not os.path.exists(turns_path):
        return 0
    last = 0
    try:
        with open(turns_path, encoding='utf-8') as f:
            for line in f:
                try:
                    r = json.loads(line)
                    if isinstance(r, dict) and r.get('chat') == 'p' and (r.get('ts') or 0) > last:
                        last = int(r['ts'])
                except Exception:
                    continue
    except OSError as exc:
        print(f'[heartbeat][warn] 读取私聊日志失败 {turns_path}：{exc}', file=sys.stderr)
    return last


def in_active_window(hour, start_h, end_h):
    if start_h <= end_h:
        return start_h <= hour < end_h
    return hour >= start_h or hour < end_h


def napcat_online(napcat_url, onebot_token=''):
    try:
        headers = {'Authorization': 'Bearer ' + onebot_token} if onebot_token else {}
        req = urllib.request.Request(napcat_url.rstrip('/') + '/get_login_info', headers=headers)
        with NO_PROXY_OPENER.open(req, timeout=6) as r:
            d = json.loads(r.read())
        return isinstance(d, dict) and d.get('retcode') == 0
    except urllib.error.HTTPError as e:
        e.close()
        return False
    except Exception:
        return False


def send_private_qq(napcat_url, owner_qq, text, onebot_token=''):
    payload = {
        'user_id': int(owner_qq),
        'auto_escape': False,
        'message': [{'type': 'text', 'data': {'text': text}}],
    }
    headers = {'Content-Type': 'application/json'}
    if onebot_token:
        headers['Authorization'] = 'Bearer ' + onebot_token
    req = urllib.request.Request(
        napcat_url.rstrip('/') + '/send_private_msg',
        data=json.dumps(payload).encode('utf-8'),
        headers=headers,
    )
    try:
        with NO_PROXY_OPENER.open(req, timeout=10) as r:
            d = json.loads(r.read())
        return isinstance(d, dict) and d.get('retcode') == 0
    except urllib.error.HTTPError as e:
        e.close()
        raise


def build_opener(cfg):
    if cfg.get('NODE_USE_ENV_PROXY') == '1' and (cfg.get('HTTPS_PROXY') or cfg.get('HTTP_PROXY')):
        proxies = {}
        if cfg.get('HTTP_PROXY', '').strip():
            proxies['http'] = cfg['HTTP_PROXY'].strip()
        if cfg.get('HTTPS_PROXY', '').strip():
            proxies['https'] = cfg['HTTPS_PROXY'].strip()
        if proxies:
            return urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
    return NO_PROXY_OPENER


def ask_proactive(cfg, idle_hours, owner_title):
    api_key = (cfg.get('LLM_API_KEY') or cfg.get('OPENAI_API_KEY') or '').strip()
    if not api_key:
        raise RuntimeError('missing LLM_API_KEY')
    base_url_raw = (cfg.get('LLM_BASE_URL') or '').strip()
    if not base_url_raw:
        raise RuntimeError('missing LLM_BASE_URL')
    model = (cfg.get('DSH_MODEL') or '').strip()
    if not model:
        raise RuntimeError('missing DSH_MODEL')

    persona_path = resolve_persona_path(cfg)
    with open(persona_path, encoding='utf-8') as f:
        persona = f.read()

    mood = ''
    mood_path = resolve_mood_path(cfg)
    if os.path.exists(mood_path):
        with open(mood_path, encoding='utf-8') as f:
            mood = f.read().strip()[:300]

    try:
        temperature = float((cfg.get('PROACTIVE_TEMPERATURE') or cfg.get('DSH_TEMPERATURE') or '0.8').strip())
    except ValueError:
        temperature = 0.8

    now = datetime.datetime.now()
    prompt = (
        f'现在是 {now.strftime("%Y-%m-%d %H:%M")}（星期{"一二三四五六日"[now.weekday()]}）。\n'
        f'{owner_title}已经大约 {idle_hours:.1f} 小时没跟你私聊了。\n'
        + (f'你刚才的心情便条：{mood}\n' if mood else '')
        + f'如果你想主动给{owner_title}发一句简短自然的私聊（比如问候、关心近况、随口分享），直接输出那一句话（不超过 25 字，不要标签和括号）。\n'
        + '如果觉得现在没必要打扰，只输出 [SILENT]。'
    )
    body = {
        'model': model,
        'messages': [
            {'role': 'system', 'content': persona},
            {'role': 'user', 'content': prompt},
        ],
        'temperature': temperature,
        'max_tokens': 400,
    }
    base_url = base_url_raw.rstrip('/') + '/chat/completions'
    req = urllib.request.Request(
        base_url,
        data=json.dumps(body).encode('utf-8'),
        headers={
            'Authorization': 'Bearer ' + api_key,
            'Content-Type': 'application/json',
            'User-Agent': 'QQ-DSH-bot-heartbeat/1.0',
        },
    )
    opener = build_opener(cfg)
    try:
        with opener.open(req, timeout=45) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as e:
        e.close()
        raise
    return str(data['choices'][0]['message']['content'] or '').strip()


def parse_int(raw, default):
    try:
        return int(str(raw).strip())
    except (TypeError, ValueError):
        return default


def parse_float(raw, default):
    try:
        return float(str(raw).strip())
    except (TypeError, ValueError):
        return default


def main():
    ap = argparse.ArgumentParser(description='QQ-DSH-bot 主动关心心跳（systemd timer 驱动）')
    ap.add_argument('--env-file', help=f'环境文件路径（默认读取 DSH_ENV_FILE 或 {DEFAULT_ENV_FILE}）')
    ap.add_argument('--dry-run', action='store_true', help='演练模式：检查条件但不真发送')
    ap.add_argument('--force', action='store_true', help='忽略时间/空闲/次数闸门（测试用）')
    args = ap.parse_args()

    cfg = load_env(args.env_file)
    if not args.force and (cfg.get('PROACTIVE_ENABLED') or '0').strip() != '1':
        print('[heartbeat] PROACTIVE_ENABLED!=1，跳过')
        return 0

    owner_qq = (cfg.get('OWNER_QQ') or '').strip()
    if not re.fullmatch(r'\d{5,15}', owner_qq):
        print('[heartbeat] 未配置有效 OWNER_QQ，请检查环境文件', file=sys.stderr)
        return 1

    owner_title = resolve_owner_title(cfg)
    now = datetime.datetime.now()
    start_h = parse_int(cfg.get('PROACTIVE_START_HOUR'), 9)
    end_h = parse_int(cfg.get('PROACTIVE_END_HOUR'), 23)
    max_day = parse_int(cfg.get('PROACTIVE_MAX_PER_DAY'), 2)
    min_idle_h = parse_float(cfg.get('PROACTIVE_MIN_IDLE_HOURS'), 5.0)
    min_gap_h = parse_float(cfg.get('PROACTIVE_MIN_GAP_HOURS'), 3.0)
    napcat_url = (cfg.get('NAPCAT_HTTP_URL') or 'http://127.0.0.1:13000').strip()
    onebot_token = (cfg.get('ONEBOT_ACCESS_TOKEN') or '').strip()

    if not args.force and not in_active_window(now.hour, start_h, end_h):
        print(f'[heartbeat] 安静时段（{now.hour}:xx 不在 {start_h}-{end_h}），跳过')
        return 0

    st = load_state(cfg)
    today = now.strftime('%Y-%m-%d')
    sent_today = st.get('count', 0) if st.get('date') == today else 0
    if not args.force and sent_today >= max_day:
        print(f'[heartbeat] 今日已主动发满 {sent_today}/{max_day} 条，跳过')
        return 0

    last_pro_ts = float(st.get('last_sent_ts', 0))
    if not args.force and (time.time() - last_pro_ts) < min_gap_h * 3600:
        print(f'[heartbeat] 距上次主动发言不足 {min_gap_h:g} 小时，跳过')
        return 0

    last_p = last_private_ts(cfg)
    idle_hours = (time.time() - last_p / 1000.0) / 3600.0 if last_p > 0 else 99.0
    if not args.force and idle_hours < min_idle_h:
        print(f'[heartbeat] {owner_title} {idle_hours:.1f}h 前刚聊过（< {min_idle_h:g}h），不打扰')
        return 0

    online = napcat_online(napcat_url, onebot_token)
    if not args.dry_run and not online:
        print('[heartbeat] NapCat 离线，0 token 直接退出')
        return 0

    if args.dry_run:
        print(
            f'[heartbeat] dry-run 通过：hour={now.hour}, sent_today={sent_today}/{max_day}, '
            f'idle={idle_hours:.1f}h, napcat_online={online}, persona={resolve_persona_path(cfg)}'
        )
        return 0

    try:
        raw = ask_proactive(cfg, idle_hours, owner_title)
    except Exception as e:
        print(f'[heartbeat] 调用模型失败：{e}', file=sys.stderr)
        log_event({'ts': int(time.time() * 1000), 'sent': False, 'reason': f'llm_error:{str(e)[:120]}'}, cfg=cfg)
        return 1

    cleaned = re.sub(
        r'\{(?:memes?|voice|react|poke)[^}]*\}|\[IMG[:：](?:\[[^\[\]]*\]|[^\[\]])*\]|\[IMG[:：][^\]]*\]',
        '',
        raw,
        flags=re.I,
    )
    cleaned = re.sub(r'\s*\[MSG\]\s*', ' ', cleaned, flags=re.I).strip()
    if not cleaned or re.fullmatch(r'[\s`"\'“”‘’（(]*[\[【]\s*SILENT\s*[\]】][\s`"\'“”‘’）)]*', cleaned, re.I):
        print('[heartbeat] 模型决定不打扰（[SILENT]）')
        log_event({'ts': int(time.time() * 1000), 'sent': False, 'reason': 'silent'}, cfg=cfg)
        return 0

    msg_text = cleaned[:120]
    now_ms = int(time.time() * 1000)
    try:
        ok = send_private_qq(napcat_url, owner_qq, msg_text, onebot_token)
    except Exception as e:
        print(f'[heartbeat] NapCat 发送异常：{e}', file=sys.stderr)
        log_event(
            {'ts': now_ms, 'sent': False, 'text': msg_text, 'idle_h': round(idle_hours, 1), 'reason': f'send_error:{str(e)[:120]}'},
            cfg=cfg,
        )
        return 1

    log_event({'ts': now_ms, 'sent': ok, 'text': msg_text, 'idle_h': round(idle_hours, 1)}, cfg=cfg)
    if ok:
        try:
            save_pending(cfg, owner_qq, msg_text, now_ms, owner_title=owner_title)
        except OSError as e:
            print(f'[heartbeat] 写入待衔接上下文失败：{e}', file=sys.stderr)
        save_state(cfg, {'date': today, 'count': sent_today + 1, 'last_sent_ts': time.time()})
        print(f'[heartbeat] 已主动发给{owner_title}：{msg_text[:80]}')
        return 0

    print('[heartbeat] NapCat 发送失败', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
