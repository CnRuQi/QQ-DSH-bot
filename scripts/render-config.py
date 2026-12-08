#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QQ-DSH-bot 单一事实来源配置渲染器（纯 Python 3 标准库，跨平台）。

用法：
  python scripts/render-config.py --init-secrets
  python scripts/render-config.py --validate-only
  python scripts/render-config.py --config config/deploy.config.json --output-dir .rendered

功能：
  1. 读取单一事实来源 config/deploy.config.json，并与契约默认值合并；
  2. --init-secrets：自动生成 48 位随机十六进制 onebot_access_token 并安全回写配置文件；
  3. 严格校验必填字段、占位符残留、QQ 号格式、端口范围/冲突及合法 POSIX 路径；
  4. 渲染 config/*.template、workspace 人格模板（companion/assistant/custom_file）与
     ops/systemd/*.template 至 .rendered/（统一 UTF-8 + LF）；
  5. 渲染后二次校验：JSON 语法校验 + 0 个未解析 {{UPPER_SNAKE_CASE}} 占位符残留。
"""

import argparse
import copy
import hashlib
import json
import os
import posixpath
import re
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = REPO_ROOT / "config" / "deploy.config.json"
DEFAULT_OUTPUT_DIR = REPO_ROOT / ".rendered"

DEFAULTS: Dict[str, Dict[str, Any]] = {
    "server": {
        "host": "",
        "ssh_port": 22,
        "ssh_user": "root",
        "ssh_key_path": "~/.ssh/id_ed25519",
        "use_sudo": False,
        "install_dir": "/opt/qq-dsh-bot",
        "room_subdir": "room",
        "dsh_user": "dsh",
        "dsh_group": "dsh",
        "dsh_user_home": "/var/lib/dsh",
        "dsh_profile": "web",
        "dsh_service_name": "dsh",
        "dsh_bin": "/usr/local/bin/dsh",
        "dsh_web_port": 3080,
        "env_file": "/etc/qq-dsh-bot.env",
        "state_dir": "/var/lib/qq-dsh-bot",
        "backup_dir": "/var/backups/qq-dsh-bot",
        "backup_log": "/var/log/qq-dsh-bot-backup.log",
        "backup_keep": 7,
        "bin_dir": "/usr/local/bin",
        "patch_dir": "/usr/local/lib/qq-dsh-patches",
        "napcat_container_name": "napcat",
        "napcat_image": "mlikiowa/napcat-docker:latest",
        "napcat_http_port": 13000,
        "napcat_ws_port": 3001,
        "napcat_webui_port": 6099,
        "dsh_qq_bot_version": "0.6.1",
        "install_dsh_memory": True,
        "install_sharp": True,
    },
    "qq": {
        "bot_qq": "",
        "owner_qq": "REPLACE_WITH_OWNER_QQ",
        "owner_nickname": "Owner",
        "allow_private": [],
        "allow_groups": [],
        "group_require_at": False,
        "guest_dsh_tools": False,
        "onebot_access_token": "AUTO_GENERATE",
    },
    "llm": {
        "provider_id": "openai-compat",
        "base_url": "https://api.example.com/v1",
        "api_key": "sk-REPLACE_WITH_YOUR_API_KEY",
        "default_model": "REPLACE_WITH_MODEL_ID",
        "temperature": 0.75,
        "extra_models": [],
        "vision_native": True,
        "vision_max_tokens": 2048,
        "vision_api_key": "",
        "vision_base_url": "",
        "vision_model": "",
        "vision_download": True,
        "vision_timeout_ms": 25000,
    },
    "network": {
        "proxy_enabled": False,
        "http_proxy": "",
        "https_proxy": "",
        "proxy_service_name": "",
    },
    "voice": {
        "mimo_api_key": "",
        "mimo_tts_url": "",
        "mimo_tts_model": "",
        "mimo_voice_ref": "",
        "edge_tts_voice": "zh-CN-XiaoyiNeural",
    },
    "behavior": {
        "merge_ms": 10000,
        "merge_private_ms": 10000,
        "merge_group_ms": 30000,
        "merge_group_direct_ms": 5000,
        "merge_group_max_ms": 120000,
        "prefilter": "shadow",
        "session_max_events": 800,
        "session_max_bytes": 163840,
        "rollover_max_bytes": 12288,
        "rollover_max_turns": 16,
        "state_inject": True,
        "state_mood_max_bytes": 1500,
        "state_groups_ttl_ms": 300000,
        "drop_tools": "domain_search,advanced_search,free_search_test,platform_search,multi_search,video_search,research,cache_search",
        "strip_free_search_prompt": True,
        "poke_group": False,
        "poke_cooldown_ms": 30000,
        "poke_max_per_window": 3,
        "steal_private": False,
        "steal_max": 80,
        "enable_schedule_tool": False,
    },
    "proactive": {
        "enabled": False,
        "start_hour": 9,
        "end_hour": 23,
        "max_per_day": 2,
        "min_idle_hours": 5,
        "min_gap_hours": 3,
        "ttl_ms": 43200000,
    },
    "ops": {
        "alert_model_direct": False,
        "probe_timeout": 20,
        "probe_retries": 2,
        "alert_webhook_url": "",
    },
    "persona": {
        "preset": "companion",
        "custom_file": "",
        "bot_name": "小鲸鱼",
        "bot_nickname": "小鲸鱼",
        "aliases": ["小鲸鱼"],
        "owner_title": "主人",
        "favorite_number": "27",
        "other_bot_names": [],
    },
}

PLACEHOLDER_PATTERNS = [
    re.compile(r"REPLACE_WITH_[A-Z0-9_]+", re.IGNORECASE),
    re.compile(r"REPLACE_ME", re.IGNORECASE),
    re.compile(r"YOUR_[A-Z0-9_]+", re.IGNORECASE),
    re.compile(r"^AUTO_GENERATE$", re.IGNORECASE),
]

QQ_NUM_RE = re.compile(r"^[1-9][0-9]{4,14}$")
UNRESOLVED_TOKEN_RE = re.compile(r"\{\{[A-Z][A-Z0-9_]*\}\}")
SAFE_POSIX_PATH_RE = re.compile(r"^/[A-Za-z0-9._/\-]+$")
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._\-]+$")

CUSTOM_PERSONA_PROTOCOL_APPENDIX = """
---

## QQ 运行时协议附录（由 render-config.py 自动补充）

> 为确保与 22 步补丁链兼容，请始终遵守以下运行时协议：

1. **消息前缀识别**：
   - 私聊消息以 `[QQ私聊 ...]` 开头（对方为 {{OWNER_TITLE}}，QQ `{{OWNER_QQ}}`）。
   - 群聊消息以 `[QQ群 群名(群号) · 昵称(QQ)]` 开头；可能包含 `[群聊最近 N 条消息汇总]`、`[引用 ...]`、`[看到的图片：...]`、`[戳了戳你]` 等上下文。
2. **读空气沉默（群聊）**：当群友在聊与你无关的话题且没人叫你时，整条回复只输出 `[SILENT]`（不要附加其他文字），补丁会自动静默不发送。
3. **拟人分条发送**：需要分多条发送时，用空行或 `[MSG]` 分隔，禁止输出冗长 Markdown 表格。
4. **互动标签**：
   - 贴表情表态：`{react:笑哭}` / `{react:doge}` 等（仅在合时宜时使用）。
   - 回戳：`{poke}`。
   - 本地表情包：`{memes:高兴}`、`{memes:无奈}`、`{memes:比心}`、`{memes:抽象}` 等（按情绪词调用，不要手写文件路径）。
   - 语音回复：`{voice:简短口语文本}`（短句为宜，可与文本混排）。
5. **工作目录与长期记忆**：
   - 你的私有房间目录为 `{{ROOM_DIR}}`。
   - 状态文件：`{{ROOM_DIR}}/mood.md`；长期记忆主题：`{{ROOM_DIR}}/memory/topics/*.md`（每条记录使用 `- [YYYY-MM-DD]` 格式）。
   - 严禁在群聊或非拥有者面前泄露私有记忆与敏感配置。
6. **定时提醒工具**：{{SCHEDULE_TOOL_NOTE}}
"""


def deep_merge(base: Dict[str, Any], override: Dict[str, Any]) -> Dict[str, Any]:
    result = copy.deepcopy(base)
    for k, v in override.items():
        if k.startswith("$") or k.startswith("_"):
            continue
        if isinstance(v, dict) and isinstance(result.get(k), dict):
            result[k] = deep_merge(result[k], v)
        else:
            result[k] = copy.deepcopy(v)
    return result


def load_json_file(path: Path) -> Dict[str, Any]:
    if not path.is_file():
        raise FileNotFoundError(f"配置文件不存在：{path}")
    with path.open("r", encoding="utf-8-sig") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"配置文件顶层必须是 JSON 对象：{path}")
    return data


def atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    with tmp_path.open("w", encoding="utf-8", newline="\n") as f:
        f.write(content)
    os.replace(tmp_path, path)


def is_placeholder(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    s = value.strip()
    if not s:
        return False
    return any(p.search(s) for p in PLACEHOLDER_PATTERNS)


def ensure_int(val: Any, name: str, errors: List[str], min_v: int = 0, max_v: int = 10**9) -> int:
    if isinstance(val, bool) or not isinstance(val, int):
        errors.append(f"{name} 必须是整数，当前为 {val!r}")
        return min_v
    if val < min_v or val > max_v:
        errors.append(f"{name} 超出允许范围 [{min_v}, {max_v}]，当前为 {val}")
    return val


def ensure_bool(val: Any, name: str, errors: List[str]) -> bool:
    if not isinstance(val, bool):
        errors.append(f"{name} 必须是布尔值 (true/false)，当前为 {val!r}")
        return False
    return val


def ensure_no_newline(val: str, name: str, errors: List[str]) -> None:
    if "\n" in val or "\r" in val:
        errors.append(f"{name} 不允许包含换行符")


def init_secrets_in_file(config_path: Path, raw_cfg: Dict[str, Any]) -> Tuple[Dict[str, Any], bool]:
    changed = False
    qq_sec = raw_cfg.setdefault("qq", {})
    if not isinstance(qq_sec, dict):
        raise ValueError("配置文件中 qq 字段必须是对象")
    cur_token = str(qq_sec.get("onebot_access_token", "") or "").strip()
    if not cur_token or cur_token.upper() == "AUTO_GENERATE" or is_placeholder(cur_token):
        qq_sec["onebot_access_token"] = secrets.token_hex(24)
        changed = True

    if changed:
        content = json.dumps(raw_cfg, ensure_ascii=False, indent=2) + "\n"
        atomic_write_text(config_path, content)
    return raw_cfg, changed


def validate_config(
    cfg: Dict[str, Any],
    repo_root: Path,
    allow_placeholders: bool = False,
    require_server_host: bool = False,
) -> List[str]:
    errors: List[str] = []
    srv = cfg["server"]
    qq = cfg["qq"]
    llm = cfg["llm"]
    net = cfg["network"]
    voice = cfg["voice"]
    beh = cfg["behavior"]
    pro = cfg["proactive"]
    ops = cfg["ops"]
    per = cfg["persona"]

    # 1. Server 段校验
    host = str(srv.get("host", "") or "").strip()
    if require_server_host and (not host or (not allow_placeholders and is_placeholder(host))):
        errors.append("server.host 未填写或仍为占位符")
    elif host and not allow_placeholders and is_placeholder(host):
        errors.append(f"server.host 仍包含占位符：{host}")
    ensure_no_newline(host, "server.host", errors)

    ssh_port = ensure_int(srv["ssh_port"], "server.ssh_port", errors, 1, 65535)
    dsh_web_port = ensure_int(srv["dsh_web_port"], "server.dsh_web_port", errors, 1, 65535)
    http_port = ensure_int(srv["napcat_http_port"], "server.napcat_http_port", errors, 1, 65535)
    ws_port = ensure_int(srv["napcat_ws_port"], "server.napcat_ws_port", errors, 1, 65535)
    webui_port = ensure_int(srv["napcat_webui_port"], "server.napcat_webui_port", errors, 1, 65535)
    ensure_int(srv["backup_keep"], "server.backup_keep", errors, 1, 365)
    ensure_bool(srv["use_sudo"], "server.use_sudo", errors)
    ensure_bool(srv["install_dsh_memory"], "server.install_dsh_memory", errors)
    ensure_bool(srv["install_sharp"], "server.install_sharp", errors)

    local_ports = {
        "server.dsh_web_port": dsh_web_port,
        "server.napcat_http_port": http_port,
        "server.napcat_ws_port": ws_port,
        "server.napcat_webui_port": webui_port,
    }
    seen_ports: Dict[int, str] = {}
    for pname, pval in local_ports.items():
        if pval in seen_ports:
            errors.append(f"本地服务端口冲突：{seen_ports[pval]} 与 {pname} 均为 {pval}")
        else:
            seen_ports[pval] = pname
    _ = ssh_port

    for key in (
        "install_dir",
        "dsh_user_home",
        "dsh_bin",
        "env_file",
        "state_dir",
        "backup_dir",
        "backup_log",
        "bin_dir",
        "patch_dir",
    ):
        pval = str(srv.get(key, "") or "").strip()
        if not SAFE_POSIX_PATH_RE.match(pval) or ".." in pval.split("/"):
            errors.append(f"server.{key} 必须是安全的绝对 POSIX 路径，当前为 {pval!r}")

    room_subdir = str(srv.get("room_subdir", "") or "").strip().strip("/")
    if not room_subdir or "/" in room_subdir or room_subdir in (".", "..") or not SAFE_NAME_RE.match(room_subdir):
        errors.append(f"server.room_subdir 必须是单级合法目录名，当前为 {room_subdir!r}")

    for key in ("ssh_user", "dsh_user", "dsh_group", "dsh_profile", "dsh_service_name", "napcat_container_name"):
        val = str(srv.get(key, "") or "").strip()
        if not val or not SAFE_NAME_RE.match(val):
            errors.append(f"server.{key} 含非法字符或为空：{val!r}")

    # 2. QQ 段校验
    owner_qq = str(qq.get("owner_qq", "") or "").strip()
    if not allow_placeholders:
        if is_placeholder(owner_qq) or not QQ_NUM_RE.match(owner_qq):
            errors.append(f"qq.owner_qq 必须是 5-15 位真实 QQ 号（非占位符），当前为 {owner_qq!r}")
    elif not owner_qq:
        errors.append("qq.owner_qq 不能为空")

    bot_qq = str(qq.get("bot_qq", "") or "").strip()
    if bot_qq:
        if not allow_placeholders and (is_placeholder(bot_qq) or not QQ_NUM_RE.match(bot_qq)):
            errors.append(f"qq.bot_qq 如填写必须是 5-15 位 QQ 号，当前为 {bot_qq!r}")

    for arr_key in ("allow_private", "allow_groups"):
        arr = qq.get(arr_key, [])
        if not isinstance(arr, list):
            errors.append(f"qq.{arr_key} 必须是字符串数组")
            continue
        for idx, item in enumerate(arr):
            s = str(item).strip()
            if not allow_placeholders and (is_placeholder(s) or not QQ_NUM_RE.match(s)):
                errors.append(f"qq.{arr_key}[{idx}] 必须是 5-15 位纯数字字符串，当前为 {item!r}")

    ensure_bool(qq["group_require_at"], "qq.group_require_at", errors)
    ensure_bool(qq["guest_dsh_tools"], "qq.guest_dsh_tools", errors)

    token = str(qq.get("onebot_access_token", "") or "").strip()
    ensure_no_newline(token, "qq.onebot_access_token", errors)
    if not allow_placeholders:
        if token.upper() == "AUTO_GENERATE":
            errors.append("qq.onebot_access_token 仍为 AUTO_GENERATE，请先执行：python scripts/render-config.py --init-secrets")
        elif is_placeholder(token) or len(token) < 24:
            errors.append("qq.onebot_access_token 必须为至少 24 位随机强令牌（建议 32+ 位或运行 --init-secrets）")

    # 3. LLM & Vision 段校验
    base_url = str(llm.get("base_url", "") or "").strip()
    api_key = str(llm.get("api_key", "") or "").strip()
    default_model = str(llm.get("default_model", "") or "").strip()
    provider_id = str(llm.get("provider_id", "") or "").strip()

    if not provider_id or not SAFE_NAME_RE.match(provider_id):
        errors.append(f"llm.provider_id 必须为非空安全标识，当前为 {provider_id!r}")
    if not re.match(r"^https?://", base_url):
        errors.append(f"llm.base_url 必须以 http:// 或 https:// 开头，当前为 {base_url!r}")
    if not allow_placeholders:
        if "api.example.com" in base_url or is_placeholder(base_url):
            errors.append(f"llm.base_url 仍为示例占位地址，请填写真实兼容 OpenAI 的 API Base URL：{base_url!r}")
        if not api_key or is_placeholder(api_key):
            errors.append("llm.api_key 未填写或仍为占位符")
        if not default_model or is_placeholder(default_model):
            errors.append("llm.default_model 未填写或仍为占位符")

    temp = llm.get("temperature", 0.75)
    if isinstance(temp, bool) or not isinstance(temp, (int, float)) or not (0.0 <= float(temp) <= 2.0):
        errors.append(f"llm.temperature 必须在 [0.0, 2.0] 之间，当前为 {temp!r}")

    ensure_bool(llm["vision_native"], "llm.vision_native", errors)
    ensure_bool(llm["vision_download"], "llm.vision_download", errors)
    ensure_int(llm["vision_max_tokens"], "llm.vision_max_tokens", errors, 64, 32768)
    ensure_int(llm["vision_timeout_ms"], "llm.vision_timeout_ms", errors, 1000, 120000)

    for opt_k in ("vision_api_key", "vision_base_url", "vision_model"):
        v = str(llm.get(opt_k, "") or "").strip()
        ensure_no_newline(v, f"llm.{opt_k}", errors)
        if v and not allow_placeholders and is_placeholder(v):
            errors.append(f"llm.{opt_k} 包含占位符，不使用请留空 \"\"")

    if not isinstance(llm.get("extra_models", []), list):
        errors.append("llm.extra_models 必须是数组")

    # 4. Network & Voice 段校验
    ensure_bool(net["proxy_enabled"], "network.proxy_enabled", errors)
    if net.get("proxy_enabled") is True:
        hp = str(net.get("http_proxy", "") or "").strip()
        hsp = str(net.get("https_proxy", "") or "").strip()
        if not hp and not hsp:
            errors.append("network.proxy_enabled 为 true 时，至少需填写 http_proxy 或 https_proxy")

    for opt_k in ("mimo_api_key", "mimo_tts_url", "mimo_tts_model", "mimo_voice_ref", "edge_tts_voice"):
        v = str(voice.get(opt_k, "") or "").strip()
        ensure_no_newline(v, f"voice.{opt_k}", errors)
        if v and not allow_placeholders and is_placeholder(v):
            errors.append(f"voice.{opt_k} 包含占位符，不使用 MiMo 请留空 \"\"")

    # 5. Behavior / Proactive / Ops 段校验
    prefilter = str(beh.get("prefilter", "shadow") or "").strip()
    if prefilter not in ("off", "shadow", "on"):
        errors.append(f"behavior.prefilter 必须是 off/shadow/on 之一，当前为 {prefilter!r}")

    for k, lo, hi in (
        ("merge_ms", 0, 300000),
        ("merge_private_ms", 0, 300000),
        ("merge_group_ms", 0, 300000),
        ("merge_group_direct_ms", 0, 300000),
        ("merge_group_max_ms", 1000, 600000),
        ("session_max_events", 50, 100000),
        ("session_max_bytes", 8192, 50 * 1024 * 1024),
        ("rollover_max_bytes", 1024, 1024 * 1024),
        ("rollover_max_turns", 2, 200),
        ("state_mood_max_bytes", 200, 32768),
        ("state_groups_ttl_ms", 5000, 86400000),
        ("poke_cooldown_ms", 0, 600000),
        ("poke_max_per_window", 1, 50),
        ("steal_max", 0, 2000),
    ):
        ensure_int(beh[k], f"behavior.{k}", errors, lo, hi)

    for k in ("state_inject", "strip_free_search_prompt", "poke_group", "steal_private", "enable_schedule_tool"):
        ensure_bool(beh[k], f"behavior.{k}", errors)

    ensure_bool(pro["enabled"], "proactive.enabled", errors)
    ensure_int(pro["start_hour"], "proactive.start_hour", errors, 0, 23)
    ensure_int(pro["end_hour"], "proactive.end_hour", errors, 0, 23)
    ensure_int(pro["max_per_day"], "proactive.max_per_day", errors, 1, 20)
    ensure_int(pro["min_idle_hours"], "proactive.min_idle_hours", errors, 1, 168)
    ensure_int(pro["min_gap_hours"], "proactive.min_gap_hours", errors, 1, 168)
    ensure_int(pro["ttl_ms"], "proactive.ttl_ms", errors, 60000, 7 * 86400000)

    ensure_bool(ops["alert_model_direct"], "ops.alert_model_direct", errors)
    ensure_int(ops["probe_timeout"], "ops.probe_timeout", errors, 3, 120)
    ensure_int(ops["probe_retries"], "ops.probe_retries", errors, 0, 10)
    wh = str(ops.get("alert_webhook_url", "") or "").strip()
    if wh and not re.match(r"^https?://", wh):
        errors.append(f"ops.alert_webhook_url 如填写必须以 http:// 或 https:// 开头，当前为 {wh!r}")

    # 6. Persona 段校验
    preset = str(per.get("preset", "companion") or "companion").strip()
    custom_file = str(per.get("custom_file", "") or "").strip()
    if preset not in ("companion", "assistant", "custom"):
        errors.append(f"persona.preset 必须是 companion/assistant/custom 之一，当前为 {preset!r}")
    if preset == "custom" and not custom_file:
        errors.append("persona.preset 为 custom 时必须指定 persona.custom_file")
    if custom_file:
        cpath = Path(custom_file)
        if not cpath.is_absolute():
            cpath = repo_root / cpath
        if not cpath.is_file():
            errors.append(f"persona.custom_file 指定的文件不存在：{cpath}")

    for k in ("bot_name", "bot_nickname", "owner_title"):
        v = str(per.get(k, "") or "").strip()
        ensure_no_newline(v, f"persona.{k}", errors)
        if not v:
            errors.append(f"persona.{k} 不能为空")

    fav_num = str(per.get("favorite_number", "") or "").strip()
    ensure_no_newline(fav_num, "persona.favorite_number", errors)
    if preset != "custom" and not custom_file and not fav_num:
        errors.append("persona.favorite_number 在 companion/assistant 预设下不能为空（custom 人格可留空）")

    return errors


def escape_env_double_quoted(val: str) -> str:
    return val.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$").replace("`", "\\`")


def escape_yaml_double_quoted(val: str) -> str:
    return val.replace("\\", "\\\\").replace('"', '\\"')


def escape_json_string(val: str) -> str:
    return json.dumps(val, ensure_ascii=False)[1:-1]


def yaml_inline_str_list(items: List[str]) -> str:
    if not items:
        return "[]"
    escaped = []
    for item in items:
        s = str(item).replace("\\", "\\\\").replace('"', '\\"')
        escaped.append(f'"{s}"')
    return "[ " + ", ".join(escaped) + " ]"


def build_extra_models_yaml(extra_models: List[Any], default_model: str) -> str:
    """生成对齐 cordis.patch.yml.template `models:` 的 10 空格缩进 YAML 列表项。"""
    lines: List[str] = []
    seen = {default_model}
    for entry in extra_models:
        if isinstance(entry, str):
            mid = entry.strip()
            if not mid or mid in seen:
                continue
            seen.add(mid)
            lines.append(f"          - id: {json.dumps(mid, ensure_ascii=False)}")
            lines.append('            input: [ "text", "image" ]')
        elif isinstance(entry, dict):
            mid = str(entry.get("id", "") or "").strip()
            if not mid or mid in seen:
                continue
            seen.add(mid)
            lines.append(f"          - id: {json.dumps(mid, ensure_ascii=False)}")
            if "contextWindow" in entry:
                lines.append(f"            contextWindow: {int(entry['contextWindow'])}")
            if "maxTokens" in entry:
                lines.append(f"            maxTokens: {int(entry['maxTokens'])}")
            inp = entry.get("input", ["text", "image"])
            if isinstance(inp, list):
                lines.append(f"            input: {yaml_inline_str_list([str(x) for x in inp])}")
    return "\n".join(lines)


def dedup_preserve_order(items: List[str]) -> List[str]:
    out: List[str] = []
    seen = set()
    for x in items:
        s = str(x).strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


def build_context(cfg: Dict[str, Any]) -> Dict[str, str]:
    srv = cfg["server"]
    qq = cfg["qq"]
    llm = cfg["llm"]
    net = cfg["network"]
    voice = cfg["voice"]
    beh = cfg["behavior"]
    pro = cfg["proactive"]
    ops = cfg["ops"]
    per = cfg["persona"]

    install_dir = str(srv["install_dir"]).rstrip("/") or "/"
    room_subdir = str(srv["room_subdir"]).strip("/")
    room_dir = posixpath.join(install_dir, "workspace", room_subdir)
    dsh_home = posixpath.join(install_dir, "harness")
    ops_logs_dir = posixpath.join(install_dir, "ops-logs")
    napcat_config_dir = posixpath.join(install_dir, "napcat", "config")
    venv_dir = posixpath.join(install_dir, "venv")
    dsh_user_home = str(srv["dsh_user_home"]).rstrip("/") or "/"
    dsh_bin = str(srv["dsh_bin"]).strip()
    bin_dir = str(srv["bin_dir"]).rstrip("/") or "/"
    state_dir = str(srv["state_dir"]).rstrip("/") or "/"
    backup_dir = str(srv["backup_dir"]).rstrip("/") or "/"
    patch_dir = str(srv["patch_dir"]).rstrip("/") or "/"

    home_sensitive_paths = (install_dir, dsh_user_home, state_dir)
    under_home = any(
        p == "/home" or p.startswith("/home/") or p == "/root" or p.startswith("/root/")
        for p in home_sensitive_paths
    )
    protect_home = "false" if under_home else "true"

    extra_path_parts = dedup_preserve_order([
        posixpath.join(venv_dir, "bin"),
        posixpath.dirname(dsh_bin),
        bin_dir,
    ])
    extra_path = ":".join(extra_path_parts)

    owner_qq = str(qq["owner_qq"]).strip()
    allow_private = dedup_preserve_order([str(x).strip() for x in qq.get("allow_private", [])])
    if owner_qq and owner_qq not in allow_private:
        allow_private.insert(0, owner_qq)
    allow_groups = dedup_preserve_order([str(x).strip() for x in qq.get("allow_groups", [])])

    proxy_enabled = bool(net["proxy_enabled"])
    http_proxy = str(net.get("http_proxy", "") or "").strip()
    https_proxy = str(net.get("https_proxy", "") or "").strip()
    if proxy_enabled:
        proxy_lines = []
        if http_proxy:
            proxy_lines.append(f'HTTP_PROXY="{escape_env_double_quoted(http_proxy)}"')
        if https_proxy:
            proxy_lines.append(f'HTTPS_PROXY="{escape_env_double_quoted(https_proxy)}"')
        proxy_env_lines = "\n".join(proxy_lines)
    else:
        proxy_env_lines = ""

    enable_schedule_tool = bool(beh["enable_schedule_tool"])
    if enable_schedule_tool:
        enable_schedule_yaml = '      - id: tool-schedule\n        name: "@deepseek-ai/dsh-tool-schedule"'
        schedule_tool_note = "已启用定时提醒工具（`schedule_*`），在拥有者明确要求定时提醒时可调用。"
    else:
        enable_schedule_yaml = ""
        schedule_tool_note = "当前未启用 `tool-schedule` 定时提醒工具；若需要可在配置中开启 `behavior.enable_schedule_tool` 后重新部署。"

    bot_name = str(per["bot_name"]).strip()
    bot_nickname = str(per["bot_nickname"]).strip()
    owner_title = str(per["owner_title"]).strip()
    aliases = dedup_preserve_order([str(x) for x in per.get("aliases", [])])
    all_names_display = dedup_preserve_order([bot_name, bot_nickname] + aliases)
    bot_aliases_display = " / ".join(all_names_display)

    prefilter_kw_list = dedup_preserve_order([bot_name, bot_nickname] + aliases + [owner_title])
    prefilter_keywords = ",".join(prefilter_kw_list)

    other_bots = dedup_preserve_order([str(x) for x in per.get("other_bot_names", [])])
    if other_bots:
        bots_joined = "、".join(f"「{b}」" for b in other_bots)
        other_bots_note = f"群里可能还有其他机器人（如 {bots_joined}），不要和它们无限互怼或互相接话，避免陷入死循环刷屏。"
    else:
        other_bots_note = "如果群里有其他机器人，不要和它们无限互怼或来回接话，避免刷屏消耗额度。"

    b01 = lambda v: "1" if bool(v) else "0"
    byaml = lambda v: "true" if bool(v) else "false"

    ctx: Dict[str, str] = {
        # 服务器/路径 (27)
        "INSTALL_DIR": install_dir,
        "ROOM_SUBDIR": room_subdir,
        "ROOM_DIR": room_dir,
        "DSH_HOME": dsh_home,
        "OPS_LOGS_DIR": ops_logs_dir,
        "NAPCAT_CONFIG_DIR": napcat_config_dir,
        "VENV_DIR": venv_dir,
        "DSH_USER": str(srv["dsh_user"]).strip(),
        "DSH_GROUP": str(srv["dsh_group"]).strip(),
        "DSH_USER_HOME": dsh_user_home,
        "DSH_PROFILE": str(srv["dsh_profile"]).strip(),
        "DSH_SERVICE_NAME": str(srv["dsh_service_name"]).strip(),
        "DSH_BIN": dsh_bin,
        "DSH_WEB_PORT": str(srv["dsh_web_port"]),
        "ENV_FILE": str(srv["env_file"]).strip(),
        "STATE_DIR": state_dir,
        "BACKUP_DIR": backup_dir,
        "BACKUP_LOG": str(srv["backup_log"]).strip(),
        "BACKUP_KEEP": str(srv["backup_keep"]),
        "BIN_DIR": bin_dir,
        "PATCH_DIR": patch_dir,
        "PROTECT_HOME": protect_home,
        "EXTRA_PATH": extra_path,
        "NAPCAT_CONTAINER_NAME": str(srv["napcat_container_name"]).strip(),
        "NAPCAT_HTTP_PORT": str(srv["napcat_http_port"]),
        "NAPCAT_WS_PORT": str(srv["napcat_ws_port"]),
        "NAPCAT_WEBUI_PORT": str(srv["napcat_webui_port"]),
        # QQ/OneBot (8)
        "BOT_QQ": str(qq.get("bot_qq", "") or "").strip(),
        "OWNER_QQ": owner_qq,
        "OWNER_NICKNAME": str(qq["owner_nickname"]).strip(),
        "ONEBOT_ACCESS_TOKEN": str(qq["onebot_access_token"]).strip(),
        "ALLOW_PRIVATE_YAML": yaml_inline_str_list(allow_private),
        "ALLOW_GROUPS_YAML": yaml_inline_str_list(allow_groups),
        "GROUP_REQUIRE_AT": byaml(qq["group_require_at"]),
        "GUEST_DSH_TOOLS": byaml(qq["guest_dsh_tools"]),
        # LLM/视觉 (13)
        "LLM_PROVIDER_ID": str(llm["provider_id"]).strip(),
        "LLM_BASE_URL": str(llm["base_url"]).strip().rstrip("/"),
        "LLM_API_KEY": str(llm["api_key"]).strip(),
        "LLM_MODEL": str(llm["default_model"]).strip(),
        "LLM_TEMPERATURE": str(llm["temperature"]),
        "EXTRA_MODELS_YAML": build_extra_models_yaml(llm.get("extra_models", []), str(llm["default_model"]).strip()),
        "VISION_NATIVE": b01(llm["vision_native"]),
        "VISION_MAX_TOKENS": str(llm["vision_max_tokens"]),
        "VISION_API_KEY": str(llm.get("vision_api_key", "") or "").strip(),
        "VISION_BASE_URL": str(llm.get("vision_base_url", "") or "").strip(),
        "VISION_MODEL": str(llm.get("vision_model", "") or "").strip(),
        "VISION_DOWNLOAD": b01(llm["vision_download"]),
        "VISION_TIMEOUT_MS": str(llm["vision_timeout_ms"]),
        # 网络/语音 (8)
        "PROXY_ENABLED": b01(proxy_enabled),
        "PROXY_SERVICE_NAME": str(net.get("proxy_service_name", "") or "").strip(),
        "PROXY_ENV_LINES": proxy_env_lines,
        "MIMO_API_KEY": str(voice.get("mimo_api_key", "") or "").strip(),
        "MIMO_TTS_URL": str(voice.get("mimo_tts_url", "") or "").strip(),
        "MIMO_TTS_MODEL": str(voice.get("mimo_tts_model", "") or "").strip(),
        "MIMO_VOICE_REF": str(voice.get("mimo_voice_ref", "") or "").strip(),
        "EDGE_TTS_VOICE": str(voice["edge_tts_voice"]).strip(),
        # 行为/心跳/体检 (32)
        "MERGE_MS": str(beh["merge_ms"]),
        "MERGE_PRIVATE_MS": str(beh["merge_private_ms"]),
        "MERGE_GROUP_MS": str(beh["merge_group_ms"]),
        "MERGE_GROUP_DIRECT_MS": str(beh["merge_group_direct_ms"]),
        "MERGE_GROUP_MAX_MS": str(beh["merge_group_max_ms"]),
        "PREFILTER": str(beh["prefilter"]).strip(),
        "PREFILTER_KEYWORDS": prefilter_keywords,
        "SESSION_MAX_EVENTS": str(beh["session_max_events"]),
        "SESSION_MAX_BYTES": str(beh["session_max_bytes"]),
        "ROLLOVER_MAX_BYTES": str(beh["rollover_max_bytes"]),
        "ROLLOVER_MAX_TURNS": str(beh["rollover_max_turns"]),
        "STATE_INJECT": b01(beh["state_inject"]),
        "STATE_MOOD_MAX_BYTES": str(beh["state_mood_max_bytes"]),
        "STATE_GROUPS_TTL_MS": str(beh["state_groups_ttl_ms"]),
        "DROP_TOOLS": str(beh["drop_tools"]).strip(),
        "STRIP_FREE_SEARCH_PROMPT": b01(beh["strip_free_search_prompt"]),
        "POKE_GROUP": b01(beh["poke_group"]),
        "POKE_COOLDOWN_MS": str(beh["poke_cooldown_ms"]),
        "POKE_MAX_PER_WINDOW": str(beh["poke_max_per_window"]),
        "STEAL_PRIVATE": b01(beh["steal_private"]),
        "STEAL_MAX": str(beh["steal_max"]),
        "ENABLE_SCHEDULE_TOOL_YAML": enable_schedule_yaml,
        "PROACTIVE_ENABLED": b01(pro["enabled"]),
        "PROACTIVE_START_HOUR": str(pro["start_hour"]),
        "PROACTIVE_END_HOUR": str(pro["end_hour"]),
        "PROACTIVE_MAX_PER_DAY": str(pro["max_per_day"]),
        "PROACTIVE_MIN_IDLE_HOURS": str(pro["min_idle_hours"]),
        "PROACTIVE_MIN_GAP_HOURS": str(pro["min_gap_hours"]),
        "PROACTIVE_TTL_MS": str(pro["ttl_ms"]),
        "HC_ALERT_MODEL_DIRECT": b01(ops["alert_model_direct"]),
        "HC_PROBE_TIMEOUT": str(ops["probe_timeout"]),
        "HC_PROBE_RETRIES": str(ops["probe_retries"]),
        "ALERT_WEBHOOK_URL": str(ops.get("alert_webhook_url", "") or "").strip(),
        # 人格 (7)
        "BOT_NAME": bot_name,
        "BOT_NICKNAME": bot_nickname,
        "BOT_ALIASES_DISPLAY": bot_aliases_display,
        "OWNER_TITLE": owner_title,
        "FAVORITE_NUMBER": str(per["favorite_number"]).strip(),
        "OTHER_BOTS_NOTE": other_bots_note,
        "SCHEDULE_TOOL_NOTE": schedule_tool_note,
    }
    return ctx


RAW_YAML_KEYS = {
    "ALLOW_PRIVATE_YAML",
    "ALLOW_GROUPS_YAML",
    "EXTRA_MODELS_YAML",
    "ENABLE_SCHEDULE_TOOL_YAML",
    "GROUP_REQUIRE_AT",
    "GUEST_DSH_TOOLS",
}
RAW_ENV_KEYS = {"PROXY_ENV_LINES"}


def format_inline_value(key: str, val: str, kind: str) -> str:
    if kind == "env":
        return val if key in RAW_ENV_KEYS else escape_env_double_quoted(val)
    if kind == "yaml":
        return val if key in RAW_YAML_KEYS else escape_yaml_double_quoted(val)
    if kind == "json":
        return escape_json_string(val)
    return val


def render_template_text(text: str, ctx: Dict[str, str], source_label: str, kind: str = "text") -> str:
    """支持整行缩进对齐替换与行内替换，按目标文件类型转义双引号值，并保留 DSH 原生小写 {{model}} 占位符。"""
    out_lines: List[str] = []
    standalone_re = re.compile(r"^([ \t]*)\{\{([A-Z][A-Z0-9_]*)\}\}[ \t]*$")
    inline_re = re.compile(r"\{\{([A-Z][A-Z0-9_]*)\}\}")

    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        m = standalone_re.match(line)
        if m:
            indent, key = m.group(1), m.group(2)
            if key not in ctx:
                raise KeyError(f"模板 {source_label} 引用了未定义占位符 {{{{{key}}}}}")
            val = ctx[key]
            if val == "":
                continue
            for sub in val.split("\n"):
                out_lines.append((indent + sub) if sub else "")
            continue

        def _replace(match: re.Match) -> str:
            key = match.group(1)
            if key not in ctx:
                raise KeyError(f"模板 {source_label} 引用了未定义占位符 {{{{{key}}}}}")
            return format_inline_value(key, ctx[key], kind)

        out_lines.append(inline_re.sub(_replace, line))

    rendered = "\n".join(out_lines)
    leftover = UNRESOLVED_TOKEN_RE.findall(rendered)
    if leftover:
        raise ValueError(f"模板 {source_label} 渲染后仍残留未解析占位符：{sorted(set(leftover))}")
    return rendered


def ensure_custom_persona_protocol(content: str, ctx: Dict[str, str]) -> Tuple[str, bool]:
    required_markers = ("[SILENT]", "{react:", "{memes:", "{poke}", "memory/topics")
    if all(m in content for m in required_markers):
        return content, False
    appendix = render_template_text(CUSTOM_PERSONA_PROTOCOL_APPENDIX, ctx, "<builtin-protocol-appendix>", kind="persona")
    return content.rstrip("\n") + "\n" + appendix.lstrip("\n"), True


def resolve_persona_source(cfg: Dict[str, Any], repo_root: Path) -> Tuple[Path, bool]:
    per = cfg["persona"]
    custom_file = str(per.get("custom_file", "") or "").strip()
    preset = str(per.get("preset", "companion") or "companion").strip()
    if custom_file:
        p = Path(custom_file)
        if not p.is_absolute():
            p = repo_root / p
        return p, True
    if preset == "assistant":
        p = repo_root / "workspace" / "presets" / "assistant.md.template"
        if p.is_file():
            return p, False
    return repo_root / "workspace" / "AGENTS.md.template", False


def collect_templates(cfg: Dict[str, Any], repo_root: Path) -> List[Tuple[Path, Path, str]]:
    """返回 (源模板路径, 相对 output_dir 的输出路径, 类别)。"""
    items: List[Tuple[Path, Path, str]] = [
        (repo_root / "config" / "dsh.env.template", Path("config/dsh.env"), "env"),
        (repo_root / "config" / "cordis.patch.yml.template", Path("config/cordis.patch.yml"), "yaml"),
        (repo_root / "config" / "onebot11.json.template", Path("config/onebot11.json"), "json"),
        (repo_root / "config" / "dsh-memory-settings.json.template", Path("config/dsh-memory-settings.json"), "json"),
    ]
    persona_src, is_custom = resolve_persona_source(cfg, repo_root)
    items.append((persona_src, Path("workspace/AGENTS.md"), "persona_custom" if is_custom else "persona"))

    systemd_dir = repo_root / "ops" / "systemd"
    dsh_svc_name = str(cfg["server"]["dsh_service_name"]).strip()
    if systemd_dir.is_dir():
        for tmpl in sorted(systemd_dir.glob("*.template")):
            out_name = tmpl.name[: -len(".template")]
            if out_name == "dsh.service" and dsh_svc_name and dsh_svc_name != "dsh":
                out_name = f"{dsh_svc_name}.service"
            items.append((tmpl, Path("systemd") / out_name, "systemd"))
    return items


def main(argv: List[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="QQ-DSH-bot 单一事实来源配置渲染器")
    ap.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="配置文件路径（默认 config/deploy.config.json）")
    ap.add_argument("--output-dir", default=str(DEFAULT_OUTPUT_DIR), help="渲染产物输出目录（默认 .rendered）")
    ap.add_argument("--init-secrets", action="store_true", help="自动补齐缺失的随机 onebot_access_token 并写回配置文件")
    ap.add_argument("--validate-only", action="store_true", help="仅校验配置与模板占位符，不写出产物文件")
    ap.add_argument("--allow-placeholders", action="store_true", help="允许占位符值通过校验（仅用于离线模板测试）")
    ap.add_argument("--quiet", action="store_true", help="减少普通日志输出")
    args = ap.parse_args(argv)

    config_path = Path(args.config)
    if not config_path.is_absolute():
        config_path = (Path.cwd() / config_path).resolve()
    output_dir = Path(args.output_dir)
    if not output_dir.is_absolute():
        output_dir = (Path.cwd() / output_dir).resolve()

    try:
        raw_cfg = load_json_file(config_path)
    except Exception as exc:
        print(f"[FAIL] 读取配置失败：{exc}", file=sys.stderr)
        print("       提示：请先复制 config/deploy.config.example.json 为 config/deploy.config.json 并填写真实参数。", file=sys.stderr)
        return 1

    if args.init_secrets:
        try:
            raw_cfg, changed = init_secrets_in_file(config_path, raw_cfg)
            if changed and not args.quiet:
                print(f"[ok]   已生成 48 位随机 onebot_access_token 并写回 {config_path}")
        except Exception as exc:
            print(f"[FAIL] --init-secrets 回写配置失败：{exc}", file=sys.stderr)
            return 1

    cfg = deep_merge(DEFAULTS, raw_cfg)
    errors = validate_config(cfg, REPO_ROOT, allow_placeholders=args.allow_placeholders)
    if errors:
        print("[FAIL] 配置校验未通过：", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    ctx = build_context(cfg)
    templates = collect_templates(cfg, REPO_ROOT)

    missing_tmpls = [str(src) for src, _, _ in templates if not src.is_file()]
    if missing_tmpls:
        print("[FAIL] 缺少以下模板文件：", file=sys.stderr)
        for m in missing_tmpls:
            print(f"  - {m}", file=sys.stderr)
        return 1

    rendered_files: List[Tuple[Path, str, str]] = []
    for src, rel_out, kind in templates:
        raw_text = src.read_text(encoding="utf-8")
        try:
            text = render_template_text(
                raw_text,
                ctx,
                str(src.relative_to(REPO_ROOT)) if src.is_relative_to(REPO_ROOT) else str(src),
                kind=kind,
            )
        except Exception as exc:
            print(f"[FAIL] 渲染失败 ({src})：{exc}", file=sys.stderr)
            return 1

        if kind == "persona_custom":
            text, appended = ensure_custom_persona_protocol(text, ctx)
            if appended and not args.quiet:
                print(f"[info] 自定义人格 {src.name} 缺少部分运行时协议标签，已自动追加协议附录")

        if kind == "json":
            try:
                json.loads(text)
            except json.JSONDecodeError as exc:
                print(f"[FAIL] 渲染后的 JSON 无效 ({rel_out})：{exc}", file=sys.stderr)
                return 1

        if not text.endswith("\n"):
            text += "\n"
        rendered_files.append((rel_out, text, kind))

    if args.validate_only:
        if not args.quiet:
            print(f"[ok]   配置与 {len(rendered_files)} 个模板校验全部通过（validate-only，未写入磁盘）")
        return 0

    manifest_files: Dict[str, Dict[str, Any]] = {}
    for rel_out, text, kind in rendered_files:
        dst = output_dir / rel_out
        atomic_write_text(dst, text)
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        manifest_files[rel_out.as_posix()] = {
            "kind": kind,
            "sha256": digest,
            "bytes": len(text.encode("utf-8")),
        }

    manifest = {
        "rendered_at": datetime.now(timezone.utc).isoformat(),
        "install_dir": ctx["INSTALL_DIR"],
        "dsh_service_name": ctx["DSH_SERVICE_NAME"],
        "dsh_user": ctx["DSH_USER"],
        "dsh_group": ctx["DSH_GROUP"],
        "env_file": ctx["ENV_FILE"],
        "bot_qq": ctx["BOT_QQ"],
        "files": manifest_files,
    }
    atomic_write_text(output_dir / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")

    if not args.quiet:
        print(f"[ok]   成功渲染 {len(rendered_files)} 个文件至 {output_dir}")
        for rel_posix in sorted(manifest_files):
            print(f"       - {rel_posix}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
