# Readest Voice（基于 Readest 的 macOS / Android AI 语音阅读定制版）

**Readest Voice** 是在开源电子书阅读器 [readest/readest](https://github.com/readest/readest) 基础上定制的跨端语音阅读分支，核心目标是把 **成熟电子书排版阅读能力（EPUB / TXT / DOCX 含插画）** 与 **多引擎 AI 语音朗读控制** 融合成一套顺手、护眼、切换零卡顿的听书阅读器。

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

### Android 独立版（方案 A：手机端直连 MiniMax + 系统语音 + Edge）
11. **独立包名并存安装 & 禁用自动更新 / Sentry**
    - 使用独立应用 ID `com.readest.voice.local`（应用名 `Readest Voice`），可与上游原版 Readest（`com.bilingify.readest`）同一台安卓手机并存安装；构建与运行期均关闭自动更新与 Sentry 上报。
    - 持久化个人签名证书与配置保存在仓库外（`~/.local/share/readest-voice/`），日常一键构建命令：`pnpm --filter @readest/readest-app build:android-voice`，产出签名的 `target/android-voice/Readest-Voice-arm64.apk`。
12. **设备端直连 MiniMax 2.8 Turbo / HD（零桌面本地服务依赖）**
    - 移动端自动只预置云端直连 `MiniMax 2.8 Turbo (省额度)` 与 `MiniMax 2.8 HD (高音质)`（不预置仅桌面可用的 `127.0.0.1` MLX 本地音色），可搭配安卓系统语音（`System TTS`）与 `Edge TTS` 使用。
    - 新增直连适配器 `minimaxDirect.ts`（调用官方 HTTPS `/v1/get_voice` 中文音色与 `/v1/t2a_v2` 音频合成，固定 `speed: 1` 由客户端实时变速，十六进制解码）：强制仅限 HTTPS、禁止明文 `http://` 与 `307/308` 重定向、云端异常超时不做重复扣费重试、`401/1004/2049` 鉴权失效即时清理本地缓存音色。
    - 未配置或过期密钥时在音色列表直接展示「需配置密钥 / 密钥无效」提示卡，支持一键点击「去配置 API Key」直达编辑页，并默认开启 Turbo / HD 双档 Key 与接口地址一键同步保存。
13. **手机端阅读排版与点击翻页体验**
    - 手机端默认启用适合窄屏单栏的 18px 左右窄边距、18px 字号与无强制字体覆盖，默认采用最外 15% 左右翻页 + 中央 70% 呼出菜单的零误触热区，同样支持朗读浮层零重排、智能拆句高亮和划词连续往下读。

14. **Android 平板阅读**
    - 轻点正文中央，打开底部「翻页」。选择「自动」后，横屏且阅读区域至少宽 800 CSS 像素时显示双栏，竖屏或窄窗显示单栏。手动选「双栏」后，窄窗会临时改为单栏，拉宽后恢复。
    - 「上下滚动」始终使用加宽单栏。升级时保留旧版滚动和双栏选择。旧版没有区分默认单栏和手动单栏，两者都会进入自动模式，想一直使用单栏可重新选一次「单栏」。
    - 双栏间距在「排版」里调整。目录从侧边打开，点左上角的返回键或正文空白处即可收起。朗读控件收起时，轻点右下方贴边的细条可展开。
    - 以上分栏规则适用于可重新排版的横排正文。固定版式、竖排和多书对照沿用原有布局。

### macOS 随手朗读与类豆包划词工具条（Quick-Read）
15. **类豆包轻量划词工具条与按钮自定义**
    - 在 macOS 各类应用划选文本后弹出不抢焦点的轻量工具条（`解释 / 复制 / 翻译 / 总结 / 朗读 / 从这读 / ···`）；关闭系统重窗框投影并改用透明留白内自绘轻投影、`0.5pt` 细边框、`10pt` 圆角、明暗主题自动适配、空心细线 `文/A` 翻译与统一单色图标；点击「复制」显示绿色对勾与「已复制」并自适应加宽不截断。
    - 可在 **设置 → 语音朗读 (TTS) → 随手朗读（macOS）→ 工具条按钮** 逐项开启或关闭 6 个动作按钮（至少保留 1 项，右侧「…」始终保留，支持一键「恢复全部」），改动会实时更新划词工具条，放不下的动作收进「…」。
    - 普通单击会关闭工具条。鼠标拖动至少需要移动 6 个逻辑点，选单字时过短的拖动可能不会弹出。双击选词、Shift+点击扩选和键盘选区仍需由来源应用提供有效选中文字。
16. **轻重分流：苹果系统离线翻译卡 + Gemini 迷你窗路由**
    - **「翻译」**：优先调用 macOS `Translation.framework` / `NaturalLanguage` 离线翻译，在鼠标旁弹出轻量结果小卡（支持钉住置顶、直接朗读译文、复制、下载离线语言包引导、谷歌翻译网页兜底与「转 Gemini 深聊」）。
    - **「解释 / 总结 / 转 Gemini 深聊」**：直达 Gemini 迷你窗（关闭时通过 `Option+Space` 呼出，已打开时直接前置，保留当前 `Task` 等模式不强切回 `Chat`），采用简短克制的豆包风格默认提示词，并具备既有草稿保护、不可见字符容错全文回读校验与多格式剪贴板无损恢复。
17. **朗读迷你窗、全局快捷键与零误扣费朗读**
    - 新任务自动显示朗读迷你窗，停止后关闭。播放时可点「隐藏到菜单栏」继续听，再通过菜单栏的「显示朗读迷你窗」恢复。也可通过划词工具条、全局快捷键（⌃⇧⌘1 / ⌃⇧⌘2 / ⌃⇧⌘Space / ⌃⇧⌘.）或系统「服务」操作。
    - 严格遵守本地引擎隐私锁、云端长文本二次确认与音频设备切换/休眠自动暂停，并通过 `playback_arbiter` 与书内主窗口朗读互斥。
18. **持久本地证书安装**
    - 使用 `pnpm --filter @readest/readest-app install:macos-voice`（`apps/readest-app/scripts/install-macos-voice.sh`）复用本机登录钥匙串签名证书完成构建、验签与原子替换安装，覆盖更新不再重置 macOS 辅助功能权限。

## 关键目录与本机运行位置

- **代码仓库**：当前项目根目录（主集成开发分支 `feat/readest-voice-fast-tts`）
- **本地 TTS 服务源码**：`tools/local-tts-hub/`（一键同步脚本：`bash tools/local-tts-hub/deploy.sh --restart`）
- **本地 TTS 运行目录**：`~/.local/share/koodo-local-tts/`（含虚拟环境、音色样本、模型缓存与 `credentials.json`，均不入库）
- **已安装桌面应用**：`/Applications/Readest Voice.app`
- **构建与测试入口**：参见 [AGENTS.md](AGENTS.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **后续计划与新聊天交接**：参见 [docs/HANDOFF.md](docs/HANDOFF.md)

## 隐私与安全约定

- 桌面本地服务 API 密钥仅保存在本机 `~/.local/share/koodo-local-tts/credentials.json`（模板见 `tools/local-tts-hub/credentials.json.example`），Android 端用户配置保存在本机应用私有配置中且仅通过 HTTPS 发送，发布签名密钥存放在 `~/.local/share/readest-voice/`，严禁写入代码或提交至 Git。
- 含真实书籍正文的截图仅存放在 `.gitignore` 忽略的 `local-references/` 目录供本地开发对照，严禁提交到远程仓库。
