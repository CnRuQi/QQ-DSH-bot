#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MiMo 语音合成 CLI（音色复刻版）

用法：
  mimo-tts.py <文本> <输出文件.wav>

环境变量（进程环境变量优先于 DSH_ENV_FILE）：
  DSH_ENV_FILE     环境文件路径（默认 /etc/qq-dsh-bot.env）
  MIMO_API_KEY     MiMo API Key（必填）
  MIMO_TTS_URL     接口地址（默认 https://api.xiaomimimo.com/v1/chat/completions）
  MIMO_TTS_MODEL   模型名（默认 mimo-v2.5-tts-voiceclone）
  MIMO_VOICE_REF   参考音色 WAV 路径（默认 /usr/local/share/mimo-voice/ref.wav）
  MIMO_STYLE_HINT  语气提示词（可选）
  MIMO_MAX_CHARS   单次最大字符数（默认 200）
  MIMO_TIMEOUT     请求超时秒数（默认 40）
  NODE_USE_ENV_PROXY  0 强制直连；1 走 HTTP_PROXY/HTTPS_PROXY
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_ENV_FILE = "/etc/qq-dsh-bot.env"
DEFAULT_TTS_URL = "https://api.xiaomimimo.com/v1/chat/completions"
DEFAULT_TTS_MODEL = "mimo-v2.5-tts-voiceclone"
DEFAULT_VOICE_REF = "/usr/local/share/mimo-voice/ref.wav"
DEFAULT_STYLE_HINT = "用自然轻快的口语语气说，不要播音腔"


def load_env(env_file=None):
    cfg = {}
    path = (env_file or os.environ.get("DSH_ENV_FILE") or DEFAULT_ENV_FILE).strip()
    if path and os.path.isfile(path) and os.access(path, os.R_OK):
        try:
            with open(path, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip()
                    if k.startswith("export "):
                        k = k[7:].strip()
                    v = v.strip()
                    if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
                        v = v[1:-1]
                    if k:
                        cfg[k] = v
        except OSError as exc:
            print(f"[mimo-tts][warn] failed to read env file {path}: {exc}", file=sys.stderr)
    for k, v in os.environ.items():
        cfg[k] = v
    return cfg


def parse_positive_int(raw, default):
    try:
        val = int(str(raw).strip())
        return val if val > 0 else default
    except (TypeError, ValueError):
        return default


def build_opener(cfg):
    # 与 dsh 代理降级策略对齐：NODE_USE_ENV_PROXY=0 时强制直连，不误走失效代理
    mode = str(cfg.get("NODE_USE_ENV_PROXY", "")).strip()
    if mode == "0":
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    if mode == "1":
        proxies = {}
        if cfg.get("HTTP_PROXY", "").strip():
            proxies["http"] = cfg["HTTP_PROXY"].strip()
        if cfg.get("HTTPS_PROXY", "").strip():
            proxies["https"] = cfg["HTTPS_PROXY"].strip()
        if proxies:
            return urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


def main():
    if len(sys.argv) >= 2 and sys.argv[1] in ("-h", "--help"):
        print("usage: mimo-tts.py <text> <out.wav>")
        return 0
    if len(sys.argv) < 3:
        print("usage: mimo-tts.py <text> <out.wav>", file=sys.stderr)
        return 2

    cfg = load_env()
    key = cfg.get("MIMO_API_KEY", "").strip()
    url = cfg.get("MIMO_TTS_URL", "").strip() or DEFAULT_TTS_URL
    model = cfg.get("MIMO_TTS_MODEL", "").strip() or DEFAULT_TTS_MODEL
    ref = cfg.get("MIMO_VOICE_REF", "").strip() or DEFAULT_VOICE_REF
    style_hint = cfg.get("MIMO_STYLE_HINT", "").strip() or DEFAULT_STYLE_HINT
    max_chars = parse_positive_int(cfg.get("MIMO_MAX_CHARS"), 200)
    timeout = parse_positive_int(cfg.get("MIMO_TIMEOUT"), 40)

    text = sys.argv[1].strip()
    out = sys.argv[2]
    if not text or not key:
        print("missing text or MIMO_API_KEY", file=sys.stderr)
        return 3
    if not os.path.exists(ref):
        print("ref sample missing: " + ref, file=sys.stderr)
        return 4

    with open(ref, "rb") as f:
        ref_b64 = base64.b64encode(f.read()).decode()

    payload = {
        "model": model,
        "messages": [
            {"role": "user", "content": style_hint},
            {"role": "assistant", "content": text[:max_chars]},
        ],
        "audio": {"format": "wav", "voice": "data:audio/wav;base64," + ref_b64},
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    opener = build_opener(cfg)
    try:
        with opener.open(req, timeout=timeout) as r:
            d = json.loads(r.read())
    except urllib.error.HTTPError as e:
        e.close()
        print("request failed: " + str(e)[:200], file=sys.stderr)
        return 5
    except Exception as e:
        print("request failed: " + str(e)[:200], file=sys.stderr)
        return 5

    audio = ((d.get("choices") or [{}])[0].get("message", {}).get("audio") or {}).get("data")
    if not audio:
        print("no audio: " + json.dumps(d, ensure_ascii=False)[:200], file=sys.stderr)
        return 6

    parent = os.path.dirname(os.path.abspath(out))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(out, "wb") as f:
        f.write(base64.b64decode(audio))
    return 0


if __name__ == "__main__":
    sys.exit(main())
