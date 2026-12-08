#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QQ-DSH-bot 跨平台统一部署与运维编排引擎（Windows / macOS / Linux 通用，纯 Python 3 标准库）。

子命令：
  preflight     本地配置校验 + 22 步补丁单测 + Python 语法检查 + SSH/sudo 连通性预检
  bootstrap     首次 0-to-1 服务器初始化（上传并幂等执行 scripts/bootstrap-server.sh）
  deploy        渲染配置 → 备份 → 上传 → 远端回归与 --reapply → 启用 timers → 重启 dsh（绝不动 NapCat）
  napcat-login  提取 NapCat WebUI Token、输出 SSH 隧道命令，--wait 轮询扫码上线并同步 onebot11_<QQ>.json
  verify        远端执行 scripts/verify-deployment.sh 只读验收并汇总 PASS/WARN/FAIL
"""

import argparse
import io
import json
import os
import posixpath
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
DEFAULT_CONFIG_PATH = REPO_ROOT / "config" / "deploy.config.json"
DEFAULT_RENDERED_DIR = REPO_ROOT / ".rendered"

sys.path.insert(0, str(SCRIPT_DIR))
import importlib.util  # noqa: E402


def load_render_module():
    spec = importlib.util.spec_from_file_location("render_config", SCRIPT_DIR / "render-config.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 scripts/render-config.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


TEXT_EXTS = {
    ".js", ".mjs", ".cjs", ".sh", ".py", ".yml", ".yaml", ".json",
    ".md", ".env", ".service", ".timer", ".txt", ".template",
}
TEXT_NAMES = {
    "dsh-apply-patches", "qqbot-backup", "qqbot-healthcheck",
}
EXEC_NAMES = {
    "apply_all.sh", "run-test.sh", "run-test.mjs", "behavior.test.mjs",
    "dsh-apply-patches", "mimo-tts.py", "qqbot-backup", "qqbot-healthcheck",
    "qqbot-heartbeat.py", "qqbot-probes.py", "qqbot-stats.py",
    "sync-stickers.py", "test_vision.py", "verify-deployment.sh",
}


def load_merged_config(config_path: Path) -> Tuple[Dict[str, Any], Dict[str, Any], Any]:
    rc = load_render_module()
    raw = rc.load_json_file(config_path)
    cfg = rc.deep_merge(rc.DEFAULTS, raw)
    # 环境变量可选覆盖 SSH 连接参数
    srv = cfg["server"]
    if os.environ.get("DEPLOY_HOST", "").strip():
        srv["host"] = os.environ["DEPLOY_HOST"].strip()
    if os.environ.get("DEPLOY_SSH_PORT", "").strip():
        srv["ssh_port"] = int(os.environ["DEPLOY_SSH_PORT"].strip())
    if os.environ.get("DEPLOY_SSH_USER", "").strip():
        srv["ssh_user"] = os.environ["DEPLOY_SSH_USER"].strip()
    if os.environ.get("DEPLOY_SSH_KEY", "").strip():
        srv["ssh_key_path"] = os.environ["DEPLOY_SSH_KEY"].strip()
    return raw, cfg, rc


def ssh_target(cfg: Dict[str, Any]) -> str:
    srv = cfg["server"]
    host = str(srv.get("host", "") or "").strip()
    user = str(srv.get("ssh_user", "root") or "root").strip()
    if "@" in host:
        return host
    return f"{user}@{host}"


def ssh_base_args(cfg: Dict[str, Any], for_scp: bool = False) -> List[str]:
    srv = cfg["server"]
    port = str(srv.get("ssh_port", 22))
    key_raw = str(srv.get("ssh_key_path", "") or "").strip()
    args = [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=15",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ServerAliveInterval=30",
    ]
    args.extend(["-P" if for_scp else "-p", port])
    if key_raw:
        key_path = os.path.expanduser(key_raw)
        args.extend(["-i", key_path])
    return args


def sudo_prefix(cfg: Dict[str, Any]) -> str:
    srv = cfg["server"]
    user = str(srv.get("ssh_user", "root") or "root").strip()
    if bool(srv.get("use_sudo")) and user != "root":
        return "sudo -n "
    return ""


def ensure_ssh_ready(cfg: Dict[str, Any], rc: Any) -> None:
    srv = cfg["server"]
    host = str(srv.get("host", "") or "").strip()
    if not host or rc.is_placeholder(host):
        raise ValueError("server.host 未填写或仍为占位符，请先完善 config/deploy.config.json")
    for tool in ("ssh", "scp"):
        if shutil.which(tool) is None:
            raise RuntimeError(f"本机缺少命令 {tool}，请先安装 OpenSSH 客户端")
    key_raw = str(srv.get("ssh_key_path", "") or "").strip()
    if key_raw:
        expanded = Path(os.path.expanduser(key_raw))
        if not expanded.is_file():
            raise FileNotFoundError(f"SSH 私钥文件不存在：{expanded}（若使用 ssh-agent 请将 ssh_key_path 置空）")


def run_local(cmd: List[str], env: Optional[Dict[str, str]] = None, check: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), env=env)
    if check and proc.returncode != 0:
        raise RuntimeError(f"本地命令失败（exit {proc.returncode}）：{' '.join(cmd)}")
    return proc


def run_ssh_script(
    cfg: Dict[str, Any],
    script_text: str,
    use_root: bool = True,
    capture: bool = False,
    check: bool = True,
) -> subprocess.CompletedProcess:
    prefix = sudo_prefix(cfg) if use_root else ""
    remote_cmd = f"{prefix}bash -s"
    cmd = ["ssh"] + ssh_base_args(cfg, for_scp=False) + [ssh_target(cfg), remote_cmd]
    payload = script_text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8")
    proc = subprocess.run(
        cmd,
        input=payload,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
    )
    if check and proc.returncode != 0:
        detail = ""
        if capture:
            detail = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"远端 SSH 执行失败（exit {proc.returncode}）{(': ' + detail) if detail else ''}")
    return proc


def run_scp_upload(cfg: Dict[str, Any], local_path: Path, remote_path: str) -> None:
    cmd = ["scp"] + ssh_base_args(cfg, for_scp=True) + [str(local_path), f"{ssh_target(cfg)}:{remote_path}"]
    proc = subprocess.run(cmd)
    if proc.returncode != 0:
        raise RuntimeError(f"SCP 上传失败（exit {proc.returncode}）：{local_path} -> {remote_path}")


def check_python_syntax() -> List[Path]:
    import ast

    py_files: List[Path] = []
    for folder in (REPO_ROOT / "scripts", REPO_ROOT / "ops"):
        if folder.is_dir():
            py_files.extend(sorted(folder.glob("*.py")))
    for p in py_files:
        ast.parse(p.read_text(encoding="utf-8"), filename=str(p))
    return py_files


def add_file_to_tar(tf: tarfile.TarFile, src: Path, arcname: str) -> None:
    data = src.read_bytes()
    if src.suffix.lower() in TEXT_EXTS or src.name in TEXT_NAMES:
        data = data.replace(b"\r\n", b"\n")
    info = tarfile.TarInfo(name=arcname)
    info.size = len(data)
    info.mtime = int(time.time())
    info.mode = 0o755 if src.name in EXEC_NAMES else 0o644
    tf.addfile(info, io.BytesIO(data))


def build_deploy_tarball(rendered_dir: Path, tarball_path: Path) -> None:
    with tarfile.open(tarball_path, "w:gz") as tf:
        # 1. patches/**
        patches_dir = REPO_ROOT / "patches"
        for p in sorted(patches_dir.rglob("*")):
            if not p.is_file() or "__pycache__" in p.parts or ".work" in p.parts or p.suffix == ".pyc":
                continue
            rel = p.relative_to(patches_dir).as_posix()
            add_file_to_tar(tf, p, f"patches/{rel}")

        # 2. ops/* (不含 systemd/ 目录，systemd 已渲染在 rendered/systemd/)
        ops_dir = REPO_ROOT / "ops"
        for p in sorted(ops_dir.iterdir()):
            if not p.is_file() or p.suffix == ".pyc":
                continue
            add_file_to_tar(tf, p, f"ops/{p.name}")

        # 3. scripts 远端运维辅助脚本
        for sname in ("sync-stickers.py", "test_vision.py", "verify-deployment.sh"):
            sp = SCRIPT_DIR / sname
            if sp.is_file():
                add_file_to_tar(tf, sp, f"scripts/{sname}")

        # 4. rendered/**
        for p in sorted(rendered_dir.rglob("*")):
            if not p.is_file():
                continue
            rel = p.relative_to(rendered_dir).as_posix()
            add_file_to_tar(tf, p, f"rendered/{rel}")


def cmd_preflight(args) -> int:
    config_path = Path(args.config).resolve()
    print("== 1/4 校验配置与模板占位符")
    render_cmd = [sys.executable, "-B", str(SCRIPT_DIR / "render-config.py"), "--config", str(config_path), "--validate-only"]
    if args.allow_placeholders:
        render_cmd.append("--allow-placeholders")
    run_local(render_cmd)

    print("== 2/4 运行本地 22 步补丁链与行为回归测试")
    if shutil.which("node") is None:
        raise RuntimeError("本机缺少 node 命令，无法运行 patches/test/run-test.mjs")
    run_local(["node", str(REPO_ROOT / "patches" / "test" / "run-test.mjs")])

    print("== 3/4 检查全部 Python 脚本语法")
    py_files = check_python_syntax()
    print(f"[ok]   Python AST 校验通过（{len(py_files)} 个文件）")

    if args.offline:
        print("== 4/4 已启用 --offline，跳过远端 SSH 连通性预检")
        print("[PASS] preflight (offline) 全部通过")
        return 0

    print("== 4/4 检查远端 SSH 连通性与权限")
    _, cfg, rc = load_merged_config(config_path)
    ensure_ssh_ready(cfg, rc)
    probe_script = (
        "set -e\n"
        "echo \"[ok]   远端主机: $(hostname) | 用户: $(id -un) (uid=$(id -u)) | 系统: $(uname -sr)\"\n"
        "for c in bash tar; do command -v \"$c\" >/dev/null 2>&1 || { echo \"[FAIL] 缺命令 $c\" >&2; exit 1; }; done\n"
    )
    run_ssh_script(cfg, probe_script, use_root=True, capture=False, check=True)
    print("[PASS] preflight 全部通过")
    return 0


def cmd_bootstrap(args) -> int:
    config_path = Path(args.config).resolve()
    _, cfg, rc = load_merged_config(config_path)
    ensure_ssh_ready(cfg, rc)
    srv = cfg["server"]
    install_dir = str(srv["install_dir"]).rstrip("/")
    env_exports = {
        "INSTALL_DIR": install_dir,
        "ROOM_SUBDIR": str(srv["room_subdir"]).strip("/"),
        "DSH_USER": str(srv["dsh_user"]),
        "DSH_GROUP": str(srv["dsh_group"]),
        "DSH_USER_HOME": str(srv["dsh_user_home"]).rstrip("/"),
        "DSH_PROFILE": str(srv["dsh_profile"]),
        "DSH_WEB_PORT": str(srv["dsh_web_port"]),
        "ENV_FILE": str(srv["env_file"]),
        "STATE_DIR": str(srv["state_dir"]).rstrip("/"),
        "BACKUP_DIR": str(srv["backup_dir"]).rstrip("/"),
        "BACKUP_LOG": str(srv["backup_log"]),
        "BIN_DIR": str(srv["bin_dir"]).rstrip("/"),
        "PATCH_DIR": str(srv["patch_dir"]).rstrip("/"),
        "NAPCAT_CONTAINER_NAME": str(srv["napcat_container_name"]),
        "NAPCAT_IMAGE": str(srv["napcat_image"]),
        "NAPCAT_HTTP_PORT": str(srv["napcat_http_port"]),
        "NAPCAT_WS_PORT": str(srv["napcat_ws_port"]),
        "NAPCAT_WEBUI_PORT": str(srv["napcat_webui_port"]),
        "DSH_QQ_BOT_VERSION": str(srv["dsh_qq_bot_version"]),
        "INSTALL_DSH_MEMORY": "1" if srv["install_dsh_memory"] else "0",
        "INSTALL_SHARP": "1" if srv["install_sharp"] else "0",
        "SKIP_NAPCAT": "1" if args.skip_napcat else "0",
        "SKIP_DOCKER": "1" if args.skip_docker else "0",
        "VENV_DIR": posixpath.join(install_dir, "venv"),
    }

    if args.dry_run:
        print(f"[DryRun] 将在 {ssh_target(cfg)} (port={srv['ssh_port']}) 执行 scripts/bootstrap-server.sh")
        for k in ("INSTALL_DIR", "DSH_USER", "NAPCAT_CONTAINER_NAME", "NAPCAT_HTTP_PORT", "NAPCAT_WS_PORT", "NAPCAT_WEBUI_PORT"):
            print(f"         {k}={env_exports[k]}")
        return 0

    bootstrap_path = SCRIPT_DIR / "bootstrap-server.sh"
    if not bootstrap_path.is_file():
        raise FileNotFoundError(f"缺少初始化脚本：{bootstrap_path}")

    header = "\n".join(f"export {k}={shlex.quote(v)}" for k, v in env_exports.items()) + "\n"
    body = bootstrap_path.read_text(encoding="utf-8")
    print(f"== 正在目标服务器 {ssh_target(cfg)} 执行 0-to-1 幂等初始化...")
    run_ssh_script(cfg, header + body, use_root=True, capture=False, check=True)
    print("[PASS] bootstrap 远端初始化完成")
    return 0


def cmd_deploy(args) -> int:
    config_path = Path(args.config).resolve()
    rendered_dir = Path(args.output_dir).resolve()
    mode = args.mode

    print(f"== 1/6 渲染配置文件至 {rendered_dir}（mode={mode}）")
    render_cmd = [
        sys.executable, "-B", str(SCRIPT_DIR / "render-config.py"),
        "--config", str(config_path),
        "--output-dir", str(rendered_dir),
    ]
    run_local(render_cmd)

    _, cfg, rc = load_merged_config(config_path)
    srv = cfg["server"]
    qq = cfg["qq"]
    per = cfg["persona"]

    if not args.skip_tests:
        print("== 2/6 本地补丁回归测试、Python 语法与人格自检")
        if shutil.which("node") is None:
            raise RuntimeError("本机缺少 node 命令，无法运行本地补丁测试（可先安装 Node 或传 --skip-tests）")
        run_local(["node", str(REPO_ROOT / "patches" / "test" / "run-test.mjs")])
        py_files = check_python_syntax()
        print(f"[ok]   Python 语法通过（{len(py_files)} 个文件）")

        probes_script = REPO_ROOT / "ops" / "qqbot-probes.py"
        rendered_persona = rendered_dir / "workspace" / "AGENTS.md"
        if probes_script.is_file() and rendered_persona.is_file():
            probe_env = os.environ.copy()
            probe_env.update({
                "OWNER_QQ": str(qq["owner_qq"]),
                "OWNER_TITLE": str(per["owner_title"]),
                "BOT_NAME": str(per["bot_name"]),
                "QQBOT_FAVORITE_NUMBER": str(per["favorite_number"]),
            })
            run_local(
                [sys.executable, "-B", str(probes_script), "--dry-check", "--persona", str(rendered_persona)],
                env=probe_env,
            )
    else:
        print("== 2/6 已设置 --skip-tests，跳过本地测试")

    if args.dry_run:
        print(
            f"[DryRun] 本地检查全部通过。计划部署模式={mode}，目标={ssh_target(cfg)}:{srv['ssh_port']}，"
            f"安装目录={srv['install_dir']}，绝不重启 NapCat 容器（{srv['napcat_container_name']}）。"
        )
        return 0

    ensure_ssh_ready(cfg, rc)

    bin_dir = str(srv["bin_dir"]).rstrip("/")
    install_dir = str(srv["install_dir"]).rstrip("/")
    dsh_home = posixpath.join(install_dir, "harness")
    dsh_profile = str(srv["dsh_profile"])
    dsh_user = str(srv["dsh_user"])
    dsh_group = str(srv["dsh_group"])
    dsh_service = str(srv["dsh_service_name"])
    env_file = str(srv["env_file"])
    patch_dir = str(srv["patch_dir"]).rstrip("/")
    bot_qq = str(qq.get("bot_qq", "") or "").strip()

    print("== 3/6 远端部署前尝试打一份全量备份")
    backup_script = (
        f"if [ -x {shlex.quote(bin_dir + '/qqbot-backup')} ]; then "
        f"DSH_ENV_FILE={shlex.quote(env_file)} {shlex.quote(bin_dir + '/qqbot-backup')} || true; "
        f"else echo '[info] 首次部署尚无 qqbot-backup，跳过部署前备份'; fi\n"
    )
    run_ssh_script(cfg, backup_script, use_root=True, capture=False, check=False)

    print("== 4/6 打包并上传部署包（patches + ops + scripts + .rendered）")
    remote_tar = f"/tmp/qq-dsh-deploy-{os.getpid()}-{int(time.time())}.tar.gz"
    with tempfile.TemporaryDirectory(prefix="qq-dsh-deploy-") as td:
        local_tar = Path(td) / "deploy.tar.gz"
        build_deploy_tarball(rendered_dir, local_tar)
        run_scp_upload(cfg, local_tar, remote_tar)

    print("== 5/6 远端原子解包、安装、回归测试与 22 步补丁重打")
    remote_vars = {
        "REMOTE_TAR": remote_tar,
        "DEPLOY_MODE": mode,
        "KEEP_PERSONA": "1" if args.keep_persona else "0",
        "SYNC_STICKERS": "1" if args.sync_stickers else "0",
        "INSTALL_DIR": install_dir,
        "DSH_HOME": dsh_home,
        "DSH_PROFILE": dsh_profile,
        "DSH_USER": dsh_user,
        "DSH_GROUP": dsh_group,
        "DSH_SERVICE": dsh_service,
        "ENV_FILE": env_file,
        "BIN_DIR": bin_dir,
        "PATCH_DIR": patch_dir,
        "BOT_QQ": bot_qq,
        "INSTALL_DSH_MEMORY": "1" if srv["install_dsh_memory"] else "0",
    }
    remote_header = "\n".join(f"{k}={shlex.quote(v)}" for k, v in remote_vars.items()) + "\n"
    remote_body = r"""
set -euo pipefail
UNPACK_DIR="/tmp/qq-dsh-unpack-$$"
cleanup() {
  rm -rf "$UNPACK_DIR" "$REMOTE_TAR"
}
trap cleanup EXIT

mkdir -p "$UNPACK_DIR" "$PATCH_DIR" "$BIN_DIR" "${INSTALL_DIR}/workspace" "${INSTALL_DIR}/napcat/config"
tar -xzf "$REMOTE_TAR" -C "$UNPACK_DIR"

# 1) 同步 patches/
rm -rf "${PATCH_DIR:?}/"*
cp -a "$UNPACK_DIR/patches/." "$PATCH_DIR/"
chmod +x "$PATCH_DIR/apply_all.sh" "$PATCH_DIR/test/run-test.sh" "$PATCH_DIR/test/run-test.mjs" "$PATCH_DIR/test/behavior.test.mjs"

# 2) 安装 ops 脚本与辅助运维脚本
for bin_src in "$UNPACK_DIR"/ops/*; do
  [ -f "$bin_src" ] || continue
  install -m 755 "$bin_src" "$BIN_DIR/$(basename "$bin_src")"
done
[ -f "$UNPACK_DIR/scripts/sync-stickers.py" ] && install -m 755 "$UNPACK_DIR/scripts/sync-stickers.py" "$BIN_DIR/qqbot-sync-stickers.py"
[ -f "$UNPACK_DIR/scripts/test_vision.py" ] && install -m 755 "$UNPACK_DIR/scripts/test_vision.py" "$BIN_DIR/qqbot-test-vision.py"
[ -f "$UNPACK_DIR/scripts/verify-deployment.sh" ] && install -m 755 "$UNPACK_DIR/scripts/verify-deployment.sh" "$BIN_DIR/qqbot-verify-deployment.sh"

# 3) 安装渲染后的 systemd 单元
if [ -d "$UNPACK_DIR/rendered/systemd" ]; then
  for unit in "$UNPACK_DIR"/rendered/systemd/*; do
    [ -f "$unit" ] || continue
    install -m 644 "$unit" "/etc/systemd/system/$(basename "$unit")"
  done
fi

# 4) 按部署模式写入配置文件与人格文件
PROFILE_DIR="${DSH_HOME}/profiles/${DSH_PROFILE}"
mkdir -p "$PROFILE_DIR"

if [ "$DEPLOY_MODE" = "init" ] || [ "$DEPLOY_MODE" = "config-only" ]; then
  install -m 600 -o root -g root "$UNPACK_DIR/rendered/config/dsh.env" "$ENV_FILE"
  install -m 640 -o "$DSH_USER" -g "$DSH_GROUP" "$UNPACK_DIR/rendered/config/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml"
  install -m 640 -o "$DSH_USER" -g "$DSH_GROUP" "$UNPACK_DIR/rendered/config/onebot11.json" "${INSTALL_DIR}/napcat/config/onebot11.json"
  if [ -n "$BOT_QQ" ]; then
    install -m 640 -o "$DSH_USER" -g "$DSH_GROUP" "$UNPACK_DIR/rendered/config/onebot11.json" "${INSTALL_DIR}/napcat/config/onebot11_${BOT_QQ}.json"
  fi
  if [ "$INSTALL_DSH_MEMORY" = "1" ] && [ -f "$UNPACK_DIR/rendered/config/dsh-memory-settings.json" ]; then
    install -d -o "$DSH_USER" -g "$DSH_GROUP" -m 750 "$PROFILE_DIR/data" "$PROFILE_DIR/data/dsh-memory"
    install -m 640 -o "$DSH_USER" -g "$DSH_GROUP" "$UNPACK_DIR/rendered/config/dsh-memory-settings.json" "$PROFILE_DIR/data/dsh-memory/settings.json"
  fi
  install -m 644 -o "$DSH_USER" -g "$DSH_GROUP" "$UNPACK_DIR/rendered/workspace/AGENTS.md" "${INSTALL_DIR}/workspace/AGENTS.md"
  echo "[ok]   已按 mode=${DEPLOY_MODE} 写入 dsh.env (600)、cordis.patch.yml、onebot11*.json 与 workspace/AGENTS.md"
else
  if [ "$KEEP_PERSONA" = "0" ] && [ -f "$UNPACK_DIR/rendered/workspace/AGENTS.md" ]; then
    install -m 644 -o "$DSH_USER" -g "$DSH_GROUP" "$UNPACK_DIR/rendered/workspace/AGENTS.md" "${INSTALL_DIR}/workspace/AGENTS.md"
    echo "[ok]   已同步更新 workspace/AGENTS.md（update 模式保留线上 env/cordis/onebot11 配置）"
  else
    echo "[ok]   update 模式保留线上配置与人格文件"
  fi
fi

# 5) 远端回归测试与 22 步补丁重打/校验
if [ "$DEPLOY_MODE" != "config-only" ]; then
  bash "$PATCH_DIR/test/run-test.sh"
fi

LIB="${PROFILE_DIR}/node_modules/dsh-qq-bot/lib"
if [ -f "$LIB/index.js" ]; then
  if [ -f "$LIB/.patch-upstream/index.js" ] && [ -f "$LIB/.patch-upstream/onebot-adapter.mjs" ]; then
    bash "$PATCH_DIR/apply_all.sh" --reapply "$LIB"
  else
    bash "$PATCH_DIR/apply_all.sh" "$LIB"
  fi
  chown -R "${DSH_USER}:${DSH_GROUP}" \
    "$LIB/index.js" "$LIB/onebot-adapter.mjs" \
    "$LIB/.patch-backup" "$LIB/.patch-upstream" \
    "$(dirname "$LIB")/.patch-version" 2>/dev/null || true
  bash "$PATCH_DIR/apply_all.sh" --check "$LIB"
else
  echo "[warn] 未找到 ${LIB}/index.js（如尚未初始化请先执行 python scripts/deploy.py bootstrap）" >&2
fi

# 6) 启用 systemd 定时任务（不碰 NapCat）
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  systemctl enable --now qqbot-backup.timer qqbot-healthcheck.timer qqbot-heartbeat.timer
fi

# 7) 可选同步表情库（网络失败不阻塞主部署）
if [ "$SYNC_STICKERS" = "1" ] && [ -x "$BIN_DIR/qqbot-sync-stickers.py" ]; then
  "$BIN_DIR/qqbot-sync-stickers.py" --env-file "$ENV_FILE" \
    || echo "[warn] 表情库同步失败（可稍后手动运行 qqbot-sync-stickers.py 或配置 --proxy/--archive-url）" >&2
  chown -R "${DSH_USER}:${DSH_GROUP}" "${INSTALL_DIR}/napcat/config/stickers" 2>/dev/null || true
fi
"""
    run_ssh_script(cfg, remote_header + remote_body, use_root=True, capture=False, check=True)

    if not args.skip_restart:
        print(f"== 6/6 安全重启 {dsh_service}.service（严守红线：绝不动 NapCat 容器）")
        restart_script = (
            "set -e\n"
            f"systemctl enable {shlex.quote(dsh_service)}\n"
            f"systemctl restart {shlex.quote(dsh_service)}\n"
            "sleep 3\n"
            f"systemctl is-active {shlex.quote(dsh_service)}\n"
        )
        run_ssh_script(cfg, restart_script, use_root=True, capture=False, check=True)
    else:
        print("== 6/6 已设置 --skip-restart，跳过服务重启")

    print("[PASS] 部署完成！")
    return 0


def cmd_napcat_login(args) -> int:
    config_path = Path(args.config).resolve()
    raw_cfg, cfg, rc = load_merged_config(config_path)
    ensure_ssh_ready(cfg, rc)
    srv = cfg["server"]
    qq = cfg["qq"]

    install_dir = str(srv["install_dir"]).rstrip("/")
    container = str(srv["napcat_container_name"])
    webui_port = int(srv["napcat_webui_port"])
    http_port = int(srv["napcat_http_port"])
    token = str(qq.get("onebot_access_token", "") or "").strip()
    dsh_user = str(srv["dsh_user"])
    dsh_group = str(srv["dsh_group"])

    inspect_script = f"""
set -u
STATUS=$(docker inspect -f '{{{{.State.Status}}}}' {shlex.quote(container)} 2>/dev/null || echo missing)
echo "NAPCAT_STATUS=$STATUS"
WEBUI_JSON={shlex.quote(install_dir + '/napcat/config/webui.json')}
WTOKEN=""
if [ -f "$WEBUI_JSON" ]; then
  WTOKEN=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("token",""))' "$WEBUI_JSON" 2>/dev/null || true)
fi
if [ -z "$WTOKEN" ]; then
  WTOKEN=$(docker logs --tail 200 {shlex.quote(container)} 2>&1 | grep -iE 'token' | tail -n 3 || true)
fi
echo "WEBUI_TOKEN_INFO=$WTOKEN"
"""
    proc = run_ssh_script(cfg, inspect_script, use_root=True, capture=True, check=False)
    out = (proc.stdout or b"").decode("utf-8", errors="replace")
    status = "unknown"
    token_info = ""
    for line in out.splitlines():
        if line.startswith("NAPCAT_STATUS="):
            status = line.split("=", 1)[1].strip()
        elif line.startswith("WEBUI_TOKEN_INFO="):
            token_info = line.split("=", 1)[1].strip()

    print(f"== NapCat 容器状态：{container} ({status})")
    if status != "running":
        print("[FAIL] NapCat 容器未在运行，请先运行 `python scripts/deploy.py bootstrap` 或检查 `docker ps -a`。", file=sys.stderr)
        return 1

    key_part = f" -i {srv['ssh_key_path']}" if str(srv.get("ssh_key_path", "")).strip() else ""
    tunnel_cmd = f"ssh -N -L {webui_port}:127.0.0.1:{webui_port} -p {srv['ssh_port']}{key_part} {ssh_target(cfg)}"
    print("\n请按以下步骤完成 QQ 小号扫码登录（严禁把 6099 端口暴露公网）：")
    print(f"  1. 在本机新开终端建立 SSH 隧道：\n     {tunnel_cmd}")
    print(f"  2. 本机浏览器访问：\n     http://127.0.0.1:{webui_port}/webui")
    if token_info:
        print(f"  3. WebUI 登录 Token 参考：{token_info}")
    else:
        print(f"  3. 查看 WebUI Token：在服务器执行 `docker logs {container} | grep -i token`")
    print("  4. 使用【专用 QQ 小号】扫码登录，并确认 OneBot 11 配置与 onebot11.json 一致。")

    if not args.wait:
        return 0

    print(f"\n== 正在轮询 OneBot 11 登录态（超时 {args.timeout}s，每 {args.interval}s 检测一次）...")
    deadline = time.monotonic() + args.timeout
    auth_header = f"-H {shlex.quote('Authorization: Bearer ' + token)}" if token and not rc.is_placeholder(token) else ""
    poll_script = f"""
curl --noproxy '*' -sS --max-time 5 {auth_header} {shlex.quote(f'http://127.0.0.1:{http_port}/get_login_info')} 2>/dev/null || true
"""
    detected_qq = ""
    detected_nick = ""
    while time.monotonic() < deadline:
        p = run_ssh_script(cfg, poll_script, use_root=False, capture=True, check=False)
        raw_resp = (p.stdout or b"").decode("utf-8", errors="replace").strip()
        if raw_resp:
            try:
                j = json.loads(raw_resp)
                data = j.get("data") or {}
                uid = str(data.get("user_id") or "").strip()
                if uid and uid.isdigit() and int(uid) > 10000:
                    detected_qq = uid
                    detected_nick = str(data.get("nickname") or "").strip()
                    break
            except json.JSONDecodeError as exc:
                print(f"[warn] OneBot 轮询返回非 JSON 响应，稍后重试：{exc.msg}", file=sys.stderr)
        time.sleep(args.interval)

    if not detected_qq:
        print("[WARN] 轮询超时，尚未检测到 QQ 小号上线。请完成扫码后重新执行本命令。", file=sys.stderr)
        return 1

    print(f"[PASS] 检测到 QQ 小号已在线：bot_qq={detected_qq}（昵称：{detected_nick or 'unknown'}）")

    # 同步 onebot11.json -> onebot11_<BOT_QQ>.json
    sync_script = f"""
set -e
SRC={shlex.quote(install_dir + '/napcat/config/onebot11.json')}
DST={shlex.quote(f'{install_dir}/napcat/config/onebot11_{detected_qq}.json')}
if [ -f "$SRC" ]; then
  install -m 640 -o {shlex.quote(dsh_user)} -g {shlex.quote(dsh_group)} "$SRC" "$DST"
  echo "[ok]   已同步 OneBot 配置至 $DST"
else
  echo "[warn] 未找到 $SRC，请先运行 python scripts/deploy.py deploy --mode init" >&2
fi
"""
    run_ssh_script(cfg, sync_script, use_root=True, capture=False, check=True)

    # 若本地配置 bot_qq 仍为空，则写回方便后续维护
    if not str(raw_cfg.get("qq", {}).get("bot_qq", "") or "").strip():
        raw_cfg.setdefault("qq", {})["bot_qq"] = detected_qq
        rc.atomic_write_text(config_path, json.dumps(raw_cfg, ensure_ascii=False, indent=2) + "\n")
        print(f"[ok]   已将 bot_qq={detected_qq} 回写至 {config_path}")

    print("提示：请执行 `python scripts/deploy.py verify` 完成全链路验收，并在 QQ 向机器人发送 `#status`。")
    return 0


def cmd_verify(args) -> int:
    config_path = Path(args.config).resolve()
    _, cfg, rc = load_merged_config(config_path)
    ensure_ssh_ready(cfg, rc)
    srv = cfg["server"]

    verify_local = SCRIPT_DIR / "verify-deployment.sh"
    if not verify_local.is_file():
        raise FileNotFoundError(f"缺少验收脚本：{verify_local}")

    env_file = str(srv["env_file"])
    flags = ["--env-file", env_file]
    if args.check_vision:
        flags.append("--check-vision")
    if args.check_probes:
        flags.append("--check-probes")

    script_text = verify_local.read_text(encoding="utf-8")
    # 通过 set -- 传入参数，不依赖远端是否已预先安装验收脚本
    wrapper = "set -- " + " ".join(shlex.quote(f) for f in flags) + "\n" + script_text
    print(f"== 正在 {ssh_target(cfg)} 执行远端全链路只读验收...")
    proc = run_ssh_script(cfg, wrapper, use_root=True, capture=False, check=False)
    return proc.returncode


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="QQ-DSH-bot 跨平台 0-to-1 部署与运维 CLI")
    sub = ap.add_subparsers(dest="command", required=True)

    p_pre = sub.add_parser("preflight", help="本地配置校验、补丁单测、语法校验与 SSH 预检")
    p_pre.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="配置文件路径")
    p_pre.add_argument("--offline", action="store_true", help="仅跑本地检查，跳过远端 SSH 探测")
    p_pre.add_argument("--allow-placeholders", action="store_true", help="允许占位符（仅用于模板离线测试）")
    p_pre.set_defaults(func=cmd_preflight)

    p_boot = sub.add_parser("bootstrap", help="远端 Linux 幂等 0-to-1 环境初始化")
    p_boot.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="配置文件路径")
    p_boot.add_argument("--skip-napcat", action="store_true", help="跳过 NapCat 容器创建")
    p_boot.add_argument("--skip-docker", action="store_true", help="跳过 Docker 与 NapCat 安装")
    p_boot.add_argument("--dry-run", action="store_true", help="仅打印计划，不操作远端")
    p_boot.set_defaults(func=cmd_bootstrap)

    p_dep = sub.add_parser("deploy", help="渲染配置并安全部署至远端服务器")
    p_dep.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="配置文件路径")
    p_dep.add_argument("--output-dir", default=str(DEFAULT_RENDERED_DIR), help="本地渲染产物目录")
    p_dep.add_argument("--mode", choices=["init", "update", "config-only"], default="update", help="部署模式（默认 update）")
    p_dep.add_argument("--dry-run", action="store_true", help="仅做本地渲染与测试，不改动远端")
    p_dep.add_argument("--skip-restart", action="store_true", help="部署后不重启 dsh 服务")
    p_dep.add_argument("--skip-tests", action="store_true", help="跳过本地单测与探针校验")
    p_dep.add_argument("--sync-stickers", action="store_true", help="部署后在远端同步开源表情库")
    p_dep.add_argument("--keep-persona", action="store_true", help="update 模式下保留远端现有 workspace/AGENTS.md")
    p_dep.set_defaults(func=cmd_deploy)

    p_login = sub.add_parser("napcat-login", help="引导 SSH 隧道扫码登录 NapCat 并同步 onebot11_<QQ>.json")
    p_login.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="配置文件路径")
    p_login.add_argument("--wait", action="store_true", help="轮询等待扫码上线并自动同步 onebot11_<BOT_QQ>.json")
    p_login.add_argument("--timeout", type=int, default=300, help="轮询超时秒数（默认 300）")
    p_login.add_argument("--interval", type=int, default=5, help="轮询间隔秒数（默认 5）")
    p_login.set_defaults(func=cmd_napcat_login)

    p_ver = sub.add_parser("verify", help="在远端运行只读全链路验收脚本")
    p_ver.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="配置文件路径")
    p_ver.add_argument("--check-vision", action="store_true", help="额外执行视觉多模态 API 实测")
    p_ver.add_argument("--check-probes", action="store_true", help="额外执行人格探针 --dry-check")
    p_ver.set_defaults(func=cmd_verify)

    return ap


def main(argv: Optional[List[str]] = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    try:
        return int(args.func(args))
    except Exception as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
