# Android 平板验收

验证范围为本地分支 feat/voice-tablet，基线 98436ba4d。所有私人截图只保存在忽略目录 local-references/tablet/，审查未包含书籍或截图。

## 自动化

- 最终版单元测试 1,748 个文件通过，4 个文件跳过。23,065 项通过，16 项跳过。运行 test:pr:web:unit 等价命令，独立缓存，5 个并发进程。
- Chrome 后台测试 TabletPanels 与 paginator-voice-tablet 共 6 项通过。使用本机已安装 Chrome，验证自动分页和滚动连续缩放、原段落可见、目录关闭与面板边界。
- TypeScript、Biome 通过。原有 nativePageTurn、BookStatsPage、paginator-goto-preloading 各一条提示，未修改这些文件。

## 设备与样本

小米 Pad 7S Pro 12.5，Android API 37，3200 × 2136，密度 400。旧 APK 与平板已安装包的 SHA-256 一致。使用保留数据的覆盖安装，未卸载或清空应用数据。旧书在上下滚动状态。微信读书对照为本机横屏宽单栏滚动。

临时 Android API 36 平板模拟器使用自写中文 TXT，经系统打开导入旧版本，随后保留书架升级。使用默认 Edge Xiaoxiao 实际合成，依据系统播放进度、AudioTrack 和画面高亮核对。模拟器关闭扬声器输出，不评估音质。窄屏手机布局通过临时模拟器 420 CSS 像素宽度检查。未向语音服务发送用户书页。

## 局限

没有在 Android 8–10、旧版 WebView 或其他品牌真机上验证。未在实体手机或桌面安装新包。固定版式、对照阅读和竖排的例外主要通过测试核对。若旧版 WebView 在极窄分屏冷启动时未能识别平板，可先将应用全屏再缩小。

## 最终安装与实测

产品提交 4265b0e05。签名发布包与实机安装包 SHA-256 均为 `058ee18758a4d847c260515f13e434c84f8a16062f95ccf70ed92ee533945934`。

- 实机旧书保留上下滚动。相同图文段落的横屏正文从约 44% 加宽至约 91%。自动模式横双竖单，再旋回双栏时原段落可见。手动单栏、双栏、滚动切换有效。排版面板出现 24px 双栏间距，主题和目录可开关。已恢复原书滚动与系统自动旋转。
- 实机对照图为 landscape-before.png、landscape-after.png、double-final.png、portrait-final.png。书架仅有一本用户书，满架密度由测试核对。
- 最终模拟器签名包横竖横连续朗读三次采样均为 PLAYING，同一音轨保持启动，进度由 5,197 ms 到 12,705 ms，高亮随原段落推进。轻点右侧收起条可打开播放器和音色面板。
- Android 系统窄分屏中从后台结束应用进程，再从原组合冷启动。进程重新创建，四种平板选项可用，正文单栏。退出分屏恢复横向双栏，原段落可见。冷启动和恢复截图为 cold-options.png、full-recovered.png。
