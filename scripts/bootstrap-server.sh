#!/usr/bin/env bash
# QQ-DSH-bot Linux 幂等 0-to-1 服务器环境初始化脚本
#
# 安全红线：
#   - 全程幂等，可安全重复执行；
#   - 严禁重启或重建已存在的 NapCat 容器（避免踢掉已登录 QQ 会话）；
#   - NapCat 端口一律仅绑定 127.0.0.1（严禁暴露公网）；
#   - edge-tts 安装在独立 Python 虚拟环境，规避 Debian/Ubuntu PEP 668 限制。
#
# 用法：
#   sudo INSTALL_DIR=/opt/qq-dsh-bot bash scripts/bootstrap-server.sh
#   通常由 `python scripts/deploy.py bootstrap` 自动注入参数并上传执行。

set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/qq-dsh-bot}"
ROOM_SUBDIR="${ROOM_SUBDIR:-room}"
DSH_USER="${DSH_USER:-dsh}"
DSH_GROUP="${DSH_GROUP:-dsh}"
DSH_USER_HOME="${DSH_USER_HOME:-/var/lib/dsh}"
DSH_PROFILE="${DSH_PROFILE:-web}"
DSH_WEB_PORT="${DSH_WEB_PORT:-3080}"
ENV_FILE="${ENV_FILE:-/etc/qq-dsh-bot.env}"
STATE_DIR="${STATE_DIR:-/var/lib/qq-dsh-bot}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/qq-dsh-bot}"
BACKUP_LOG="${BACKUP_LOG:-/var/log/qq-dsh-bot-backup.log}"
BIN_DIR="${BIN_DIR:-/usr/local/bin}"
PATCH_DIR="${PATCH_DIR:-/usr/local/lib/qq-dsh-patches}"
NAPCAT_CONTAINER_NAME="${NAPCAT_CONTAINER_NAME:-napcat}"
NAPCAT_IMAGE="${NAPCAT_IMAGE:-mlikiowa/napcat-docker:latest}"
NAPCAT_HTTP_PORT="${NAPCAT_HTTP_PORT:-13000}"
NAPCAT_WS_PORT="${NAPCAT_WS_PORT:-3001}"
NAPCAT_WEBUI_PORT="${NAPCAT_WEBUI_PORT:-6099}"
DSH_QQ_BOT_VERSION="${DSH_QQ_BOT_VERSION:-0.6.1}"
INSTALL_DSH_MEMORY="${INSTALL_DSH_MEMORY:-1}"
INSTALL_SHARP="${INSTALL_SHARP:-1}"
SKIP_NAPCAT="${SKIP_NAPCAT:-0}"
SKIP_DOCKER="${SKIP_DOCKER:-0}"
NODE_MAJOR="${NODE_MAJOR:-22}"
VENV_DIR="${VENV_DIR:-${INSTALL_DIR}/venv}"

log()  { printf '[bootstrap] %s\n' "$*"; }
ok()   { printf '[ok]        %s\n' "$*"; }
warn() { printf '[warn]      %s\n' "$*" >&2; }
fail() { printf '[FAIL]      %s\n' "$*" >&2; exit 1; }

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  fail "请使用 root 或 sudo 运行 bootstrap-server.sh"
fi

# === 1. OS、架构与内存检查 ===
log "== 1/8 检查操作系统、架构与内存"
OS_ID="unknown"
OS_PRETTY="Linux"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-unknown}"
  OS_PRETTY="${PRETTY_NAME:-$OS_ID}"
fi
ARCH="$(uname -m)"
MEM_MB="$(awk '/MemTotal:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
SWAP_MB="$(awk '/SwapTotal:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
ok "系统: ${OS_PRETTY} (${ARCH}) | 内存: ${MEM_MB}MB | Swap: ${SWAP_MB}MB"

if (( MEM_MB > 0 && MEM_MB < 2000 && SWAP_MB < 512 )); then
  warn "检测到物理内存不足 2GB 且 Swap 不足 512MB，建议配置 1~2GB Swap 防止 npm/Docker OOM"
fi

if ! command -v systemctl >/dev/null 2>&1; then
  warn "当前环境未检测到 systemctl，后续 systemd 服务配置可能无法自动启用"
fi

PKG_MGR=""
if command -v apt-get >/dev/null 2>&1; then
  PKG_MGR="apt"
elif command -v dnf >/dev/null 2>&1; then
  PKG_MGR="dnf"
elif command -v yum >/dev/null 2>&1; then
  PKG_MGR="yum"
else
  warn "未识别包管理器（非 apt/dnf/yum），请确保 curl/git/tar/jq/python3/docker 已手动安装"
fi

# === 2. 基础依赖安装 ===
log "== 2/8 安装基础系统工具与 Python 3"
if [[ "$PKG_MGR" == "apt" ]]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y -qq
  apt-get install -y -qq \
    ca-certificates curl git tar jq openssl gnupg lsb-release \
    python3 python3-venv python3-pip iproute2 sudo
elif [[ "$PKG_MGR" == "dnf" || "$PKG_MGR" == "yum" ]]; then
  "$PKG_MGR" install -y -q \
    ca-certificates curl git tar jq openssl gnupg2 \
    python3 python3-pip iproute sudo || true
fi
for cmd in curl git tar jq python3; do
  command -v "$cmd" >/dev/null 2>&1 || fail "缺少必要系统命令：$cmd"
done
ok "基础工具就绪（python3=$(python3 --version 2>&1)）"

# === 3. Node.js 版本检查与安装（要求 ^22.19.0 || >=24.2.0，避开 24.0 / 24.1）===
log "== 3/8 检查 Node.js（要求 >=22.19.0 且避开 24.0/24.1）"
node_version_ok() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  local raw maj min
  raw="$("$bin" -v 2>/dev/null || true)"
  raw="${raw#v}"
  [[ "$raw" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+) ]] || return 1
  maj="${BASH_REMATCH[1]}"
  min="${BASH_REMATCH[2]}"
  if (( maj == 22 && min >= 19 )); then return 0; fi
  if (( maj == 23 )); then return 1; fi
  if (( maj == 24 && min >= 2 )); then return 0; fi
  if (( maj > 24 )); then return 0; fi
  return 1
}

NODE_BIN="$(command -v node 2>/dev/null || true)"
if ! node_version_ok "${NODE_BIN:-/nonexistent}"; then
  log "当前 Node 不满足要求（${NODE_BIN:-未安装}），正在安装 Node ${NODE_MAJOR}.x LTS..."
  if [[ "$PKG_MGR" == "apt" ]]; then
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    apt-get install -y -qq nodejs
  elif [[ "$PKG_MGR" == "dnf" || "$PKG_MGR" == "yum" ]]; then
    curl -fsSL "https://rpm.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    "$PKG_MGR" install -y -q nodejs
  else
    fail "无法自动安装 Node.js，请手动安装 Node >=22.19.0 后重跑"
  fi
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

node_version_ok "${NODE_BIN:-/nonexistent}" || fail "Node.js 版本仍不满足要求：$(node -v 2>/dev/null || echo none)"

mkdir -p "$BIN_DIR"
for tool in node npm npx; do
  src="$(command -v "$tool" 2>/dev/null || true)"
  if [[ -n "$src" && "$src" != "${BIN_DIR}/${tool}" ]]; then
    ln -sf "$src" "${BIN_DIR}/${tool}"
  fi
done
NODE_VER="$(node -v)"
ok "Node.js 就绪：${NODE_VER}（${BIN_DIR}/node）"

# === 4. Docker 检查与安装 ===
log "== 4/8 检查 Docker Engine"
if [[ "$SKIP_DOCKER" == "1" ]]; then
  warn "已设置 SKIP_DOCKER=1，跳过 Docker 安装"
else
  if ! command -v docker >/dev/null 2>&1; then
    log "正在安装 Docker..."
    curl -fsSL https://get.docker.com | sh
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now docker || warn "启用 docker 服务失败，请手动检查"
  fi
  docker --version >/dev/null 2>&1 || fail "Docker 未正确安装或不可用"
  ok "Docker 就绪：$(docker --version)"
fi

# === 5. 创建专用低权限用户与完整目录树 ===
log "== 5/8 创建专用系统用户 (${DSH_USER}:${DSH_GROUP}) 与目录树 (${INSTALL_DIR})"
if ! getent group "$DSH_GROUP" >/dev/null 2>&1; then
  groupadd --system "$DSH_GROUP"
fi
if ! id -u "$DSH_USER" >/dev/null 2>&1; then
  useradd --system --gid "$DSH_GROUP" --create-home --home-dir "$DSH_USER_HOME" --shell /usr/sbin/nologin "$DSH_USER"
fi
mkdir -p "$DSH_USER_HOME"
chown "$DSH_USER:$DSH_GROUP" "$DSH_USER_HOME"
chmod 750 "$DSH_USER_HOME"

install -d -m 755 \
  "$INSTALL_DIR" \
  "$PATCH_DIR" \
  "$BIN_DIR" \
  "$(dirname "$ENV_FILE")" \
  "$(dirname "$BACKUP_LOG")"

install -d -m 700 "$BACKUP_DIR"
install -d -m 755 "$STATE_DIR"

install -d -o "$DSH_USER" -g "$DSH_GROUP" -m 750 \
  "${INSTALL_DIR}/workspace" \
  "${INSTALL_DIR}/workspace/${ROOM_SUBDIR}" \
  "${INSTALL_DIR}/workspace/${ROOM_SUBDIR}/memory" \
  "${INSTALL_DIR}/workspace/${ROOM_SUBDIR}/memory/topics" \
  "${INSTALL_DIR}/harness" \
  "${INSTALL_DIR}/ops-logs" \
  "${INSTALL_DIR}/ops-logs/rollover" \
  "${INSTALL_DIR}/ops-logs/probes"

install -d -o "$DSH_USER" -g "$DSH_GROUP" -m 755 \
  "${INSTALL_DIR}/napcat" \
  "${INSTALL_DIR}/napcat/config" \
  "${INSTALL_DIR}/napcat/config/stickers" \
  "${INSTALL_DIR}/napcat/config/stickers/偷来的" \
  "${INSTALL_DIR}/napcat/config/voice" \
  "${INSTALL_DIR}/napcat/qq"

ok "用户与目录树准备完成"

# === 6. Python 虚拟环境隔离安装 edge-tts（规避 PEP 668）===
log "== 6/8 配置独立 venv (${VENV_DIR}) 并安装 edge-tts"
if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
  python3 -m venv "$VENV_DIR"
fi
if [[ ! -x "${VENV_DIR}/bin/edge-tts" ]]; then
  "${VENV_DIR}/bin/pip" install --upgrade --quiet pip || true
  "${VENV_DIR}/bin/pip" install --quiet edge-tts
fi
ln -sf "${VENV_DIR}/bin/edge-tts" "${BIN_DIR}/edge-tts"
ok "edge-tts 就绪：$( "${BIN_DIR}/edge-tts" --version 2>&1 || echo installed )"

# === 7. 安装 @deepseek-ai/dsh 及插件（锁版本）===
log "== 7/8 安装 @deepseek-ai/dsh 与 dsh-qq-bot#v${DSH_QQ_BOT_VERSION}"
if ! command -v dsh >/dev/null 2>&1; then
  npm install -g @deepseek-ai/dsh
fi
DSH_REAL_BIN="$(command -v dsh 2>/dev/null || true)"
[[ -n "$DSH_REAL_BIN" ]] || fail "未找到 dsh 可执行文件"
if [[ "$DSH_REAL_BIN" != "${BIN_DIR}/dsh" ]]; then
  ln -sf "$DSH_REAL_BIN" "${BIN_DIR}/dsh"
fi
DSH_VER="$("${BIN_DIR}/dsh" --version 2>/dev/null || echo unknown)"
ok "DSH 就绪：${DSH_VER}（${BIN_DIR}/dsh）"

SAFE_RUN_PATH="${BIN_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
PROFILE_DIR="${INSTALL_DIR}/harness/profiles/${DSH_PROFILE}"
QQBOT_LIB="${PROFILE_DIR}/node_modules/dsh-qq-bot/lib"
if [[ ! -f "${QQBOT_LIB}/index.js" ]]; then
  log "以用户 ${DSH_USER} 安装 dsh-qq-bot#v${DSH_QQ_BOT_VERSION} ..."
  sudo -u "$DSH_USER" env HOME="$DSH_USER_HOME" DSH_HOME="${INSTALL_DIR}/harness" PATH="$SAFE_RUN_PATH" \
    "${BIN_DIR}/dsh" plugin --profile "$DSH_PROFILE" add "github:arrow1031/dsh-qq-bot#v${DSH_QQ_BOT_VERSION}"
else
  ok "dsh-qq-bot 已存在于 ${QQBOT_LIB}，跳过重复安装"
fi

if [[ "$INSTALL_DSH_MEMORY" == "1" ]]; then
  if [[ ! -d "${PROFILE_DIR}/node_modules/@jipika/dsh-memory" ]]; then
    log "尝试安装长期记忆插件 @jipika/dsh-memory ..."
    sudo -u "$DSH_USER" env HOME="$DSH_USER_HOME" DSH_HOME="${INSTALL_DIR}/harness" PATH="$SAFE_RUN_PATH" \
      "${BIN_DIR}/dsh" plugin --profile "$DSH_PROFILE" add "@jipika/dsh-memory" \
      || warn "@jipika/dsh-memory 安装失败（可稍后手动安装，不影响核心 QQ 对话）"
  else
    ok "@jipika/dsh-memory 已安装"
  fi
fi

if [[ "$INSTALL_SHARP" == "1" && -f "${PROFILE_DIR}/package.json" ]]; then
  if [[ ! -d "${PROFILE_DIR}/node_modules/sharp" ]]; then
    log "尝试安装可选图片规范化依赖 sharp ..."
    (
      cd "$PROFILE_DIR"
      sudo -u "$DSH_USER" env HOME="$DSH_USER_HOME" PATH="$SAFE_RUN_PATH" npm install --no-save sharp
    ) || warn "sharp 安装失败（将自动降级为原生图片直传/描述器，不影响运行）"
  else
    ok "sharp 已安装"
  fi
fi

# === 8. NapCat Docker 容器幂等初始化（仅绑定 127.0.0.1，已存在绝不重启）===
log "== 8/8 初始化 NapCat Docker 容器 (${NAPCAT_CONTAINER_NAME})"
NAPCAT_STATE="skipped"
if [[ "$SKIP_NAPCAT" == "1" || "$SKIP_DOCKER" == "1" ]]; then
  warn "已跳过 NapCat 容器初始化"
else
  if docker ps -a --format '{{.Names}}' | grep -Fxq "$NAPCAT_CONTAINER_NAME"; then
    NAPCAT_STATE="$(docker inspect -f '{{.State.Status}}' "$NAPCAT_CONTAINER_NAME" 2>/dev/null || echo existing)"
    ok "NapCat 容器 ${NAPCAT_CONTAINER_NAME} 已存在（状态: ${NAPCAT_STATE}），严守红线：不重建、不重启"
  else
    DSH_UID="$(id -u "$DSH_USER")"
    DSH_GID="$(id -g "$DSH_USER")"
    if [[ "$NAPCAT_IMAGE" != *"@sha256:"* && ( "$NAPCAT_IMAGE" == *":latest" || "$NAPCAT_IMAGE" != *":"* ) ]]; then
      warn "正在拉取浮动标签镜像 ${NAPCAT_IMAGE}；生产环境建议在 config/deploy.config.json 的 server.napcat_image 中锁定 @sha256: 不可变摘要（防范供应链篡改，参见 CVE-2026-33634）"
    fi
    log "拉取镜像 ${NAPCAT_IMAGE} 并以纯 127.0.0.1 端口映射创建容器..."
    docker pull "$NAPCAT_IMAGE"
    docker run -d \
      --name "$NAPCAT_CONTAINER_NAME" \
      --restart=always \
      -e "NAPCAT_UID=${DSH_UID}" \
      -e "NAPCAT_GID=${DSH_GID}" \
      -p "127.0.0.1:${NAPCAT_HTTP_PORT}:3000" \
      -p "127.0.0.1:${NAPCAT_WS_PORT}:3001" \
      -p "127.0.0.1:${NAPCAT_WEBUI_PORT}:6099" \
      -v "${INSTALL_DIR}/napcat/config:/app/napcat/config" \
      -v "${INSTALL_DIR}/napcat/qq:/app/.config/QQ" \
      "$NAPCAT_IMAGE" >/dev/null
    sleep 3
    NAPCAT_STATE="$(docker inspect -f '{{.State.Status}}' "$NAPCAT_CONTAINER_NAME" 2>/dev/null || echo created)"
    ok "NapCat 容器已创建（状态: ${NAPCAT_STATE}，仅监听 127.0.0.1:${NAPCAT_HTTP_PORT}/${NAPCAT_WS_PORT}/${NAPCAT_WEBUI_PORT}）"
  fi
fi

printf '\n=== BOOTSTRAP_SUMMARY ===\n'
printf 'INSTALL_DIR=%s\n' "$INSTALL_DIR"
printf 'NODE_VERSION=%s\n' "$NODE_VER"
printf 'DSH_BIN=%s\n' "${BIN_DIR}/dsh"
printf 'DSH_VERSION=%s\n' "$DSH_VER"
printf 'EDGE_TTS_BIN=%s\n' "${BIN_DIR}/edge-tts"
printf 'NAPCAT_CONTAINER=%s\n' "$NAPCAT_CONTAINER_NAME"
printf 'NAPCAT_STATE=%s\n' "$NAPCAT_STATE"
printf '=== END_SUMMARY ===\n'
exit 0
