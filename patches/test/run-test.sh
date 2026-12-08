#!/bin/bash
# 补丁链完整回归测试：结构/顺序/断言/幂等/--check/--reapply + Node.js 真实行为单测
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH_DIR="$(dirname "$TEST_DIR")"
APPLY="$PATCH_DIR/apply_all.sh"
WORK="$TEST_DIR/.work"
rm -rf "$WORK"
LIB="$WORK/node_modules/dsh-qq-bot/lib"

PASS=0
FAIL=0

ok()   { printf '\033[32m[PASS]\033[0m %s\n' "$*"; PASS=$((PASS + 1)); }
bad()  { printf '\033[31m[FAIL]\033[0m %s\n' "$*"; FAIL=$((FAIL + 1)); }

cleanup() { rm -rf "$WORK" 2>/dev/null; }
trap cleanup EXIT

mkdir -p "$LIB"
cp "$TEST_DIR/upstream/index.js" "$LIB/index.js"
cp "$TEST_DIR/upstream/onebot-adapter.mjs" "$LIB/onebot-adapter.mjs"
printf '{"name":"dsh-qq-bot","version":"0.6.1-fixture","type":"module"}\n' > "$WORK/node_modules/dsh-qq-bot/package.json"

echo "== 1. 首次打补丁（22 步）"
if bash "$APPLY" "$LIB" > "$WORK/run1.log" 2>&1; then
  ok "退出码 0"
else
  bad "退出码非 0，日志："
  sed 's/^/       /' "$WORK/run1.log"
fi

declare -A WANT=(
  ["$LIB/index.js"]="SILENT_V2_PATCH MULTI_MSG_PATCH REACT_V2_PATCH MERGE_V4_PATCH TOOLS_INJECT_PATCH VISION4_NATIVE_PATCH REPLY_CTX_V2_PATCH POKE_IN_V3_PATCH TURNLOG_V4_PATCH DEDUP_PATCH PREFILTER_V4_PATCH SESSIONROT_V4_PATCH STDIN_EPIPE_PATCH PROACTIVE_CTX_V2_PATCH"
  ["$LIB/onebot-adapter.mjs"]="VISION2_V2_PATCH STICKER_IMG_SAFE_V2_PATCH 空消息已跳过 FACE_DETAIL_PATCH FACE_NAME_TABLE FACE_TABLE_V2 STEAL_V3_PATCH VOICE_ASYNC_V4_PATCH VOICE_MIMO_V2"
)
for f in "${!WANT[@]}"; do
  miss=""
  for m in ${WANT[$f]}; do
    grep -qF -- "$m" "$f" || miss="$miss [$m]"
  done
  if [[ -z "$miss" ]]; then
    ok "$(basename "$f") 标记齐全"
  else
    bad "$(basename "$f") 缺标记:$miss"
  fi
done

node --check "$LIB/index.js" 2>/dev/null && ok "index.js 语法通过" || bad "index.js 语法错误"
node --check "$LIB/onebot-adapter.mjs" 2>/dev/null && ok "adapter 语法通过" || bad "adapter 语法错误"

echo
echo "== 2. 二次运行（幂等，应全是 skip）"
if bash "$APPLY" "$LIB" > "$WORK/run2.log" 2>&1; then
  ok "退出码 0"
else
  bad "退出码非 0"
fi
if grep -q '^\[ok\]   patch_' "$WORK/run2.log"; then
  bad "二次运行仍有实际写入，幂等性坏了："
  grep '^\[ok\]   patch_' "$WORK/run2.log" | sed 's/^/       /'
else
  ok "没有重复写入（全部 skip）"
fi

echo
echo "== 3. --reapply 模式（从纯净上游快照重置并重打）"
if bash "$APPLY" --reapply "$LIB" > "$WORK/run_reapply.log" 2>&1; then
  ok "--reapply 重打成功"
else
  bad "--reapply 失败："
  sed 's/^/       /' "$WORK/run_reapply.log"
fi

echo
echo "== 4. --check 模式"
if bash "$APPLY" --check "$LIB" > "$WORK/run3.log" 2>&1; then
  ok "校验通过，退出码 0"
else
  bad "--check 报缺失："
  grep '^\[FAIL\]' "$WORK/run3.log" | sed 's/^/       /'
fi

echo
echo "== 5. --check 负例验证（删掉一个标记必须报错）"
cp "$LIB/onebot-adapter.mjs" "$WORK/adapter.bak"
sed -i 's/FACE_TABLE_V2/FACE_TABLE_VX/' "$LIB/onebot-adapter.mjs"
if bash "$APPLY" --check "$LIB" > "$WORK/run4.log" 2>&1; then
  bad "--check 没抓到缺失的 FACE_TABLE_V2"
else
  ok "--check 正确报错，退出码非 0"
fi
cp "$WORK/adapter.bak" "$LIB/onebot-adapter.mjs"

echo
echo "== 6. Node.js 真实行为单元测试（边界条件 / 安全 / 异步 / 持久化）"
if node "$TEST_DIR/behavior.test.mjs" "$LIB"; then
  ok "全部行为单元测试通过"
else
  bad "行为单元测试存在失败"
fi

echo
echo "== 7. 子组合验证（仅 patch_sticker + patch_sticker_empty，不含 patch_voice）"
if node "$TEST_DIR/run-test.mjs" > "$WORK/run_mjs.log" 2>&1; then
  ok "跨平台全量与独立子组合回归通过"
else
  bad "run-test.mjs 失败："
  sed 's/^/       /' "$WORK/run_mjs.log"
fi

echo
printf '结果：%d 通过，%d 失败\n' "$PASS" "$FAIL"
[[ "$FAIL" -eq 0 ]] && exit 0 || exit 1
