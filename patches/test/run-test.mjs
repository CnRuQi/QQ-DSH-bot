#!/usr/bin/env node
/**
 * 跨平台补丁链回归测试（Windows / Linux / macOS 通用）：
 * 1) 按 apply_all.sh 的 22 步顺序应用全部补丁到上游桩；
 * 2) 校验所有补丁标记与 node --check 语法；
 * 3) 二次运行验证严格幂等性；
 * 4) 执行 behavior.test.mjs 真实行为单元测试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const patchDir = path.dirname(testDir);
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qq-patch-test-'));
const libDir = path.join(workDir, 'node_modules', 'dsh-qq-bot', 'lib');
const indexPath = path.join(libDir, 'index.js');
const adapterPath = path.join(libDir, 'onebot-adapter.mjs');

const STEPS = [
  ['patch_silent.js', [[indexPath, 'SILENT_V2_PATCH']]],
  ['patch_multimsg.js', [[indexPath, 'MULTI_MSG_PATCH']]],
  ['patch_react.js', [[indexPath, 'REACT_V2_PATCH']]],
  ['patch_merge.js', [[indexPath, 'MERGE_V4_PATCH']]],
  ['patch_tools_inject.js', [[indexPath, 'TOOLS_INJECT_PATCH']]],
  ['patch_vision_v2.js', [[adapterPath, 'VISION2_V2_PATCH'], [indexPath, 'VISION4_NATIVE_PATCH']]],
  ['patch_reply_context.js', [[indexPath, 'REPLY_CTX_V2_PATCH']]],
  ['patch_poke.js', [[indexPath, 'POKE_IN_V3_PATCH']]],
  ['patch_turnlog.js', [[indexPath, 'TURNLOG_V4_PATCH']]],
  ['patch_dedup.js', [[indexPath, 'DEDUP_PATCH']]],
  ['patch_prefilter.js', [[indexPath, 'PREFILTER_V4_PATCH']]],
  ['patch_sessionrot.js', [[indexPath, 'SESSIONROT_V4_PATCH']]],
  ['patch_stdin_safe.js', [[indexPath, 'STDIN_EPIPE_PATCH']]],
  ['patch_proactive_ctx.js', [[indexPath, 'PROACTIVE_CTX_V2_PATCH']]],
  ['patch_sticker.js', [[adapterPath, 'STICKER_IMG_SAFE_V2_PATCH']]],
  ['patch_sticker_empty.js', [[adapterPath, '空消息已跳过']]],
  ['patch_face.js', [[adapterPath, 'FACE_DETAIL_PATCH']]],
  ['patch_face_names.js', [[adapterPath, 'FACE_NAME_TABLE']]],
  ['patch_face_table_v2.js', [[adapterPath, 'FACE_TABLE_V2']]],
  ['patch_steal.js', [[adapterPath, 'STEAL_V3_PATCH']]],
  ['patch_voice.js', [[adapterPath, 'VOICE_ASYNC_V4_PATCH']]],
  ['patch_voice_mimo.js', [[adapterPath, 'VOICE_MIMO_V2']]],
];

try {
  fs.mkdirSync(libDir, { recursive: true });
  fs.copyFileSync(path.join(testDir, 'upstream', 'index.js'), indexPath);
  fs.copyFileSync(path.join(testDir, 'upstream', 'onebot-adapter.mjs'), adapterPath);
  fs.writeFileSync(
    path.join(workDir, 'node_modules', 'dsh-qq-bot', 'package.json'),
    JSON.stringify({ name: 'dsh-qq-bot', version: '0.6.1-fixture', type: 'module' }) + '\n'
  );

  console.log(`== 1. 首次打补丁（${STEPS.length} 步）`);
  for (const [script, checks] of STEPS) {
    const args = [path.join(patchDir, script), ...checks.map(([f]) => f)];
    const out = execFileSync(process.execPath, args, { encoding: 'utf8' }).trim();
    assert.ok(!out.includes('already'), `${script} 首次运行不应 skip：${out}`);
    for (const [file, marker] of checks) {
      const content = fs.readFileSync(file, 'utf8');
      assert.ok(content.includes(marker), `${script} 未写入标记 ${marker} 到 ${path.basename(file)}`);
    }
    console.log(`  [PASS] ${script}: ${out}`);
  }

  console.log('\n== 2. 语法检查 (node --check)');
  execFileSync(process.execPath, ['--check', indexPath], { stdio: 'inherit' });
  execFileSync(process.execPath, ['--check', adapterPath], { stdio: 'inherit' });
  console.log('  [PASS] index.js 与 onebot-adapter.mjs 语法通过');

  console.log('\n== 3. 二次运行验证严格幂等性');
  for (const [script, checks] of STEPS) {
    const args = [path.join(patchDir, script), ...checks.map(([f]) => f)];
    const out = execFileSync(process.execPath, args, { encoding: 'utf8' }).trim();
    assert.ok(out.includes('already'), `${script} 二次运行未跳过（破坏幂等性）：${out}`);
  }
  console.log(`  [PASS] 全部 ${STEPS.length} 步二次运行均幂等跳过`);

  console.log('\n== 4. 行为单元测试 (behavior.test.mjs)');
  execFileSync(process.execPath, [path.join(testDir, 'behavior.test.mjs'), libDir], { stdio: 'inherit' });

  console.log('\n== 5. 子组合回归：仅 patch_sticker + patch_sticker_empty（不含 patch_voice）下的 [IMG] 与空标签拦截');
  const subDir = path.join(workDir, 'sub-sticker-only');
  const subAdp = path.join(subDir, 'onebot-adapter.mjs');
  const subStickers = path.join(subDir, 'stickers');
  fs.mkdirSync(path.join(subStickers, '高兴'), { recursive: true });
  fs.writeFileSync(path.join(subStickers, '高兴', 'ok.gif'), Buffer.from('GIF89a' + '\x00'.repeat(100)));
  fs.mkdirSync(path.join(subStickers, '高兴', 'trap.png'), { recursive: true });
  fs.copyFileSync(path.join(testDir, 'upstream', 'onebot-adapter.mjs'), subAdp);
  execFileSync(process.execPath, [path.join(patchDir, 'patch_sticker.js'), subAdp], { stdio: 'pipe' });
  execFileSync(process.execPath, [path.join(patchDir, 'patch_sticker_empty.js'), subAdp], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', subAdp], { stdio: 'inherit' });
  const subCheckCode = `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    const adp = (await import(pathToFileURL(process.argv[1]).href)).__test;
    for (const bad of [
      '[IMG:/etc/passwd]',
      '[IMG:/etc/[passwd]]',
      '[IMG://app/stickers/高兴/ok.gif]',
      '[IMG:/app/stickers/高兴/trap.png]',
      '[IMG:http://127.0.0.1:6099/webui]',
      '{memes:}',
    ]) {
      adp.reset();
      adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: bad });
      await adp.waitIdle();
      assert.equal(adp._httpCalls.length, 0, 'should block: ' + bad);
    }
    adp.reset();
    adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '{memes:高兴}' });
    await adp.waitIdle();
    assert.equal(adp._httpCalls.length, 1);
    assert.equal(adp._httpCalls[0].params.message[0].data.file, '/app/stickers/高兴/ok.gif');
    adp.reset();
    adp.handleCommand({ type: 'send', message_type: 'group', target_id: '200000001', text: '[IMG:/app/stickers/高兴/ok.gif]' });
    await adp.waitIdle();
    assert.equal(adp._httpCalls.length, 1);
    assert.equal(adp._httpCalls[0].params.message[0].data.file, '/app/stickers/高兴/ok.gif');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', subCheckCode, subAdp], {
    stdio: 'inherit',
    env: { ...process.env, QQBOT_STICKERS: subStickers, QQBOT_STICKERS_CONTAINER: '/app/stickers/' },
  });
  console.log('  [PASS] patch_sticker + patch_sticker_empty 独立子组合 [IMG]/空标签/尾部斜杠验证通过');
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
