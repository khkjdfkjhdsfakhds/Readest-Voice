# Readest Voice 新对话交接文档（Handoff）

**交接日期**：2026-12-27  
**仓库位置**：当前项目根目录（已完成历史文件清理）  
**当前分支**：`feat/readest-voice-fast-tts`（基于上游 `readest/readest` `main`）  
**子模块状态**：`packages/foliate-js` @ `cd380a8`（在 `aca4f88` 之上新增了支持 `maxClauseLength` 的中文长句安全拆分）

---

## 一、当前已验证基线（可直接运行）

1. **已安装成品软件**：`/Applications/Readest Voice.app`（`com.readest.voice.local`，独立数据目录，官方更新器与 sourcemap 上传均已关闭）。
2. **本机 TTS 服务**：LaunchAgent `com.local.koodo-mlx-tts` 常驻监听 `http://127.0.0.1:18765`，覆盖 `local-voxcpm2`、`local-qwen3`、`cloud-minimax-turbo`、`cloud-minimax-hd`。
3. **Phase 1 + Phase 2 已交付并验收**：
   - 支持本地多引擎 + MiniMax 2.8 分引擎接口与零盲目重试、隐私锁定、快速切音色、中文长句按自然停顿切短（高亮跟随 + 跨页翻页）、底部悬浮「语音控制看板」（含语速、独立音量、定时、收藏、全局默认音色、从当前页开读）、TXT GB18030 与 DOCX 插画导入。
   - **已通过验证**：Vitest 16 套 TTS 相关测试 800/800 PASS、`tsc --noEmit` + `biome lint` 0 错、独立 GPT-6.3-Astra Medium 审查 15/15 PASS、真实打包实机截图验收通过。
4. **协作规范提醒**：
   - 用户非程序员，沟通请全程使用通俗直白的中文，少甩术语。
   - 用户习惯按“标准流程”推进中大型需求，规则详见本机全局配置关联的协作实战手册（仅在用户提到“标准流程”或规划复杂开发时查阅）。

---

## 二、待办任务 1：上传 GitHub（上一轮已暂停，交由本轮确认执行）

### 前置状态（已处理完的部分）
- **历史隐私清理已完成**：早期 `.scratch/fast-multi-tts/references/` 下的本地参考图已从 `main..HEAD` 提交历史移除并完成仓库清理。
- **本地视觉参考已转存并忽略**：所有参考图均放在仓库根目录下的 `local-references/`，已在 `.gitignore` 中排除，绝对不会提交上云。
- **本机登录状态**：`gh` CLI 已登录账号 `khkjdfkjhdsfakhds`（具备 `repo` / `workflow` 权限）。

### 执行步骤清单
1. **向用户确认仓库可见性（必问，不要自己猜）**：
   - 选项 A：**私有仓库（Private）** —— 注意 GitHub **不允许将公开仓库 Fork 成私有仓库**；若选 Private，需创建**全新独立私有仓库**（而非 `gh repo fork`），例如：
     - 主仓库：`khkjdfkjhdsfakhds/Readest-Voice`（Private）
     - 配套子模块仓库：`khkjdfkjhdsfakhds/readest-voice-foliate-js`（Private）
   - 选项 B：**公开仓库（Public）** —— 可作为 fork 或独立公开仓库；主仓库为 AGPL-3.0 协议，需同样建配套公开子模块仓库存放 `packages/foliate-js` 改动。
2. **先推子模块 `packages/foliate-js`，再改 `.gitmodules` 并推主仓库（顺序不能反）**：
   - 当前 `packages/foliate-js` 指向 `https://github.com/readest/foliate-js.git` 且 `aca4f88` 带 `grafted`（浅克隆，且自定义提交 `cd380a8` 未在官方仓库里）。直接只推主仓库会导致他人或新机 `git clone --recurse-submodules` 找不到 `cd380a8`。
   - 先检查 `packages/foliate-js` 是否浅克隆：如必要，先针对上游 `unshallow` 或确认提交链完整，再新建配套仓库推送 `cd380a8` 到专门分支（如 `feat/readest-voice-tts-clause`）与基线分支，然后更新主仓库 `.gitmodules` 中的 `packages/foliate-js` URL 指向用户的子模块仓库并提交。
3. **推送前最后一次安全巡检**：
   - 检查工作区干净、`local-references/` 未被追踪；
   - 扫描 `main..HEAD` 新增与修改文件确认无 API key（`sk-` / `eyJ` / `AQ.`）、无个人文档/截图、无隐私书摘；
   - 推送 `main` 与 `feat/readest-voice-fast-tts`；
   - 用临时空目录做一次干净克隆验证（如 `git clone --depth 1 --recurse-submodules`）确认子模块可完整拉取。

---

## 三、待办任务 2：Phase 3 体验升级（对齐微信读书完整阅读与语音控制体验）

用户实测当前版 `/Applications/Readest Voice.app` 后，对比 **微信读书（WeRead Mac）** 与 **Anx Reader**，明确指出了 5 类问题与整体体验要求。请对比以下本地参考图一起研究并规划：
- `local-references/current-dashboard-crowded.png` — 当前语音看板同框过挤（底部只露出 2～3 个音色）
- `local-references/weread-vs-readest-voice-side-by-side.jpg` — 微信读书 vs 当前 Readest Voice 实拍对比
- `local-references/weread-ref.png` — 微信读书桌面排版参考
- `local-references/anx-reader-voice-panel-ref.png` — Anx Reader 极简语音控制卡片参考

### 已定位的 5 个具体问题与根因线索

#### 1. 语音控制与音色/模型选择分离（或二级界面）
- **用户反馈**：“这个模型界面选择页面，只能看到一两个模型需要改。可以考虑把模型和语音控制分开，或者做二级界面。”
- **现状问题**（见 `local-references/current-dashboard-crowded.png`）：
  - `apps/readest-app/src/app/reader/components/tts/VoiceControlDashboard.tsx` 把播放控制（播控、语速、音量、定时、收藏）和下方引擎/音色列表硬塞在同一个固定高度浮层中，且横向引擎标签栏下方出现粗滚动条，导致下面音色区每次只能看到 2～3 行，选音色体验局促。
- **改进方向**：
  - 主语音控制卡片保持轻量顺手（播控 + 语速 + 音量 + 定时 + 常用收藏快切胶囊 + 显著的「切换音色 / 模型 →」入口）；
  - 点击「切换音色 / 模型」或悬浮条音色名，可切换进入**独立二级音色列表视图**（隐藏上方繁杂控制条、去掉冗余原生滚动条、整屏专心筛选引擎/搜索/试听/收藏/设默认，顶部带返回箭头，一次可浏览 8～12 个以上音色）。

#### 2. 选中文字朗读后应“从此处继续往下读”，而不是只读完选中句就停
- **用户反馈**：“选中文字读之后，它只会读我选中的部分。读完就停下了，我是希望它继续读下去的。”
- **已验证根因**：
  - `apps/readest-app/src/app/reader/components/annotator/Annotator.tsx` 第 2434～2447 行 `handleSpeakText(oneTime: boolean)`（以及弹出菜单/快捷键调用处）向 `tts-speak` 派发了 `oneTime: true`；
  - `apps/readest-app/src/app/reader/hooks/useTTSControl.ts` 第 1505～1517 行当 `oneTime && !!ttsSpeakRange`（且非固定旁白书籍）时，走到 `genSSMLRaw(ttsSpeakRange.toString().trim())` 只朗读选中片段即结束，而不是走 `ttsController.startFromRange(ttsSpeakRange, ttsFromIndex)` 从此处向下连续朗读。
- **改进方向**：
  - 检查选中文本工具栏按钮与快捷键的所有调用入口：在 `Readest Voice`（`isVoiceAppLocal()`）中，划词点“朗读”应从选中起点/位置开始连续往下读（`startFromRange` / `oneTime: false`），确保读完选中部分自然接续下文，同时保留非 Voice 版上游行为与测试兼容。

#### 3. 开关朗读后文字版面发生重排跳页 + 右侧边栏/字符裁切排查
- **用户反馈**：“在进行一些操作之后，就比如让它读一段话之后，文字会变。本来这页的文字可能到下一页去了。”
- **已验证根因（开关 TTS 触发重排跳页）**：
  - `apps/readest-app/src/app/reader/components/FoliateViewer.tsx` 第 1461～1518 行：`applyMarginAndGap()` 会根据 `viewState?.ttsEnabled` 动态计算 `miniPlayerClearance`，将其加入 `marginBottom`，写入 `renderer.setAttribute('margin-bottom', ...)` 并触发 `layoutSignature` 变化与 `invalidateChapterScreens()`。
  - 结果每次点开朗读 / 停止朗读 / 面板切换，底部留白高度改变 → 全书分页重新排版 → 原本在本页末尾的文字直接挤到下一页！
- **同步需要排查的右侧裁剪感**（见 `local-references/weread-vs-readest-voice-side-by-side.jpg`）：
  - 在并排对比图中，Readest Voice 窗口右侧文字接近边缘略显局促甚至末尾字符紧贴边线。需排查 `settingsService.ts`（`getVoiceDefaultViewSettings()` 当前设置 `marginLeftPx: 48`、`marginRightPx: 48`、`gapPercent: 8`、`columnGapPx: 48`）、`FoliateViewer.tsx` 的 `applyMarginAndGap()` 与 `packages/foliate-js/paginator.js` 第 2204～2235 行（`getHorizontalColumnMetrics` 与 `getColumnGapHostTracks`：未设 `columnGap` 时双栏外侧边距按 `margin / 4 + gap / 4` 计算；覆盖 `columnGap` 后由宿主轨道分配留白，需实测检查是否存在窗口边缘裁字或内外边距失衡）。
- **改进方向**：
  - 朗读悬浮条应作为**覆盖层**或始终保持页面版心尺寸恒定，开启/关闭/切换 TTS 控制条时**绝对不改变页面 `margin` / 行数 / 分页断点**，彻底消除跳页；
  - 从根上把字宽、左右外边距、双栏中缝间距调到与微信读书一致的舒展比例，杜绝任何右边缘贴边或裁切。

#### 4. 修复单栏/双栏下右侧点击翻页过于敏感，保证单击中央呼出浮动控制界面
- **用户反馈**：“现在翻页太敏感了，在右半中间的位置都会直接触发翻页而不是单击一下出现浮动界面。”
- **已验证根因**：
  - `apps/readest-app/src/app/reader/hooks/usePagination.ts` 第 37～49 行 & 第 441～490 行：
    - 非图片/表格点击时 `columnCount` 为 `1`，热区按整页宽度划分；
    - `isCenterZone` 仅占 **`37.5% ～ 62.5%`（中央 25%）**；
    - 在双栏大屏阅读时，右半栏正中间落在整窗的 **75%** 左右，直接落入“右半翻页区”，导致用户点右页中间想呼出菜单时直接翻页。
- **改进方向**：
  - 重新设计更符合微信读书 / 桌面双栏阅读直觉的点击热区：例如**只在左右最外侧窄边触发翻页**，或提供**「点击呼出菜单区域宽度 / 关闭正文左中右点击翻页（桌面保留边缘或键盘/滚轮翻页）」**等可配置选项，并把相关开关直接放进单击呼出的浮动控制栏里。

#### 5. 全面对齐微信读书体验：单机浮层控制中心、字宽边距与“翻书页动画”
- **用户反馈**：
  - “界面还是不太舒服，这是字宽边距这些方面的事，微信读书这方面就更舒服。”
  - “现在相对来说有点简陋或者说用不习惯。字号，翻页设置什么都应该在单击后弹出的界面里的。总体就和微信读书对齐就行了。翻书页动画是否也能做下。我希望获得比较完整的体验，肯定不限于我这里说的这几个。需要你自己去对比去研究。”
- **已验证现状缺口**：
  - `apps/readest-app/src/app/reader/components/footerbar/FooterBar.tsx` 与 `DesktopFooterBar.tsx`：桌面端单击呼出的底栏目前只有后退/前进/页码滑块/耳机按钮/上下页箭头；而 `FontLayoutPanel`、`ColorPanel`、`NavigationPanel` 仅在移动端断点展示，迫使桌面用户去右上角三点菜单里再打开臃肿的全局 `SettingsDialog`。
  - **字宽与边距对比**（`local-references/weread-vs-readest-voice-side-by-side.jpg`）：
    - 微信读书正文：默认字号约 16–17px（当前 Readest Voice 设为 `20px` 偏大过满）、单栏文字宽度适中、四周边距留白充足且双栏中缝呼吸感好、页眉章节与页码轻量干净、无多余全局气泡遮挡。
  - **翻页动画（`pageTurnStyle` / `animated`）**：
    - `packages/foliate-js/paginator.js` 已内置 `animated` 属性与 `#layeredTurn` 层叠翻页基础设施，且 `apps/readest-app/src/types/book.ts` 已有 `animated` 与 `pageTurnStyle`。需调研现有已实现样式与仿真书页翻动效果（如拟真卷页 curl / 平滑滑动 slide / 淡入淡出 / 无动画），并评估桌面单/双栏下的丝滑表现。
- **Phase 3 执行建议**：
  - 动手前**先对照微信读书 Mac 版截图与源码全面做一轮设计拆解与规划（按标准流程先澄清交互细节，再出 spec + tickets 实施并做真实打包视觉对比验收）**，重点研究：
    1. **单击正文后的统一浮动工具栏**：顶部章节/目录/搜索/笔记/窗口控制 + 底部直接可用的**目录、进度条、字号/字体/行距/页边距/版心宽度、主题配色、翻页模式（单栏/双栏/上下滚动、翻页动画开关与样式、点击翻页区域设置）、语音朗读入口**，像微信读书一样一键气泡展开，不用层层进设置弹窗。
    2. **更舒适的默认排版尺度**：微调默认字号、行高、段距、外边距、栏宽与双栏中缝，达到微信读书级别的视觉宽松感与呼吸感。
    3. **语音控制面板与精简条二次优化**：解决开关朗读重排跳页、划词续读、控制与音色列表分离。

---

## 四、给新聊天的开局提示词（可直接复制发送）

```text
请先阅读项目根目录下的 `AGENTS.md`、`docs/HANDOFF.md` 和 `docs/ARCHITECTURE.md`，并查看 `local-references/` 里的参考截图，了解当前 Readest Voice 项目的进度与两条待办。

我们需要按顺序做两件事（第一步完成后再开始第二步）：
1. **先把当前项目安全上传到 GitHub**：按 `HANDOFF.md` 里的检查清单先向我确认新建仓库用 Private 还是 Public，然后处理好 `packages/foliate-js` 子模块与主仓库的安全巡检并推送。
2. **随后按“标准流程”规划并推进 Phase 3**：把体验全面向微信读书对齐（控制与选音色分离/二级界面、划词从此处继续往下读、开关朗读不再触发重排跳页与边缘裁剪、重设单击中央唤起与边缘翻页热区、单击浮层内整合字号/边距/翻页设置/翻书动画等完整体验）。请先调研并和我对齐关键设计细节再动手。
```
