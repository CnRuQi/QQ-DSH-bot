# Third-Party Notices & Asset Attribution

本仓库（`QQ-DSH-bot`）自身编写的补丁脚本、运维工具、配置模板与文档遵循根目录 [LICENSE](LICENSE) 中的 **MIT License**。

部署与运行本项目时会在目标服务器上安装或可选下载若干第三方运行时组件、插件及社区素材。这些第三方组件与素材**不受本仓库 MIT 许可再授权**，其版权与使用约束归各自原作者与上游许可证所有，汇总如下。

---

## 1. 运行时组件与插件依赖（运行期按需安装，本仓未静态打包源码）

| 组件 / 包名 | 用途 | 上游来源 | 许可与合规说明 |
|---|---|---|---|
| **`@deepseek-ai/dsh`** | DeepSeek Harness 核心运行时 | npm (`@deepseek-ai/dsh`) | 运行期由用户在目标 Linux 服务器自行通过 `npm install -g` 安装；具体许可条款以上游 npm 包内 `LICENSE` 为准。 |
| **`dsh-qq-bot`** | DSH 的 OneBot 11 QQ 接入插件（默认锁定 `v0.6.1`） | [arrow1031/dsh-qq-bot](https://github.com/arrow1031/dsh-qq-bot) | 运行期经 `dsh plugin add` 安装。本仓 `patches/` 仅包含独立编写的补丁脚本与最小化测试桩，未分发上游完整源码；上游许可条款以该仓库 `LICENSE` 为准。 |
| **`@jipika/dsh-memory`** | 可选长期记忆插件（`install_dsh_memory: true`） | npm (`@jipika/dsh-memory`) | 运行期按配置可选安装；许可条款以上游 npm 包内 `LICENSE` 为准。 |
| **`sharp`** | 可选多模态图片规范化库（`install_sharp: true`） | [lovell/sharp](https://github.com/lovell/sharp) | **Apache-2.0**（其预编译依赖 `libvips` 遵循 **LGPL-3.0-or-later**，运行期作为独立依赖动态加载，本仓未做静态链接或再分发）。 |
| **`NapCat` / `mlikiowa/napcat-docker`** | OneBot 11 协议适配容器镜像 | [NapNeko/NapCatQQ](https://github.com/NapNeko/NapCatQQ) / Docker Hub `mlikiowa/napcat-docker` | 运行期作为独立 Docker 容器运行（与本仓进程通过本地 `127.0.0.1` HTTP/WS 通信）；许可条款以上游仓库为准。**供应链安全提示**：默认模板保留 `:latest` 便于快速体验，生产部署强烈建议在 `config/deploy.config.json` 的 `server.napcat_image` 中锁定不可变 `@sha256:` 镜像摘要。 |
| **`edge-tts`** | Python 语音合成降级工具 | [rany2/edge-tts](https://github.com/rany2/edge-tts) | **LGPL-3.0**。运行期安装于独立 Python 虚拟环境（`{{INSTALL_DIR}}/venv`），仅通过独立子进程 CLI 方式调用，未与本仓代码静态链接。 |

---

## 2. 社区角色形象与表情包素材授权

| 素材 / 路径 | 来源与作者 | 许可协议 | 使用范围与限制 |
|---|---|---|---|
| **社区角色「鲸鱼娘 / DeepSeek 小鲸鱼」形象设定** | 社区二创角色 | **CC BY-NC-SA 4.0**（署名-非商业性使用-相同方式共享 4.0） | 须保留署名、**仅限非商业用途**、衍生作品须以相同方式共享；详见 `docs/persona-examples/whale-girl.md`。 |
| **本仓 `preview/` 静态预览图**（`preview/1-deyi.jpg`、`preview/2-shengqi.jpg`、`preview/3-tangping.jpg`、`preview/4-ganfan.jpg`） | 参考 `yyh-001/dsh-meme` (`dafeiyu-001`) | **CC BY-NC-SA 4.0 / 个人非商用** | **不适用本仓 MIT 协议**。仅用于本项目演示与个人非商业学习参考，严禁用于商业用途或二次打包商业分发。 |
| **可选动态鲸鱼娘 GIF 表情库**（`dwg_*.gif`，经 `scripts/sync-stickers.py` 按需下载） | [DejavuMoe/deepseek_wale_girl](https://github.com/DejavuMoe/deepseek_wale_girl) | **MIT License**（`Copyright (c) 2026 Dejavu Moe`），角色形象同时遵循 **CC BY-NC-SA 4.0** | 本仓未内置该表情包二进制文件；用户主动运行 `scripts/sync-stickers.py` 同步时会自动在本地表情目录生成 `ATTRIBUTION.md` 保留 MIT 署名及角色非商用说明。 |

---

## 3. 第三方服务与合规提醒

- **大语言模型与可选语音 API**：由部署者在 `config/deploy.config.json` 中自行接入自有合规 OpenAI 兼容网关或语音服务，并自行遵守相应服务商的使用条款与所在司法辖区的数据合规要求。
- **版权异议联系**：若上述任何第三方素材或引用信息的署名与许可表述需要更正或移除，请通过本仓库 Issue 联系维护者及时处理。
