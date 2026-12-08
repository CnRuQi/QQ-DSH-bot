#!/bin/bash
# 一键重打 dsh-qq-bot 的全部补丁（22 个，顺序敏感）
#
# 什么时候用：每次执行 `dsh plugin add/remove` 之后，或 systemd ExecStartPre 自动校验；
#             本地修改补丁后上线，使用 `--reapply` 从纯净上游快照重打全部补丁。
#
# 用法：
#   bash apply_all.sh [lib目录]            打补丁（默认严格：任何一步失败即中止，返回非 0）
#   bash apply_all.sh --reapply [lib目录]  从纯净上游快照重置并重打全部补丁（失败自动回滚）
#   bash apply_all.sh --check [lib目录]    只校验标记，不改文件（排查用）
#   bash apply_all.sh --soft  [lib目录]    失败只告警，返回 0（应急绕过，慎用）
#
# 环境变量：
#   QQBOT_LIB=/path/to/lib        等价于位置参数（最高优先级）
#   DSH_HOME=/opt/qq-dsh-bot/harness  DSH 数据目录（其次）
#   QQBOT_BASE_DIR=/opt/qq-dsh-bot    项目安装根目录（推导默认 DSH_HOME）
#   DSH_PROFILE=web               DSH profile 名称（默认 web）
#   PATCH_STRICT=0                等价于 --soft
#
# 退出码：0 全部就绪 / 1 有补丁失败 / 2 用法错误

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="apply"
STRICT="${PATCH_STRICT:-1}"
L=""

usage() {
  sed -n '/^# 一键重打/,/^# 退出码/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

for arg in "$@"; do
  case "$arg" in
    --check)   MODE="check" ;;
    --reapply) MODE="reapply" ;;
    --soft)    STRICT=0 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "未知参数：$arg（--help 看用法）"; exit 2 ;;
    *) L="$arg" ;;
  esac
done

QQBOT_BASE_DIR="${QQBOT_BASE_DIR:-/opt/qq-dsh-bot}"
DSH_PROFILE="${DSH_PROFILE:-web}"
if [[ -z "$L" ]]; then
  if [[ -n "${QQBOT_LIB:-}" ]]; then
    L="$QQBOT_LIB"
  elif [[ -n "${DSH_HOME:-}" ]]; then
    L="${DSH_HOME%/}/profiles/$DSH_PROFILE/node_modules/dsh-qq-bot/lib"
  elif [[ -d "${QQBOT_BASE_DIR%/}/harness/profiles/$DSH_PROFILE/node_modules/dsh-qq-bot/lib" ]]; then
    L="${QQBOT_BASE_DIR%/}/harness/profiles/$DSH_PROFILE/node_modules/dsh-qq-bot/lib"
  elif [[ -n "${HOME:-}" && -d "$HOME/.dsh/profiles/$DSH_PROFILE/node_modules/dsh-qq-bot/lib" ]]; then
    L="$HOME/.dsh/profiles/$DSH_PROFILE/node_modules/dsh-qq-bot/lib"
  else
    L="${QQBOT_BASE_DIR%/}/harness/profiles/$DSH_PROFILE/node_modules/dsh-qq-bot/lib"
  fi
fi
INDEX="$L/index.js"
ADAPTER="$L/onebot-adapter.mjs"

DONE=0
IDEMP=0
FAILS=0

ok()    { printf '[ok]   %s\n' "$*"; }
skip()  { printf '[skip] %s\n' "$*"; }
warn()  { printf '[warn] %s\n' "$*"; }
fail()  { printf '[FAIL] %s\n' "$*"; }
head1() { printf '\n== %s\n' "$*"; }

is_clean_upstream() {
  ! grep -qE 'SILENT_PATCH|MULTI_MSG_PATCH|MERGE_PATCH|VISION2_PATCH|STICKER_PATCH|VOICE_PATCH|PROACTIVE_CTX_PATCH' "$1" 2>/dev/null
}

head1 "目标：$L"
if [[ ! -f "$INDEX" || ! -f "$ADAPTER" ]]; then
  fail "找不到插件文件：需要 index.js 和 onebot-adapter.mjs"
  ls -1 "$L" 2>/dev/null | head -10 | sed 's/^/       /'
  exit 1
fi

command -v node >/dev/null 2>&1 || { fail "缺少命令：node"; exit 1; }

PKG="$(dirname "$L")/package.json"
VERSION="unknown"
if [[ -f "$PKG" ]]; then
  VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PKG" | head -1)"
  [[ -z "$VERSION" ]] && VERSION="unknown"
fi
VERFILE="$(dirname "$L")/.patch-version"
if [[ -f "$VERFILE" ]]; then
  OLD="$(cat "$VERFILE")"
  if [[ "$OLD" != "$VERSION" ]]; then
    warn "上游版本变了：$OLD → $VERSION"
    warn "index.js 结构可能已改，若下面出现 [FAIL] 请检查锚点。"
  fi
fi

# 维护纯净上游快照（供 --reapply 安全重打使用）
UPDIR="$L/.patch-upstream"
if [[ "$MODE" == "apply" || "$MODE" == "reapply" ]]; then
  UPVER=""
  [[ -f "$UPDIR/.version" ]] && UPVER="$(cat "$UPDIR/.version")"
  if is_clean_upstream "$INDEX" && is_clean_upstream "$ADAPTER"; then
    if [[ ! -f "$UPDIR/index.js" || ! -f "$UPDIR/onebot-adapter.mjs" || "$UPVER" != "$VERSION" ]]; then
      mkdir -p "$UPDIR" 2>/dev/null || true
      cp -p "$INDEX" "$UPDIR/index.js" 2>/dev/null || true
      cp -p "$ADAPTER" "$UPDIR/onebot-adapter.mjs" 2>/dev/null || true
      printf '%s\n' "$VERSION" > "$UPDIR/.version" 2>/dev/null || true
    fi
  elif [[ ! -f "$UPDIR/index.js" || ! -f "$UPDIR/onebot-adapter.mjs" ]]; then
    if [[ -f "$L/index.js.bak-before-repatch" && -f "$L/onebot-adapter.mjs.bak-before-repatch" ]] \
      && is_clean_upstream "$L/index.js.bak-before-repatch" \
      && is_clean_upstream "$L/onebot-adapter.mjs.bak-before-repatch"; then
      mkdir -p "$UPDIR" 2>/dev/null || true
      cp -p "$L/index.js.bak-before-repatch" "$UPDIR/index.js" 2>/dev/null || true
      cp -p "$L/onebot-adapter.mjs.bak-before-repatch" "$UPDIR/onebot-adapter.mjs" 2>/dev/null || true
      printf '%s\n' "$VERSION" > "$UPDIR/.version" 2>/dev/null || true
    fi
  fi
fi

# 首次修改前自动留一份按时间戳备份（保留最近 5 份）
ROLLBACK_DIR=""
if [[ "$MODE" == "apply" || "$MODE" == "reapply" ]]; then
  BKDIR="$L/.patch-backup"
  mkdir -p "$BKDIR" 2>/dev/null || true
  TS="$(date '+%Y%m%d-%H%M%S')"
  cp -p "$INDEX" "$BKDIR/index.js.$TS" 2>/dev/null || true
  cp -p "$ADAPTER" "$BKDIR/onebot-adapter.mjs.$TS" 2>/dev/null || true
  ls -1t "$BKDIR"/index.js.* 2>/dev/null | tail -n +6 | xargs -r rm -f
  ls -1t "$BKDIR"/onebot-adapter.mjs.* 2>/dev/null | tail -n +6 | xargs -r rm -f
fi

if [[ "$MODE" == "reapply" ]]; then
  if [[ ! -f "$UPDIR/index.js" || ! -f "$UPDIR/onebot-adapter.mjs" ]]; then
    fail "--reapply 需要纯净上游快照（$UPDIR/index.js 与 onebot-adapter.mjs 缺失）"
    exit 1
  fi
  if ! is_clean_upstream "$UPDIR/index.js" || ! is_clean_upstream "$UPDIR/onebot-adapter.mjs"; then
    fail "$UPDIR 中并非纯净上游文件，拒绝 --reapply"
    exit 1
  fi
  ROLLBACK_DIR="$(mktemp -d)"
  cp -p "$INDEX" "$ROLLBACK_DIR/index.js"
  cp -p "$ADAPTER" "$ROLLBACK_DIR/onebot-adapter.mjs"
  cp -p "$UPDIR/index.js" "$INDEX"
  cp -p "$UPDIR/onebot-adapter.mjs" "$ADAPTER"
  ok "已从纯净上游快照重置，准备全量重打"
fi

# step <script> <file1> <marker1> [<file2> <marker2> ...]
step() {
  local script="$1"; shift
  local label="${script%.js}"
  local pairs=("$@")
  local files=()
  local i f m
  for ((i = 0; i < ${#pairs[@]}; i += 2)); do
    files+=("${pairs[i]}")
  done

  if [[ "$MODE" == "check" ]]; then
    local missing=0
    for ((i = 0; i < ${#pairs[@]}; i += 2)); do
      f="${pairs[i]}"; m="${pairs[i + 1]}"
      if grep -qF -- "$m" "$f"; then
        ok "$label → $(basename "$f") 含 $m"
      else
        fail "$label → $(basename "$f") 缺标记 [$m]"
        missing=1
      fi
    done
    if (( missing == 0 )); then IDEMP=$((IDEMP + 1)); else FAILS=$((FAILS + 1)); fi
    return "$missing"
  fi

  local script_path="$SCRIPT_DIR/$script"
  if [[ ! -f "$script_path" ]]; then
    fail "$label 脚本不存在：$script_path"
    FAILS=$((FAILS + 1)); return 1
  fi

  local out rc
  out="$(node "$script_path" "${files[@]}" 2>&1)"
  rc=$?
  if (( rc != 0 )); then
    fail "$label 执行失败（exit $rc）：${out//$'\n'/ /}"
    FAILS=$((FAILS + 1)); return 1
  fi

  for ((i = 0; i < ${#pairs[@]}; i += 2)); do
    f="${pairs[i]}"; m="${pairs[i + 1]}"
    if ! grep -qF -- "$m" "$f"; then
      fail "$label 报成功，但 $(basename "$f") 里没有标记 [$m] —— 视为失败"
      FAILS=$((FAILS + 1)); return 1
    fi
  done

  local all_already=1 line
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    if [[ "$line" != *already* ]]; then all_already=0; break; fi
  done <<< "$out"
  if (( all_already == 1 )) && [[ -n "$out" ]]; then
    skip "$label（已打过）"
    IDEMP=$((IDEMP + 1))
  else
    ok "$label：${out//$'\n'/ /}"
    DONE=$((DONE + 1))
  fi
  return 0
}

# ── 补丁链（22 步，顺序敏感）────────────────────────────────────────────────
# index.js：沉默(v2) → 多条 → 表态/回戳(v2) → 合并(v4) → 工具注入 → 看图(v4原生) → 引用还原(v2) → 收戳(v3) → 回合日志(v4) → 去重 → 前置过滤(v4) → 会话轮转(v4+衔接/状态直喂/隔离裁剪) → stdin 防 EPIPE → 主动心跳上下文衔接
# onebot-adapter.mjs：看图(v2) → 表情([IMG]白名单v2) → 空消息 → 表情详情 → 表情名 → 表情表v2 → 偷图(v3) → 异步语音(v4) → MiMo+edge兜底(v2)

head1 "执行（$(case "$MODE" in check) echo 只校验 ;; reapply) echo 重置并重打 ;; *) echo 打补丁 ;; esac)）"

step patch_silent.js        "$INDEX"   'SILENT_V2_PATCH'
step patch_multimsg.js      "$INDEX"   'MULTI_MSG_PATCH'
step patch_react.js         "$INDEX"   'REACT_V2_PATCH'
step patch_merge.js         "$INDEX"   'MERGE_V4_PATCH'
step patch_tools_inject.js  "$INDEX"   'TOOLS_INJECT_PATCH'
step patch_vision_v2.js     "$ADAPTER" 'VISION2_V2_PATCH'  "$INDEX" 'VISION4_NATIVE_PATCH'
step patch_reply_context.js "$INDEX"   'REPLY_CTX_V2_PATCH'
step patch_poke.js          "$INDEX"   'POKE_IN_V3_PATCH'
step patch_turnlog.js       "$INDEX"   'TURNLOG_V4_PATCH'
step patch_dedup.js         "$INDEX"   'DEDUP_PATCH'
step patch_prefilter.js     "$INDEX"   'PREFILTER_V4_PATCH'
step patch_sessionrot.js    "$INDEX"   'SESSIONROT_V4_PATCH'
step patch_stdin_safe.js    "$INDEX"   'STDIN_EPIPE_PATCH'
step patch_proactive_ctx.js "$INDEX"   'PROACTIVE_CTX_V2_PATCH'

step patch_sticker.js       "$ADAPTER" 'STICKER_IMG_SAFE_V2_PATCH'
step patch_sticker_empty.js "$ADAPTER" '空消息已跳过'
step patch_face.js          "$ADAPTER" 'FACE_DETAIL_PATCH'
step patch_face_names.js    "$ADAPTER" 'FACE_NAME_TABLE'
step patch_face_table_v2.js "$ADAPTER" 'FACE_TABLE_V2'
step patch_steal.js         "$ADAPTER" 'STEAL_V3_PATCH'
step patch_voice.js         "$ADAPTER" 'VOICE_ASYNC_V4_PATCH'
step patch_voice_mimo.js    "$ADAPTER" 'VOICE_MIMO_V2'

if [[ "$MODE" == "apply" || "$MODE" == "reapply" ]]; then
  head1 "语法检查"
  if node --check "$INDEX" 2>/dev/null; then
    ok "index.js 语法通过"
  else
    fail "index.js 语法错误：$(node --check "$INDEX" 2>&1 | head -3 | tr '\n' ' ')"
    FAILS=$((FAILS + 1))
  fi
  if node --check "$ADAPTER" 2>/dev/null; then
    ok "onebot-adapter.mjs 语法通过"
  else
    fail "onebot-adapter.mjs 语法错误：$(node --check "$ADAPTER" 2>&1 | head -3 | tr '\n' ' ')"
    FAILS=$((FAILS + 1))
  fi
fi

if [[ -n "$ROLLBACK_DIR" ]]; then
  if (( FAILS > 0 )); then
    warn "--reapply 失败，自动回滚至重打前状态"
    cp -p "$ROLLBACK_DIR/index.js" "$INDEX" 2>/dev/null || true
    cp -p "$ROLLBACK_DIR/onebot-adapter.mjs" "$ADAPTER" 2>/dev/null || true
  fi
  rm -rf "$ROLLBACK_DIR"
fi

if [[ ("$MODE" == "apply" || "$MODE" == "reapply") && "$FAILS" -eq 0 ]]; then
  printf '%s\n' "$VERSION" > "$VERFILE"
fi

head1 "结果"
TOTAL=22
if [[ "$MODE" == "check" ]]; then
  echo "       就绪 $IDEMP / $TOTAL，缺失 $FAILS"
else
  echo "       新打 $DONE，已存在 $IDEMP，失败 $FAILS（共 $TOTAL 步）"
fi

if (( FAILS > 0 )); then
  if [[ "$STRICT" == "0" ]]; then
    warn "有 $FAILS 处问题，但处于非严格模式，继续启动。行为可能异常。"
    exit 0
  fi
  fail "补丁链不完整，阻止启动。修好后重跑：bash $SCRIPT_DIR/apply_all.sh $L"
  exit 1
fi

if [[ "$MODE" == "check" ]]; then
  echo "       ✅ $TOTAL 个补丁标记齐全"
else
  echo "       ✅ $TOTAL 个补丁链完整，语法检查通过。"
fi
exit 0
