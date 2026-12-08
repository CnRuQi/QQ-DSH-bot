# QQ-DSH-bot Linux 0-to-1 部署与运维排障指南

> 本文是面向人类运维者与 AI Agent 的完整技术参考，覆盖从一台全新 Linux 服务器（Debian / Ubuntu / RHEL 系，x86_64 / arm64，1.5 GB 以上内存即可）到 7×24 稳定运行的全链路细节。
> 如果你希望全程由 AI Coding Agent 自动完成，请直接参考根目录 [`AGENTS.md`](../AGENTS.md)。

---

## 一、架构总览与标准目录树

系统由两个核心进程与三个 `systemd` 定时任务构成：
- **DSH Web 服务（`dsh.service`）**：以低权限用户 `dsh` 常驻运行，加载 `dsh-qq-bot@0.6.1` + 22 步幂等补丁链 + 可选 `@jipika/dsh-memory`，监听 `127.0.0.1:3080`。
- **NapCat Docker 容器（`napcat`）**：承载 QQ 协议与 OneBot 11 接口，容器内 HTTP `3000` 映射宿主 `127.0.0.1:13000`、正向 WS `3001` 映射 `127.0.0.1:3001`、WebUI `6099` 映射 `127.0.0.1:6099`。
- **零常驻内存运维套件（systemd timers）**：`qqbot-healthcheck.timer`（定时探活告警）、`qqbot-backup.timer`（每日备份）、`qqbot-heartbeat.timer`（按需主动关心心跳），空闲 0 MB 内存开销。

### 默认服务器目录布局（均可在 `config/deploy.config.json` 中自定义）

```text
/opt/qq-dsh-bot/                          # INSTALL_DIR (QQBOT_BASE_DIR)
├── workspace/                            # DSH 工作区
│   ├── AGENTS.md                         # 渲染部署的机器人运行时人格卡
│   └── room/                             # ROOM_SUBDIR（机器人沙箱房间，含 mood.md 与 memory/）
├── harness/                              # DSH_HOME（profiles/web/cordis.patch.yml 等）
├── ops-logs/                             # turns.jsonl、prefilter.jsonl、rollover/、probes/、proactive-pending.json
├── napcat/
│   ├── config/                           # 挂入容器 /app/napcat/config（onebot11*.json、stickers/、voice/）
│   └── qq/                               # 挂入容器 /app/.config/QQ（QQ 登录态持久化，切勿删除）
└── venv/                                 # 独立 Python 虚拟环境（隔离安装 edge-tts，避免 PEP 668 报错）

/etc/qq-dsh-bot.env                       # 全部环境变量与密钥（root:root 0600）
/var/lib/dsh/                             # dsh 系统用户 HOME 目录
/var/lib/qq-dsh-bot/                      # 健康检查状态与持久化运行态（QQBOT_STATE_DIR）
/var/backups/qq-dsh-bot/                  # 每日全量备份目录（BACKUP_DEST，默认保留 7 份）
/var/log/qq-dsh-bot-backup.log            # 备份日志
/usr/local/lib/qq-dsh-patches/            # 22 步补丁链源码与 apply_all.sh
/usr/local/bin/                           # dsh-apply-patches、mimo-tts.py、qqbot-* 运维脚本
```

---

## 二、推荐方式：自动化 0-to-1 CLI 流水线

本仓库将全部线上配置收口到单一事实来源 `config/deploy.config.json`（已 gitignore），本地只需 Python 3 与 SSH 客户端（Windows / Linux / macOS 通用）：

```bash
# 1. 复制配置模板并填写服务器、QQ、LLM 与人设参数（QQ/群号必须加双引号）
cp config/deploy.config.example.json config/deploy.config.json

# 2. 自动生成 48 位随机 OneBot Token，校验配置并渲染全部模板到 .rendered/
python scripts/render-config.py --init-secrets

# 3. 本地单测 + 配置校验 + 目标机 SSH 预检
python scripts/deploy.py preflight

# 4. 目标 Linux 服务器 0-to-1 环境初始化（幂等，自动装 Node/Docker/edge-tts/DSH/插件/NapCat）
python scripts/deploy.py bootstrap

# 5. 先演练，再首次全量部署（追加 --sync-stickers 可同步 MIT 动态表情库）
python scripts/deploy.py deploy --mode init --dry-run
python scripts/deploy.py deploy --mode init --sync-stickers

# 6. 通过 SSH 隧道扫码登录 NapCat 并自动同步 onebot11_<BOT_QQ>.json
python scripts/deploy.py napcat-login --wait

# 7. 全链路只读验收（输出 PASS/WARN/FAIL）
python scripts/deploy.py verify
```

> 跨平台薄封装：`bash scripts/deploy.sh <子命令>`（Linux/macOS）与 `.\scripts\deploy.ps1 <子命令>`（Windows）会自动透传至 `scripts/deploy.py`。

---

## 三、手动部署与底层原理拆解

以下拆解与 `scripts/bootstrap-server.sh`、`scripts/deploy.py` 的行为完全一致，便于理解底层原理或手动排查环境问题。

### 3.1 基础依赖检查与安装

1. **Node.js**：必须满足 **`^22.19.0 || >=24.2.0`**（严禁使用 `24.0.x` / `24.1.x`，存在静默退出缺陷）。若通过 `nvm` 或自定义路径安装，务必将 `node` 与 `dsh` 软链到 `/usr/local/bin/`，确保 `systemd` 服务可见绝对路径。
2. **Docker**：用于运行 `mlikiowa/napcat-docker:latest` 容器。
3. **Python 3 + 独立 venv（`edge-tts`）**：现代 Debian 12+ / Ubuntu 24.04+ 启用了 PEP 668（禁止直接 `pip install` 写入系统 Python），因此使用 `/opt/qq-dsh-bot/venv` 隔离安装 `edge-tts`，并在 `/etc/qq-dsh-bot.env` 中配置 `QQBOT_EDGE_TTS_BIN=/opt/qq-dsh-bot/venv/bin/edge-tts`。

### 3.2 专用低权限系统用户与目录树（必做）

Agent 执行 Shell 工具的权限等于运行 `dsh` 进程的 Linux 用户权限，**严禁以 `root` 运行 `dsh`**：

```bash
sudo useradd --system --create-home --home-dir /var/lib/dsh --shell /usr/sbin/nologin dsh
sudo install -d -o dsh -g dsh -m 750 \
  /opt/qq-dsh-bot /opt/qq-dsh-bot/workspace /opt/qq-dsh-bot/workspace/room \
  /opt/qq-dsh-bot/harness /opt/qq-dsh-bot/ops-logs /opt/qq-dsh-bot/ops-logs/rollover
sudo install -d -m 755 \
  /opt/qq-dsh-bot/napcat/config /opt/qq-dsh-bot/napcat/config/stickers \
  /opt/qq-dsh-bot/napcat/config/voice /opt/qq-dsh-bot/napcat/qq \
  /var/lib/qq-dsh-bot /var/backups/qq-dsh-bot /usr/local/lib/qq-dsh-patches
```

### 3.3 安装 DSH、锁版本插件与 22 步补丁链

```bash
# 全局安装 DSH
npm i -g @deepseek-ai/dsh
command -v dsh   # 确认路径在 /usr/local/bin/dsh 或按实际填入 server.dsh_bin

# 以 dsh 用户初始化 web profile（必须显式传递 HOME 与 DSH_HOME）
sudo -u dsh env HOME=/var/lib/dsh DSH_HOME=/opt/qq-dsh-bot/harness \
  /usr/local/bin/dsh plugin --profile web add github:arrow1031/dsh-qq-bot#v0.6.1

# 可选：长期记忆插件 @jipika/dsh-memory 与图像规范化库 sharp
sudo -u dsh env HOME=/var/lib/dsh DSH_HOME=/opt/qq-dsh-bot/harness \
  /usr/local/bin/dsh plugin --profile web add @jipika/dsh-memory
```

> **锁版本原则**：生产环境务必锁定 `dsh-qq-bot` 版本标签（如 `v0.6.1`），不要追踪 `main` 分支，防止上游变动破坏 22 步补丁锚点。

将本仓 `patches/` 部署至 `/usr/local/lib/qq-dsh-patches/`，并将 `ops/dsh-apply-patches` 安装至 `/usr/local/bin/dsh-apply-patches`（`chmod 755`），之后每次 `dsh.service` 启动前都会经由 `ExecStartPre` 自动校验并幂等打齐 22 个补丁：

```bash
bash /usr/local/lib/qq-dsh-patches/apply_all.sh --reapply \
  /opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib
bash /usr/local/lib/qq-dsh-patches/apply_all.sh --check \
  /opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib
```

### 3.4 部署渲染后的配置与 `systemd` 单元

由 `scripts/render-config.py` 渲染至 `.rendered/` 的文件与服务器目标路径一一对应：

| 本地渲染产物（`.rendered/`） | 目标服务器路径 | 权限与归属 |
|---|---|---|
| `config/dsh.env` | `/etc/qq-dsh-bot.env` | `root:root 0600` |
| `config/cordis.patch.yml` | `/opt/qq-dsh-bot/harness/profiles/web/cordis.patch.yml` | `dsh:dsh 0640` |
| `config/dsh-memory-settings.json` | `/opt/qq-dsh-bot/harness/profiles/web/data/dsh-memory/settings.json` | `dsh:dsh 0640` |
| `config/onebot11.json` | `/opt/qq-dsh-bot/napcat/config/onebot11.json` | `0640` |
| `workspace/AGENTS.md` | `/opt/qq-dsh-bot/workspace/AGENTS.md` | `dsh:dsh 0644` |
| `systemd/dsh.service` 及 6 个 `qqbot-*.{service,timer}` | `/etc/systemd/system/` | `root:root 0644` |

`dsh.service` 核心设计要点（已内置于 `ops/systemd/dsh.service.template`）：
- `Type=exec`（而非 `simple`）：启动二进制缺失或配置异常时能立刻捕获真实错误。
- `ExecStartPre=/usr/local/bin/dsh-apply-patches`：每次启动前自动确保 22 步补丁齐全。
- `EnvironmentFile=-/etc/qq-dsh-bot.env` 与 `Environment=DSH_ENV_FILE=/etc/qq-dsh-bot.env`：统一加载密钥与路径配置。
- `ExecStart=/usr/local/bin/dsh --profile web --no-open`：无头服务端禁用打开浏览器。
- `ProtectSystem=full`、`NoNewPrivileges=true`、`PrivateTmp=true` 与参数化 `ProtectHome`：若 `install_dir` 在 `/opt/...` 下则启用 `ProtectHome=true`；若用户刻意安装在 `/home/...` 下则自动调整为 `false` 避免误拦。

启用服务与定时器：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now dsh qqbot-backup.timer qqbot-healthcheck.timer qqbot-heartbeat.timer
sudo journalctl -u dsh -n 50 --no-pager
```

### 3.5 启动 NapCat 容器（严格仅绑定 `127.0.0.1`）

```bash
docker run -d --name napcat --restart=always \
  -e NAPCAT_UID=$(id -u dsh) -e NAPCAT_GID=$(id -g dsh) \
  -p 127.0.0.1:13000:3000 \
  -p 127.0.0.1:3001:3001 \
  -p 127.0.0.1:6099:6099 \
  -v /opt/qq-dsh-bot/napcat/config:/app/napcat/config \
  -v /opt/qq-dsh-bot/napcat/qq:/app/.config/QQ \
  mlikiowa/napcat-docker:latest
```

> **安全红线**：
> - `13000`、`3001`、`6099` **必须带 `127.0.0.1:` 前缀**，严禁暴露公网。
> - `/opt/qq-dsh-bot/napcat/qq:/app/.config/QQ` 必须持久化挂载，否则容器重建后登录态丢失。
> - 容器已存在且正在运行时，**绝不要执行 `docker restart napcat`**。

### 3.6 通过 SSH 隧道扫码登录与三端令牌同步

1. 提取 WebUI 登录 Token（推荐直接运行本机 `python scripts/deploy.py napcat-login --wait`）：
   ```bash
   docker logs napcat 2>&1 | grep -i token | tail -n 10
   ```
2. 在**本机电脑**建立 SSH 端口转发（不要把 `6099` 对公网开放）：
   ```bash
   ssh -p 22 -i ~/.ssh/id_ed25519 -N -L 6099:127.0.0.1:6099 root@<你的服务器IP>
   ```
3. 在本机浏览器打开 **`http://127.0.0.1:6099/webui`**，输入上一步提取的 Token，用**专用 QQ 小号**扫码登录。
4. 扫码成功后，NapCat 会按登录的小号 QQ 生成 `/opt/qq-dsh-bot/napcat/config/onebot11_<BOT_QQ>.json`。`deploy.py napcat-login --wait` 会自动将带强随机 `ONEBOT_ACCESS_TOKEN` 的配置同步到该文件，确保以下三处令牌 100% 一致：
   - NapCat `onebot11.json` 及 `onebot11_<BOT_QQ>.json`（HTTP 服务端与正向 WS 服务端 `token`）；
   - `/opt/qq-dsh-bot/harness/profiles/web/cordis.patch.yml`（`onebot.accessToken`）；
   - `/etc/qq-dsh-bot.env`（`ONEBOT_ACCESS_TOKEN`）。
5. 确认 `dsh` 日志出现连接成功：
   ```bash
   sudo systemctl restart dsh
   sudo journalctl -u dsh -f | grep -i qqbot
   ```

---

## 四、验收测试清单

```bash
# 1. 本机一键跑全链路远端验收（PASS/WARN/FAIL）
python scripts/deploy.py verify

# 2. 远端人格探针检查
qqbot-probes.py --dry-check
qqbot-probes.py

# 3. 视觉接口独立自检（远端已部署至 /usr/local/bin/qqbot-test-vision.py）
qqbot-test-vision.py --env-file /etc/qq-dsh-bot.env
# 或在本机直接读取配置自检：
python scripts/test_vision.py --config config/deploy.config.json
```

在 QQ 中使用 `owner_qq` 私聊机器人：
1. 发 `#status` → 应返回 OneBot 连接状态与当前会话信息。
2. 发 `用工具告诉我，你现在房间里有哪些文件` → 应正常调用沙箱文件工具并仅访问 `/opt/qq-dsh-bot/workspace/room`。
3. 发一张图片 → 应能自然识别画面内容回复。

---

## 五、常见故障排查手册

### 1. 机器人突然离线 / QQ 掉线
- **切勿直接 `docker restart napcat`**（会彻底清空登录态）。
- 先查状态与日志：
  ```bash
  qqbot-healthcheck --dry
  docker logs --tail 80 napcat
  sudo journalctl -u dsh -n 80 --no-pager
  ```
- 若确认是第三方 QQ 协议风控下线或凭证失效，执行 `python scripts/deploy.py napcat-login --wait`，通过本机 SSH 隧道打开 `http://127.0.0.1:6099/webui` 重新扫码，最后确认 `systemctl is-active dsh` 为 `active`。

### 2. OneBot 返回 HTTP 401 或 WS 反复断开
- 绝大多数原因是三端 `ONEBOT_ACCESS_TOKEN` 不同步，或 NapCat 扫码后生成了旧的 `onebot11_<BOT_QQ>.json` 覆盖了默认配置。
- 修复方式：在本机确认 `config/deploy.config.json` 已填入正确的 `qq.bot_qq`，运行：
  ```bash
  python scripts/render-config.py
  python scripts/deploy.py deploy --mode config-only
  ```

### 3. LLM 返回 HTTP 401 / 超时 / 需代理访问
- `qqbot-healthcheck --dry` 会明确区分 `auth_error(401)`（Key 无效或余额不足）与网络超时。
- 若服务器所在网络需要本地代理访问模型接口，在 `config/deploy.config.json` 中设置 `network.proxy_enabled: true`、`http_proxy`、`https_proxy`（如有托管代理服务可填 `proxy_service_name`），重新执行 `render-config.py` 与 `deploy.py deploy --mode config-only`。

### 4. 补丁缺失或升级 `dsh-qq-bot` 后异常
```bash
bash /usr/local/lib/qq-dsh-patches/apply_all.sh --check \
  /opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib

# 若缺失，执行 --reapply 从纯净快照重打（失败自动回滚）
bash /usr/local/lib/qq-dsh-patches/apply_all.sh --reapply \
  /opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib
sudo systemctl restart dsh
```

### 5. 看图失效或语音发不出
- **看图**：检查 `llm.default_model` 是否支持图片多模态；若是纯文本模型，在 `config/deploy.config.json` 中将 `llm.vision_native` 设为 `false`，并填写独立的 `vision_base_url`、`vision_api_key`、`vision_model`，在远端运行 `qqbot-test-vision.py --env-file /etc/qq-dsh-bot.env`（或本机运行 `python scripts/test_vision.py --config config/deploy.config.json`）验证。
- **语音**：检查 `/opt/qq-dsh-bot/venv/bin/edge-tts --version` 是否可执行；若配置了 MiMo 音色复刻但报错，留空 `voice.mimo_api_key` 即可纯走零密钥 `edge-tts`。

---

## 六、WSL2 本地试跑说明（可选）

如果暂时没有云服务器，可在 Windows WSL2（需在 `/etc/wsl.conf` 开启 `systemd=true` 并安装 Docker Desktop WSL 集成）中测试：
- **不要**将 `install_dir` 放在 `/mnt/c/...`（跨文件系统权限与性能均差），保持默认 `/opt/qq-dsh-bot`；
- WSL2 中端口 `127.0.0.1:3080` 与 `127.0.0.1:6099` 默认转发到宿主机 Windows 浏览器，可直接访问 `http://127.0.0.1:6099/webui` 完成扫码；
- 长期 7×24 运行仍推荐部署在独立 Linux VPS 上。

---

## 七、安全与成本提示

1. **入口鉴权边界**：`cordis.patch.yml` 中的 `private.allow` 与 `auth.owners` 必须严格只放信任账号；非受信群聊务必保持 `guestDshTools: false`，避免陌生人触发 Shell 或文件工具。
2. **群聊频率控制**：`group.requireAt: false`（读空气模式）已默认配合 `30s` 群聊静默窗口合并与 `[SILENT]` 守卫控制成本；若群极其活跃，可将 `qq.group_require_at` 设为 `true`（仅 `@机器人` 或回复触发），或在观察数日 `qqbot-stats.py --all` 误杀率后将 `behavior.prefilter` 从 `shadow` 切换为 `on`。
3. **上游维护注意**：`dsh-qq-bot` 已声明封版维护，请务必锁定 `server.dsh_qq_bot_version: "0.6.1"`，依靠本仓 22 步补丁链与测试套件保障稳定性。
