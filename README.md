# QQ-DSH-bot

> 基于 **DeepSeek Harness (DSH)** + **NapCat (OneBot 11)** + **`dsh-qq-bot@0.6.1`** + **22 步幂等补丁链** + **零常驻内存 systemd 运维套件** 的 7×24 Linux QQ Agent 工程方案。
> 轻量到可在 1.5 GB 内存的普通 Linux VPS 上长期稳定运行，开箱具备**读空气沉默、贴小黄脸表态、双向戳一戳、原生多模态看图、异步语音合成、表情库与隐私防偷图、长期记忆与私聊/群聊权限隔离、双阈值会话轮转、主动关心心跳与三层健康告警**。

---

## 快速开始：交给 AI Coding Agent 一键从 0 到 1 部署（推荐）

本项目根目录的 [`AGENTS.md`](AGENTS.md) 是专为 AI Coding Agent 编写的标准部署与运维执行手册（而非机器人的聊天人格卡）。拿到本文件夹后，用任意 AI Coding Agent（Claude Code / Cursor / Codex / Antigravity 等）打开本项目，直接发送下面这句话即可：

```text
请先阅读根目录 AGENTS.md，按其中的 Stage 0 到 Stage 4 流程，采集我的服务器、QQ、模型和人设参数，帮我从 0 到 1 完成 QQ-DSH-bot 在 Linux 服务器上的部署、NapCat 扫码引导与端到端验收。
```

AI Agent 会自动完成参数采集、`config/deploy.config.json` 生成、随机 OneBot 强令牌创建、全部配置文件与人格卡渲染、本地回归测试、远端 0-to-1 环境初始化、首次部署、SSH 隧道扫码引导及全链路验收。

### 手动 / CLI 6 步快速流水线（Windows / Linux / macOS 通用）

```bash
# 1. 复制单一事实来源配置模板并填写你的参数（已被 .gitignore 忽略）
cp config/deploy.config.example.json config/deploy.config.json

# 2. 自动生成 48 位随机 OneBot Token，并将配置/人格/systemd 模板渲染到 .rendered/
python scripts/render-config.py --init-secrets

# 3. 本地测试 + 配置校验 + SSH 预检
python scripts/deploy.py preflight

# 4. 目标 Linux 服务器 0-to-1 环境初始化（Node/Docker/edge-tts/DSH/NapCat，幂等）
python scripts/deploy.py bootstrap

# 5. 首次部署（追加 --sync-stickers 可同步 MIT 动态表情库）
python scripts/deploy.py deploy --mode init --sync-stickers

# 6. SSH 隧道扫码登录 NapCat 并端到端验收
python scripts/deploy.py napcat-login --wait
python scripts/deploy.py verify
```

> 也可使用跨平台薄封装脚本：Linux/macOS 运行 `bash scripts/deploy.sh <子命令>`，Windows PowerShell 运行 `.\scripts\deploy.ps1 <子命令>`。

---

## 目录结构

```text
QQ-DSH-bot/
├── .gitignore                        # 强忽略 deploy.config.json、.rendered/、workspace/AGENTS.md、密钥与日志
├── LICENSE                           # MIT 开源许可（源码/补丁/脚本/模板；社区预览图见第三方声明）
├── THIRD-PARTY-NOTICES.md            # 第三方依赖、可选组件与社区素材许可归属清单
├── AGENTS.md                         # AI Coding Agent 部署与运维执行手册（Agent Playbook）
├── README.md                         # 项目总览与快速入门
├── 待完善清单.md                      # 能力矩阵与生产上线验收清单
├── config/                           # 单一事实来源配置与全部线上配置模板（零硬编码/零密钥）
│   ├── deploy.config.example.json    # 唯一需填写的配置模板（复制为 deploy.config.json 使用）
│   ├── deploy.config.schema.json     # 配置结构与字段约束 Schema
│   ├── cordis.patch.yml.template     # DSH profile 组合模板（OneBot/LLM/沙箱/精简工具/压缩）
│   ├── dsh.env.template              # /etc/qq-dsh-bot.env 环境变量全清单模板
│   ├── onebot11.json.template        # NapCat OneBot 11 网络配置模板（HTTP:13000→3000，WS:3001）
│   └── dsh-memory-settings.json.template # @jipika/dsh-memory 长期记忆插件配置模板
├── workspace/                        # 机器人运行时人格模板（渲染后部署至 {{INSTALL_DIR}}/workspace/AGENTS.md）
│   ├── AGENTS.md.template            # 默认陪伴型人格模板（含完整运行时协议段）
│   └── presets/
│       └── assistant.md.template     # 简洁实用型可选人格预设
├── patches/                          # dsh-qq-bot@0.6.1 的 22 步可幂等补丁链
│   ├── apply_all.sh                  # 一键打补丁 / --reapply 重打 / --check 校验 / 语法检查 / 自动备份
│   ├── patch_*.js                    # 22 个解耦补丁脚本（全参数化，零个人硬编码）
│   └── test/                         # 跨平台回归测试套件（结构/幂等/--reapply/--check + 行为单测）
│       ├── run-test.mjs              # Windows/Linux/macOS 通用测试入口
│       ├── run-test.sh               # Linux/CI 测试脚本
│       ├── behavior.test.mjs         # 真实行为/边界/安全/异步单元测试
│       └── upstream/                 # 最小上游桩
├── ops/                              # 运维脚本与参数化 systemd 模板（部署至 /usr/local/bin/）
│   ├── dsh-apply-patches             # dsh.service ExecStartPre 自动补丁守卫
│   ├── qqbot-healthcheck             # 三层探活 + HTTP 401 识别 + 可选代理降级 + QQ/Webhook 告警
│   ├── qqbot-backup                  # 每日全量备份（记忆/人格/表情/语音/补丁/配置/单元）
│   ├── qqbot-probes.py               # 通用人格探针回归（支持 --dry-check / --compare / 扩展配置）
│   ├── qqbot-stats.py                # turns/prefilter/proactive 运行与 Token 统计 CLI
│   ├── qqbot-heartbeat.py            # 主动关心心跳（零常驻内存、安静时段与频控保护）
│   ├── mimo-tts.py                   # 可选 MiMo 音色复刻语音合成脚本
│   └── systemd/                      # dsh.service + backup/healthcheck/heartbeat timer 模板（7 个）
├── scripts/                          # 跨平台渲染、0-to-1 初始化、部署与验证套件
│   ├── render-config.py              # SSOT 配置校验、随机令牌生成与全模板渲染引擎
│   ├── bootstrap-server.sh           # 目标 Linux 幂等 0-to-1 环境初始化脚本
│   ├── deploy.py                     # 跨平台编排核心（preflight/bootstrap/deploy/napcat-login/verify）
│   ├── deploy.sh / deploy.ps1        # Linux/macOS 与 Windows 透传薄封装
│   ├── verify-deployment.sh          # 远端全链路只读验收脚本（PASS/WARN/FAIL，部署为 qqbot-verify-deployment.sh）
│   ├── sync-stickers.py              # 表情库扩充与群聊偷图隐私清洗（部署为 qqbot-sync-stickers.py）
│   └── test_vision.py                # 跨平台视觉接口连通性自检脚本（部署为 qqbot-test-vision.py）
├── docs/                             # 完整文档与参考
│   ├── Linux部署指南.md              # 0-to-1 技术参考、手动部署步骤与故障排查手册
│   ├── 搭建指南.md                   # 配置参数详解、自定义人格规范与进阶功能指南
│   ├── prr-checklist.md              # 上线前生产就绪评审清单（六层防御 + 恢复/回滚演练）
│   ├── ci.yml.example                # GitHub Actions CI 质量门禁模板（40 位 SHA 锁定，需复制至 .github/workflows/ci.yml 启用）
│   └── persona-examples/
│       └── whale-girl.md             # 社区角色风格写法参考（仅示例，非生效配置）
└── preview/                          # 静态表情示例预览图（4 张 JPG）
```

---

## 核心能力与 22 步幂等补丁链

### `index.js` 侧（14 步）

| 补丁 | 作用 |
|---|---|
| `patch_silent.js` | 读空气沉默守卫（V2）：吞掉单段与多段 `[SILENT]` 及其反引号/中文括号变体，防暗号外泄 |
| `patch_multimsg.js` | 空行 / `[MSG]` 分条发送，带 0.8~1.5s 拟人间隔，自动剔除混入的 `[SILENT]` 块 |
| `patch_react.js` | `{react:笑哭/doge/...}` 贴小黄脸表态（`set_msg_emoji_like`）+ `{poke}` 回戳（适配 NapCat String schema，修复群戳调用）+ 访客回合 `qqbot` 工具边界隔离 |
| `patch_merge.js` | 连发与群聊静默窗口合并（V4）：权限/类型切换立即 flush；`allowDsh` 强制 `every` 且 `entry.speaker`/`groupId` 随回合在 `runTurn` 串行设置防身份冒充；普通群聊静默合并汇总为 1 次调用，`@bot`/回复短窗快响并设最长等待兜底；保留全部 `image_urls`、`_replyQuote` 与最后非空 `message_id` |
| `patch_tools_inject.js` | 适配 DSH `0.2.1-rc.2+` 的 `ctx.inject(['tools'], ...)` 注入接口，恢复 `qqbot` / `qqgroup` 工具注册 |
| `patch_vision_v2.js` | 多模态看图（V4）：优先 DSH 原生 `attachments.saveImages` 透传（0 额外 API 调用 + 可选 `sharp` 规范化 WebP/GIF/透明 PNG）；纯文本模型或异常时自动降级本机转 Base64 合并描述器（按 `QQBOT_VISION_*` → `LLM_*`/`DSH_MODEL` 解析，未配置时 fail-closed，含 CQ `&amp;` 反转义） |
| `patch_reply_context.js` | 引用回复还原（V2）：`get_msg` + 100 条 LRU 缓存，将 `[引用 你自己/某人：原文]` 拼在 `[QQ群 ...]` 之后 |
| `patch_poke.js` | 接收 `notify/poke` 戳一戳事件（V3）：兼容私聊 `sender_id` 防自戳误触、默认关闭群戳省调用（`QQBOT_POKE_GROUP=1` 可开）、60s 暴戳限流与历史上限 |
| `patch_turnlog.js` | 结构化回合日志 `turns.jsonl`（V4）：准确统计单回合 `step/start` 步数、耗时、Token、缓存命中、空回与 `silent` 标记 |
| `patch_dedup.js` | `message_id` LRU 200 去重，防止 NapCat 断线重连重推导致重复回复 |
| `patch_prefilter.js` | 群消息前置过滤（V4）：默认 `shadow` 观测；关键词由 `QQBOT_PREFILTER_KEYWORDS` 参数化注入并自动正则转义，`requireAt` 剥离 `@bot` 后仍检查原 `frame.text` 放行 |
| `patch_sessionrot.js` | 会话双阈值轮转与上下文直喂（V4）：事件数+字节数双阈值触发、原子衔接摘要与首回合 KV-cache 友好直喂；`system-prompt/assemble` 钩子在群聊/访客剥离 `dsh-memory:*` 防泄密并裁剪冗余搜索工具；epoch 持久化与旧钩子释放 |
| `patch_stdin_safe.js` | 适配器 `stdin` `EPIPE` 异步错误监听与流状态守卫，消除 `systemctl restart dsh` 退出时未捕获崩溃 |
| `patch_proactive_ctx.js` | 主动关心心跳私聊上下文衔接（V2）：一次性消费 `ops-logs/proactive-pending.json`（多条未读队列、fail-closed 接收人校验、并发替换检测），在 TTL 内按 `QQBOT_OWNER_TITLE` 注入上下文提示 |

### `onebot-adapter.mjs` 侧（9 步，含共用 `patch_vision_v2.js`）

| 补丁 | 作用 |
|---|---|
| `patch_vision_v2.js` | 提取数组消息段（过滤无效本地文件名）与 CQ 字符串（反转义 `&amp;`）中的图片 URL + 负 `reply_id` 支持 |
| `patch_sticker.js` | `{memes:情绪}` 映射本地表情库（别名兜底、防连续重复、仅采常规文件、规范化容器路径前缀）+ `[IMG:...]` 严格路径白名单（线性无回溯正则防嵌套括号与 ReDoS、拦截符号链接逃逸/SSRF 与空标签泄漏） |
| `patch_sticker_empty.js` | 标签无图 / 非法 `[IMG:...]` / 语音失败时整条跳过，绝不把标签原样发到群里 |
| `patch_face.js` / `patch_face_names.js` / `patch_face_table_v2.js` | QQ 170 项内置表情 ID 精确中文映射（修正 17 号断号顺延）+ `mface` 摘要 |
| `patch_steal.js` | 群聊收图（V3）：禁收私聊图与 `sub_type=0` 照片、全格式（PNG/JPG/WebP）超宽截图过滤、按内容 MD5 去重（防 NTQQ `rkey` 轮换重复存图）、满额 FIFO 淘汰 |
| `patch_voice.js` / `patch_voice_mimo.js` | `{voice:文本}` **全异步非阻塞**语音合成（V4，继承 `[IMG]` 路径白名单与空标签清理）：文本与语音混排自动拆分为独立消息，支持直连清理代理环境，可选 MiMo 失败自动降级 `edge-tts` |

---

## 日常开发、测试与运维速查

### 1. 本地运行全套测试

```bash
# 22 步补丁结构/幂等/--reapply/--check + 行为单元测试
node patches/test/run-test.mjs

# 校验本地配置文件与模板渲染
python scripts/render-config.py --validate-only
python ops/qqbot-probes.py --dry-check --persona .rendered/workspace/AGENTS.md
```

### 2. 日常增量更新与配置下发

```bash
# 先演练检查
python scripts/deploy.py deploy --mode update --dry-run

# 常规更新补丁/运维脚本/人格（本地测试 → 远端备份 → 上传 → 远端回归 → 重启 dsh，绝不动 NapCat）
python scripts/deploy.py deploy --mode update

# 修改 config/deploy.config.json 后仅刷新线上配置与服务单元
python scripts/render-config.py
python scripts/deploy.py deploy --mode config-only
```

### 3. 远端常用运维命令（默认路径 `/opt/qq-dsh-bot`）

```bash
# 全链路只读验收（或在本地执行 python scripts/deploy.py verify）
cat /var/lib/qq-dsh-bot/healthcheck-status.txt
qqbot-healthcheck --dry

# 查看回合数、沉默率、延迟与 Token 缓存命中率
qqbot-stats.py --all

# 人格探针回归（换模型或改人格后跑一次）
qqbot-probes.py

# 校验 / 从上游快照重打 22 个补丁
bash /usr/local/lib/qq-dsh-patches/apply_all.sh --check /opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib
bash /usr/local/lib/qq-dsh-patches/apply_all.sh --reapply /opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib

# 扩充/整理表情库
qqbot-sync-stickers.py --dry-run

# 手动演练主动关心心跳
qqbot-heartbeat.py --dry-run --force
```

---

## 安全与运维红线

1. **绝不直接 `docker restart napcat`**：重启 NapCat 会掉 QQ 登录并需要重新扫码。登录失效请执行 `python scripts/deploy.py napcat-login --wait`，走 SSH 隧道访问 `http://127.0.0.1:6099/webui` 重新扫码。
2. **所有服务端口只绑 `127.0.0.1`**：容器 HTTP `3000` → 宿主 `127.0.0.1:13000`、WS `3001`、WebUI `6099`、DSH `3080`，严禁暴露公网。
3. **OneBot 11 强令牌三端同步**：默认在 `config/deploy.config.json` 中保持 `onebot_access_token: "AUTO_GENERATE"`，由 `scripts/render-config.py --init-secrets` 生成 48 位随机令牌并同步渲染到 NapCat `onebot11.json`（及 `onebot11_<BOT_QQ>.json`）、`cordis.patch.yml` 与 `/etc/qq-dsh-bot.env`，切勿单边修改。
4. **`guest_dsh_tools: false` + 沙箱 `workspaceRoot: {{INSTALL_DIR}}/workspace/{{ROOM_SUBDIR}}`**：群内陌生人只能聊天，无法触碰宿主机工具或主人私有记忆。
5. **凭据与连接参数隔离**：本地 `config/deploy.config.json` 与 `.rendered/` 均已被 `.gitignore` 忽略；服务器线上密钥仅存放在 `/etc/qq-dsh-bot.env`（`root:root 0600`），绝不写入仓库或记忆文件。
6. **轻量低内存设计**：健康检查、每日备份、主动关心心跳全部采用 `systemd` oneshot timer，空闲 0 MB 常驻内存开销。

---

## 延伸阅读

- [AI Coding Agent 部署与运维执行手册](AGENTS.md)
- [Linux 0-to-1 部署与排障手册](docs/Linux部署指南.md)
- [配置参数、自定义人格与进阶功能指南](docs/搭建指南.md)
- [能力矩阵与上线验收核对清单](待完善清单.md)
- [上线前生产就绪评审清单（PRR）](docs/prr-checklist.md)
- [社区风格人格写作示例](docs/persona-examples/whale-girl.md)
- [第三方组件与素材许可声明](THIRD-PARTY-NOTICES.md)

---

## 开源许可与素材授权

- 本仓库的源码、补丁脚本、运维脚本、部署编排与配置模板采用 **MIT License** 开源（详见 [`LICENSE`](LICENSE)，Copyright (c) 2026 CnRuQi）。
- 第三方依赖、上游项目及社区静态/动态表情素材遵循各自原有许可条款，详见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)：
  - 社区角色「鲸鱼娘 / DeepSeek 小鲸鱼」设定遵循 **CC BY-NC-SA 4.0**。
  - `preview/` 静态 chibi 预览图与原静态表情素材参考 `yyh-001/dsh-meme` (`dafeiyu-001`)，仅限个人非商业使用。
  - 可选扩充的动态鲸鱼娘 GIF 表情库来自 [DejavuMoe/deepseek_wale_girl](https://github.com/DejavuMoe/deepseek_wale_girl)（**MIT License**，Copyright (c) 2026 Dejavu Moe）。
