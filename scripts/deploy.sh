#!/usr/bin/env bash
# QQ-DSH-bot 跨平台部署薄封装（Linux / macOS / Git Bash）
# 所有逻辑统一透传至 scripts/deploy.py
#
# 用法示例：
#   bash scripts/deploy.sh preflight
#   bash scripts/deploy.sh bootstrap
#   bash scripts/deploy.sh deploy --mode init
#   bash scripts/deploy.sh deploy --mode update --dry-run
#   bash scripts/deploy.sh napcat-login --wait
#   bash scripts/deploy.sh verify

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

find_python() {
  for cand in python3 python; do
    if command -v "$cand" >/dev/null 2>&1; then
      if "$cand" --version >/dev/null 2>&1; then
        printf '%s\n' "$cand"
        return 0
      fi
    fi
  done
  return 1
}

PY_BIN="$(find_python || true)"
if [[ -z "$PY_BIN" ]]; then
  echo "[FAIL] 未找到可用的 Python 3 解释器，请先安装 Python 3。" >&2
  exit 1
fi

if [[ $# -eq 0 ]]; then
  exec "$PY_BIN" -B "${SCRIPT_DIR}/deploy.py" deploy
fi

case "$1" in
  preflight|bootstrap|deploy|napcat-login|verify|-h|--help)
    exec "$PY_BIN" -B "${SCRIPT_DIR}/deploy.py" "$@"
    ;;
  *)
    exec "$PY_BIN" -B "${SCRIPT_DIR}/deploy.py" deploy "$@"
    ;;
esac
