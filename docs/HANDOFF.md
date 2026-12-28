# Readest Voice 项目交接文档（Handoff）

**更新日期**：2026-12-29  
**仓库位置**：当前项目根目录  
**主集成分支**：`feat/readest-voice-fast-tts`（基于上游 `readest/readest` `main`）；macOS 随手朗读分支：`feat/macos-quick-read`  
**子模块状态**：`packages/foliate-js` 已托管于独立 Fork 仓库，当前锁定在包含中文长句逗号拆分提交的子模块基线

---

## 一、已完成基线（Phase 1 + Phase 2 + GitHub 发布 + Phase 3 + macOS 随手朗读）

1. **GitHub 开源 Fork 安全上传已完成**：
   - 子模块仓库与主仓库已分别推送至 GitHub 账号 `khkjdfkjhdsfakhds`（`khkjdfkjhdsfakhds/readest-voice-foliate-js` 与 `khkjdfkjhdsfakhds/Readest-Voice`），`.gitmodules` 与历史安全巡检、`--recurse-submodules` 干净克隆均已验证通过。
2. **本地与云端 TTS 基础设施运行正常**：
   - LaunchAgent `com.local.koodo-mlx-tts` 监听 `http://127.0.0.1:18765`，覆盖 `local-voxcpm2`、`local-qwen3`、`cloud-minimax-turbo`、`cloud-minimax-hd`。
   - `/Applications/Readest Voice.app`（`com.readest.voice.local`，独立数据目录，禁用官方更新器与 sourcemap 上传）。
3. **Phase 1 + Phase 2 已交付**：
   - 多引擎分离接口、零盲目重试、严格本地隐私锁、latest-wins 音色秒切、CJK 字素安全逗号拆句、`WebAudio` 独立音量控制与全局默认音色、TXT GB18030 与 DOCX 插画导入。
4. **Phase 3 微信读书对齐体验已交付（严格隔离在 `isVoiceAppLocal()`）**：
   - **语音控制与音色选单分屏**：主控面板简洁轻量，`Voices` 二级页面同屏显示 9+ 行音色、零粗滚动条。
   - **划词朗读直接续读**：划词“朗读”走 `oneTime: false` 连续朗读流程，兼容本地隐私锁、语速与音量，并支持初始化队列。
   - **开关朗读零重排 & 舒展排版**：TTS 迷你条改为纯覆盖层避让，开关朗读不再改边距跳页；字宽/边距对齐微信读书比例、右侧无裁切。
   - **边缘翻页热区 & 点击锁定桌面 HUD**：默认最外 15% 左右翻页，中央 70% 单击锁定呼出工具栏，两步 `Escape` 逐层收起，桌面悬浮坞栏整合目录/排版/主题/翻页（含动画及固定版式 `spreadMode`）/朗读/更多，完整支持深色模式与 `zh-CN`。
5. **macOS「随手朗读」与类豆包划词体验已交付（`feat/macos-quick-read`）**：
   - **可收起悬浮球与迷你控制条**：纯原生 AppKit `NSPanel` 悬浮球（`44×44`）可展开操作胶囊并支持手动收起、`Escape` 收起与 5 秒无操作自动缩回（`PanelPlacement.swift`）；播放器尺寸 `372×184`（双行字幕、不透底、右侧按钮与页码精确对齐），即使隐藏悬浮球，划词浮标、全局快捷键（`⌃⇧⌘1` / `⌃⇧⌘2` / `⌃⇧⌘Space` / `⌃⇧⌘.`）、顶部菜单栏与系统「服务」（`Info-macos-voice.plist`）依然照常工作。
   - **类豆包轻量划词工具条与按钮自定义**：`38pt` 高纯白/深炭灰动态适应卡片（关闭系统默认重窗框投影改用透明留白内自绘轻投影、`0.5pt` 细边框、`10pt` 圆角），采用统一单色、空心细线 `文/A` 翻译与双圆角方块复制图标、「已复制」平滑加宽不截断；可在设置面板「浮标显示按钮」逐项开启或关闭 6 个操作按钮（至少保留 1 项，右侧「…」始终保留，改动实时缩放原生浮标）。
   - **苹果离线翻译卡 + Gemini 迷你窗轻重分流**：划词「翻译」优先调用 macOS `Translation.framework` / `NaturalLanguage` 在鼠标旁弹出轻量结果小卡（支持钉住置顶、直接朗读译文、复制、下载离线语言包引导、谷歌网页兜底与「转 Gemini 深聊」）；「解释 / 总结 / 转 Gemini 深聊」直达 Gemini 迷你窗（关闭时通过 `Option+Space` 呼出、已打开时前置，保留现有 `Task` 等模式不强切 `Chat`），采用豆包风格精简默认提示词，并具备既有草稿保护、不可见字符容错全文回读校验与多格式剪贴板无损恢复。
   - **持久签名安装与严格防误扣费**：`pnpm --filter @readest/readest-app install:macos-voice` 复用本机登录钥匙串自建签名证书完成构建、验签、刷新「服务」注册与原子安装，升级后保留 macOS 辅助功能权限；延续被动复制 0 次自动朗读、无选区不偷读剪贴板、本地离线引擎零静默回退云端、长文本二次确认、设备切换/休眠全阶段自动暂停及 `playback_arbiter` 播控互斥。
   - **待用户/后续事项**：`DeepSeek Harness` 测试时无打开窗口，尚未实测其 live AX 结构；Android 版随手朗读按计划留待后续。
6. **协作规范提醒**：
   - 用户非程序员，沟通请使用通俗直白的中文，少甩术语。

---

安装使用 `pnpm --filter @readest/readest-app install:macos-voice`。复用已有构建时运行 `bash apps/readest-app/scripts/install-macos-voice.sh --no-build`。脚本在登录钥匙串复用自建本地签名证书，分别验签暂存包和安装包，并刷新「服务」注册，实测安装包保留「辅助功能权限：已开启」。

## 二、后续可选演进与 Android 独立版现状

1. **macOS 随手朗读后续规划（已记录，待用户安排再实施）**：
   - **随手朗读实时跟随高亮**：在外部应用（如 Antigravity / Codex / 浏览器）朗读时，像电子书阅读器一样随当前正在读的句子实时移动高亮区域（可结合 AX 文本选区范围坐标与屏幕鼠标穿透遮罩实现；需关注滚动与跨段落边界同步）。
   - **区分原版与 Voice 版应用图标 / 登录自启（可选体验优化）**：目前原版 `Readest.app` 与 `Readest Voice.app` 图标相同，容易误点旧版。
2. **Android 独立版（方案 A）已完成并实测交付**：
   - 包名隔离为 `com.readest.voice.local`（应用名 `Readest Voice`），关闭官方自动更新与 Sentry 上报，可与原版 `com.bilingify.readest` 并存安装在安卓设备。
   - **TTS 架构（方案 A）**：手机端内置安卓系统语音（`System TTS`）、`Edge TTS` 与设备直连云端 `MiniMax 2.8 Turbo / HD`（HTTPS 直连 `minimaxDirect.ts`，禁止明文 HTTP 与 `307/308` 重定向，零盲目重试防重复计费；移动端不预置仅桌面可用的 `127.0.0.1` MLX 本地音色）。
   - **密钥体验**：未填密钥时音色列表直接显示引导卡片与一键「去配置 API Key」直达设置编辑页，并默认勾选「同时将 API Key 与接口地址同步到 MiniMax Turbo 和 HD」。
   - **构建与签名**：个人发布签名密钥存放在仓库外 `~/.local/share/readest-voice/`；构建命令 `pnpm --filter @readest/readest-app build:android-voice`，产出 `target/android-voice/Readest-Voice-arm64.apk`。已在 Android 36 模拟器实机完成启动、导入书籍、单栏窄边距排版、外侧边缘翻页、中央唤起底栏、TTS 零重排播放与 `VoiceControlDashboard` / MiniMax 编辑页跳转验证。
   - **后续可选扩展（方案 B）**：如后续希望手机在局域网或内网穿透环境下连接家里 Mac 的 `local-voxcpm2` / `local-qwen3`，可基于 `Custom TTS` 新增带鉴权的局域网 HTTPS 网关预置项（不改动当前纯直连方案 A）。
3. **定期同步上游**：如需拉取 `readest/readest` 新特性，可通过 rebase / merge 引入，注意保留 `isVoiceAppLocal()` 隔离守卫与禁用更新器配置。
