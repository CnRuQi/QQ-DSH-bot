# QQ-DSH-bot — AI Coding Agent 部署与运维执行手册（Agent Playbook）

> [!CAUTION]
> **身份边界声明（严禁人格劫持）**
> 本文件是**面向 AI Coding Agent（Claude Code / Cursor / Codex / Antigravity 等）的工程部署与运维操作手册**。
> 请以专业运维与全栈工程师身份严格执行本文流程，**绝不要扮演 QQ 机器人角色**。
> QQ 机器人的运行时人格模板位于 `workspace/AGENTS.md.template`（及 `workspace/presets/assistant.md.template`），仅由 `scripts/render-config.py` 渲染至 `.rendered/workspace/AGENTS.md` 后部署到目标 Linux 服务器的 `{{INSTALL_DIR}}/workspace/AGENTS.md`。

---

## 1. 任务目标与仓库契约

本仓库用于在任意全新的 Linux 服务器（Debian / Ubuntu / RHEL 系，x86_64 / arm64，1.5 GB 以上内存即可）从 0 到 1 部署并运维基于 **DeepSeek Harness (DSH)** + **NapCat (OneBot 11)** + **`dsh-qq-bot@0.6.1`** + **22 步幂等补丁链** 的 7×24 QQ Agent。

### 关键文件边界（必须遵守）

| 路径 | 角色 | Agent 操作权限 |
|---|---|---|
| `config/deploy.config.example.json` | 单一事实来源（SSOT）配置模板 | 只读参考，不要把真实密钥/IP/QQ 写入此文件 |
| `config/deploy.config.json` | 本次部署的真实配置文件（已 gitignore） | 从模板复制并按用户回答填写 |
| `.rendered/` | 本地渲染产物目录（已 gitignore） | 仅由 `scripts/render-config.py` 自动生成，勿手改 |
| `config/*.template`、`ops/systemd/*.template`、`workspace/*.template` | 配置/服务/人格模板 | 常规部署不需修改；仅在用户明确要求定制模板结构时修改 |
| `patches/` | 22 步幂等补丁链与测试套件 | 常规部署严禁修改 |
| `scripts/` | 渲染、初始化、部署、扫码引导、验收脚本 | 严格按下方 Stage 0–4 顺序调用 |

---

## 2. 安全与运维红线（不可违背）

1. **绝不对已登录的 NapCat 执行 `docker restart napcat` 或重建容器**：重启容器会导致 QQ 掉线并需要重新扫码。遇到登录失效时，先诊断日志，再通过 SSH 隧道重新扫码。
2. **所有服务端口一律仅绑定 `127.0.0.1`**：DSH Web（默认 `3080`）、NapCat HTTP（宿主 `13000` → 容器 `3000`）、NapCat 正向 WS（`3001`）、NapCat WebUI（`6099`）严禁绑定 `0.0.0.0` 或暴露公网。
3. **OneBot 11 强令牌三端严格同步**：`onebot_access_token` 由 `render-config.py --init-secrets` 自动生成 48 位随机十六进制串并同步渲染进 `onebot11.json`、`cordis.patch.yml` 与 `/etc/qq-dsh-bot.env`。切勿手动单边修改其中任意一端。
4. **最小权限与访客隔离**：`dsh` 必须以低权限系统用户（默认 `dsh`）运行；工作区沙箱限定在 `{{INSTALL_DIR}}/workspace/{{ROOM_SUBDIR}}`；非受信群聊保持 `qq.guest_dsh_tools: false`；`/etc/qq-dsh-bot.env` 权限固定 `root:root 0600`。
5. **零密钥/零隐私落库**：严禁将真实服务器 IP、SSH 私钥、API Key、OneBot Token、个人 QQ/群号写入任何 git 追踪文件；也不要在终端日志或对话回复中反复回显完整 API Key 与 Token。

---

## 3. 标准 0-to-1 部署流水线（Stage 0 – Stage 4）

当用户说“帮我把这个项目部署到我的 Linux 服务器”时，按以下五个阶段顺序执行，每完成一个阶段向用户汇报清晰结果后再进入下一阶段。

### Stage 0：采集用户参数并生成 `config/deploy.config.json`

先检查本机是否存在 `config/deploy.config.json`。若不存在，先阅读 `config/deploy.config.example.json`，然后**一次性**向用户收集以下必填与可选参数（不要分十轮零碎追问）：

#### 必填参数清单

| 分组 | 字段名 | 说明与默认值 |
|---|---|---|
| 服务器连接 | `server.host` | 目标 Linux 服务器公网 IP 或域名 |
| 服务器连接 | `server.ssh_port` | SSH 端口，默认 `22` |
| 服务器连接 | `server.ssh_user` | SSH 登录用户，默认 `"root"`（若为普通用户，同时把 `server.use_sudo` 设为 `true`） |
| 服务器连接 | `server.ssh_key_path` | 本机 SSH 私钥路径，默认 `"~/.ssh/id_ed25519"` |
| QQ 身份 | `qq.owner_qq` | 主人 QQ 号（**必须是 JSON 字符串**，例如 `"100000001"`） |
| QQ 身份 | `qq.owner_nickname` | 主人常用昵称，默认 `"Owner"` |
| QQ 身份 | `qq.allow_groups` | 允许机器人进入的 QQ 群号数组（**字符串数组**，可先填 `[]` 仅私聊） |
| LLM 模型 | `llm.base_url` | OpenAI 兼容接口地址，例如 `"https://api.deepseek.com/v1"` |
| LLM 模型 | `llm.api_key` | 模型 API Key |
| LLM 模型 | `llm.default_model` | 默认对话模型 ID（建议支持图片多模态，如纯文本模型请同时询问视觉配置） |
| 机器人人格 | `persona.preset` | `"companion"`（默认陪伴型）/ `"assistant"`（简洁助手型）/ 自定义文件路径填 `persona.custom_file` |
| 机器人人格 | `persona.bot_name` / `persona.owner_title` | 机器人名字（默认 `"小鲸鱼"`）与对主人的称呼（默认 `"主人"`） |

#### 常用可选项（用户未指定时保留模板默认值即可）

- `server.install_dir`（默认 `"/opt/qq-dsh-bot"`）、`server.room_subdir`（默认 `"room"`）
- `qq.bot_qq`（首次部署若暂未登小号可留空 `""`，Stage 3 扫码后自动获取并同步）
- `qq.allow_private`（默认 `[]` 时渲染器会自动确保包含 `owner_qq`；如需额外允许其他私聊 QQ 可追加）
- `qq.group_require_at`（`false`=群聊开启读空气自动插话，`true`=仅 `@机器人` 或回复时触发）
- `qq.onebot_access_token`（**保持 `"AUTO_GENERATE"`**，由 Stage 1 自动生成 48 位随机强令牌）
- `llm.extra_models`（额外可选模型列表，供聊天内 `/model` 切换）、`llm.vision_native`（默认 `true`；若主模型不支持看图，可关闭并填写 `vision_base_url` / `vision_api_key` / `vision_model`）
- `network.proxy_enabled`（默认 `false`；仅在服务器需代理访问 LLM/外网时开启并填 `http_proxy` / `https_proxy` / 可选 `proxy_service_name`）
- `voice.edge_tts_voice`（默认 `"zh-CN-XiaoyiNeural"`，零密钥开箱可用；如需 MiMo 音色复刻再填 `mimo_api_key` / `mimo_tts_url` / `mimo_tts_model` / `mimo_voice_ref`）
- `behavior.enable_schedule_tool`（默认 `false`，需在 QQ 内设定时提醒时改 `true`）
- `proactive.enabled`（默认 `false`，稳定运行后可按需开启主动私聊关心）
- `ops.alert_webhook_url`（默认 `""`，可填 Bark / 飞书 / 钉钉 Webhook 作为 NapCat 离线时的兜底告警通道）
- `persona.bot_nickname`、`persona.aliases`、`persona.favorite_number`、`persona.other_bot_names`

#### 参数落盘动作

1. 将 `config/deploy.config.example.json` 复制为 `config/deploy.config.json`。
2. 填入用户提供的参数，确保所有 QQ 号与群号均为字符串类型，且 `qq.onebot_access_token` 为 `"AUTO_GENERATE"`（或用户指定的 32 位以上强随机串）。

---

### Stage 1：渲染配置与本地预检

依次执行以下命令（Windows PowerShell 与 Linux/macOS Bash 通用，如系统命令为 `python3` 请替换 `python`）：

```bash
# 1. 自动生成强随机 OneBot Token，校验配置合法性，并将全部模板渲染至 .rendered/
python scripts/render-config.py --init-secrets

# 2. 本地预检：运行 22 步补丁单测、校验配置完整性、检测目标服务器 SSH 连通性
python scripts/deploy.py preflight
```

> 若暂未配置 SSH 仅想做本地校验，可先跑 `python scripts/deploy.py preflight --offline` 与 `python scripts/render-config.py --validate-only`。
> 如需校验渲染后的人格文件静态规则，可执行：
> ```bash
> python ops/qqbot-probes.py --dry-check --persona .rendered/workspace/AGENTS.md
> ```

**放行条件**：`render-config.py` 与 `deploy.py preflight` 均返回退出码 `0`，且 `.rendered/` 无未解析的 `{{...}}` 占位符。若失败，先修复 `config/deploy.config.json` 或 SSH 权限问题，严禁带错继续。

---

### Stage 2：服务器 0-to-1 初始化与首次部署

#### 2.1 初始化服务器环境（幂等，仅首次或重装依赖时执行）

```bash
python scripts/deploy.py bootstrap
```

该步骤会在目标 Linux 服务器上幂等执行 `scripts/bootstrap-server.sh`：
- 检查 OS、架构与内存，安装基础工具包；
- 安装合规版本 Node.js（`^22.19.0 || >=24.2.0`，避开 24.0/24.1 缺陷）并软链 `node`/`dsh` 到 `BIN_DIR`（默认 `/usr/local/bin`）；
- 安装 Docker、创建 `{{INSTALL_DIR}}/venv` 隔离安装 `edge-tts`（避免 PEP 668 冲突）；
- 创建低权限系统用户（默认 `dsh`）及完整目录树；
- 安装 `@deepseek-ai/dsh`、锁版本 `dsh-qq-bot@0.6.1`（及按配置安装 `@jipika/dsh-memory`、`sharp`）；
- **仅当 NapCat 容器不存在时**，创建纯 `127.0.0.1` 端口映射的 NapCat 容器（绝不重启已有容器）。

#### 2.2 首次全量部署

先做演练检查（推荐），确认无误后执行首次部署：

```bash
# 演练检查（不改线上）
python scripts/deploy.py deploy --mode init --dry-run

# 正式首次部署（如需同时拉取 MIT 动态鲸鱼娘表情库，追加 --sync-stickers）
python scripts/deploy.py deploy --mode init --sync-stickers
```

> 跨平台薄封装同样可用：Linux/macOS 可用 `bash scripts/deploy.sh deploy --mode init`，Windows 可用 `.\scripts\deploy.ps1 deploy --mode init`。

该步骤会自动完成：远端备份 → 上传补丁/运维脚本/渲染后的配置文件与 `workspace/AGENTS.md`/systemd 单元 → 清除 CRLF → 写入 `/etc/qq-dsh-bot.env`（`chmod 600`）与 `cordis.patch.yml` / `onebot11.json` → 远端补丁回归测试与 `apply_all.sh --reapply` + `--check` → 注册并启用 `dsh.service` 与备份/体检/心跳 timers → 启动 `dsh`（**绝不动 NapCat 容器**）。

---

### Stage 3：引导用户通过 SSH 隧道完成 NapCat QQ 扫码登录

这是**唯一需要人工介入的环节**（手机 QQ 扫码登录专用小号）：

```bash
python scripts/deploy.py napcat-login --wait
```

执行后，Agent 应把脚本输出的以下操作指引清晰转达给用户：
1. **务必使用专用 QQ 小号**（不要用主力大号，第三方协议存在风控可能）。
2. 在用户本机新开一个终端，运行脚本给出的 SSH 端口转发命令（形如 `ssh -p <SSH_PORT> -i <SSH_KEY> -N -L 6099:127.0.0.1:6099 <SSH_USER>@<HOST>`）。
3. 本机浏览器打开 `http://127.0.0.1:6099/webui`，填入脚本提取的 NapCat WebUI Token，用手机 QQ 扫码登录。
4. 登录成功后，`napcat-login --wait` 会通过 `get_login_info` 检测到在线状态，并自动将带 `ONEBOT_ACCESS_TOKEN` 的配置同步到 `onebot11_<BOT_QQ>.json`。
5. 若 `config/deploy.config.json` 中原先 `qq.bot_qq` 留空，将获取到的实际小号 QQ 填回 `qq.bot_qq`，重新运行一次 `python scripts/render-config.py` 与 `python scripts/deploy.py deploy --mode config-only` 使 `BOT_QQ` 全链路生效（仅重启 `dsh`，**绝不重启 NapCat**）。

---

### Stage 4：端到端验收测试

#### 4.1 自动化远端全链路验收

```bash
python scripts/deploy.py verify
```

脚本会在远端只读运行 `scripts/verify-deployment.sh`（部署为 `/usr/local/bin/qqbot-verify-deployment.sh`），逐项输出 `PASS` / `WARN` / `FAIL`：
- `dsh.service` 与 3 个 systemd timers（`qqbot-backup.timer`、`qqbot-healthcheck.timer`、`qqbot-heartbeat.timer`）运行状态；
- 22 步补丁 `apply_all.sh --check` 全部齐备；
- 监听端口安全核查（`3080`/`6099`/`13000`/`3001` 仅监听 `127.0.0.1`，无 `0.0.0.0` 暴露）；
- `/etc/qq-dsh-bot.env` 权限 `0600`、`guestDshTools: false` 检查；
- NapCat OneBot 鉴权连通与 QQ 在线状态；
- LLM / 视觉接口与 `edge-tts` 可用性。

> 可选：在服务器上运行 `qqbot-probes.py`（或 `--dry-check`）验证人格合规与沉默守卫；在服务器上运行 `qqbot-test-vision.py --env-file /etc/qq-dsh-bot.env`（或本机运行 `python scripts/test_vision.py --config config/deploy.config.json`）单独验收视觉接口。

#### 4.2 引导用户进行 QQ 实聊验收

自动化验收全绿后，请用户在 QQ 中完成以下 3 项快速实测：
1. **私聊通路**：用 `owner_qq` 给机器人小号私聊发送 `#status`，确认返回连接状态与会话信息。
2. **沙箱工具**：私聊发送“看看你房间里有什么文件”，确认机器人能正常使用文件工具且活动范围限定在 `{{INSTALL_DIR}}/workspace/{{ROOM_SUBDIR}}`。
3. **多媒体与群聊（如已配群）**：发送一张图片验证看图回复；在白名单群发送无关闲聊验证读空气沉默（不乱刷屏且不泄露 `[SILENT]` 暗号），再 `@机器人` 验证快响与访客工具隔离。

---

## 4. 日常运维与增量更新指令

| 运维场景 | 执行命令 | 说明 |
|---|---|---|
| 更新补丁、运维脚本或人格 | `python scripts/deploy.py deploy --mode update` | 本地单测 → 远端备份 → 同步文件 → 远端回归与 `--reapply` → 重启 `dsh`（不动 NapCat） |
| 仅变更配置（换模型/加群/调节流/开关心跳） | 编辑 `config/deploy.config.json` → `python scripts/render-config.py` → `python scripts/deploy.py deploy --mode config-only` | 同步渲染并下发 `env`/`cordis.patch.yml`/`AGENTS.md`/systemd，仅重启 `dsh` |
| 演练检查变更影响 | 在 `deploy` 后加 `--dry-run` | 不修改远端状态 |
| 仅更新文件暂不重启服务 | 在 `deploy` 后加 `--skip-restart` | 适合分批变更 |
| 远端只读健康检查 | `ssh ... "qqbot-healthcheck --dry"` | 只读探活，不修改状态文件 |
| 查看最近健康状态 | `ssh ... "cat /var/lib/qq-dsh-bot/healthcheck-status.txt"` | 查看 NapCat / DSH / 模型 / 代理状态 |
| 查看运行与 Token 统计 | `ssh ... "qqbot-stats.py --all"` | 查看回合数、沉默率、延迟、缓存命中、prefilter 统计 |
| 人格探针回归 | `ssh ... "qqbot-probes.py"` | 换模型或改人格后跑一次 |
| 扩充/清洗表情库 | `ssh ... "qqbot-sync-stickers.py --dry-run"` | 去掉 `--dry-run` 执行实际同步与隐私截图隔离 |
| 手动演练主动关心心跳 | `ssh ... "qqbot-heartbeat.py --dry-run --force"` | 不实际发消息，检查触发条件与文案 |
| 校验/重打 22 步补丁 | `ssh ... "bash /usr/local/lib/qq-dsh-patches/apply_all.sh --check /opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib"` | 改为 `--reapply` 可从纯净上游快照重置并重打（失败自动回滚） |

---

## 5. 故障快速定位决策树

- **QQ 机器人突然不回消息**：先运行 `python scripts/deploy.py verify` 或远端 `qqbot-healthcheck --dry` → 若提示 NapCat 离线，查看 `docker logs --tail 80 napcat`，确认掉线后执行 `python scripts/deploy.py napcat-login --wait` 重新扫码（**严禁 `docker restart napcat`**）。
- **OneBot 返回 401 / 断连**：检查 `onebot11.json`（及 `onebot11_<BOT_QQ>.json`）、`cordis.patch.yml`、`/etc/qq-dsh-bot.env` 三处令牌是否一致；直接运行 `python scripts/render-config.py` + `python scripts/deploy.py deploy --mode config-only` 重新对齐。
- **LLM 返回 401 / 超时**：检查 `config/deploy.config.json` 的 `llm.base_url` / `llm.api_key` / `llm.default_model` 及账户余额；若服务器需走代理，配置 `network.proxy_enabled: true` 与代理地址后重新下发。
- **看图不生效**：在服务器上执行 `qqbot-test-vision.py --env-file /etc/qq-dsh-bot.env`（或本机执行 `python scripts/test_vision.py --config config/deploy.config.json`）检查多模态接口；若主模型不支持图像输入，设置 `llm.vision_native: false` 并填写独立的 `vision_base_url`/`vision_api_key`/`vision_model`。
- **升级上游 `dsh-qq-bot` 后功能异常**：不要在生产追 `main` 分支，保持 `server.dsh_qq_bot_version` 锁版本（默认 `"0.6.1"`），并执行 `apply_all.sh --reapply`。

更多底层原理与手动配置参考，请参阅 [`docs/Linux部署指南.md`](docs/Linux部署指南.md) 与 [`docs/搭建指南.md`](docs/搭建指南.md)。
