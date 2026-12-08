#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QQ-DSH-bot 视觉多模态接口自检工具（跨平台纯 Python 3 标准库）。

用途：
  在内存中生成一张 64×64 纯红色 PNG 并调用 OpenAI 兼容 /chat/completions 接口，
  验证当前配置的视觉模型能否正确识别图片内容；也可使用 --dump-only 离线导出请求体。

示例：
  python scripts/test_vision.py --config config/deploy.config.json
  python scripts/test_vision.py --env-file /etc/qq-dsh-bot.env
  python scripts/test_vision.py --dump-only ./vision-req.json --model gpt-4o-mini
"""

import argparse
import base64
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.request
import zlib
from pathlib import Path
from typing import Dict


def make_png(w: int, h: int, rgb) -> bytes:
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))

    def chunk(tag: bytes, data: bytes) -> bytes:
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def parse_env_file(path: Path) -> Dict[str, str]:
    out: Dict[str, str] = {}
    if not path.is_file():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def normalize_completions_url(base_url: str) -> str:
    u = base_url.strip().rstrip("/")
    if not u:
        return ""
    if u.endswith("/chat/completions"):
        return u
    return u + "/chat/completions"


def resolve_settings(args) -> Dict[str, str]:
    file_env: Dict[str, str] = {}
    if args.env_file:
        file_env = parse_env_file(Path(args.env_file))
    elif os.environ.get("DSH_ENV_FILE"):
        file_env = parse_env_file(Path(os.environ["DSH_ENV_FILE"]))

    cfg_llm: Dict[str, str] = {}
    cfg_net: Dict[str, str] = {}
    if args.config:
        cfg_path = Path(args.config)
        if not cfg_path.is_file():
            raise FileNotFoundError(f"配置文件不存在：{cfg_path}")
        raw = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
        llm = raw.get("llm") or {}
        net = raw.get("network") or {}
        cfg_llm = {
            "api_key": str(llm.get("vision_api_key") or llm.get("api_key") or "").strip(),
            "base_url": str(llm.get("vision_base_url") or llm.get("base_url") or "").strip(),
            "model": str(llm.get("vision_model") or llm.get("default_model") or "").strip(),
        }
        if net.get("proxy_enabled"):
            cfg_net["proxy"] = str(net.get("https_proxy") or net.get("http_proxy") or "").strip()

    def pick(*keys: str) -> str:
        for k in keys:
            if k in os.environ and os.environ[k].strip():
                return os.environ[k].strip()
            if k in file_env and file_env[k].strip():
                return file_env[k].strip()
        return ""

    api_key = args.api_key or pick("QQBOT_VISION_API_KEY", "LLM_API_KEY", "OPENAI_API_KEY") or cfg_llm.get("api_key", "")
    base_url = args.base_url or pick("QQBOT_VISION_BASE_URL", "LLM_BASE_URL") or cfg_llm.get("base_url", "")
    model = args.model or pick("QQBOT_VISION_MODEL", "DSH_MODEL") or cfg_llm.get("model", "")

    if args.proxy is not None:
        proxy = args.proxy.strip()
    elif pick("PROXY_ENABLED") == "1":
        proxy = pick("HTTPS_PROXY", "HTTP_PROXY")
    else:
        proxy = cfg_net.get("proxy", "")

    return {
        "api_key": api_key,
        "base_url": normalize_completions_url(base_url),
        "model": model,
        "proxy": proxy,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="QQ-DSH-bot 视觉多模态接口自检工具")
    ap.add_argument("--env-file", default="", help="环境文件路径（如 /etc/qq-dsh-bot.env）")
    ap.add_argument("--config", default="", help="统一配置文件路径（如 config/deploy.config.json）")
    ap.add_argument("--base-url", default="", help="覆盖视觉 API Base URL 或完整 /chat/completions 地址")
    ap.add_argument("--api-key", default="", help="覆盖 API Key")
    ap.add_argument("--model", default="", help="覆盖视觉模型 ID")
    ap.add_argument("--proxy", default=None, help="HTTP(S) 代理地址（留空直连）")
    ap.add_argument("--timeout", type=int, default=30, help="请求超时秒数（默认 30）")
    ap.add_argument("--dump-only", nargs="?", const="-", default="", help="仅生成请求体 JSON（不传路径或传 '-' 输出至 stdout，传路径写入文件），不发起网络请求")
    args = ap.parse_args(argv)

    try:
        settings = resolve_settings(args)
    except Exception as exc:
        print(f"[FAIL] 读取配置失败：{exc}", file=sys.stderr)
        return 2

    model = settings["model"]
    if not model:
        if args.dump_only:
            model = "YOUR_VISION_MODEL"
        else:
            print("[FAIL] 未配置视觉模型（请设置 QQBOT_VISION_MODEL / DSH_MODEL 或通过 --model / --config / --env-file 指定）", file=sys.stderr)
            return 2

    b64 = base64.b64encode(make_png(64, 64, (220, 40, 40))).decode("ascii")
    payload = {
        "model": model,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "这张图是什么颜色？只回答颜色两个字"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
                ],
            }
        ],
        "max_tokens": 40,
    }

    if args.dump_only:
        dump_text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        if args.dump_only == "-":
            sys.stdout.write(dump_text)
        else:
            out_path = Path(args.dump_only)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(dump_text, encoding="utf-8", newline="\n")
            print(f"[ok] 离线请求体已写入 {out_path}（model={model}, base64={len(b64)} chars）")
        return 0

    url = settings["base_url"]
    api_key = settings["api_key"]
    if not url or not api_key:
        print("[FAIL] 缺少视觉接口地址或密钥（需配置 LLM_BASE_URL / LLM_API_KEY 或 QQBOT_VISION_*）", file=sys.stderr)
        return 2

    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({"http": settings["proxy"], "https": settings["proxy"]}))
        if settings["proxy"]
        else urllib.request.build_opener(urllib.request.ProxyHandler({}))
    )

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "qq-dsh-bot-vision-check/1.0",
        },
        method="POST",
    )

    t0 = time.monotonic()
    try:
        with opener.open(req, timeout=args.timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        err_body = ""
        try:
            err_body = exc.read().decode("utf-8", errors="replace")[:300]
        except OSError as read_exc:
            err_body = f"<读取错误响应体失败: {read_exc}>"
        exc.close()
        print(f"[FAIL] HTTP {exc.code}（url={url}, model={model}）：{err_body}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"[FAIL] 请求异常（url={url}, model={model}）：{exc}", file=sys.stderr)
        return 1

    elapsed_ms = int((time.monotonic() - t0) * 1000)
    try:
        data = json.loads(body)
        content = (((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
    except Exception as exc:
        print(f"[FAIL] 解析响应 JSON 失败：{exc} | raw={body[:200]}", file=sys.stderr)
        return 1

    low = content.lower()
    matched = ("红" in content) or ("red" in low)
    status = "PASS" if matched else "WARN"
    print(f"[{status}] model={model} elapsed={elapsed_ms}ms reply={content!r}")
    return 0 if matched else 1


if __name__ == "__main__":
    sys.exit(main())
