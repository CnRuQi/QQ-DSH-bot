# QQ-DSH-bot 上线前生产就绪评审清单（PRR Checklist）

> 本文依据 `ai-fullstack-prr` 六层防御规范编写，适用于个人与开源自托管发布场景，聚焦确定性自动化验证与可落地的上线前自查/实操演练。
> 状态定义严格区分：**`VERIFIED PASS`**（已执行并观测到通过输出）、**`NOT RUN`**（缺少外部扫描器或未在当前环境运行）、**`MANUAL CHECK`**（需在真实目标 Linux 服务器或发布前人工核验）、**`N/A`**（不适用，附明确技术理由）。绝不为未执行项伪造 `PASS`。

---

## 一、项目范围与风险分级定位

| 维度 | 分类结论与显式假设 |
|---|---|
| **项目规模（Scale）** | **个人 / 公开自托管开源项目 MVP（`Personal / Public MVP`）**，通过 GitHub 公开发布 `v1.0.0` 供他人自托管部署 |
| **变更风险级别（Change Risk Tier）** | **Tier 2 / Tier 3 混合**：核心补丁与运维逻辑属 Tier 2；凭据隔离（`/etc/qq-dsh-bot.env`）、Docker 容器与 `127.0.0.1` 网络边界、GitHub Actions CI/CD、AI Agent Shell/文件工具与访客权限隔离（`guestDshTools: false` + 沙箱 `workspaceRoot`）命中 **Tier 3 高危红线** |
| **目标使用范围（Target Markets）** | 中国大陆及全球个人自托管 Linux 用户（默认纯 `127.0.0.1` 私有实例，非公网多租户 SaaS）；若部署者自行对外开放服务或商用，需自行履行属地合规义务 |
| **当前评审边界假设** | 本地开发环境可运行 `preflight_scan.py`、补丁与行为单测、语法/模板渲染与干跑校验；本机未安装 `gitleaks`、`semgrep`、`trivy`、`osv-scanner`、`syft`、`ruff`、`vulture` 等外部扫描器，且当前不直连真实线上生产机，相关检查诚实标记为 `NOT RUN` 或 `MANUAL CHECK` |

---

## 二、确定性自动门禁基线

发版与日常变更前执行以下确定性门禁命令（配套 40 位 Commit SHA 锁定的 GitHub Actions 模板见 [`docs/ci.yml.example`](ci.yml.example)，具备 `workflow` 权限或在 GitHub 网页端复制到 `.github/workflows/ci.yml` 后即可在线启用）：

```bash
# 1. PRR 零依赖静态预检（实测结果：files_scanned=36, sourcemaps_found=0, P0=0, P1=0）
python <ai-fullstack-prr>/scripts/preflight_scan.py . --json

# 2. 22 步幂等补丁链 + 31 项行为/安全/边界单测（跨平台 + Linux Bash 回归）
node patches/test/run-test.mjs
bash patches/test/run-test.sh

# 3. 占位符负例拦截（必须失败拒收默认占位符）
python scripts/render-config.py --config config/deploy.config.example.json --validate-only

# 4. 脚本语法、JSON 与渲染干跑校验
#    - 所有 .sh / ops Bash 脚本：bash -n
#    - 所有 .py 脚本：python -m py_compile / ast.parse
#    - 所有 .json 文件：json.load
#    - 临时配置渲染 + ops/qqbot-probes.py --dry-check
```

---

## 三、六层防御检查矩阵（Layer 1 – Layer 6）

### Layer 1：代码卫生与素材版权（Code & Asset Hygiene）

| 检查项 | 级别 | 当前状态 | 证据 / 缺失原因 / 落地要求 |
|---|---|---|---|
| 消除静默吞异常（`MAINT-SILENT-CATCH`） | P1 | `VERIFIED PASS` | 已将 `patches/patch_vision_v2.js`（10 处）、`ops/*.py`（13 处）、`scripts/*.py`（3 处，含 `deploy.py`/`sync-stickers.py`/`test_vision.py`）全部改为具名异常显式处理；实跑 `preflight_scan.py . --json` 输出 `files_scanned=36, sourcemaps_found=0, P0=0, P1=0, findings=[]` |
| 全仓无 BOM UTF-8、纯 LF 与零临时文件残留 | P1 | `VERIFIED PASS` | Phase 3 独立验收确认全部文本文件 0 BOM、0 CRLF，无 `.rendered/`/`deploy.config.json`/`__pycache__/` 残留 |
| 后端 Python 死代码与风格检查（`ruff` / `vulture`） | P1 | `NOT RUN` | 本机未安装 `ruff` 与 `vulture`，建议在本地或后续 CI 中补跑 |
| 前端 Bundle / 公开 `.map` Source Map / 商业字体授权 | P0 | `N/A` | 本仓库为纯 Node/Python/Shell 后端与运维工程，无前端构建产物、无 `.map` 文件、无 `@font-face` 或光栅化商业字体分发 |
| 静态预览图 `preview/*.jpg` 版权边界与非商用声明 | P1 | `MANUAL CHECK` | 已在 [`LICENSE`](../LICENSE) 与 [`THIRD-PARTY-NOTICES.md`](../THIRD-PARTY-NOTICES.md) 明确 `preview/` 遵循 CC BY-NC-SA 4.0 / 个人非商用条款；若用于商业发行须替换为自有授权素材 |

### Layer 2：供应链安全与开源许可（Supply Chain & Licensing）

| 检查项 | 级别 | 当前状态 | 证据 / 缺失原因 / 落地要求 |
|---|---|---|---|
| 仓库主许可与第三方归属清单 | P0 | `VERIFIED PASS` | 根目录已补齐 [`LICENSE`](../LICENSE)（MIT）与 [`THIRD-PARTY-NOTICES.md`](../THIRD-PARTY-NOTICES.md)（列明 DSH、`dsh-qq-bot`、`@jipika/dsh-memory`、`sharp`、`NapCat`、`edge-tts` 及表情素材许可） |
| CI 第三方 Action 锁定 40 位 Commit SHA 与最小权限 / 线上 CI 执行 | P1 | `VERIFIED PASS`（模板） / `NOT RUN`（线上 CI） | 40 位 Commit SHA 锁定（`actions/checkout`、`actions/setup-node`、`actions/setup-python`）、仅监听 `push`/`pull_request`（禁用 `pull_request_target`）与最小权限 `permissions: { contents: read }` 的 CI 模板已随仓提供于 [`docs/ci.yml.example`](ci.yml.example)；由于默认发布令牌不含 `workflow` 权限，线上 CI 尚未自动激活（`NOT RUN`），需使用具备 `workflow` 权限的凭据或直接在 GitHub 网页端复制到 `.github/workflows/ci.yml` 后启用 |
| 上游插件锁版本（防浮动分支漂移） | P0 | `VERIFIED PASS` | `config/deploy.config.example.json` 锁定 `server.dsh_qq_bot_version: "0.6.1"`，避免追踪 `main` 分支导致补丁错位 |
| NapCat Docker 镜像浮动 `:latest` 风险（CVE-2026-33634 防护） | P1 | `MANUAL CHECK` | `scripts/verify-deployment.sh` 已新增对无 `@sha256:` 摘要镜像的 `WARN` 提示，`scripts/bootstrap-server.sh` 拉取 `:latest` 时打印提示，`config/deploy.config.schema.json` 已注明生产环境建议锁定 `mlikiowa/napcat-docker@sha256:<digest>` |
| SBOM（`syft`）与传递依赖漏洞扫描（`trivy` / `osv-scanner`） | P0 | `NOT RUN` | 本机未安装 `syft`、`trivy`、`osv-scanner`；若后续接入 CI 的 Trivy Action，必须使用不受 CVE-2026-33634 影响的 `trivy-action >= 0.35.0` / `setup-trivy >= 0.2.6` 且锁定 40 位 Commit SHA |
| 目标机安装依赖的发布者溯源（`npm i -g @deepseek-ai/dsh` / `edge-tts`） | P1 | `MANUAL CHECK` | 首次在目标服务器执行 `bootstrap-server.sh` 前，核验上游包名与发布者无拼写仿冒（Slopsquatting 防护） |

### Layer 3：深度安全扫描与凭据防泄漏（Deep Security Scanning）

| 检查项 | 级别 | 当前状态 | 证据 / 缺失原因 / 落地要求 |
|---|---|---|---|
| 零隐私与零硬编码凭据扫描 | P0 | `VERIFIED PASS` | Phase 3 全仓扫描确认旧 QQ/群号/昵称/公网 IP/私钥路径/私域中转域名/测试凭据 **0 命中**；`.gitignore` 强制忽略 `config/deploy.config.json`、`.rendered/`、`*.pem`、`*.key`、`id_*`、`.env*` |
| 路径穿越 / SSRF / ReDoS / 配置双引号注入防护 | P0 | `VERIFIED PASS` | `patches/test/behavior.test.mjs` 31 项行为单测全绿（覆盖 `[IMG]` 白名单防符号链接逃逸与 SSRF、防嵌套括号 ReDoS、偷图隐私过滤）；`scripts/render-config.py` 已实现 `env`/`yaml`/`json` 按类型安全转义并通过特殊字符往返压测 |
| Git 全历史密钥扫描（`gitleaks`） | P0 | `NOT RUN` | 本机未安装 `gitleaks`；建议新建仓库推送前或接入 CI 后运行 `gitleaks detect --source . --redact` |
| SAST（`semgrep`）与 DAST（`ZAP` / `Nuclei`） | P1 | `NOT RUN` | 本机未安装；本系统默认仅监听 `127.0.0.1` 不暴露公网 HTTP 端点，若自行配置反向代理对外开放则须先完成 SAST/DAST |

### Layer 4：API、权限与数据隔离（API & Data Isolation）

| 检查项 | 级别 | 当前状态 | 证据 / 缺失原因 / 落地要求 |
|---|---|---|---|
| 全端口仅绑定 `127.0.0.1` 红线 | P0 | `VERIFIED PASS`（逻辑） / `MANUAL CHECK`（线上） | `bootstrap-server.sh`、`onebot11.json.template`、`cordis.patch.yml.template` 全部限定 `127.0.0.1`；上线后需在目标机运行 `python scripts/deploy.py verify` 确认 `ss` 监听无 `0.0.0.0` / `::` 暴露 |
| OneBot 11 48 位随机强令牌三端同步 & 环境文件 `0600` | P0 | `VERIFIED PASS`（逻辑） / `MANUAL CHECK`（线上） | `render-config.py --init-secrets` 生成 48 位 hex 并同步渲染进 `onebot11.json`、`cordis.patch.yml`、`dsh.env`；`deploy.py` 以 `root:root 0600` 写入 `/etc/qq-dsh-bot.env`；上线后通过 `verify` 复核 |
| AI Agent 工具边界与访客权限隔离 | P0 | `VERIFIED PASS`（单测） / `MANUAL CHECK`（线上） | 低权限系统用户 `dsh` 运行、沙箱 `workspaceRoot` 限定在 `{{INSTALL_DIR}}/workspace/{{ROOM_SUBDIR}}`、`guest_dsh_tools: false`、`patch_merge.js` `allowDsh` 强制 `every`、`patch_sessionrot.js` 在群聊/访客回合剥离 `dsh-memory:*`；上线后须在群聊实测陌生人无法调用宿主机工具 |
| 多租户 BaaS RLS / 支付 TOCTOU / 关系型 DB Expand-Contract 迁移 | P0 | `N/A` | 本项目为单实例自托管本地文件 + JSONL 运行态架构，无多租户数据库、无 Supabase/Firebase RLS、无在线支付与关系型 DDL 迁移 |

### Layer 5：运维可观测、备份恢复与回滚演练（Ops, Drills & Observability）

| 检查项 | 级别 | 当前状态 | 证据 / 缺失原因 / 落地要求 |
|---|---|---|---|
| 真实功能三层健康检查与兜底告警 | P0 | `VERIFIED PASS`（干跑） / `MANUAL CHECK`（线上） | `ops/qqbot-healthcheck` 主动探活 NapCat（OneBot 鉴权+在线态）、DSH 与 LLM（区分 `auth_error(401)` 与网络故障），`--dry` 零落盘，支持 Webhook 兜底通知；上线后需实测 `qqbot-healthcheck --dry` 与 timer 触发 |
| 运维可观测与 Token / 延迟统计 | P1 | `VERIFIED PASS`（干跑） | `patch_turnlog.js` 记录结构化 JSONL，`ops/qqbot-stats.py --all` 输出回合数、沉默率、延迟与缓存命中率，日志不输出 API Key/Token |
| Top-5 故障排查 Runbook 与不重启 NapCat 红线 | P0 | `VERIFIED PASS` | 已在 [`AGENTS.md`](../AGENTS.md) 与 [`docs/Linux部署指南.md`](Linux部署指南.md) 固化掉线、401 令牌失步、LLM 超时/代理、补丁漂移、看图/语音故障处置步骤 |
| **RPO / RTO 隔离备份恢复演练** | P0 | `MANUAL CHECK` | 书面目标 `RPO <= 24h`、`RTO <= 15min`；首次在目标服务器部署完成后，**必须**按第四节执行 1 次真实隔离解压恢复演练并记录耗时 |
| **补丁与版本回滚演练** | P1 | `MANUAL CHECK` | 首次部署或大版本升级前，按第五节在目标机执行 1 次 `--reapply` / 配置回滚演练并验证 NapCat 未掉线 |

### Layer 6：合规与公开发布门禁（Compliance & Launch Gate）

| 检查项 | 级别 | 当前状态 | 证据 / 缺失原因 / 落地要求 |
|---|---|---|---|
| 个人私有自托管部署（端口纯 `127.0.0.1`、不对外开放） | P0 | `N/A` | 不提供公网 Web/API 服务时不触发 ICP/公安联网备案、B2 许可、GDPR Cookie Banner 或 EAA 无障碍义务 |
| 公网开放 / 面向公众群聊或商业运营时的属地合规 | P0（若公开/商用） | `MANUAL CHECK` | 若自行对外提供公网服务或商业化运营：中国大陆须自行评估工信部 ICP 备案、公安联网备案（上线 <=30 日）、网信办生成式 AI / 算法备案（`https://beian.cac.gov.cn`）、PIPL 同意/删除机制与 AI 生成内容标识；欧盟/美国须履行 GDPR 隐私告知、CCPA 选择退出与 EU AI Act 透明义务 |
| QQ 第三方协议账号风控与用途合规 | P0 | `MANUAL CHECK` | 务必使用专用 QQ 小号扫码登录，禁止用于群发垃圾信息、自动化骚扰或违反平台服务条款的用途 |

---

## 四、实操演练 1：RPO / RTO 隔离备份恢复演练步骤（基于 `qqbot-backup`）

> **目标指标**：**RPO <= 24 小时**（由 `qqbot-backup.timer` 每日自动全量备份，且每次 `deploy.py deploy` 变更前自动追加即时备份）；**RTO <= 15 分钟**（单机配置/记忆/补丁/脚本恢复耗时，不含重新扫码）。
> **演练原则**：在隔离临时目录中还原并校验证据，**绝不在演练中直接覆盖生产目录，绝不重启 NapCat 容器**。

### Step 1：触发一次实时全量备份并确认归档落盘

```bash
sudo DSH_ENV_FILE=/etc/qq-dsh-bot.env /usr/local/bin/qqbot-backup
ls -lh /var/backups/qq-dsh-bot/qqbot-*.tar.gz | tail -n 3
tail -n 10 /var/log/qq-dsh-bot-backup.log
```

### Step 2：在隔离临时目录解压最新归档并计时

```bash
DRILL_DIR=$(mktemp -d /tmp/qqbot-restore-drill.XXXXXX)
LATEST_TAR=$(ls -1t /var/backups/qq-dsh-bot/qqbot-*.tar.gz | head -n 1)
START_TS=$(date +%s)

sudo tar -xzf "$LATEST_TAR" -C "$DRILL_DIR"
```

### Step 3：校验关键资产完整性、文件计数与 SHA-256 一致性

```bash
# 核对核心目录与配置均已还原
for rel in \
  etc/qq-dsh-bot.env \
  opt/qq-dsh-bot/workspace/AGENTS.md \
  opt/qq-dsh-bot/harness/profiles/web/cordis.patch.yml \
  opt/qq-dsh-bot/napcat/config/onebot11.json \
  usr/local/lib/qq-dsh-patches/apply_all.sh \
  etc/systemd/system/dsh.service; do
  if [ -e "$DRILL_DIR/$rel" ]; then
    echo "OK: $rel"
  else
    echo "MISSING: $rel" >&2
  fi
done

# 抽样比对线上与恢复文件的 SHA-256 校验和
sudo sha256sum /etc/qq-dsh-bot.env "$DRILL_DIR/etc/qq-dsh-bot.env"
sha256sum /opt/qq-dsh-bot/workspace/AGENTS.md "$DRILL_DIR/opt/qq-dsh-bot/workspace/AGENTS.md"
find "$DRILL_DIR/opt/qq-dsh-bot/workspace/room" -type f 2>/dev/null | wc -l
```

### Step 4：对还原产物执行只读冒烟检查并计算实测 RTO

```bash
# 校验环境变量脚本语法、JSON 合法性与人格静态探针
sudo bash -n "$DRILL_DIR/etc/qq-dsh-bot.env"
python3 -m json.tool "$DRILL_DIR/opt/qq-dsh-bot/napcat/config/onebot11.json" >/dev/null
qqbot-probes.py --dry-check --persona "$DRILL_DIR/opt/qq-dsh-bot/workspace/AGENTS.md"

END_TS=$(date +%s)
echo "隔离恢复演练耗时：$((END_TS - START_TS)) 秒（目标 RTO <= 900 秒）"
```

### Step 5：立即销毁隔离目录（防敏感配置残留 `/tmp`）

```bash
sudo rm -rf "$DRILL_DIR"
```

> **真正灾难恢复时的生产覆写步骤（仅故障恢复时使用）**：先 `sudo systemctl stop dsh`（**切勿动 NapCat**）→ 从最新归档按路径恢复配置/工作区/补丁/单元 → 修正权限（`sudo chmod 600 /etc/qq-dsh-bot.env`、`sudo chown -R dsh:dsh /opt/qq-dsh-bot/workspace /opt/qq-dsh-bot/harness /opt/qq-dsh-bot/ops-logs`）→ `sudo systemctl daemon-reload && sudo systemctl start dsh` → 执行 `qqbot-verify-deployment.sh` 验收。

---

## 五、实操演练 2：补丁与版本回滚演练步骤（基于 `apply_all.sh --reapply` 与 `.patch-backup`）

> **验收红线**：回滚过程中 **NapCat 容器不得重启**（演练前后 `docker inspect --format '{{.State.StartedAt}}' napcat` 保持完全不变）。

### 演练路径 A：22 步补丁重打与快照回退（单机即时恢复）

```bash
LIB="/opt/qq-dsh-bot/harness/profiles/web/node_modules/dsh-qq-bot/lib"

# 1. 记录演练前 NapCat 启动时间，确认后续不会被触碰
docker inspect --format '{{.State.StartedAt}}' napcat

# 2. 查看自动生成的历史补丁备份与纯净上游快照
ls -lt "$LIB/.patch-backup"
ls -la "$LIB/.patch-upstream"

# 3. 执行从纯净上游快照重置并重打 22 步补丁（apply_all.sh 任意一步失败会自动回滚）
sudo bash /usr/local/lib/qq-dsh-patches/apply_all.sh --reapply "$LIB"
sudo chown -R dsh:dsh "$LIB/index.js" "$LIB/onebot-adapter.mjs" "$LIB/.patch-backup" "$LIB/.patch-upstream"
sudo bash /usr/local/lib/qq-dsh-patches/apply_all.sh --check "$LIB"

# 如需精准回退到某一次历史已打补丁快照，可执行：
# SNAP_TS="<填写 .patch-backup 下的时间戳后缀，例如 20261208-210000>"
# sudo cp "$LIB/.patch-backup/index.js.$SNAP_TS" "$LIB/index.js"
# sudo cp "$LIB/.patch-backup/onebot-adapter.mjs.$SNAP_TS" "$LIB/onebot-adapter.mjs"
# sudo chown dsh:dsh "$LIB/index.js" "$LIB/onebot-adapter.mjs"

# 4. 仅重启 dsh 并验证全链路恢复
sudo systemctl restart dsh
sudo systemctl is-active dsh
qqbot-healthcheck --dry
qqbot-verify-deployment.sh
docker inspect --format '{{.State.StartedAt}}' napcat
```

### 演练路径 B：基于 Git 发布标签的整版回滚（本机执行）

```bash
# 1. 在本地工作区切换到上一个已知稳定发布标签（例如 v1.0.0）
git checkout v1.0.0

# 2. 重新渲染配置并先执行演练检查
python scripts/render-config.py
python scripts/deploy.py deploy --mode update --dry-run

# 3. 确认变更范围无误后执行回滚发布与全链路验收（不动 NapCat）
python scripts/deploy.py deploy --mode update
python scripts/deploy.py verify
```

---

## 六、外部扫描工具补跑命令参考（针对 `NOT RUN` 项）

在已安装对应安全工具的机器或后续 CI 环境中，可执行以下命令补齐完整 5 层扫描证据：

```bash
# Git 全历史密钥扫描
gitleaks detect --source . --redact

# Python 代码质量与死代码扫描
ruff check ops scripts
vulture ops scripts --min-confidence 80

# SAST 静态安全审计
semgrep --config auto .

# SBOM 生成与文件系统 SCA 漏洞扫描
syft dir:. -o cyclonedx-json=sbom.json
osv-scanner scan -r .
trivy fs --scanners vuln,secret,misconfig .
```
