# Readest Voice 项目交接文档（Handoff）

**更新日期**：2026-12-30  
**仓库位置**：当前项目根目录  
**主集成分支**：`feat/readest-voice-fast-tts`（基于上游 `readest/readest` `main`；历史阶段分支含 `feat/macos-quick-read`、`feat/quick-read-app-highlight`、`feat/readest-voice-android`、`feat/voice-tablet`）  
**子模块状态**：`packages/foliate-js` 已托管于独立 Fork 仓库，当前锁定在包含中文长句逗号拆分提交的子模块基线

---

## 一、已完成基线（Phase 1–3 + Android + Windows ARM64 + macOS 随手朗读 v3）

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
5. **macOS「随手朗读」v3 与 5 类软件跟随高亮已交付**：
   - **类豆包轻量划词工具条与按钮自定义**：`38pt` 高纯白/深炭灰动态适应卡片（自绘轻投影、`0.5pt` 细边框、`10pt` 圆角），支持在设置「工具条按钮」逐项开关 6 个动作按钮并实时缩放；搭配 macOS 离线翻译结果小卡与 Gemini 迷你窗轻重分流。
   - **5 类应用随读高亮与「从这读」定向优化**：完成 Chrome / Edge / Chromium PWA、ChatGPT / Codex、Antigravity、Gemini Mac（主窗 & Mini Chat）以及 Microsoft Word（表格起读与跨页连读）专项适配；采用验证式辅助功能唤醒与保活，支持 5 色无边框柔光跟随高亮与独立音色、macOS 系统语音及 24h / 100 MB 加密磁盘缓存。
   - **0.05×–2.00× 语速滑条与去除云端二次确认**：朗读迷你窗与展开全文抽屉均改用 `0.05×–2.00×`（步进 `0.05×`）滑条 + `−`/`+`/重置控件，拖动实时预览、松手生效；移除云端长文本二次确认提示，保留本地引擎零静默回退云端、防重复扣费护栏、`playback_arbiter` 播控互斥与休眠/切设备自动暂停。
   - **持久签名安装**：`pnpm --filter @readest/readest-app install:macos-voice`（`--no-build` 复用已构建包）复用本机登录钥匙串证书原子替换 `/Applications/Readest Voice.app` 并保留辅助功能权限。
6. **Windows 独立版（ARM64）与自定义 API**：
   - 支持通过 `apps/readest-app/scripts/build-windows-voice.sh` 构建独立隔离的 `Readest Voice`（`com.readest.voice.local`，ARM64 NSIS 安装包，禁用更新与 Sentry），完整包含电子书阅读、Edge TTS、TXT/DOCX 导入及全平台通用的 **自定义语音朗读服务**（OpenAI 兼容 `/audio/speech` 及 MiniMax / Fish / ElevenLabs / MiMo 自动识别，详见 [README.voice.md](README.voice.md)）。
   - **重要边界**：Windows 版**不含跨软件划词工具条、随手朗读浮窗与外部跟随高亮**；如需在 Windows 上使用，可参考 macOS 端实现（`apps/readest-app/src-tauri/swift/QuickReadMac/`、`apps/readest-app/src-tauri/src/macos/quick_read.rs`、`apps/readest-app/src/services/tts/quickRead/`），直接在 Windows 上让 Agent 适配 UI Automation / Win32 浮窗并编译。
7. **协作规范提醒**：
   - 用户非程序员，沟通请使用通俗直白的中文，少甩术语。

---

安装使用 `pnpm --filter @readest/readest-app install:macos-voice`。复用已有构建时运行 `bash apps/readest-app/scripts/install-macos-voice.sh --no-build`。脚本在登录钥匙串复用自建本地签名证书，分别验签暂存包和安装包，并刷新「服务」注册，实测安装包保留「辅助功能权限：已开启」。

## 二、后续可选演进与 Android 独立版现状

1. **后续规划（已记录，待用户安排再实施）**：
   - **区分原版与 Voice 版应用图标 / 登录自启（可选体验优化）**：目前原版 `Readest.app` 与 `Readest Voice.app` 图标相同，容易误点旧版。
   - **DeepSeek 桌面端实机高亮检查**（之前测试时无打开窗口，尚未在实机运行态采样验证）。
   - **Windows 随手朗读适配（可选）**：如后续需要在 Windows 本机使用跨软件划词与随手朗读，可参考现有 macOS Swift/Rust 实现交由 Agent 在 Windows 环境移植 UI Automation / Win32 浮窗。
   - **Android / 平板分支整合**：本仓库另有独立的 `feat/readest-voice-android` 与 `feat/voice-tablet` 历史分支记录，可在需要统一桌面与移动端发版时按需梳理；安卓「随手朗读」与局域网 HTTPS 连 Mac MLX 服务（方案 B）留待后续。
   - **电子书主阅读器语速范围统一（可选）**：目前「随手朗读」已支持 `0.05×–2.00×`（`0.05×` 步进），电子书主阅读器仍沿用 `0.5×–3.0×`。
2. **Android 独立版（方案 A）已完成并实测交付**：
   - 包名隔离为 `com.readest.voice.local`（应用名 `Readest Voice`），关闭官方自动更新与 Sentry 上报，可与原版 `com.bilingify.readest` 并存安装在安卓设备。
   - **TTS 架构（方案 A）**：手机端内置安卓系统语音（`System TTS`）、`Edge TTS` 与设备直连云端 `MiniMax 2.8 Turbo / HD`（HTTPS 直连 `minimaxDirect.ts`，禁止明文 HTTP 与 `307/308` 重定向，零盲目重试防重复计费；移动端不预置仅桌面可用的 `127.0.0.1` MLX 本地音色）。
   - **密钥体验**：未填密钥时音色列表直接显示引导卡片与一键「去配置 API Key」直达设置编辑页，并默认勾选「同时将 API Key 与接口地址同步到 MiniMax Turbo 和 HD」。
   - **构建与签名**：个人发布签名密钥存放在仓库外 `~/.local/share/readest-voice/`；构建命令 `pnpm --filter @readest/readest-app build:android-voice`，产出 `target/android-voice/Readest-Voice-arm64.apk`。已在 Android 36 模拟器实机完成启动、导入书籍、单栏窄边距排版、外侧边缘翻页、中央唤起底栏、TTS 零重排播放与 `VoiceControlDashboard` / MiniMax 编辑页跳转验证。
   - **后续可选扩展（方案 B）**：如后续希望手机在局域网或内网穿透环境下连接家里 Mac 的 `local-voxcpm2` / `local-qwen3`，可基于 `Custom TTS` 新增带鉴权的局域网 HTTPS 网关预置项（不改动当前纯直连方案 A）。
3. **定期同步上游**：如需拉取 `readest/readest` 新特性，可通过 rebase / merge 引入，注意保留 `isVoiceAppLocal()` 隔离守卫与禁用更新器配置。
