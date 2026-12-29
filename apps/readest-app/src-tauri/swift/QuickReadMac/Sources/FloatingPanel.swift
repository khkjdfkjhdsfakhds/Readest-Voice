import AppKit
import Foundation

// MARK: - Non-Activating Quick Read Mini-Window and Selection Toolbar

public class NonActivatingPanel: NSPanel {
    public override var canBecomeKey: Bool { false }
    public override var canBecomeMain: Bool { false }
    public override func animationResizeTime(_ newFrame: NSRect) -> TimeInterval { 0.15 }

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

public final class QuickReadFloatingPanelController: NSObject {
    public var onAction: ((String) -> Void)?
    public var onSetRate: ((Double) -> Void)?
    public var onOpenAccessibilitySettings: (() -> Void)?

    private let panel: NonActivatingPanel
    private let rootView: NSView
    private var presentation = PanelPresentationPolicy()
    private var state: QuickReadPanelState = .initial
    let voiceMenu = QuickReadVoiceMenu()
    private var screenObserver: NSObjectProtocol?

    private static let playerSize = NSSize(width: 372, height: 184)
    private var playerSize: NSSize { Self.playerSize }
    private let positionKey = "com.readest.voice.quickReadMiniWindowOrigin"
    private let legacyPositionKey = "com.readest.voice.quickReadOrbOrigin"
    private let cardView = NSView()
    private var monitors: [Any] = []
    private var menuObservers: [NSObjectProtocol] = []
    private var menuDepth = 0
    var resultIsTemporary: () -> Bool = { false }
    var closeTemporaryResult: () -> Void = {}
    var containsResultPoint: (CGPoint) -> Bool = { _ in false }
    var containsTemporaryResultPoint: (CGPoint) -> Bool = { _ in false }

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

    // Separate, non-activating panel for selection actions
    private let bubbleHeight: CGFloat = 38
    private let bubbleShadowInset: CGFloat = 14
    let bubblePanel: NonActivatingPanel
    private let bubbleBackdrop = SelectionBubbleBackdropView()
    private let bubbleShadowView = SelectionBubbleShadowView()
    private let bubbleContainer = SelectionBubbleContainerView()
    var bubbleCardScreenFrame: NSRect {
        bubblePanel.frame.insetBy(dx: bubbleShadowInset, dy: bubbleShadowInset)
    }
    private var copyFeedbackGeneration = 0
    private var bubbleDismissTimer: Timer?
    private var visibleToolbarActions = 0

    // Dark non-activating popover for continuous 0.05x-step speed control
    private let speedPopoverPanel: NonActivatingPanel
    private let speedPopoverCard = NSView()
    private let speedTitleLabel = NSTextField(labelWithString: "语速")
    private let speedValueLabel = NSTextField(labelWithString: "1.0×")
    private let speedResetBtn = NonActivatingButton()
    private let speedMinusBtn = NonActivatingButton()
    private let speedSlider = NonActivatingSlider()
    private let speedPlusBtn = NonActivatingButton()
    private var isDraggingSpeedSlider = false

    public override init() {
        let initialFrame = NSRect(origin: .zero, size: Self.playerSize)
        self.panel = NonActivatingPanel(contentRect: initialFrame)
        self.rootView = NSView(frame: initialFrame)
        self.bubblePanel = NonActivatingPanel(contentRect: NSRect(x: 0, y: 0, width: 484, height: bubbleHeight))
        self.speedPopoverPanel = NonActivatingPanel(contentRect: NSRect(origin: .zero, size: QuickReadSpeedSliderPolicy.popoverSize))
        super.init()

        bubblePanel.hasShadow = false
        speedPopoverPanel.appearance = NSAppearance(named: .darkAqua)
        speedPopoverPanel.setAccessibilityLabel("朗读语速调节")
        panel.contentView = rootView
        panel.isMovableByWindowBackground = true
        panel.setAccessibilityLabel(QuickReadPanelCopy.miniWindow)
        NotificationCenter.default.addObserver(self, selector: #selector(saveMiniWindowPosition),
                                               name: NSWindow.didMoveNotification, object: panel)
        buildCardUI()
        buildBubbleUI()
        buildSpeedPopoverUI()
        render()

        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.placeMiniWindow()
            self?.hideSelectionBubble()
            self?.hideSpeedPopover()
        }
    }

    func start() { installDismissalMonitors() }

    func loadSettings() {
        presentation.loadSettings()
        present()
    }

    @discardableResult
    func updateState(_ newState: QuickReadPanelState) -> Bool {
        guard presentation.apply(newState) else { return false }
        state = newState
        present()
        return true
    }

    func invalidate(requestId: String, stateSeq: UInt64) {
        presentation.invalidate(requestId: requestId, stateSeq: stateSeq)
        present()
    }

    var canRestore: Bool { presentation.canRestore }

    func restoreMiniWindow() {
        presentation.restore()
        present()
    }

    private func present() {
        guard presentation.isVisible else {
            hideSpeedPopover()
            panel.orderOut(nil)
            return
        }
        render()
        if !panel.isVisible {
            placeMiniWindow()
            panel.orderFrontRegardless()
        }
    }

    func updateVoices(_ catalog: QuickReadVoiceCatalogState) {
        voiceMenu.catalog = catalog
    }

    var onSelectionAction: ((SelectionAction, SelectionActionSnapshot) -> Void)?
    private var selection: SelectionActionSnapshot?
    private var selectionMenuOpen = false
    private var feedbackPanel: NonActivatingPanel?
    private var feedbackTimer: Timer?

    @discardableResult
    func showSelectionBubble(snapshot: SelectionActionSnapshot, unknownRetries: Int = 0) -> SelectionToolbarPlacement.Decision {
        guard !selectionMenuOpen else { return .hide }
        selection = snapshot
        copyFeedbackGeneration += 1
        bubbleContainer.setCopied(false)
        let decision = positionSelectionToolbar(snapshot, unknownRetries: unknownRetries)
        if case .show = decision {
            bubblePanel.orderFrontRegardless()
            startBubbleTimer()
        } else { hideSelectionBubble() }
        return decision
    }

    private func positionSelectionToolbar(_ snapshot: SelectionActionSnapshot, unknownRetries: Int) -> SelectionToolbarPlacement.Decision {
        let sizes = bubbleContainer.actionWidths.map { CGSize(width: $0, height: bubbleHeight) }
        let screens = NSScreen.screens.map { screen -> CGRect in
            let insets = screen.safeAreaInsets
            return screen.visibleFrame.intersection(CGRect(x: screen.frame.minX + insets.left,
                y: screen.frame.minY + insets.bottom, width: screen.frame.width - insets.left - insets.right,
                height: screen.frame.height - insets.top - insets.bottom))
        }
        let decision = SelectionToolbarPlacement.resolve(geometry: snapshot.geometry, window: snapshot.windowFrame,
            cursor: snapshot.cursor, gesture: snapshot.gesture, menu: snapshot.menu, screens: screens,
            sizes: sizes, unknownRetriesRemaining: unknownRetries, allowCursorFallback: snapshot.allowCursorFallback)
        if case let .show(card, count) = decision {
            visibleToolbarActions = count
            bubbleContainer.limitVisibleActions(to: count)
            sizeBubbleContent()
            bubblePanel.setFrame(card.insetBy(dx: -bubbleShadowInset, dy: -bubbleShadowInset), display: true)
        }
        return decision
    }

    private func startBubbleTimer() {
        bubbleDismissTimer?.invalidate()
        bubbleDismissTimer = Timer.scheduledTimer(withTimeInterval: 6, repeats: false) { [weak self] _ in
            guard let self else { return }
            if self.selectionMenuOpen || self.bubbleCardScreenFrame.contains(NSEvent.mouseLocation) {
                self.startBubbleTimer()
            } else { self.hideSelectionBubble() }
        }
    }

    public func hideSelectionBubble() {
        guard !selectionMenuOpen else { return }
        bubbleDismissTimer?.invalidate()
        bubbleDismissTimer = nil
        selection = nil
        bubblePanel.orderOut(nil)
    }

    func containsOwnPanelPoint(_ point: CGPoint) -> Bool {
        menuDepth > 0 || selectionMenuOpen || containsResultPoint(point) ||
            (feedbackPanel?.isVisible == true && feedbackPanel?.frame.contains(point) == true) ||
            (speedPopoverPanel.isVisible && speedPopoverPanel.frame.contains(point)) ||
            (panel.isVisible && panel.frame.contains(point)) ||
            (bubblePanel.isVisible && bubbleCardScreenFrame.contains(point))
    }

    func showTransientFeedback(_ message: String, actions: [(String, () -> Void)] = []) {
        feedbackTimer?.invalidate()
        feedbackPanel?.orderOut(nil)
        let label = NSTextField(labelWithString: message)
        label.font = .systemFont(ofSize: 13, weight: .medium)
        let size = NSSize(width: max(label.fittingSize.width + 28, CGFloat(actions.count * 94 + 20)),
                          height: actions.isEmpty ? 34 : 73)
        let cursor = NSEvent.mouseLocation
        let requested = CGRect(origin: CGPoint(x: cursor.x - size.width / 2, y: cursor.y + 18), size: size)
        let visible = (NSScreen.screens.first { $0.frame.contains(cursor) } ?? NSScreen.main)?.visibleFrame
        let toast = NonActivatingPanel(contentRect: visible.map { clampPanelFrame(requested, to: $0) } ?? requested)
        let background = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        background.material = .popover
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 10
        background.layer?.masksToBounds = true
        label.frame = NSRect(x: 14, y: size.height - 26, width: size.width - 28, height: 18)
        background.addSubview(label)
        for (index, entry) in actions.enumerated() {
            let (title, action) = entry
            let button = FeedbackButton(title: title, target: nil, action: nil)
            button.frame = NSRect(x: 10 + 94 * CGFloat(index), y: 7, width: 91, height: 30)
            button.target = button
            button.action = #selector(FeedbackButton.performCallback)
            button.callback = { [weak self] in
                self?.dismissFeedback()
                action()
            }
            background.addSubview(button)
        }
        toast.contentView = background
        toast.ignoresMouseEvents = actions.isEmpty
        feedbackPanel = toast
        toast.orderFrontRegardless()
        feedbackTimer = Timer.scheduledTimer(withTimeInterval: actions.isEmpty ? 2.8 : 30, repeats: false) { [weak self] _ in
            self?.dismissFeedback()
        }
    }

    private func dismissFeedback() {
        feedbackTimer?.invalidate()
        feedbackTimer = nil
        feedbackPanel?.orderOut(nil)
        feedbackPanel = nil
    }

    public func shutdown() {
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
        for observer in menuObservers { NotificationCenter.default.removeObserver(observer) }
        menuObservers.removeAll()
        menuDepth = 0
        presentation = PanelPresentationPolicy()
        hideSelectionBubble()
        hideSpeedPopover()
        feedbackTimer?.invalidate()
        feedbackPanel?.orderOut(nil)
        panel.orderOut(nil)
        if let obs = screenObserver {
            NotificationCenter.default.removeObserver(obs)
            screenObserver = nil
        }
    }

    // MARK: - Build UI

    private func buildCardUI() {
        cardView.frame = rootView.bounds
        cardView.wantsLayer = true
        cardView.layer?.masksToBounds = true
        cardView.layer?.cornerRadius = 16
        cardView.layer?.borderWidth = 1
        rootView.addSubview(cardView)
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
        styleIconButton(collapseBtn, symbol: "minus", fallback: QuickReadPanelCopy.hideMiniWindow, target: self, action: #selector(handleHideClick))
        collapseBtn.toolTip = QuickReadPanelCopy.hideMiniWindow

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
        for item in bubbleContainer.items {
            item.onClick = { [weak self] sender in self?.handleSelectionAction(sender) }
        }
        bubbleBackdrop.shadowView = bubbleShadowView
        bubbleBackdrop.addSubview(bubbleShadowView)
        bubbleShadowView.addSubview(bubbleContainer)
        bubblePanel.contentView = bubbleBackdrop
        bubblePanel.setAccessibilityLabel(QuickReadPanelCopy.selectionToolbar)
        layoutBubbleItems(resizeVisiblePanel: false)
        bubblePanel.setContentSize(bubbleBackdrop.frame.size)
    }

    private func buildSpeedPopoverUI() {
        let size = QuickReadSpeedSliderPolicy.popoverSize
        speedPopoverCard.frame = NSRect(origin: .zero, size: size)
        speedPopoverCard.wantsLayer = true
        speedPopoverCard.layer?.cornerRadius = 12
        speedPopoverCard.layer?.masksToBounds = true
        speedPopoverCard.layer?.borderWidth = 1
        speedPopoverCard.layer?.backgroundColor = NSColor(srgbRed: 0.11, green: 0.12, blue: 0.16, alpha: 0.99).cgColor
        speedPopoverCard.layer?.borderColor = NSColor(white: 1.0, alpha: 0.20).cgColor
        speedPopoverPanel.contentView = speedPopoverCard

        speedTitleLabel.font = .systemFont(ofSize: 11.5, weight: .medium)
        speedTitleLabel.textColor = NSColor(white: 0.70, alpha: 1)
        speedTitleLabel.frame = NSRect(x: 12, y: 61, width: 30, height: 18)
        speedPopoverCard.addSubview(speedTitleLabel)

        speedValueLabel.font = .monospacedDigitSystemFont(ofSize: 14, weight: .semibold)
        speedValueLabel.textColor = .white
        speedValueLabel.frame = NSRect(x: 44, y: 59, width: 64, height: 22)
        speedPopoverCard.addSubview(speedValueLabel)

        speedResetBtn.bezelStyle = .regularSquare
        speedResetBtn.isBordered = false
        speedResetBtn.wantsLayer = true
        speedResetBtn.layer?.cornerRadius = 7
        speedResetBtn.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.12).cgColor
        speedResetBtn.attributedTitle = attributed("重置 1.0×", color: .white, size: 11, weight: .medium)
        speedResetBtn.frame = NSRect(x: size.width - 12 - 66, y: 58, width: 66, height: 22)
        speedResetBtn.target = self
        speedResetBtn.action = #selector(handleSpeedResetClick)
        speedResetBtn.setAccessibilityLabel("重置语速为 1.0×")
        speedPopoverCard.addSubview(speedResetBtn)

        stylePopoverStepButton(speedMinusBtn, symbol: "minus", fallback: "−", toolTip: "减速 0.05×",
                               accessibilityLabel: "降低语速", action: #selector(handleSpeedMinusClick))
        speedMinusBtn.frame = NSRect(x: 12, y: 26, width: 26, height: 26)
        speedPopoverCard.addSubview(speedMinusBtn)

        speedSlider.frame = NSRect(x: 44, y: 28, width: 160, height: 22)
        speedSlider.minValue = QuickReadSpeedSliderPolicy.minRate
        speedSlider.maxValue = QuickReadSpeedSliderPolicy.maxRate
        speedSlider.doubleValue = QuickReadSpeedSliderPolicy.defaultRate
        speedSlider.isContinuous = true
        speedSlider.controlSize = .small
        speedSlider.trackFillColor = NSColor(srgbRed: 0.28, green: 0.60, blue: 0.98, alpha: 1.0)
        speedSlider.target = self
        speedSlider.action = #selector(handleSpeedSliderChanged(_:))
        speedSlider.onDragEnd = { [weak self] in
            guard let self, self.isDraggingSpeedSlider else { return }
            self.isDraggingSpeedSlider = false
            self.commitSpeedRate(self.speedSlider.doubleValue)
        }
        speedSlider.setAccessibilityLabel("朗读语速")
        speedPopoverCard.addSubview(speedSlider)

        stylePopoverStepButton(speedPlusBtn, symbol: "plus", fallback: "+", toolTip: "加速 0.05×",
                               accessibilityLabel: "提高语速", action: #selector(handleSpeedPlusClick))
        speedPlusBtn.frame = NSRect(x: 210, y: 26, width: 26, height: 26)
        speedPopoverCard.addSubview(speedPlusBtn)

        for (title, frame, align) in [
            ("0.05×", NSRect(x: 44, y: 8, width: 44, height: 14), NSTextAlignment.left),
            ("1.0×", NSRect(x: 104, y: 8, width: 36, height: 14), NSTextAlignment.center),
            ("2.0×", NSRect(x: 160, y: 8, width: 44, height: 14), NSTextAlignment.right),
        ] {
            let marker = NSTextField(labelWithString: title)
            marker.font = .monospacedDigitSystemFont(ofSize: 10, weight: .regular)
            marker.textColor = NSColor(white: 0.50, alpha: 1)
            marker.alignment = align
            marker.frame = frame
            speedPopoverCard.addSubview(marker)
        }
    }

    private func stylePopoverStepButton(_ btn: NSButton, symbol: String, fallback: String, toolTip: String,
                                        accessibilityLabel: String, action: Selector) {
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 7
        btn.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.12).cgColor
        if let baseImg = NSImage(systemSymbolName: symbol, accessibilityDescription: accessibilityLabel) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)
            let img = baseImg.withSymbolConfiguration(cfg) ?? baseImg
            img.isTemplate = true
            btn.image = img
            btn.imagePosition = .imageOnly
            btn.contentTintColor = .white
            btn.title = ""
        } else {
            btn.attributedTitle = attributed(fallback, color: .white, size: 12, weight: .semibold)
        }
        btn.toolTip = toolTip
        btn.setAccessibilityLabel(accessibilityLabel)
        btn.target = self
        btn.action = action
    }

    public func setSelectionBubbleActions(_ keys: [String]) {
        bubbleContainer.setEnabledActions(keys)
        layoutBubbleItems(resizeVisiblePanel: bubblePanel.isVisible)
    }

    func layoutBubbleItems(resizeVisiblePanel: Bool) {
        if resizeVisiblePanel, let selection {
            if case .show = positionSelectionToolbar(selection, unknownRetries: 0) { return }
            hideSelectionBubble()
        }
        sizeBubbleContent()
    }

    private func sizeBubbleContent() {
        let width = bubbleContainer.layoutItems(height: bubbleHeight)
        bubbleBackdrop.setFrameSize(NSSize(width: width + 2 * bubbleShadowInset, height: bubbleHeight + 2 * bubbleShadowInset))
        bubbleShadowView.frame = NSRect(x: bubbleShadowInset, y: bubbleShadowInset, width: width, height: bubbleHeight)
        bubbleContainer.frame = bubbleShadowView.bounds
    }

    public func renderSelectionBubblePreview(appearanceName: NSAppearance.Name, copiedState: Bool = false) -> NSImage? {
        bubbleContainer.renderPreview(appearanceName: appearanceName, copiedState: copiedState, height: bubbleHeight)
    }

    private func handleSelectionAction(_ sender: SelectionBarItemView) {
        guard let snapshot = selection, let action = SelectionAction(rawValue: sender.actionTag) else { return }
        if action == .more {
            let menu = NSMenu()
            for overflow in bubbleContainer.enabledActionKeys.dropFirst(visibleToolbarActions).compactMap(SelectionAction.init(settingKey:)) {
                let label = bubbleContainer.items[overflow.rawValue].label.stringValue
                let item = menu.addItem(withTitle: label, action: #selector(selectOverflowAction(_:)), keyEquivalent: "")
                item.target = self
                item.tag = overflow.rawValue
            }
            if !menu.items.isEmpty { menu.addItem(.separator()) }
            for (title, selector) in [("读剪贴板", #selector(selectionReadClipboard)),
                                      ("在此应用中禁用（\(snapshot.appName)）", #selector(selectionDisableApp)),
                                      ("更多设置…", #selector(selectionOpenSettings))] {
                let item = menu.addItem(withTitle: title, action: selector, keyEquivalent: "")
                item.target = self
                if selector == #selector(selectionReadClipboard) { menu.addItem(.separator()) }
            }
            selectionMenuOpen = true
            let cardRect = bubbleCardScreenFrame
            let origin = NSPoint(x: cardRect.maxX - menu.size.width, y: cardRect.minY - 24)
            menu.popUp(positioning: menu.items.first, at: origin, in: nil)
            selectionMenuOpen = false
            hideSelectionBubble()
            return
        }
        performSelectionAction(action, snapshot: snapshot)
    }

    @objc private func selectOverflowAction(_ item: NSMenuItem) {
        guard let action = SelectionAction(rawValue: item.tag), let selection else { return }
        performSelectionAction(action, snapshot: selection)
    }

    private func performSelectionAction(_ action: SelectionAction, snapshot: SelectionActionSnapshot) {
        if action == .copy {
            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            guard pasteboard.setString(snapshot.text, forType: .string) else {
                showTransientFeedback("复制失败")
                return
            }
            copyFeedbackGeneration += 1
            let generation = copyFeedbackGeneration
            bubbleContainer.setCopied(true)
            layoutBubbleItems(resizeVisiblePanel: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) { [weak self] in
                guard let self, self.copyFeedbackGeneration == generation else { return }
                self.bubbleContainer.setCopied(false)
                self.layoutBubbleItems(resizeVisiblePanel: false)
                if self.selection?.id == snapshot.id { self.hideSelectionBubble() }
            }
        } else {
            hideSelectionBubble()
            onSelectionAction?(action, snapshot)
        }
    }

    @objc private func selectionReadClipboard() { onAction?("read_clipboard") }
    @objc private func selectionOpenSettings() { onAction?("open_quick_read_settings") }
    @objc private func selectionDisableApp() {
        if let selection { onSelectionAction?(.disableApp, selection) }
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

        let prefix = state.localOnly ? "本地" : "云端"
        let usage = state.cloudPrefetchMode == .zeroPrefetch ? "极省" : "已发送约 \(state.actualDispatchedChars) 字"
        let engineTitle = state.paidCloud ? "\(state.engineBadge) · \(usage)" : "\(prefix) · \(state.engineBadge)"
        let totals = "预计 \(state.estimatedSpokenChars) · 已发送 \(state.actualDispatchedChars) · 缓存复用 \(state.cacheReusedChars) · 待播预取 \(state.pendingPrefetchChars)"
        engineBtn.toolTip = state.paidCloud ? ([totals] + state.modelUsage.map { $0.summary } + [state.cloudPrefetchMode.description, "字数按 UTF-16 估算，实际费用以服务商账单为准。"]).joined(separator: "\n") : nil
        setCompactTitle(engineBtn, attributed(engineTitle, color: state.localOnly ? NSColor(srgbRed: 0.52, green: 0.90, blue: 0.65, alpha: 1) : NSColor(srgbRed: 0.99, green: 0.78, blue: 0.42, alpha: 1), size: 11.5, weight: .semibold))
        if !isDraggingSpeedSlider {
            setCompactTitle(speedBtn, attributed(QuickReadSpeedSliderPolicy.formatRate(state.rate), color: .white, size: 11.5, weight: .medium))
            if speedPopoverPanel.isVisible { syncSpeedPopover(rate: state.rate) }
        }
        setCompactTitle(codeToggleBtn, attributed(state.skipCodeBlocks ? "跳代码" : "读代码", color: state.skipCodeBlocks ? NSColor(white: 0.85, alpha: 1) : NSColor(srgbRed: 0.55, green: 0.78, blue: 1, alpha: 1), size: 11, weight: .medium))

        subtitleLabel.textColor = .white
        progressLabel.textColor = NSColor(white: 0.75, alpha: 1)
        statusBanner.textColor = NSColor(srgbRed: 1.0, green: 0.82, blue: 0.52, alpha: 1)

        let hasContextualRow = ["finished_reply", "error", "loading_model", "extracting"].contains(state.status)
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
                setPillTitle(primaryActionBtn, ["uncertain_billing", "succeeded_but_decode_failed"].contains(state.errorCode ?? "") ? "重新请求这句" : "重试", weight: .semibold)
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

    private var placingMiniWindow = false

    private func placeMiniWindow() {
        let screens = NSScreen.screens
        guard let primary = screens.first?.visibleFrame else { return }
        let saved = loadOrigin(positionKey)
        let legacy = saved == nil ? loadOrigin(legacyPositionKey) : nil
        let frame = MiniWindowPlacement.frame(size: playerSize, savedOrigin: saved ?? legacy,
                                              legacy: legacy != nil, screens: screens.map { $0.visibleFrame },
                                              primary: primary)
        placingMiniWindow = true
        panel.setFrame(frame, display: panel.isVisible)
        placingMiniWindow = false
        if legacy != nil { UserDefaults.standard.set([Double(frame.minX), Double(frame.minY)], forKey: positionKey) }
    }

    @objc private func saveMiniWindowPosition() {
        guard panel.isVisible, !placingMiniWindow else { return }
        hideSpeedPopover()
        UserDefaults.standard.set([Double(panel.frame.minX), Double(panel.frame.minY)], forKey: positionKey)
    }

    private func loadOrigin(_ key: String) -> CGPoint? {
        guard let coordinates = UserDefaults.standard.array(forKey: key) as? [Double], coordinates.count == 2,
              coordinates.allSatisfy({ $0.isFinite }) else { return nil }
        return CGPoint(x: coordinates[0], y: coordinates[1])
    }

    private func installDismissalMonitors() {
        guard monitors.isEmpty else { return }
        let mask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]
        if let local = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak self] event in
            self?.handleDismissal(event) == true ? nil : event
        }) { monitors.append(local) }
        if let global = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] event in
            _ = self?.handleDismissal(event)
        }) { monitors.append(global) }
        for name in [NSMenu.didBeginTrackingNotification, NSMenu.didEndTrackingNotification] {
            menuObservers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                if name == NSMenu.didBeginTrackingNotification {
                    self.menuDepth += 1
                } else {
                    DispatchQueue.main.async {
                        self.menuDepth = max(0, self.menuDepth - 1)
                    }
                }
            })
        }
    }

    private func handleDismissal(_ event: NSEvent) -> Bool {
        if event.type == .keyDown {
            guard event.keyCode == 53, event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty else { return false }
            guard menuDepth == 0, !selectionMenuOpen else { return false }
            if speedPopoverPanel.isVisible { hideSpeedPopover(); return true }
            if resultIsTemporary() { closeTemporaryResult(); return true }
            if bubblePanel.isVisible { hideSelectionBubble(); return true }
            return false
        }
        let point = event.window?.convertPoint(toScreen: event.locationInWindow) ?? NSEvent.mouseLocation
        if speedPopoverPanel.isVisible {
            let speedBtnRect = panel.convertToScreen(speedBtn.convert(speedBtn.bounds, to: nil))
            if !speedPopoverPanel.frame.contains(point) && !speedBtnRect.contains(point) {
                hideSpeedPopover()
            }
        }
        if menuDepth == 0 && !selectionMenuOpen && !containsTemporaryResultPoint(point) { closeTemporaryResult() }
        return false
    }

    // MARK: - Actions

    @objc private func handlePrevClick() { onAction?("prev_clause") }
    @objc private func handlePlayPauseClick() {
        if state.status == "finished_reply" {
            onAction?("reread_reply")
        } else {
            onAction?("toggle_pause")
        }
    }
    @objc private func handleNextClick() { onAction?("next_clause") }
    @objc private func handleStopClick() { onAction?("stop") }
    @objc private func handleCodeToggleClick() { onAction?("toggle_skip_code") }
    @objc private func handleExpandDrawerClick() { onAction?("open_drawer") }
    @objc private func handleHideClick() {
        presentation.hide()
        present()
    }

    @objc private func handlePrimaryContextualAction() {
        switch state.status {
        case "loading_model", "extracting":
            onAction?("stop")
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
            }
        default:
            break
        }
    }

    @objc private func handleSecondaryContextualAction() {
        switch state.status {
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

    @objc private func handleVoiceMenuClick() {
        hideSpeedPopover()
        let menu = voiceMenu.makeMenu()
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: engineBtn.bounds.height), in: engineBtn)
    }

    @objc private func handleSpeedMenuClick() {
        if speedPopoverPanel.isVisible {
            hideSpeedPopover()
        } else {
            showSpeedPopover()
        }
    }

    private func showSpeedPopover() {
        isDraggingSpeedSlider = false
        syncSpeedPopover(rate: state.rate)
        positionSpeedPopover()
        speedPopoverPanel.orderFrontRegardless()
        speedPopoverPanel.order(.above, relativeTo: panel.windowNumber)
    }

    private func hideSpeedPopover() {
        isDraggingSpeedSlider = false
        if speedPopoverPanel.isVisible {
            speedPopoverPanel.orderOut(nil)
        }
        setCompactTitle(speedBtn, attributed(QuickReadSpeedSliderPolicy.formatRate(state.rate), color: .white, size: 11.5, weight: .medium))
    }

    private func positionSpeedPopover() {
        let screens = NSScreen.screens.map { $0.visibleFrame }
        guard let primary = screens.first else { return }
        let anchorScreen = panel.convertToScreen(speedBtn.convert(speedBtn.bounds, to: nil))
        let frame = QuickReadSpeedSliderPolicy.popoverFrame(anchorScreenRect: anchorScreen, screens: screens, primary: primary)
        speedPopoverPanel.setFrame(frame, display: true)
    }

    private func syncSpeedPopover(rate: Double) {
        let sliderRate = QuickReadSpeedSliderPolicy.snap(rate)
        speedSlider.doubleValue = sliderRate
        speedValueLabel.stringValue = QuickReadSpeedSliderPolicy.formatRate(rate)
        speedMinusBtn.isEnabled = sliderRate > QuickReadSpeedSliderPolicy.minRate + 0.0001
        speedMinusBtn.alphaValue = speedMinusBtn.isEnabled ? 1.0 : 0.4
        speedPlusBtn.isEnabled = sliderRate < QuickReadSpeedSliderPolicy.maxRate - 0.0001
        speedPlusBtn.alphaValue = speedPlusBtn.isEnabled ? 1.0 : 0.4
        let isDefault = abs(rate - QuickReadSpeedSliderPolicy.defaultRate) < 0.005
        speedResetBtn.isEnabled = !isDefault
        speedResetBtn.alphaValue = isDefault ? 0.45 : 1.0
    }

    private func commitSpeedRate(_ rate: Double) {
        let snapped = QuickReadSpeedSliderPolicy.snap(rate)
        syncSpeedPopover(rate: snapped)
        setCompactTitle(speedBtn, attributed(QuickReadSpeedSliderPolicy.formatRate(snapped), color: .white, size: 11.5, weight: .medium))
        if abs(snapped - state.rate) >= 0.001 {
            onSetRate?(snapped)
        }
    }

    @objc private func handleSpeedSliderChanged(_ sender: NSSlider) {
        let snapped = QuickReadSpeedSliderPolicy.snap(sender.doubleValue)
        sender.doubleValue = snapped
        syncSpeedPopover(rate: snapped)
        setCompactTitle(speedBtn, attributed(QuickReadSpeedSliderPolicy.formatRate(snapped), color: .white, size: 11.5, weight: .medium))
        let eventType = NSApp.currentEvent?.type
        if eventType == .leftMouseDown || eventType == .leftMouseDragged {
            isDraggingSpeedSlider = true
            return
        }
        isDraggingSpeedSlider = false
        commitSpeedRate(snapped)
    }

    @objc private func handleSpeedMinusClick() {
        commitSpeedRate(QuickReadSpeedSliderPolicy.stepped(from: speedSlider.doubleValue, deltaSteps: -1))
    }

    @objc private func handleSpeedPlusClick() {
        commitSpeedRate(QuickReadSpeedSliderPolicy.stepped(from: speedSlider.doubleValue, deltaSteps: 1))
    }

    @objc private func handleSpeedResetClick() {
        commitSpeedRate(QuickReadSpeedSliderPolicy.defaultRate)
    }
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

private final class FeedbackButton: NSButton {
    var callback: (() -> Void)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    @objc func performCallback() { callback?() }
}

private final class NonActivatingButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private final class NonActivatingSlider: NSSlider {
    var onDragEnd: (() -> Void)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        super.mouseDown(with: event)
        onDragEnd?()
    }
}

final class SelectionBubbleBackdropView: NSView {
    weak var shadowView: SelectionBubbleShadowView?

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        layer?.masksToBounds = false
    }

    required init?(coder: NSCoder) { nil }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard shadowView?.frame.contains(convert(point, from: superview)) == true else { return nil }
        return super.hitTest(point)
    }
}

final class SelectionBubbleShadowView: NSView {
    static let offset = CGSize(width: 0, height: -2)
    static func opacity(dark: Bool) -> Float { dark ? 0.34 : 0.08 }
    static func radius(dark: Bool) -> CGFloat { dark ? 8 : 7 }

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = false
        updateLayer()
    }

    required init?(coder: NSCoder) { nil }
    override var wantsUpdateLayer: Bool { true }

    override var frame: NSRect {
        didSet {
            let radius = SelectionBubbleContainerView.cornerRadius
            layer?.shadowPath = CGPath(roundedRect: bounds, cornerWidth: radius, cornerHeight: radius, transform: nil)
        }
    }

    override func updateLayer() {
        let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = Self.opacity(dark: dark)
        layer?.shadowRadius = Self.radius(dark: dark)
        layer?.shadowOffset = Self.offset
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateLayer()
    }
}

final class SelectionBubbleContainerView: NSView {
    static let cornerRadius: CGFloat = 10
    let items: [SelectionBarItemView]
    let divider = NSView()
    private(set) var primaryInk = NSColor.labelColor
    private(set) var surface = NSColor.windowBackgroundColor
    private(set) var copied = false
    private(set) var enabledActionKeys = QuickReadSettings.defaultSelectionBubbleActions

    init() {
        let descriptors = [("解释", "book.closed", nil), ("复制", "square.on.square", nil),
                           ("翻译", nil, nil), ("总结", "text.page", nil),
                           ("朗读", "speaker.wave.2", nil), ("从这读", "play.circle", nil),
                           ("", "ellipsis", "更多操作")]
        items = descriptors.enumerated().map { index, entry in
            SelectionBarItemView(actionTag: index, title: entry.0, symbol: entry.1, accessibilityTitle: entry.2)
        }
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = Self.cornerRadius
        layer?.masksToBounds = true
        layer?.borderWidth = 0.5
        divider.wantsLayer = true
        divider.setAccessibilityElement(false)
        addSubview(divider)
        items.forEach(addSubview)
        updateLayer()
    }

    required init?(coder: NSCoder) { nil }
    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        surface = dark ? NSColor(srgbRed: 0.149, green: 0.153, blue: 0.169, alpha: 0.99)
                       : NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
        primaryInk = dark ? NSColor(srgbRed: 0.96, green: 0.965, blue: 0.973, alpha: 1)
                          : NSColor(srgbRed: 0.06, green: 0.063, blue: 0.07, alpha: 1)
        let tone: CGFloat = dark ? 1 : 0
        layer?.backgroundColor = surface.cgColor
        layer?.borderColor = NSColor(white: tone, alpha: dark ? 0.13 : 0.08).cgColor
        divider.layer?.backgroundColor = NSColor(white: tone, alpha: dark ? 0.15 : 0.11).cgColor
        let hover = NSColor(white: tone, alpha: dark ? 0.09 : 0.055)
        let pressed = NSColor(white: tone, alpha: dark ? 0.15 : 0.10)
        effectiveAppearance.performAsCurrentDrawingAppearance {
            for item in items { item.applyAppearance(primaryInk: primaryInk, hoverColor: hover, pressedColor: pressed) }
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateLayer()
    }

    func setCopied(_ copied: Bool) {
        self.copied = copied
        items[SelectionAction.copy.rawValue].setContent(title: copied ? "已复制" : "复制",
                                                        symbol: copied ? "checkmark" : "square.on.square",
                                                        tint: copied ? .systemGreen : nil)
        updateLayer()
    }

    func setEnabledActions(_ keys: [String]) {
        let normalized = QuickReadSettings.normalizeSelectionBubbleActions(keys)
        enabledActionKeys = normalized
        limitVisibleActions(to: normalized.count)
        if copied && items[SelectionAction.copy.rawValue].isHidden { setCopied(false) }
    }

    var actionWidths: [CGFloat] {
        let more = items[SelectionAction.more.rawValue]
        var widths = [10 + more.itemWidth]
        for key in enabledActionKeys {
            guard let action = SelectionAction(settingKey: key), let previous = widths.last else { continue }
            widths.append(previous + items[action.rawValue].itemWidth + (widths.count == 1 ? 11 : 2))
        }
        return widths
    }

    func limitVisibleActions(to count: Int) {
        let enabledTags = Set(enabledActionKeys.prefix(count).compactMap { SelectionAction(settingKey: $0)?.rawValue })
        for item in items {
            item.isHidden = item.actionTag != SelectionAction.more.rawValue && !enabledTags.contains(item.actionTag)
        }
    }

    @discardableResult func layoutItems(height: CGFloat = 38) -> CGFloat {
        var x: CGFloat = 5
        divider.isHidden = !items.contains { !$0.isHidden && $0.actionTag != SelectionAction.more.rawValue }
        for item in items where !item.isHidden {
            if item.actionTag == SelectionAction.more.rawValue && !divider.isHidden {
                divider.frame = NSRect(x: x + 4, y: 12, width: 1, height: 14)
                x += 9
            }
            item.frame = NSRect(x: x, y: 4, width: item.itemWidth, height: 30)
            item.layoutContent()
            x = item.frame.maxX + 2
        }
        let width = x - 2 + 5
        setFrameSize(NSSize(width: width, height: height))
        return width
    }

    func renderPreview(appearanceName: NSAppearance.Name, copiedState: Bool, height: CGFloat = 38,
                       enabledActions: [String]? = nil) -> NSImage? {
        guard let requestedAppearance = NSAppearance(named: appearanceName) else { return nil }
        let previousAppearance = appearance
        let previousCopied = copied
        let previousFrame = frame
        let previousActions = enabledActionKeys
        defer {
            appearance = previousAppearance
            setEnabledActions(previousActions)
            setCopied(previousCopied)
            layoutItems(height: previousFrame.height)
            frame = previousFrame
        }
        appearance = requestedAppearance
        setCopied(copiedState)
        setEnabledActions(enabledActions ?? previousActions)
        layoutItems(height: height)

        let padding: CGFloat = 16
        let size = NSSize(width: ceil(bounds.width + 2 * padding), height: bounds.height + 2 * padding)
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * 2),
                                            pixelsHigh: Int(size.height * 2), bitsPerSample: 8,
                                            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                            bytesPerRow: 0, bitsPerPixel: 0),
              let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
        let bubbleRect = NSRect(origin: NSPoint(x: padding, y: padding), size: bounds.size)
        let dark = appearanceName == .darkAqua
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.cgContext.scaleBy(x: 2, y: 2)
        let backdrop = NSColor(white: dark ? 0.14 : 0.96, alpha: 1)
        backdrop.setFill()
        NSRect(origin: .zero, size: size).fill()
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(CGFloat(SelectionBubbleShadowView.opacity(dark: dark)))
        shadow.shadowBlurRadius = SelectionBubbleShadowView.radius(dark: dark)
        shadow.shadowOffset = SelectionBubbleShadowView.offset
        shadow.set()
        backdrop.setFill()
        NSBezierPath(roundedRect: bubbleRect, xRadius: Self.cornerRadius, yRadius: Self.cornerRadius).fill()
        NSGraphicsContext.restoreGraphicsState()

        requestedAppearance.performAsCurrentDrawingAppearance {
            context.cgContext.translateBy(x: padding, y: padding)
            let outline = NSBezierPath(roundedRect: bounds, xRadius: Self.cornerRadius, yRadius: Self.cornerRadius)
            NSGraphicsContext.saveGraphicsState()
            outline.addClip()
            surface.setFill()
            outline.fill()
            if let border = layer?.borderColor, let color = NSColor(cgColor: border) {
                color.setStroke()
                outline.lineWidth = 2 * (layer?.borderWidth ?? 0.5)
                outline.stroke()
            }
            if let fill = divider.layer?.backgroundColor, let color = NSColor(cgColor: fill) {
                color.setFill()
                divider.frame.fill()
            }
            for item in items where !item.isHidden {
                let iconFrame = item.imageView.frame.offsetBy(dx: item.frame.minX, dy: item.frame.minY)
                if let symbol = item.imageView.image, let tint = item.imageView.contentTintColor {
                    let symbolRect = NSRect(x: iconFrame.midX - symbol.size.width / 2,
                                            y: iconFrame.midY - symbol.size.height / 2,
                                            width: symbol.size.width, height: symbol.size.height)
                    context.cgContext.beginTransparencyLayer(auxiliaryInfo: nil)
                    symbol.draw(in: symbolRect, from: .zero, operation: .sourceOver, fraction: 1)
                    tint.setFill()
                    context.cgContext.setBlendMode(.sourceIn)
                    context.cgContext.fill(symbolRect)
                    context.cgContext.endTransparencyLayer()
                }
                if !item.label.isHidden {
                    let labelFrame = item.label.frame.offsetBy(dx: item.frame.minX, dy: item.frame.minY)
                    item.label.attributedStringValue.draw(in: labelFrame)
                }
            }
            NSGraphicsContext.restoreGraphicsState()
        }
        NSGraphicsContext.restoreGraphicsState()
        bitmap.size = size
        let image = NSImage(size: size)
        image.addRepresentation(bitmap)
        return image
    }
}

final class SelectionBarItemView: NSView {
    let actionTag: Int
    var onClick: ((SelectionBarItemView) -> Void)?
    let imageView = NSImageView()
    let label: NSTextField = {
        let label = NSTextField(labelWithString: "")
        label.cell = SelectionBubbleLabelCell(textCell: "")
        label.isBordered = false
        label.isBezeled = false
        label.isEditable = false
        label.isSelectable = false
        label.drawsBackground = false
        return label
    }()
    private let accessibilityTitle: String?
    private var iconTint: NSColor?
    private var hoverColor = NSColor.clear
    private var pressedColor = NSColor.clear
    private var hovered = false
    private var pressed = false
    private var mouseTracking = false
    private var hoverTrackingArea: NSTrackingArea?

    var labelWidth: CGFloat { ceil(label.fittingSize.width) }
    var iconSize: NSSize {
        let size = imageView.image?.size ?? NSSize(width: 16, height: 16)
        return NSSize(width: max(16, ceil(size.width)), height: max(16, ceil(size.height)))
    }
    var itemWidth: CGFloat { label.stringValue.isEmpty ? 30 : 8 + iconSize.width + 4.5 + labelWidth + 8 }

    init(actionTag: Int, title: String, symbol: String?, accessibilityTitle: String?) {
        self.actionTag = actionTag
        self.accessibilityTitle = accessibilityTitle
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 7
        imageView.imageScaling = .scaleNone
        label.font = .systemFont(ofSize: 13.5, weight: .regular)
        label.cell?.usesSingleLineMode = true
        label.lineBreakMode = .byClipping
        for view in [imageView, label] {
            view.setAccessibilityElement(false)
            addSubview(view)
        }
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setContent(title: title, symbol: symbol)
    }

    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override func accessibilityChildren() -> [Any]? { [] }
    override func accessibilityPerformPress() -> Bool {
        guard let onClick else { return false }
        onClick(self)
        return true
    }

    func setContent(title: String, symbol: String?, tint: NSColor? = nil) {
        label.stringValue = title
        label.isHidden = title.isEmpty
        setAccessibilityLabel(accessibilityTitle ?? title)
        if let symbol {
            let configuration = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .medium)
            let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) ??
                (symbol == "text.page" ? NSImage(systemSymbolName: "text.alignleft", accessibilityDescription: nil) : nil)
            imageView.image = image?.withSymbolConfiguration(configuration)
        } else {
            imageView.image = Self.makeTranslateIcon()
        }
        imageView.image?.isTemplate = true
        iconTint = tint
    }

    private static func makeTranslateIcon() -> NSImage {
        NSImage(size: NSSize(width: 16, height: 16), flipped: false) { rect in
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            let transform = AffineTransform(translationByX: rect.minX, byY: rect.minY)
            (transform as NSAffineTransform).concat()

            let path = NSBezierPath()
            path.lineWidth = 1.35
            path.lineCapStyle = .round
            path.lineJoinStyle = .round

            // 文
            path.move(to: NSPoint(x: 4.7, y: 14.25))
            path.line(to: NSPoint(x: 5.25, y: 13.65))
            path.move(to: NSPoint(x: 1.5, y: 12.1))
            path.line(to: NSPoint(x: 8.5, y: 12.1))
            path.move(to: NSPoint(x: 6.85, y: 12.1))
            path.curve(to: NSPoint(x: 1.55, y: 7.35), controlPoint1: NSPoint(x: 6.3, y: 9.75),
                       controlPoint2: NSPoint(x: 3.55, y: 8.05))
            path.move(to: NSPoint(x: 3.15, y: 12.1))
            path.curve(to: NSPoint(x: 8.15, y: 7.55), controlPoint1: NSPoint(x: 3.85, y: 10.1),
                       controlPoint2: NSPoint(x: 5.95, y: 8.2))

            // A
            path.move(to: NSPoint(x: 8.5, y: 1.65))
            path.line(to: NSPoint(x: 11.5, y: 8.5))
            path.line(to: NSPoint(x: 14.5, y: 1.65))
            path.move(to: NSPoint(x: 9.65, y: 4.25))
            path.line(to: NSPoint(x: 13.35, y: 4.25))

            // Swap accents
            path.move(to: NSPoint(x: 11.4, y: 13.5))
            path.curve(to: NSPoint(x: 14.2, y: 10.5), controlPoint1: NSPoint(x: 13.0, y: 13.5),
                       controlPoint2: NSPoint(x: 14.2, y: 12.2))
            path.move(to: NSPoint(x: 2, y: 4.5))
            path.curve(to: NSPoint(x: 4.8, y: 1.5), controlPoint1: NSPoint(x: 2, y: 2.8),
                       controlPoint2: NSPoint(x: 3.2, y: 1.5))

            NSColor.black.setStroke()
            path.stroke()
            return true
        }
    }

    func layoutContent() {
        let icon = iconSize
        imageView.frame = NSRect(x: label.isHidden ? (bounds.width - icon.width) / 2 : 8,
                                y: (bounds.height - icon.height) / 2, width: icon.width, height: icon.height)
        let height = ceil(label.fittingSize.height)
        label.frame = NSRect(x: 8 + icon.width + 4.5, y: (bounds.height - height) / 2, width: labelWidth, height: height)
    }

    func applyAppearance(primaryInk: NSColor, hoverColor: NSColor, pressedColor: NSColor) {
        label.textColor = primaryInk
        imageView.contentTintColor = iconTint ?? primaryInk
        self.hoverColor = hoverColor
        self.pressedColor = pressedColor
        updateHighlight()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTrackingArea { removeTrackingArea(hoverTrackingArea) }
        let tracking = NSTrackingArea(rect: .zero, options: [.inVisibleRect, .mouseEnteredAndExited, .activeAlways], owner: self)
        addTrackingArea(tracking)
        hoverTrackingArea = tracking
    }

    override func mouseEntered(with event: NSEvent) { hovered = true; updateHighlight() }
    override func mouseExited(with event: NSEvent) {
        hovered = false
        pressed = false
        updateHighlight()
    }

    override func mouseDown(with event: NSEvent) {
        mouseTracking = true
        pressed = true
        updateHighlight()
    }

    override func mouseDragged(with event: NSEvent) {
        pressed = mouseTracking && bounds.contains(convert(event.locationInWindow, from: nil))
        updateHighlight()
    }

    override func mouseUp(with event: NSEvent) {
        let inside = bounds.contains(convert(event.locationInWindow, from: nil))
        let clicked = mouseTracking && inside
        mouseTracking = false
        pressed = false
        hovered = inside
        updateHighlight()
        if clicked { onClick?(self) }
    }

    private func updateHighlight() {
        layer?.backgroundColor = (pressed ? pressedColor : hovered ? hoverColor : .clear).cgColor
    }
}

private final class SelectionBubbleLabelCell: NSTextFieldCell {
    override var cellSize: NSSize {
        let size = attributedStringValue.size()
        return NSSize(width: ceil(size.width), height: ceil(size.height))
    }

    override func drawInterior(withFrame cellFrame: NSRect, in controlView: NSView) {
        attributedStringValue.draw(in: cellFrame)
    }
}
