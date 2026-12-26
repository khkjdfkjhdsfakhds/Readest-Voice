# Readest Voice 项目交接文档（Handoff）

**更新日期**：2026-12-27  
**仓库位置**：当前项目根目录  
**主集成分支**：`feat/readest-voice-fast-tts`（基于上游 `readest/readest` `main`）  
**子模块状态**：`packages/foliate-js` 已托管于独立 Fork 仓库，当前锁定在包含中文长句逗号拆分提交的子模块基线

---

## 一、已完成基线（Phase 1 + Phase 2 + GitHub 发布 + Phase 3）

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
5. **协作规范提醒**：
   - 用户非程序员，沟通请使用通俗直白的中文，少甩术语。

---

## 二、后续可选演进方向

1. **Android 端版本评估与适配**：
   - 上游 Readest 本身支持 Capacitor / Android 构建，但 `local-voxcpm2` 与 `local-qwen3`（MLX）依赖 Apple Silicon 桌面本地服务。
   - 若要制作 Android APK，需先与用户确认核心语音架构路线：
     - **方案 A**：Android 手机直连云端（如 MiniMax / Edge）+ 本地 Android 系统语音；
     - **方案 B**：Android 手机通过局域网 / 内网穿透连接 Mac 本机跑的 `127.0.0.1:18765` MLX 服务；
     - 再按“标准流程”规划并实机构建签名测试包。
2. **定期同步上游**：如需拉取 `readest/readest` 新特性，可通过 rebase / merge 引入，注意保留 `isVoiceAppLocal()` 隔离守卫与禁用更新器配置。
