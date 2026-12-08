#!/usr/bin/env bash
# QQ-DSH-bot 远端全链路只读验收脚本（PASS / WARN / FAIL）
#
# 安全红线：
#   - 严格只读，绝不修改线上配置，绝不重启 dsh 或 NapCat 容器；
#   - 校验端口仅监听 127.0.0.1、敏感环境文件权限 600、guestDshTools=false、22 步补丁完整。
#
# 用法：
#   bash scripts/verify-deployment.sh [--env-file /etc/qq-dsh-bot.env] [--check-vision] [--check-probes]

set -uo pipefail

ENV_FILE="${DSH_ENV_FILE:-/etc/qq-dsh-bot.env}"
CHECK_VISION=0
CHECK_PROBES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --check-vision) CHECK_VISION=1; shift ;;
    --check-probes) CHECK_PROBES=1; shift ;;
    -h|--help)
      sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

PASS_CNT=0
WARN_CNT=0
FAIL_CNT=0

pass() { PASS_CNT=$((PASS_CNT + 1)); printf '[PASS] %s\n' "$*"; }
warn() { WARN_CNT=$((WARN_CNT + 1)); printf '[WARN] %s\n' "$*"; }
fail() { FAIL_CNT=$((FAIL_CNT + 1)); printf '[FAIL] %s\n' "$*"; }

# 加载环境文件（仅补充未在当前进程定义的变量）
load_env_file() {
  local f="$1"
  [[ -r "$f" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local k="${BASH_REMATCH[1]}"
      local v="${BASH_REMATCH[2]}"
      v="${v%\"}"; v="${v#\"}"
      v="${v%\'}"; v="${v#\'}"
      if [[ -z "${!k+x}" ]]; then
        export "$k=$v"
      fi
    fi
  done < "$f"
  return 0
}

printf '== QQ-DSH-bot 部署验收检查 ==\n'

# 1. 环境文件与权限
if [[ -f "$ENV_FILE" ]]; then
  if load_env_file "$ENV_FILE"; then
    pass "已加载环境文件 ${ENV_FILE}"
  else
    fail "环境文件 ${ENV_FILE} 不可读（请用 root/sudo 运行验收）"
  fi
  PERM="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo unknown)"
  if [[ "$PERM" == "600" ]]; then
    pass "${ENV_FILE} 权限安全（600）"
  else
    fail "${ENV_FILE} 权限为 ${PERM}，必须设为 chmod 600"
  fi
  if grep -qE 'REPLACE_WITH_|sk-REPLACE|AUTO_GENERATE' "$ENV_FILE" 2>/dev/null; then
    fail "${ENV_FILE} 仍存在未替换占位符"
  else
    pass "${ENV_FILE} 无占位符残留"
  fi
else
  fail "缺少环境文件 ${ENV_FILE}"
fi

BASE_DIR="${QQBOT_BASE_DIR:-/opt/qq-dsh-bot}"
DSH_HOME_DIR="${DSH_HOME:-${BASE_DIR}/harness}"
DSH_PROFILE_NAME="${DSH_PROFILE:-web}"
DSH_SVC="${DSH_SERVICE_NAME:-dsh}"
BIN_DIR="${QQBOT_BIN_DIR:-/usr/local/bin}"
PATCH_DIR="${QQBOT_PATCH_DIR:-/usr/local/lib/qq-dsh-patches}"
NAPCAT_NAME="${NAPCAT_CONTAINER_NAME:-napcat}"
NAPCAT_URL="${NAPCAT_HTTP_URL:-http://127.0.0.1:13000}"
NAPCAT_HTTP_PORT="${NAPCAT_URL##*:}"
NAPCAT_HTTP_PORT="${NAPCAT_HTTP_PORT%%/*}"
NAPCAT_WS_PORT="${NAPCAT_WS_PORT:-3001}"
NAPCAT_WEBUI_PORT="${NAPCAT_WEBUI_PORT:-6099}"
DSH_WEB_PORT="${DSH_WEB_PORT:-3080}"
TOKEN="${ONEBOT_ACCESS_TOKEN:-}"

# 2. systemd 服务与定时器
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet "$DSH_SVC"; then
    pass "systemd 服务 ${DSH_SVC}.service 运行中"
  else
    fail "systemd 服务 ${DSH_SVC}.service 未运行（status: $(systemctl is-active "$DSH_SVC" 2>/dev/null || echo unknown)）"
  fi
  for t in qqbot-backup.timer qqbot-healthcheck.timer qqbot-heartbeat.timer; do
    if systemctl is-active --quiet "$t"; then
      pass "定时器 ${t} 已激活"
    else
      warn "定时器 ${t} 未激活"
    fi
  done
else
  warn "系统无 systemctl，跳过 systemd 状态检查"
fi

# 3. 22 步补丁链完整性
LIB_DIR="${DSH_HOME_DIR}/profiles/${DSH_PROFILE_NAME}/node_modules/dsh-qq-bot/lib"
if [[ -f "${PATCH_DIR}/apply_all.sh" && -f "${LIB_DIR}/index.js" ]]; then
  if bash "${PATCH_DIR}/apply_all.sh" --check "$LIB_DIR" >/dev/null 2>&1; then
    pass "dsh-qq-bot 22 步补丁链校验齐全（${LIB_DIR}）"
  else
    fail "dsh-qq-bot 补丁链校验未通过，请运行：bash ${PATCH_DIR}/apply_all.sh --check ${LIB_DIR}"
  fi
else
  fail "未找到补丁脚本或 dsh-qq-bot 插件（${PATCH_DIR} / ${LIB_DIR}）"
fi

# 4. 端口安全红线检查（严禁暴露 0.0.0.0 / :: / *）
if command -v ss >/dev/null 2>&1; then
  LISTEN_LINES="$(ss -ltnH 2>/dev/null || true)"
  EXPOSED=0
  for p in "$NAPCAT_HTTP_PORT" "$NAPCAT_WS_PORT" "$NAPCAT_WEBUI_PORT" "$DSH_WEB_PORT"; do
    [[ "$p" =~ ^[0-9]+$ ]] || continue
    while IFS= read -r addr; do
      [[ -z "$addr" ]] && continue
      if [[ "$addr" == "0.0.0.0:${p}" || "$addr" == "*:${p}" || "$addr" == "[::]:${p}" || "$addr" == ":::${p}" ]]; then
        fail "安全红线违规：端口 ${p} 监听在公网通配地址 (${addr})，必须仅绑定 127.0.0.1"
        EXPOSED=1
      fi
    done < <(printf '%s\n' "$LISTEN_LINES" | awk -v port=":${p}" '$4 ~ (port "$") {print $4}')
  done
  if (( EXPOSED == 0 )); then
    pass "端口安全红线通过（${NAPCAT_HTTP_PORT}/${NAPCAT_WS_PORT}/${NAPCAT_WEBUI_PORT}/${DSH_WEB_PORT} 无公网通配暴露）"
  fi
else
  warn "未找到 ss 命令，跳过端口绑定检查"
fi

# 5. cordis.patch.yml 与人格文件检查
CORDIS_YML="${DSH_HOME_DIR}/profiles/${DSH_PROFILE_NAME}/cordis.patch.yml"
if [[ -f "$CORDIS_YML" ]]; then
  if grep -qE 'guestDshTools:[[:space:]]*false' "$CORDIS_YML"; then
    pass "cordis.patch.yml 已开启访客工具隔离（guestDshTools: false）"
  else
    fail "cordis.patch.yml 未确认 guestDshTools: false，存在访客越权风险"
  fi
  if grep -qE 'REPLACE_WITH_|AUTO_GENERATE|\{\{[A-Z][A-Z0-9_]*\}\}' "$CORDIS_YML"; then
    fail "cordis.patch.yml 存在未替换占位符"
  else
    pass "cordis.patch.yml 无占位符残留"
  fi
else
  fail "缺少 ${CORDIS_YML}"
fi

PERSONA_MD="${BASE_DIR}/workspace/AGENTS.md"
if [[ -f "$PERSONA_MD" ]]; then
  if grep -qE '\{\{[A-Z][A-Z0-9_]*\}\}' "$PERSONA_MD"; then
    fail "${PERSONA_MD} 存在未解析占位符"
  else
    pass "机器人人格文件就绪（${PERSONA_MD}）"
  fi
else
  fail "缺少机器人人格文件 ${PERSONA_MD}"
fi

# 6. NapCat 容器、镜像供应链摘要与 OneBot 11 鉴权连通性
if command -v docker >/dev/null 2>&1; then
  NC_STATUS="$(docker inspect -f '{{.State.Status}}' "$NAPCAT_NAME" 2>/dev/null || echo missing)"
  if [[ "$NC_STATUS" == "running" ]]; then
    pass "NapCat 容器 ${NAPCAT_NAME} 运行中"
  else
    fail "NapCat 容器 ${NAPCAT_NAME} 状态异常：${NC_STATUS}"
  fi
  NC_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$NAPCAT_NAME" 2>/dev/null || echo "${NAPCAT_IMAGE:-}")"
  if [[ -n "$NC_IMAGE" ]]; then
    if [[ "$NC_IMAGE" == *"@sha256:"* ]]; then
      pass "NapCat 镜像已锁定不可变摘要（${NC_IMAGE}）"
    elif [[ "$NC_IMAGE" == *":latest" || "$NC_IMAGE" != *":"* ]]; then
      warn "NapCat 容器使用浮动镜像标签（${NC_IMAGE}），生产环境建议锁定 @sha256: 不可变摘要以防范供应链篡改（CVE-2026-33634）"
    else
      pass "NapCat 镜像已使用显式版本标签（${NC_IMAGE}）"
    fi
  fi
else
  warn "未找到 docker 命令，跳过 NapCat 容器状态与镜像摘要检查"
fi

CURL_AUTH=()
[[ -n "$TOKEN" ]] && CURL_AUTH=(-H "Authorization: Bearer ${TOKEN}")

TMP_STATUS="$(mktemp)"
trap 'rm -f "$TMP_STATUS"' EXIT

HTTP_CODE="$(curl --noproxy '*' -sS --max-time 6 -o "$TMP_STATUS" -w '%{http_code}' "${CURL_AUTH[@]}" "${NAPCAT_URL}/get_status" 2>/dev/null || echo 000)"
if [[ "$HTTP_CODE" == "200" ]]; then
  ONLINE="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print((d.get("data") or {}).get("online", False))' "$TMP_STATUS" 2>/dev/null || echo False)"
  if [[ "$ONLINE" == "True" ]]; then
    LOGIN_RAW="$(curl --noproxy '*' -sS --max-time 6 "${CURL_AUTH[@]}" "${NAPCAT_URL}/get_login_info" 2>/dev/null || true)"
    BOT_UID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print((d.get("data") or {}).get("user_id", ""))' "$LOGIN_RAW" 2>/dev/null || true)"
    pass "OneBot 11 鉴权通过且 QQ 已在线（bot_qq=${BOT_UID:-unknown}）"
  else
    warn "OneBot 11 HTTP 鉴权已通，但 QQ 尚未扫码登录（请运行 python scripts/deploy.py napcat-login --wait）"
  fi
elif [[ "$HTTP_CODE" == "401" || "$HTTP_CODE" == "403" ]]; then
  fail "OneBot 11 HTTP 返回 ${HTTP_CODE}（令牌不匹配，请核对 onebot11*.json / cordis.patch.yml / ${ENV_FILE} 三端同步）"
else
  warn "OneBot 11 HTTP (${NAPCAT_URL}/get_status) 不可达（HTTP=${HTTP_CODE}，若刚启动 NapCat 请先完成扫码并配置 OneBot 11）"
fi

# 7. edge-tts 与运维健康检查
EDGE_BIN="${QQBOT_EDGE_TTS_BIN:-${BIN_DIR}/edge-tts}"
if command -v "$EDGE_BIN" >/dev/null 2>&1 || [[ -x "$EDGE_BIN" ]]; then
  pass "语音兜底工具 edge-tts 可用（${EDGE_BIN}）"
else
  warn "未检测到 edge-tts（${EDGE_BIN}），语音降级功能将不可用"
fi

if [[ -x "${BIN_DIR}/qqbot-healthcheck" ]]; then
  if HC_OUT="$(DSH_ENV_FILE="$ENV_FILE" "${BIN_DIR}/qqbot-healthcheck" --dry 2>&1)"; then
    pass "qqbot-healthcheck --dry 通过（$(printf '%s' "$HC_OUT" | tail -n 1)）"
  else
    warn "qqbot-healthcheck --dry 返回非 0（$(printf '%s' "$HC_OUT" | tail -n 1)）"
  fi
fi

# 8. 可选：视觉 API 与人格探针检查
if (( CHECK_VISION == 1 )); then
  VISION_SCRIPT="${BIN_DIR}/qqbot-test-vision.py"
  if [[ -f "$VISION_SCRIPT" ]]; then
    if python3 "$VISION_SCRIPT" --env-file "$ENV_FILE"; then
      pass "视觉 API 连通性自检通过"
    else
      fail "视觉 API 连通性自检失败"
    fi
  else
    warn "未找到 ${VISION_SCRIPT}，跳过视觉自检"
  fi
fi

if (( CHECK_PROBES == 1 )); then
  PROBES_SCRIPT="${BIN_DIR}/qqbot-probes.py"
  if [[ -f "$PROBES_SCRIPT" ]]; then
    if DSH_ENV_FILE="$ENV_FILE" python3 "$PROBES_SCRIPT" --env-file "$ENV_FILE" --dry-check --persona "$PERSONA_MD"; then
      pass "qqbot-probes.py --dry-check 通过"
    else
      fail "qqbot-probes.py --dry-check 失败"
    fi
  else
    warn "未找到 ${PROBES_SCRIPT}，跳过人格探针检查"
  fi
fi

printf '\n=== VERIFY_SUMMARY: PASS=%d WARN=%d FAIL=%d ===\n' "$PASS_CNT" "$WARN_CNT" "$FAIL_CNT"
(( FAIL_CNT == 0 ))
