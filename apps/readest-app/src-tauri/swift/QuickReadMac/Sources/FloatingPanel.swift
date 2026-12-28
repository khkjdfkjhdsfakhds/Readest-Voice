import AppKit
import Foundation

// MARK: - Non-Activating Floating Orb + Action Capsule + Mini-Player NSPanel

public final class NonActivatingPanel: NSPanel {
    public override var canBecomeKey: Bool { false }
    public override var canBecomeMain: Bool { false }

    public init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false
        )
        level = .floating
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        isMovableByWindowBackground = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        animationBehavior = .utilityWindow
    }
}

public enum PanelDisplayMode: String {
    case orb
    case capsule
    case player
}

public final class QuickReadFloatingPanelController: NSObject {
    public var onAction: ((String) -> Void)?
    public var onSelectVoice: ((String, String) -> Void)?
    public var onSetRate: ((Double) -> Void)?
    public var onSetBubbleMode: ((String) -> Void)?
    public var onOpenAccessibilitySettings: (() -> Void)?
    public var onOpenMainWindow: (() -> Void)?

    private let panel: NonActivatingPanel
    private let rootView: NSView
    private var mode: PanelDisplayMode = .orb
    private var state: QuickReadPanelState = .initial
    private var voices: [QuickReadVoiceOption] = []
    private var screenObserver: NSObjectProtocol?

    private let orbSize: CGFloat = 44
    private let capsuleSize = NSSize(width: 288, height: 52)
    private let playerSize = NSSize(width: 372, height: 184)

    // Orb dragging state
    private var dragStartScreen: CGPoint?
    private var dragStartOrigin: CGPoint?
    private var didDragMove = false
    private let positionKey = "com.readest.voice.quickReadOrbOrigin"

    // Subviews
    private let cardView = NSView()
    private let orbButton = NSButton()
    private let capsuleStack = NSStackView()
    private let readSelBtn = NSButton()
    private let readFromBtn = NSButton()
    private let moreBtn = NSButton()

    // Player subviews
    private let playerContainer = NSView()
    private let engineBtn = NSButton()
    private let speedBtn = NSButton()
    private let codeToggleBtn = NSButton()
    private let expandBtn = NSButton()
    private let collapseBtn = NSButton()
    private let subtitleLabel = NSTextField(wrappingLabelWithString: "")
    private let statusBanner = NSTextField(wrappingLabelWithString: "")
    private let prevBtn = NSButton()
    private let playPauseBtn = NSButton()
    private let nextBtn = NSButton()
    private let stopBtn = NSButton()
    private let progressLabel = NSTextField(labelWithString: "")
    private let actionRow = NSStackView()
    private let primaryActionBtn = NSButton()
    private let secondaryActionBtn = NSButton()

    // Selection Bubble Panel (separate tiny non-activating panel, default OFF)
    private let bubblePanel: NonActivatingPanel
    private var bubbleDismissTimer: Timer?

    public override init() {
        let initialOrigin = QuickReadFloatingPanelController.defaultOrigin(size: NSSize(width: 44, height: 44))
        self.panel = NonActivatingPanel(contentRect: NSRect(origin: initialOrigin, size: NSSize(width: 44, height: 44)))
        self.rootView = NSView(frame: NSRect(x: 0, y: 0, width: 44, height: 44))
        self.bubblePanel = NonActivatingPanel(contentRect: NSRect(x: 0, y: 0, width: 176, height: 38))
        super.init()

        if let saved = loadSavedOrigin() {
            panel.setFrameOrigin(clampOrigin(saved, size: NSSize(width: orbSize, height: orbSize)))
        }
        panel.contentView = rootView
        buildCardUI()
        buildBubbleUI()
        render()

        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.ensureOnScreen()
        }
    }

    public func showInitialIfNeeded(orbVisible: Bool) {
        state.orbVisible = orbVisible
        if orbVisible {
            ensureOnScreen()
            panel.orderFrontRegardless()
        } else {
            panel.orderOut(nil)
        }
    }

    public func updateState(_ newState: QuickReadPanelState) {
        let prevStatus = state.status
        state = newState

        if !state.orbVisible && (state.status == "idle") {
            panel.orderOut(nil)
            return
        }

        let isActiveSession = ["extracting", "loading_model", "playing", "paused", "finished_reply", "awaiting_cloud_confirm", "error"].contains(state.status)
        if isActiveSession && prevStatus == "idle" {
            mode = .player
        } else if state.status == "idle" && mode == .player {
            mode = .orb
        }

        render()
        if state.orbVisible || isActiveSession {
            ensureOnScreen()
            panel.orderFrontRegardless()
        }
    }

    public func updateVoices(_ newVoices: [QuickReadVoiceOption]) {
        self.voices = newVoices
    }

    public func showSelectionBubble(near rect: CGRect) {
        let sz = NSSize(width: 176, height: 38)
        let origin = clampOrigin(CGPoint(x: rect.midX - sz.width / 2, y: rect.minY - 8), size: sz)
        bubblePanel.setFrame(NSRect(origin: origin, size: sz), display: true)
        bubblePanel.orderFrontRegardless()
        bubbleDismissTimer?.invalidate()
        bubbleDismissTimer = Timer.scheduledTimer(withTimeInterval: 6.0, repeats: false) { [weak self] _ in
            self?.hideSelectionBubble()
        }
    }

    public func hideSelectionBubble() {
        bubbleDismissTimer?.invalidate()
        bubbleDismissTimer = nil
        bubblePanel.orderOut(nil)
    }

    public func setOrbVisible(_ visible: Bool) {
        state.orbVisible = visible
        if visible {
            ensureOnScreen()
            panel.orderFrontRegardless()
        } else if state.status == "idle" {
            panel.orderOut(nil)
        }
    }

    public func collapseToOrb() {
        mode = .orb
        render()
    }

    public func expandCapsule() {
        mode = .capsule
        render()
    }

    public func expandPlayer() {
        mode = .player
        render()
        ensureOnScreen()
        panel.orderFrontRegardless()
    }

    public func shutdown() {
        bubbleDismissTimer?.invalidate()
        bubblePanel.orderOut(nil)
        panel.orderOut(nil)
        if let obs = screenObserver {
            NotificationCenter.default.removeObserver(obs)
            screenObserver = nil
        }
    }

    // MARK: - Build UI

    private func buildCardUI() {
        cardView.wantsLayer = true
        cardView.layer?.masksToBounds = true
        cardView.layer?.borderWidth = 1
        rootView.addSubview(cardView)

        // Orb button
        let dragView = OrbDragView(frame: NSRect(x: 0, y: 0, width: orbSize, height: orbSize))
        dragView.onMouseDown = { [weak self] event in self?.beginDrag(event) }
        dragView.onMouseDragged = { [weak self] event in self?.continueDrag(event) }
        dragView.onMouseUp = { [weak self] event in self?.finishDrag(event) }
        dragView.identifier = NSUserInterfaceItemIdentifier("orb-drag")

        orbButton.bezelStyle = .regularSquare
        orbButton.isBordered = false
        orbButton.title = ""
        orbButton.font = .systemFont(ofSize: 18, weight: .semibold)
        orbButton.wantsLayer = true
        orbButton.isEnabled = false // handled by OrbDragView for clean click-vs-drag
        orbButton.setAccessibilityLabel("Readest Voice 随手朗读悬浮球")
        dragView.addSubview(orbButton)
        orbButton.frame = dragView.bounds
        cardView.addSubview(dragView)

        // Capsule buttons
        capsuleStack.orientation = .horizontal
        capsuleStack.spacing = 6
        capsuleStack.alignment = .centerY
        capsuleStack.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)

        stylePillButton(readSelBtn, title: "读这段", target: self, action: #selector(handleReadSelectionClick))
        stylePillButton(readFromBtn, title: "从这读", target: self, action: #selector(handleReadFromHereClick), primary: true)
        styleIconButton(moreBtn, symbol: "ellipsis", fallback: "···", target: self, action: #selector(handleMoreMenuClick))
        readSelBtn.widthAnchor.constraint(greaterThanOrEqualToConstant: 82).isActive = true
        readFromBtn.widthAnchor.constraint(greaterThanOrEqualToConstant: 82).isActive = true
        moreBtn.widthAnchor.constraint(equalToConstant: 32).isActive = true

        capsuleStack.addArrangedSubview(readSelBtn)
        capsuleStack.addArrangedSubview(readFromBtn)
        capsuleStack.addArrangedSubview(moreBtn)
        cardView.addSubview(capsuleStack)

        // Expanded Mini-Player UI
        buildPlayerUI()
        cardView.addSubview(playerContainer)
    }

    private func buildPlayerUI() {
        playerContainer.frame = NSRect(origin: .zero, size: playerSize)

        // Top row: Engine/Voice badge | Speed | Code toggle | Expand | Collapse
        styleCompactButton(engineBtn, title: "本地 · 默认音色", target: self, action: #selector(handleVoiceMenuClick))
        styleCompactButton(speedBtn, title: "1.0×", target: self, action: #selector(handleSpeedMenuClick))
        styleCompactButton(codeToggleBtn, title: "跳代码", target: self, action: #selector(handleCodeToggleClick))
        styleIconButton(expandBtn, symbol: "arrow.up.left.and.arrow.down.right", fallback: "全文", target: self, action: #selector(handleExpandDrawerClick))
        styleIconButton(collapseBtn, symbol: "minus", fallback: "−", target: self, action: #selector(handleCollapseClick))

        let topRow = NSStackView(views: [engineBtn, speedBtn, codeToggleBtn])
        topRow.orientation = .horizontal
        topRow.spacing = 6
        topRow.alignment = .centerY
        engineBtn.setContentHuggingPriority(.required, for: .horizontal)
        speedBtn.setContentHuggingPriority(.required, for: .horizontal)
        codeToggleBtn.setContentHuggingPriority(.required, for: .horizontal)
        topRow.frame = NSRect(x: 12, y: playerSize.height - 36, width: playerSize.width - 84, height: 24)
        playerContainer.addSubview(topRow)

        expandBtn.translatesAutoresizingMaskIntoConstraints = true
        collapseBtn.translatesAutoresizingMaskIntoConstraints = true
        expandBtn.layer?.cornerRadius = 8
        collapseBtn.layer?.cornerRadius = 8
        expandBtn.frame = NSRect(x: playerSize.width - 12 - 26 - 6 - 26, y: playerSize.height - 36, width: 26, height: 24)
        collapseBtn.frame = NSRect(x: playerSize.width - 12 - 26, y: playerSize.height - 36, width: 26, height: 24)
        playerContainer.addSubview(expandBtn)
        playerContainer.addSubview(collapseBtn)

        // Subtitle (large high-contrast text for tired eyes, true 2-line wrapping)
        subtitleLabel.font = .systemFont(ofSize: 15, weight: .medium)
        subtitleLabel.maximumNumberOfLines = 2
        subtitleLabel.lineBreakMode = .byWordWrapping
        subtitleLabel.cell?.wraps = true
        subtitleLabel.cell?.usesSingleLineMode = false
        subtitleLabel.cell?.truncatesLastVisibleLine = true
        subtitleLabel.preferredMaxLayoutWidth = playerSize.width - 28
        subtitleLabel.frame = NSRect(x: 14, y: playerSize.height - 98, width: playerSize.width - 28, height: 50)
        playerContainer.addSubview(subtitleLabel)

        // Status / Error / Loading banner
        statusBanner.font = .systemFont(ofSize: 12, weight: .regular)
        statusBanner.maximumNumberOfLines = 2
        statusBanner.lineBreakMode = .byWordWrapping
        statusBanner.cell?.wraps = true
        statusBanner.cell?.usesSingleLineMode = false
        statusBanner.cell?.truncatesLastVisibleLine = true
        statusBanner.preferredMaxLayoutWidth = playerSize.width - 28
        statusBanner.frame = NSRect(x: 14, y: 56, width: playerSize.width - 28, height: 34)
        playerContainer.addSubview(statusBanner)

        // Action row for Finished / Cloud confirm / Error states
        actionRow.orientation = .horizontal
        actionRow.spacing = 8
        actionRow.alignment = .centerY
        stylePillButton(primaryActionBtn, title: "再听一遍", target: self, action: #selector(handlePrimaryContextualAction), primary: true)
        stylePillButton(secondaryActionBtn, title: "继续读下一条回复", target: self, action: #selector(handleSecondaryContextualAction))
        actionRow.addArrangedSubview(primaryActionBtn)
        actionRow.addArrangedSubview(secondaryActionBtn)
        actionRow.frame = NSRect(x: 14, y: 52, width: playerSize.width - 28, height: 34)
        playerContainer.addSubview(actionRow)

        // Transport row: large ≥32pt hit targets, Pause strictly separate from Stop
        styleIconButton(prevBtn, symbol: "backward.end.fill", fallback: "上句", target: self, action: #selector(handlePrevClick))
        stylePillButton(playPauseBtn, title: "暂停", target: self, action: #selector(handlePlayPauseClick), primary: true)
        styleIconButton(nextBtn, symbol: "forward.end.fill", fallback: "下句", target: self, action: #selector(handleNextClick))
        styleIconButton(stopBtn, symbol: "stop.fill", fallback: "停止", target: self, action: #selector(handleStopClick))

        prevBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        prevBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true
        playPauseBtn.widthAnchor.constraint(equalToConstant: 78).isActive = true
        playPauseBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true
        nextBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        nextBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true
        stopBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        stopBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true

        prevBtn.toolTip = "上一句"
        nextBtn.toolTip = "下一句"
        stopBtn.toolTip = "停止朗读"
        playPauseBtn.toolTip = "暂停 / 继续"

        let transportRow = NSStackView(views: [prevBtn, playPauseBtn, nextBtn, stopBtn])
        transportRow.orientation = .horizontal
        transportRow.spacing = 8
        transportRow.alignment = .centerY
        transportRow.frame = NSRect(x: 12, y: 12, width: 260, height: 36)
        playerContainer.addSubview(transportRow)

        progressLabel.translatesAutoresizingMaskIntoConstraints = true
        progressLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        progressLabel.alignment = .right
        progressLabel.frame = NSRect(x: playerSize.width - 14 - 72, y: 21, width: 72, height: 18)
        playerContainer.addSubview(progressLabel)
    }

    private func buildBubbleUI() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 176, height: 38))
        container.wantsLayer = true
        container.layer?.cornerRadius = 19
        container.layer?.borderWidth = 1
        container.layer?.backgroundColor = NSColor(srgbRed: 0.11, green: 0.12, blue: 0.15, alpha: 0.99).cgColor
        container.layer?.borderColor = NSColor(white: 1.0, alpha: 0.18).cgColor

        let b1 = NSButton(frame: NSRect(x: 8, y: 5, width: 76, height: 28))
        stylePillButton(b1, title: "读这段", target: self, action: #selector(handleBubbleReadSelection))
        let b2 = NSButton(frame: NSRect(x: 92, y: 5, width: 76, height: 28))
        stylePillButton(b2, title: "从这读", target: self, action: #selector(handleBubbleReadFromHere), primary: true)

        container.addSubview(b1)
        container.addSubview(b2)
        bubblePanel.contentView = container
    }

    // MARK: - Rendering

    private func render() {
        // High-contrast dark ink card for maximum eye comfort over both light & dark apps
        let bgColor = NSColor(srgbRed: 0.10, green: 0.11, blue: 0.14, alpha: 0.99)
        let borderColor = state.status == "playing"
            ? NSColor(srgbRed: 0.31, green: 0.65, blue: 0.98, alpha: 0.85)
            : NSColor(white: 1.0, alpha: 0.18)

        cardView.layer?.backgroundColor = bgColor.cgColor
        cardView.layer?.borderColor = borderColor.cgColor

        let dragView = cardView.subviews.first { $0.identifier?.rawValue == "orb-drag" }
        let targetSize: NSSize
        switch mode {
        case .orb: targetSize = NSSize(width: orbSize, height: orbSize)
        case .capsule: targetSize = capsuleSize
        case .player: targetSize = playerSize
        }

        // Preserve right edge when expanding/collapsing near right edge of screen
        var frame = panel.frame
        let rightEdge = frame.maxX
        let bottomEdge = frame.minY
        let newX = rightEdge - targetSize.width
        let newOrigin = clampOrigin(CGPoint(x: newX, y: bottomEdge), size: targetSize)
        frame = NSRect(origin: newOrigin, size: targetSize)
        panel.setFrame(frame, display: true)
        rootView.frame = NSRect(origin: .zero, size: targetSize)
        cardView.frame = rootView.bounds
        cardView.layer?.cornerRadius = mode == .orb ? orbSize / 2 : (mode == .capsule ? capsuleSize.height / 2 : 16)

        dragView?.isHidden = mode != .orb
        capsuleStack.isHidden = mode != .capsule
        playerContainer.isHidden = mode != .player

        // Orb glyph & tint
        let orbTitle: String
        switch state.status {
        case "playing": orbTitle = "❚❚"
        case "paused": orbTitle = "▶"
        case "loading_model", "extracting": orbTitle = "…"
        case "error": orbTitle = "!"
        default: orbTitle = "听"
        }
        let attrs: [NSAttributedString.Key: Any] = [
            .foregroundColor: state.status == "error" ? NSColor.systemOrange : NSColor.white,
            .font: NSFont.systemFont(ofSize: state.status == "playing" ? 13 : 16, weight: .bold),
        ]
        orbButton.attributedTitle = NSAttributedString(string: orbTitle, attributes: attrs)

        if mode == .capsule {
            capsuleStack.frame = cardView.bounds
            setPillTitle(readSelBtn, "读这段文字", weight: .medium)
            setPillTitle(readFromBtn, "从这里开始读", weight: .semibold)
        }

        if mode == .player {
            let prefix = state.localOnly ? "本地" : "云端"
            setCompactTitle(engineBtn, attributed("\(prefix) · \(state.engineBadge)", color: state.localOnly ? NSColor(srgbRed: 0.52, green: 0.90, blue: 0.65, alpha: 1) : NSColor(srgbRed: 0.99, green: 0.78, blue: 0.42, alpha: 1), size: 11.5, weight: .semibold))
            setCompactTitle(speedBtn, attributed(Self.formatRate(state.rate), color: .white, size: 11.5, weight: .medium))
            setCompactTitle(codeToggleBtn, attributed(state.skipCodeBlocks ? "跳代码" : "读代码", color: state.skipCodeBlocks ? NSColor(white: 0.85, alpha: 1) : NSColor(srgbRed: 0.55, green: 0.78, blue: 1, alpha: 1), size: 11, weight: .medium))

            subtitleLabel.textColor = .white
            progressLabel.textColor = NSColor(white: 0.75, alpha: 1)
            statusBanner.textColor = NSColor(srgbRed: 1.0, green: 0.82, blue: 0.52, alpha: 1)

            let hasContextualRow = ["finished_reply", "awaiting_cloud_confirm", "error", "loading_model", "extracting"].contains(state.status)
            actionRow.isHidden = !hasContextualRow
            statusBanner.isHidden = hasContextualRow || (!state.partialWarning && (state.errorMessage ?? "").isEmpty)

            switch state.status {
            case "extracting":
                subtitleLabel.stringValue = "正在提取正文…"
                setPillTitle(primaryActionBtn, "取消", weight: .semibold)
                secondaryActionBtn.isHidden = true
            case "loading_model":
                subtitleLabel.stringValue = "正在唤醒本地语音模型…"
                setPillTitle(primaryActionBtn, "取消", weight: .semibold)
                secondaryActionBtn.isHidden = true
            case "awaiting_cloud_confirm":
                subtitleLabel.stringValue = "云端朗读约 \(state.pendingCloudChars) 字（将消耗云端额度）"
                setPillTitle(primaryActionBtn, "继续云端朗读", weight: .semibold)
                secondaryActionBtn.isHidden = false
                setPillTitle(secondaryActionBtn, "取消", weight: .medium)
            case "finished_reply":
                subtitleLabel.stringValue = state.partialWarning
                    ? "本条已获取部分已读完（可能还有折叠/未加载内容）"
                    : "本条回复已读完"
                setPillTitle(primaryActionBtn, "再听一遍", weight: .semibold)
                secondaryActionBtn.isHidden = !state.hasNextReply
                setPillTitle(secondaryActionBtn, "继续读下一条回复", weight: .medium)
            case "error":
                subtitleLabel.stringValue = state.errorMessage ?? "朗读遇到错误，已暂停。"
                if state.errorCode == "ax_permission_denied" {
                    setPillTitle(primaryActionBtn, "打开辅助功能设置", weight: .semibold)
                    secondaryActionBtn.isHidden = false
                    setPillTitle(secondaryActionBtn, "读剪贴板", weight: .medium)
                } else if state.canRetry {
                    setPillTitle(primaryActionBtn, "重试", weight: .semibold)
                    secondaryActionBtn.isHidden = !state.canSkip
                    setPillTitle(secondaryActionBtn, "跳过这句", weight: .medium)
                } else if state.canReadClipboard {
                    setPillTitle(primaryActionBtn, "读剪贴板", weight: .semibold)
                    secondaryActionBtn.isHidden = true
                } else {
                    setPillTitle(primaryActionBtn, "知道了", weight: .semibold)
                    secondaryActionBtn.isHidden = true
                }
            default:
                let clause = state.currentClause.isEmpty ? "准备就绪" : state.currentClause
                subtitleLabel.stringValue = clause
                if state.partialWarning {
                    statusBanner.isHidden = false
                    statusBanner.stringValue = "仅获取到部分正文"
                } else if let hint = state.errorMessage, !hint.isEmpty {
                    statusBanner.isHidden = false
                    statusBanner.stringValue = hint
                }
            }

            let isPlaying = state.status == "playing"
            let canPlayPause = ["playing", "paused"].contains(state.status)
            // Only show the primary Play/Pause pill when playback is active/paused so contextual
            // states (extracting/loading/finished/confirm/error) never show a dim disabled blue pill.
            playPauseBtn.isHidden = !canPlayPause
            playPauseBtn.attributedTitle = attributed(isPlaying ? "暂停" : "继续", color: .white, size: 13, weight: .semibold)
            let canControl = ["playing", "paused", "finished_reply"].contains(state.status)
            prevBtn.isEnabled = canControl && state.clauseIndex > 0
            nextBtn.isEnabled = canControl && state.totalClauses > 0 && state.clauseIndex + 1 < state.totalClauses
            playPauseBtn.isEnabled = canPlayPause
            stopBtn.isEnabled = state.status != "idle"
            prevBtn.alphaValue = prevBtn.isEnabled ? 1.0 : 0.4
            nextBtn.alphaValue = nextBtn.isEnabled ? 1.0 : 0.4
            stopBtn.alphaValue = stopBtn.isEnabled ? 1.0 : 0.4

            if state.totalClauses > 0 {
                let shown = min(state.clauseIndex + 1, state.totalClauses)
                progressLabel.stringValue = "\(shown) / \(state.totalClauses)"
            } else {
                progressLabel.stringValue = ""
            }
        }
    }

    // MARK: - Drag & Edge Snap

    private func beginDrag(_ event: NSEvent) {
        dragStartScreen = NSEvent.mouseLocation
        dragStartOrigin = panel.frame.origin
        didDragMove = false
    }

    private func continueDrag(_ event: NSEvent) {
        guard let startScreen = dragStartScreen, let startOrigin = dragStartOrigin else { return }
        let cur = NSEvent.mouseLocation
        let dx = cur.x - startScreen.x
        let dy = cur.y - startScreen.y
        if abs(dx) > 4 || abs(dy) > 4 { didDragMove = true }
        let next = clampOrigin(CGPoint(x: startOrigin.x + dx, y: startOrigin.y + dy), size: panel.frame.size)
        panel.setFrameOrigin(next)
    }

    private func finishDrag(_ event: NSEvent) {
        defer {
            dragStartScreen = nil
            dragStartOrigin = nil
        }
        if didDragMove {
            let snapped = snapToNearestEdge(panel.frame.origin, size: panel.frame.size)
            panel.setFrameOrigin(snapped)
            saveOrigin(snapped)
            return
        }
        // Click behavior: double-click or right-click opens the player;
        // single click on idle orb opens action capsule, on playing/paused orb toggles pause.
        if event.clickCount >= 2 && state.status != "idle" {
            expandPlayer()
        } else if state.status == "playing" || state.status == "paused" {
            onAction?("toggle_pause")
        } else if mode == .orb {
            mode = .capsule
            render()
        } else {
            mode = .orb
            render()
        }
    }

    private func ensureOnScreen() {
        let clamped = clampOrigin(panel.frame.origin, size: panel.frame.size)
        panel.setFrameOrigin(clamped)
    }

    private func clampOrigin(_ origin: CGPoint, size: NSSize) -> CGPoint {
        let screens = NSScreen.screens
        let targetScreen = screens.first(where: { $0.frame.contains(CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)) })
            ?? NSScreen.main
            ?? screens.first
        guard let vf = targetScreen?.visibleFrame else { return origin }
        let pad: CGFloat = 10
        let x = min(max(vf.minX + pad, origin.x), max(vf.minX + pad, vf.maxX - size.width - pad))
        let y = min(max(vf.minY + pad, origin.y), max(vf.minY + pad, vf.maxY - size.height - pad))
        return CGPoint(x: x, y: y)
    }

    private func snapToNearestEdge(_ origin: CGPoint, size: NSSize) -> CGPoint {
        let targetScreen = NSScreen.screens.first(where: { $0.frame.contains(CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)) })
            ?? NSScreen.main
        guard let vf = targetScreen?.visibleFrame else { return origin }
        let pad: CGFloat = 12
        let midX = origin.x + size.width / 2
        let snappedX = midX < vf.midX ? vf.minX + pad : vf.maxX - size.width - pad
        return clampOrigin(CGPoint(x: snappedX, y: origin.y), size: size)
    }

    private static func defaultOrigin(size: NSSize) -> CGPoint {
        guard let vf = NSScreen.main?.visibleFrame else { return CGPoint(x: 100, y: 200) }
        return CGPoint(x: vf.maxX - size.width - 16, y: vf.midY - size.height / 2)
    }

    private func saveOrigin(_ pt: CGPoint) {
        UserDefaults.standard.set([Double(pt.x), Double(pt.y)], forKey: positionKey)
    }

    private func loadSavedOrigin() -> CGPoint? {
        guard let arr = UserDefaults.standard.array(forKey: positionKey) as? [Double], arr.count == 2 else {
            return nil
        }
        return CGPoint(x: arr[0], y: arr[1])
    }

    // MARK: - Actions

    @objc private func handleReadSelectionClick() {
        mode = .player
        render()
        onAction?("read_selection")
    }

    @objc private func handleReadFromHereClick() {
        mode = .player
        render()
        onAction?("read_from_here")
    }

    @objc private func handleBubbleReadSelection() {
        hideSelectionBubble()
        mode = .player
        render()
        onAction?("read_selection")
    }

    @objc private func handleBubbleReadFromHere() {
        hideSelectionBubble()
        mode = .player
        render()
        onAction?("read_from_here")
    }

    @objc private func handlePrevClick() { onAction?("prev_clause") }
    @objc private func handlePlayPauseClick() {
        if state.status == "finished_reply" {
            onAction?("reread_reply")
        } else {
            onAction?("toggle_pause")
        }
    }
    @objc private func handleNextClick() { onAction?("next_clause") }
    @objc private func handleStopClick() {
        onAction?("stop")
        mode = .orb
        render()
    }
    @objc private func handleCodeToggleClick() { onAction?("toggle_skip_code") }
    @objc private func handleExpandDrawerClick() { onAction?("open_drawer") }
    @objc private func handleCollapseClick() {
        mode = .orb
        render()
    }

    @objc private func handlePrimaryContextualAction() {
        switch state.status {
        case "loading_model", "extracting":
            onAction?("stop")
        case "awaiting_cloud_confirm":
            onAction?("confirm_cloud")
        case "finished_reply":
            onAction?("reread_reply")
        case "error":
            if state.errorCode == "ax_permission_denied" {
                onOpenAccessibilitySettings?()
            } else if state.canRetry {
                onAction?("retry_clause")
            } else if state.canReadClipboard {
                onAction?("read_clipboard")
            } else {
                onAction?("dismiss_error")
                mode = .orb
                render()
            }
        default:
            break
        }
    }

    @objc private func handleSecondaryContextualAction() {
        switch state.status {
        case "awaiting_cloud_confirm":
            onAction?("stop")
        case "finished_reply":
            onAction?("continue_next_reply")
        case "error":
            if state.errorCode == "ax_permission_denied" {
                onAction?("read_clipboard")
            } else if state.canSkip {
                onAction?("skip_clause")
            }
        default:
            break
        }
    }

    @objc private func handleMoreMenuClick() {
        let menu = NSMenu()
        menu.addItem(withTitle: "读剪贴板", action: #selector(menuReadClipboard), keyEquivalent: "").target = self
        menu.addItem(NSMenuItem.separator())
        let voiceItem = menu.addItem(withTitle: "切换音色", action: nil, keyEquivalent: "")
        voiceItem.submenu = buildVoicesSubmenu()
        let bubbleItem = menu.addItem(withTitle: "划词浮标", action: nil, keyEquivalent: "")
        bubbleItem.submenu = buildBubbleSubmenu()
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "打开 Readest Voice 主窗口", action: #selector(menuOpenMain), keyEquivalent: "").target = self
        menu.addItem(withTitle: "隐藏悬浮球", action: #selector(menuHideOrb), keyEquivalent: "").target = self
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: moreBtn.bounds.height), in: moreBtn)
    }

    @objc private func handleVoiceMenuClick() {
        let menu = buildVoicesSubmenu()
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: engineBtn.bounds.height), in: engineBtn)
    }

    @objc private func handleSpeedMenuClick() {
        let menu = NSMenu()
        for r in [0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5] {
            let item = NSMenuItem(title: Self.formatRate(r), action: #selector(menuPickSpeed(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = r
            item.state = abs(state.rate - r) < 0.01 ? .on : .off
            menu.addItem(item)
        }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: speedBtn.bounds.height), in: speedBtn)
    }

    private static func formatRate(_ r: Double) -> String {
        let rounded = (r * 100).rounded() / 100
        if rounded.truncatingRemainder(dividingBy: 1) == 0 {
            return String(format: "%.1f×", rounded)
        }
        var s = String(format: "%.2f", rounded)
        while s.hasSuffix("0") { s.removeLast() }
        return s + "×"
    }

    private func buildVoicesSubmenu() -> NSMenu {
        let menu = NSMenu()
        if voices.isEmpty {
            let item = NSMenuItem(title: "请先在主窗口设置音色", action: #selector(menuOpenMain), keyEquivalent: "")
            item.target = self
            menu.addItem(item)
            return menu
        }
        for v in voices {
            let tag = v.localOnly ? "本地" : "云端"
            let star = v.isFavorite ? "★ " : ""
            let item = NSMenuItem(title: "\(star)[\(tag)] \(v.label)", action: #selector(menuPickVoice(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = [v.engine, v.id]
            item.state = v.id == state.voiceId ? .on : .off
            menu.addItem(item)
        }
        return menu
    }

    private func buildBubbleSubmenu() -> NSMenu {
        let menu = NSMenu()
        let options: [(String, String)] = [
            ("off", "关闭（默认）"),
            ("ai_apps_only", "仅 AI 应用"),
        ]
        for (val, label) in options {
            let item = NSMenuItem(title: label, action: #selector(menuPickBubbleMode(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = val
            item.state = state.selectionBubbleMode == val ? .on : .off
            menu.addItem(item)
        }
        return menu
    }

    @objc private func menuReadClipboard() { onAction?("read_clipboard") }
    @objc private func menuOpenMain() { onOpenMainWindow?() }
    @objc private func menuHideOrb() { onAction?("hide_orb") }
    @objc private func menuPickSpeed(_ sender: NSMenuItem) {
        if let r = sender.representedObject as? Double { onSetRate?(r) }
    }
    @objc private func menuPickVoice(_ sender: NSMenuItem) {
        if let pair = sender.representedObject as? [String], pair.count == 2 {
            onSelectVoice?(pair[0], pair[1])
        }
    }
    @objc private func menuPickBubbleMode(_ sender: NSMenuItem) {
        if let mode = sender.representedObject as? String { onSetBubbleMode?(mode) }
    }

    // MARK: - Styling Helpers

    private func setPillTitle(_ btn: NSButton, _ title: String, size: CGFloat = 12, weight: NSFont.Weight = .medium) {
        let attr = attributed(title, color: .white, size: size, weight: weight)
        btn.attributedTitle = attr
        let textWidth = ceil(attr.size().width)
        let targetWidth = max(68, textWidth + 28)
        if let existing = btn.constraints.first(where: { $0.identifier == "pill-min-w" }) {
            existing.constant = targetWidth
        } else {
            let c = btn.widthAnchor.constraint(greaterThanOrEqualToConstant: targetWidth)
            c.identifier = "pill-min-w"
            c.isActive = true
        }
    }

    private func stylePillButton(_ btn: NSButton, title: String, target: AnyObject, action: Selector, primary: Bool = false) {
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 15
        btn.layer?.backgroundColor = primary
            ? NSColor(srgbRed: 0.20, green: 0.50, blue: 0.90, alpha: 1.0).cgColor
            : NSColor(white: 1.0, alpha: 0.14).cgColor
        btn.target = target
        btn.action = action
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.heightAnchor.constraint(greaterThanOrEqualToConstant: 30).isActive = true
        setPillTitle(btn, title, size: 12.5, weight: primary ? .semibold : .medium)
    }

    private func setCompactTitle(_ btn: NSButton, _ attr: NSAttributedString) {
        btn.attributedTitle = attr
        let targetWidth = ceil(attr.size().width) + 16
        if let existing = btn.constraints.first(where: { $0.identifier == "compact-min-w" }) {
            existing.constant = targetWidth
        } else {
            let c = btn.widthAnchor.constraint(greaterThanOrEqualToConstant: targetWidth)
            c.identifier = "compact-min-w"
            c.isActive = true
        }
    }

    private func styleCompactButton(_ btn: NSButton, title: String, target: AnyObject, action: Selector) {
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 8
        btn.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.12).cgColor
        btn.target = target
        btn.action = action
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.heightAnchor.constraint(equalToConstant: 24).isActive = true
        setCompactTitle(btn, attributed(title, color: .white, size: 11.5, weight: .medium))
    }

    private func styleIconButton(_ btn: NSButton, symbol: String, fallback: String, target: AnyObject, action: Selector) {
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 10
        btn.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.12).cgColor
        if let baseImg = NSImage(systemSymbolName: symbol, accessibilityDescription: fallback) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .medium)
            let img = baseImg.withSymbolConfiguration(cfg) ?? baseImg
            img.isTemplate = true
            btn.image = img
            btn.imagePosition = .imageOnly
            btn.contentTintColor = .white
            btn.title = ""
        } else {
            btn.attributedTitle = attributed(fallback, color: .white, size: 11.5, weight: .medium)
        }
        btn.target = target
        btn.action = action
        btn.translatesAutoresizingMaskIntoConstraints = false
    }

    private func attributed(_ text: String, color: NSColor, size: CGFloat, weight: NSFont.Weight) -> NSAttributedString {
        NSAttributedString(string: text, attributes: [
            .foregroundColor: color,
            .font: NSFont.systemFont(ofSize: size, weight: weight),
        ])
    }
}

private final class OrbDragView: NSView {
    var onMouseDown: ((NSEvent) -> Void)?
    var onMouseDragged: ((NSEvent) -> Void)?
    var onMouseUp: ((NSEvent) -> Void)?

    override func mouseDown(with event: NSEvent) { onMouseDown?(event) }
    override func mouseDragged(with event: NSEvent) { onMouseDragged?(event) }
    override func mouseUp(with event: NSEvent) { onMouseUp?(event) }
}
