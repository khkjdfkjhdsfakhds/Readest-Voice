# Readest Voice（基于 Readest 的 macOS AI 语音阅读定制版）

**Readest Voice** 是在开源电子书阅读器 [readest/readest](https://github.com/readest/readest) 基础上定制的 macOS 桌面端分支，核心目标是把 **成熟电子书排版阅读能力（EPUB / TXT / DOCX 含插画）** 与 **多引擎 AI 语音朗读控制** 融合成一套顺手、护眼、切换零卡顿的听书阅读器。

> 上游项目说明请见 [README.md](README.md)（本仓库沿用上游 AGPL-3.0 开源协议，详见 [LICENSE](LICENSE)）。

## 已完成核心能力（Phase 1 + Phase 2 + Phase 3）

### Phase 1 + Phase 2（多引擎 AI TTS 基础底座）
1. **独立隔离打包（Readest Voice.app）**
   - 独立包名 `com.readest.voice.local` 与独立应用数据目录（`~/Library/Application Support/com.readest.voice.local/`），与原版 Readest 互不干扰。
   - 构建与运行期均关闭官方自动更新与 Sentry sourcemap 上传，双击安装版不会覆盖定制版本。
2. **本机多引擎 MLX + MiniMax 中转服务（`tools/local-tts-hub/`）**
   - 默认通过 macOS LaunchAgent `com.local.koodo-mlx-tts` 在 `127.0.0.1:18765` 常驻后台，空闲超时自动卸载模型省内存。
   - 分引擎隔离兼容接口：
     - `local-voxcpm2`：`/engines/voxcpm2/v1`（自动扫描 `~/.local/share/koodo-local-tts/voices/*.wav` 参考音色）
     - `local-qwen3`：`/engines/qwen3/v1`（千问 Qwen3-TTS 多音色）
     - `cloud-minimax-turbo`：`/engines/minimax-turbo/v1`（`speech-2.8-turbo`，在线中文音色列表）
     - `cloud-minimax-hd`：`/engines/minimax-hd/v1`（`speech-2.8-hd`，在线中文音色列表）
   - 保留传统 `/tts`、`/v1/audio/speech`、`/health`、`/unload` 兼容接口；`/engines/*` 遇到未知音色返回 HTTP `404`（`unknown_voice`），避免静默跳过文本。
3. **本机隐私锁与零盲目重试**
   - 选中本地离线引擎时，播放、预加载、切语言、后台下载、音色缺失恢复均严格锁定本地，绝不静默回退到云端引擎；本地锁开启时试听云端音色默认改用内置安全示例句。
   - 本地回环预读上限控制为最多超前 2 句；云端模糊超时不做盲目自动重试，防止额度重复扣费。
4. **音色秒切、实时听觉高亮与中文长句智能拆句**
   - 最新点击优先（latest-wins）切音色：旧声音立即停止，未完成请求直接取消，并区分 `selectedVoice` / `pendingVoice` / `audibleVoice`。
   - `packages/foliate-js/tts.js` 新增安全字素边界的中文长句逗号拆分（`maxClauseLength`），大幅降低单句耗时与云端单次请求字数，高亮紧跟当前实际播放声音，跨页自动翻页、点播控自动回到朗读页。
5. **传统中文小说 TXT 与带插画 DOCX 导入兼容**
   - 兼容 GB18030 / 老式 `\r` 换行 / 混杂坏字节的 TXT（覆盖 `<= 8 MiB` 与 `> 8 MiB` 流式路径）。
   - 修复 DOCX 内嵌图片导出到 EPUB 后的展示与图文混排朗读同步。

### Phase 3（对齐微信读书的桌面阅读与语音控制体验）
6. **语音控制与音色选单分屏**
   - 控制主视图专注播控、语速、独立音量、定时、收藏快切胶囊与「从当前页开读」，移除底部拥挤与横向粗滚动条。
   - 点击音色入口切换进入独立 `Voices` 二级列表，同屏可浏览约 9 条以上音色并支持搜索、筛选、试听、收藏与设默认。
7. **划词点“朗读”直接从此处续读**
   - Voice 版中从选中文字触发朗读可直接自选区起点连续向下朗读（同时兼容已有本地隐私锁、速率、音量与初始化队列），非 Voice 版保持原版单句朗读。
8. **开关朗读零重排与舒展排版**
   - 悬浮朗读条与语音面板改为纯覆盖层避让，开启、关闭或切换面板均不再改变正文底边距或引发页码跳页；同时收紧右边缘并调优字号与留白，修复右侧贴边感。
9. **防误触单击热区与点击锁定 HUD**
   - 支持外侧边缘翻页热区（默认最外 15% 左右翻页，中央 70% 单击呼出或收起悬浮控制栏，右键/空白交互不误翻页），打开面板后鼠标移出不乱缩回，支持两步 `Escape` 逐级关闭。
10. **桌面底部悬浮控制坞栏与多样式翻页动画**
    - 单击中央唤出底部统一浮层坞栏（`目录`、`排版`、`主题`、`翻页`、`朗读`、`更多`），内嵌字号/行距/边距、浅暗色 12 主题、单双栏/滚动切换、真机 `slide` / `curl` / `flip` / `push` 翻页动画、热区切换及完整简体中文（`zh-CN`）本地化。

## 关键目录与本机运行位置

- **代码仓库**：当前项目根目录（主集成开发分支 `feat/readest-voice-fast-tts`）
- **本地 TTS 服务源码**：`tools/local-tts-hub/`（一键同步脚本：`bash tools/local-tts-hub/deploy.sh --restart`）
- **本地 TTS 运行目录**：`~/.local/share/koodo-local-tts/`（含虚拟环境、音色样本、模型缓存与 `credentials.json`，均不入库）
- **已安装桌面应用**：`/Applications/Readest Voice.app`
- **构建与测试入口**：参见 [AGENTS.md](AGENTS.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **后续计划与新聊天交接**：参见 [docs/HANDOFF.md](docs/HANDOFF.md)

## 隐私与安全约定

- API 密钥仅保存在本机 `~/.local/share/koodo-local-tts/credentials.json`（模板见 `tools/local-tts-hub/credentials.json.example`），严禁写入代码或提交至 Git。
- 含真实书籍正文的截图仅存放在 `.gitignore` 忽略的 `local-references/` 目录供本地开发对照，严禁提交到远程仓库。
