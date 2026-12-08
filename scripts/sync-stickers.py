#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QQ-DSH-bot 本地表情库同步与隐私截图清洗工具。

特点：
  - 按情绪分类同步开源动态表情包（默认 MIT 授权：DejavuMoe/deepseek_wale_girl）
  - 默认直连，无硬编码代理；支持 --proxy 与自定义 --archive-url（国内镜像或私有表情包）
  - 幂等跳过已存在文件，支持 --dry-run 与 --no-download
  - 自动修正 偷来的/ 中被误存成 .jpg 的真 GIF，并将超宽桌面/手机截图移出至隔离区
  - 生成 stickers/ATTRIBUTION.md 保留 MIT / CC BY-NC-SA 4.0 署名
"""

import argparse
import io
import os
import shutil
import struct
import sys
import tarfile
import urllib.error
import urllib.request

DEFAULT_ENV_FILE = os.environ.get("DSH_ENV_FILE", "/etc/qq-dsh-bot.env")

DEFAULT_ARCHIVE_URLS = [
    "https://codeload.github.com/DejavuMoe/deepseek_wale_girl/tar.gz/refs/heads/master",
    "https://github.com/DejavuMoe/deepseek_wale_girl/archive/refs/heads/master.tar.gz",
]

# 对照 DejavuMoe/deepseek_wale_girl/README.zh-CN.md 的中文含义归类（22 类情绪）
CURATED_MAP = {
    "高兴": ["001_hehe.gif", "002_haha.gif", "012_smug.gif", "038_nice.gif", "095_wuhu.gif"],
    "生气": ["006_angry.gif", "007_rage.gif", "064_blame.gif"],
    "疑问": ["009_shock.gif", "040_zundun.gif", "084_what.gif"],
    "震惊": ["010_scared.gif", "046_cracked.gif", "045_bbq.gif"],
    "害羞": ["003_shy.gif", "082_sweet.gif", "017_yes.gif"],
    "无语": ["008_speechless.gif", "039_yeah-yeah.gif", "099_ok-fine.gif"],
    "无奈": ["031_gg.gif", "032_rot.gif", "034_lie-flat.gif", "037_broken.gif"],
    "嘲讽": ["042_thanks-q.gif", "069_free.gif", "103_cheap.gif"],
    "花痴": ["021_kiss.gif", "043_yyds.gif", "044_juejuezi.gif", "078_ship-it.gif"],
    "比心": ["014_heart-hands.gif", "015_like.gif", "020_hug.gif", "096_peace.gif"],
    "好饿": ["022_eat.gif", "023_milk-tea.gif", "058_eat-fish.gif", "087_sandwich.gif", "101_rice.gif"],
    "睡觉": ["011_sleepy.gif", "027_good-night.gif", "104_deepsleep.gif"],
    "偷看": ["057_lurk.gif", "076_watching.gif", "088_float.gif"],
    "打招呼": ["018_wave.gif", "028_good-morning.gif", "100_hello.gif"],
    "打赏": ["051_token.gif", "068_pay.gif", "077_coin.gif", "102_token.gif"],
    "求饶": ["004_cry.gif", "005_bawl.gif", "019_kneel.gif", "026_sorry.gif"],
    "拒绝": ["016_nope.gif", "079_locked.gif", "063_rollback.gif"],
    "猫爪": ["013_act-cute.gif", "055_whale-spout.gif", "059_wag.gif", "097_upup.gif"],
    "晕": ["048_cpu.gif", "049_hallucinate.gif", "098_spin.gif"],
    "加班": ["029_overtime.gif", "033_juan.gif", "066_coffee.gif", "070_bug.gif"],
    "加载": ["050_context.gif", "052_queue.gif", "053_thinking.gif", "054_deepseek.gif"],
    "抽象": ["030_fish.gif", "035_xiang.gif", "060_seabed.gif", "061_req-change.gif", "071_triple.gif", "091_whale-fall.gif"],
}

ATTRIBUTION = """# 表情包素材授权说明

- **动态表情包（`dwg_*.gif`）**：来源 [DejavuMoe/deepseek_wale_girl](https://github.com/DejavuMoe/deepseek_wale_girl)，采用 **MIT License**（Copyright (c) 2026 Dejavu Moe）。
- **社区角色形象**：社区创作「鲸鱼娘」遵循 **CC BY-NC-SA 4.0**（署名、非商业、相同方式共享）。
- **自定义表情**：你也可以将任意 PNG/JPG/GIF/WebP 放入各情绪子目录中供机器人按 `{memes:情绪}` 发送。
"""


def load_env_defaults(env_file: str) -> dict:
    data = {}
    if not env_file or not os.path.isfile(env_file):
        return data
    try:
        with open(env_file, "r", encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, v = s.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k:
                    data[k] = v
    except OSError as exc:
        print(f"  [warn] 跳过读取环境文件 {env_file}：{exc}", file=sys.stderr)
    return data


def resolve_setting(key: str, file_env: dict, default: str = "") -> str:
    if key in os.environ and os.environ[key] != "":
        return os.environ[key]
    if key in file_env and file_env[key] != "":
        return file_env[key]
    return default


def build_opener(proxy: str):
    if proxy:
        return urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def read_jpeg_dims(buf: bytes):
    i = 2
    n = len(buf)
    while i + 3 < n:
        if buf[i] != 0xFF:
            break
        while i < n and buf[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = buf[i]
        i += 1
        if marker in (0xD9, 0xDA):
            break
        if marker == 0x01 or (0xD0 <= marker <= 0xD8):
            continue
        if i + 2 > n:
            break
        length = struct.unpack(">H", buf[i : i + 2])[0]
        if length < 2 or i + length > n:
            break
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            if i + 7 <= n:
                h, w = struct.unpack(">HH", buf[i + 3 : i + 7])
                return w, h
            break
        i += length
    return None


def read_image_dims(head: bytes):
    if head[:8] == b"\x89PNG\r\n\x1a\n" and len(head) >= 24:
        return struct.unpack(">II", head[16:24])
    if head[:4] == b"RIFF" and len(head) >= 30 and head[8:12] == b"WEBP":
        chunk = head[12:16]
        if chunk == b"VP8X":
            w = 1 + (head[24] | (head[25] << 8) | (head[26] << 16))
            h = 1 + (head[27] | (head[28] << 8) | (head[29] << 16))
            return w, h
        if chunk == b"VP8 " and head[23:26] == b"\x9d\x01\x2a":
            w, h = struct.unpack("<HH", head[26:30])
            return w & 0x3FFF, h & 0x3FFF
        if chunk == b"VP8L" and head[20] == 0x2F:
            bits = struct.unpack("<I", head[21:25])[0]
            return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    if head[:3] == b"\xff\xd8\xff":
        return read_jpeg_dims(head)
    return None


def cleanup_stolen(root: str, dry_run: bool):
    stolen_dir = os.path.join(root, "偷来的")
    quarantine_dir = os.path.join(os.path.dirname(root.rstrip("/\\")), "stickers-quarantine")
    if not os.path.isdir(stolen_dir):
        return 0, 0
    fixed_ext = 0
    quarantined = 0
    for name in sorted(os.listdir(stolen_dir)):
        fp = os.path.join(stolen_dir, name)
        if not os.path.isfile(fp):
            continue
        with open(fp, "rb") as f:
            head = f.read(65536)
        if head[:4] == b"GIF8" and not name.lower().endswith(".gif"):
            new_fp = os.path.splitext(fp)[0] + ".gif"
            print(f"  [fix-ext] {name} -> {os.path.basename(new_fp)}")
            if not dry_run:
                os.rename(fp, new_fp)
            fixed_ext += 1
            continue
        dims = read_image_dims(head)
        if dims:
            w, h = dims
            ratio = w / h if h else 1.0
            if max(w, h) > 1200 or ratio > 2.0 or ratio < 0.5:
                print(f"  [quarantine] {name} ({w}x{h} 疑似截图，移至 stickers-quarantine/)")
                if not dry_run:
                    os.makedirs(quarantine_dir, exist_ok=True)
                    shutil.move(fp, os.path.join(quarantine_dir, name))
                quarantined += 1
    return fixed_ext, quarantined


def fetch_archive_gifs(opener, urls, needed_files, timeout: int = 90):
    """一次请求拉取归档 tar.gz（不消耗 GitHub REST API 限额）。"""
    last_err = None
    for url in urls:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "qq-dsh-bot-sticker-sync/2.0"})
            print(f"  正在拉取归档包：{url}")
            with opener.open(req, timeout=timeout) as r:
                raw = r.read()
            gifs = {}
            with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tf:
                for member in tf.getmembers():
                    if not member.isfile():
                        continue
                    parts = member.name.split("/")
                    if len(parts) >= 2 and parts[-1] in needed_files:
                        f = tf.extractfile(member)
                        if f is not None:
                            with f:
                                data = f.read()
                            if len(data) >= 512 and data[:4] == b"GIF8":
                                gifs[parts[-1]] = data
            return gifs
        except urllib.error.HTTPError as e:
            e.close()
            last_err = e
            print(f"  [warn] 拉取 {url} 失败：{e}", file=sys.stderr)
        except Exception as e:
            last_err = e
            print(f"  [warn] 拉取 {url} 失败：{e}", file=sys.stderr)
    raise RuntimeError(f"所有归档地址拉取失败：{last_err}")


def main():
    ap = argparse.ArgumentParser(description="QQ-DSH-bot 表情库同步与截图清洗工具")
    ap.add_argument("--env-file", default=DEFAULT_ENV_FILE, help="可选环境文件路径（默认 /etc/qq-dsh-bot.env）")
    ap.add_argument("--root", default="", help="表情库根目录（默认读取 QQBOT_STICKERS 或 /opt/qq-dsh-bot/napcat/config/stickers）")
    ap.add_argument("--proxy", default=None, help="HTTP(S) 代理地址（默认直连，不自动使用本地 7890）")
    ap.add_argument("--archive-url", action="append", default=[], help="自定义归档 tar.gz URL（可重复传入作为镜像）")
    ap.add_argument("--timeout", type=int, default=90, help="下载超时秒数（默认 90）")
    ap.add_argument("--dry-run", action="store_true", help="演练模式，不写文件")
    ap.add_argument("--no-download", action="store_true", help="仅整理偷来的目录，不联网下载")
    args = ap.parse_args()

    file_env = load_env_defaults(args.env_file)
    base_dir = resolve_setting("QQBOT_BASE_DIR", file_env, "/opt/qq-dsh-bot")
    root = args.root or resolve_setting("QQBOT_STICKERS", file_env, os.path.join(base_dir, "napcat", "config", "stickers"))

    if args.proxy is not None:
        proxy = args.proxy.strip()
    else:
        proxy_enabled = resolve_setting("PROXY_ENABLED", file_env, "0")
        if proxy_enabled == "1":
            proxy = resolve_setting("HTTPS_PROXY", file_env, resolve_setting("HTTP_PROXY", file_env, ""))
        else:
            proxy = ""

    urls = args.archive_url if args.archive_url else list(DEFAULT_ARCHIVE_URLS)

    print(f"== 整理 偷来的/ 目录 ({root})")
    fixed_ext, quarantined = cleanup_stolen(root, args.dry_run)
    print(f"   修正后缀 {fixed_ext} 个，隔离疑似截图 {quarantined} 个")

    if args.no_download:
        return 0

    needed = set()
    skipped = 0
    for emotion, files in CURATED_MAP.items():
        emo_dir = os.path.join(root, emotion)
        for fname in files:
            target = os.path.join(emo_dir, "dwg_" + fname)
            if os.path.exists(target) and os.path.getsize(target) > 512:
                skipped += 1
            else:
                needed.add(fname)

    mode_desc = f"代理 {proxy}" if proxy else "直连"
    print(f"\n== 同步开源动态表情库（22 类情绪，待补 {len(needed)} 张，已存在 {skipped} 张，网络：{mode_desc}）")
    downloaded = 0
    failed = 0

    if needed:
        if args.dry_run:
            for emotion, files in CURATED_MAP.items():
                for fname in files:
                    if fname in needed:
                        print(f"  [dry] 将写入 {emotion}/dwg_{fname}")
                        downloaded += 1
        else:
            opener = build_opener(proxy)
            gifs = fetch_archive_gifs(opener, urls, needed, timeout=args.timeout)
            for emotion, files in CURATED_MAP.items():
                emo_dir = os.path.join(root, emotion)
                os.makedirs(emo_dir, exist_ok=True)
                for fname in files:
                    target = os.path.join(emo_dir, "dwg_" + fname)
                    if os.path.exists(target) and os.path.getsize(target) > 512:
                        continue
                    data = gifs.get(fname)
                    if not data:
                        failed += 1
                        print(f"  [FAIL] 归档中缺失 {emotion}/dwg_{fname}", file=sys.stderr)
                        continue
                    with open(target, "wb") as f:
                        f.write(data)
                    downloaded += 1
                    print(f"  [ok] {emotion}/dwg_{fname} ({len(data) // 1024}KB)")

    if not args.dry_run:
        os.makedirs(root, exist_ok=True)
        with open(os.path.join(root, "ATTRIBUTION.md"), "w", encoding="utf-8", newline="\n") as f:
            f.write(ATTRIBUTION)

    print(f"\n完成：新写入 {downloaded}，已存在 {skipped}，失败 {failed}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
