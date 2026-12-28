import AppKit

private final class ResultWindow: NonActivatingPanel {
    override var canBecomeKey: Bool { true }
}

private final class ResultTextView: NSTextView {
    override var needsPanelToBecomeKey: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private final class ResultButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class QuickResultPanel: NSObject {
    let id = UUID()
    let original: String
    private(set) var pinned = false
    var onClose: (() -> Void)?
    var onUnpin: (() -> Void)?
    private let read: (String) -> Void
    private let discuss: (String, String?) -> Void
    private let cursor: CGPoint
    private let selectionBounds: CGRect?
    private let panel = ResultWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 126))
    private let background = NSVisualEffectView()
    private let header = NSStackView()
    private let footer = NSStackView()
    private let textView = ResultTextView()
    private let scroll = NSScrollView()
    private let language = NSPopUpButton()
    private let pin = ResultButton()
    private let readButton = ResultButton()
    private let copy = ResultButton()
    private let download = ResultButton()
    private let browser = ResultButton()
    private let setup = TranslationSetupWindow()
    private var sessionView: NSView?
    private var direction: QuickTranslation.Direction
    private var generation = UUID()
    private var task: Task<Void, Never>?
    private var translation: String?
    private var displayedText = ""
    private var pending = false
    private var downloadVisible = false
    private var browserVisible = false
    private var closed = false
    private var setupFailure = false

    init(snapshot: SelectionActionSnapshot, direction: QuickTranslation.Direction,
         read: @escaping (String) -> Void, discuss: @escaping (String, String?) -> Void) {
        original = snapshot.text
        cursor = snapshot.cursor
        selectionBounds = snapshot.bounds
        self.direction = direction
        self.read = read
        self.discuss = discuss
        super.init()
        build()
    }

    func show() {
        start()
        panel.orderFrontRegardless()
    }

    var preparingLanguagePack: Bool { setup.isShowing }

    func contains(_ point: CGPoint) -> Bool {
        (panel.isVisible && panel.frame.contains(point)) || setup.contains(point)
    }

    func cancelPending() {
        generation = UUID()
        task?.cancel()
        task = nil
        setup.close()
        sessionView?.removeFromSuperview()
        sessionView = nil
        if pending && !closed {
            pending = false
            display("翻译已取消，可切换语言或在 Google 翻译网页查看。", browser: true)
        }
    }

    @objc func close() {
        closed = true
        cancelPending()
        panel.orderOut(nil)
        onClose?()
    }

    private func configure(_ button: NSButton, title: String, action: Selector) {
        button.title = title
        button.bezelStyle = .rounded
        button.controlSize = .small
        button.target = self
        button.action = action
    }

    private func build() {
        panel.becomesKeyOnlyIfNeeded = true
        background.material = .popover
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 13
        background.layer?.masksToBounds = true
        panel.contentView = background

        let title = NSTextField(labelWithString: "翻译")
        title.font = .systemFont(ofSize: 14, weight: .semibold)
        language.controlSize = .small
        language.target = self
        language.action = #selector(changeLanguage)
        for code in QuickTranslation.targets {
            let source = direction.source.map(QuickTranslation.label) ?? "待识别"
            language.addItem(withTitle: "自动(\(source)) → \(QuickTranslation.label(code))")
            language.lastItem?.representedObject = code
        }
        if let index = QuickTranslation.targets.firstIndex(of: direction.target) { language.selectItem(at: index) }
        configure(pin, title: "钉住", action: #selector(togglePin))
        let closeButton = ResultButton()
        configure(closeButton, title: "×", action: #selector(close))
        closeButton.setAccessibilityLabel("关闭翻译")
        header.spacing = 5
        header.alignment = .centerY
        [title, language, pin, closeButton].forEach(header.addArrangedSubview)
        background.addSubview(header)

        textView.isEditable = false
        textView.isSelectable = true
        textView.isRichText = false
        textView.drawsBackground = false
        textView.isVerticallyResizable = true
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.autoresizingMask = [.width]
        textView.textContainerInset = NSSize(width: 4, height: 4)
        textView.textContainer?.widthTracksTextView = true
        scroll.documentView = textView
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        background.addSubview(scroll)

        configure(readButton, title: "朗读译文", action: #selector(readResult))
        configure(copy, title: "复制", action: #selector(copyResult))
        let google = ResultButton()
        configure(google, title: "Google 翻译", action: #selector(openGoogle))
        let deep = ResultButton()
        configure(deep, title: "转 Gemini 深聊", action: #selector(deepChat))
        footer.spacing = 4
        footer.alignment = .centerY
        [readButton, copy, google, deep].forEach(footer.addArrangedSubview)
        background.addSubview(footer)
        configure(download, title: "下载苹果离线语言包", action: #selector(downloadPack))
        download.keyEquivalent = ""
        configure(browser, title: "在 Google 翻译网页查看", action: #selector(openGoogle))
        background.addSubview(download)
        background.addSubview(browser)
    }

    private func display(_ text: String, translated: Bool = false, download: Bool = false, browser: Bool = false) {
        translation = translated ? text : nil
        displayedText = text
        readButton.isEnabled = translated
        copy.isEnabled = translated
        copy.title = "复制"
        self.download.isHidden = !download
        self.browser.isHidden = !browser
        downloadVisible = download
        browserVisible = browser
        textView.string = text
        textView.font = .systemFont(ofSize: 14)
        textView.textColor = .labelColor
        textView.setSelectedRange(NSRange(location: 0, length: 0))
        layout()
        textView.scrollToBeginningOfDocument(nil)
    }

    private func layout() {
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(cursor) }) ?? NSScreen.main else { return }
        let visible = screen.visibleFrame
        let width = min(360, visible.width - 20)
        let textHeight = (displayedText as NSString).boundingRect(with: NSSize(width: width - 46, height: 10_000),
            options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: NSFont.systemFont(ofSize: 14)]).height
        let extra: CGFloat = downloadVisible || browserVisible ? 34 : 0
        let maximum = min(420, visible.height - 20)
        let height = min(maximum, max(124 + extra, ceil(textHeight) + 86 + extra))
        let size = CGSize(width: width, height: height)
        let primaryTop = NSScreen.screens.first?.frame.maxY ?? screen.frame.maxY
        let converted = selectionBounds.map { CGRect(x: $0.minX, y: primaryTop - $0.maxY, width: $0.width, height: $0.height) }
        let nearby = converted.flatMap { $0.insetBy(dx: -30, dy: -30).contains(cursor) ? $0 : nil }
        let x = (nearby.map { min(max($0.minX, cursor.x - 28), $0.maxX) } ?? cursor.x) + 10
        let below = (nearby?.minY ?? cursor.y) - height - 12
        let above = (nearby?.maxY ?? cursor.y) + 12
        let y = below >= visible.minY + 10 ? below : above
        let origin = pinned && panel.isVisible ? CGPoint(x: panel.frame.minX, y: panel.frame.maxY - height) : CGPoint(x: x, y: y)
        panel.setFrame(PanelAnchor.clamp(CGRect(origin: origin, size: size), to: visible), display: true)
        header.frame = CGRect(x: 12, y: height - 38, width: width - 24, height: 28)
        footer.frame = CGRect(x: 12, y: 8, width: width - 24, height: 25)
        scroll.frame = CGRect(x: 12, y: 35 + extra, width: width - 24, height: height - 77 - extra)
        textView.frame.size = CGSize(width: scroll.contentSize.width,
                                     height: max(scroll.contentSize.height, ceil(textHeight) + 12))
        sessionView?.frame = scroll.frame
        download.frame = CGRect(x: 12, y: 38, width: 155, height: 25)
        browser.frame = CGRect(x: downloadVisible ? 174 : 12, y: 38, width: 173, height: 25)
    }

    private func start(afterDownload: Bool = false) {
        cancelPending()
        setupFailure = afterDownload
        pending = true
        let token = generation
        let direction = direction
        let original = original
        display("正在使用苹果离线翻译…")
        task = Task { @MainActor [weak self] in
            let result = await QuickTranslation.translate(original, direction: direction)
            guard let self, !Task.isCancelled, self.generation == token, !self.closed else { return }
            self.task = nil
            self.apply(result)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self, self.generation == token, self.pending else { return }
            self.pending = false
            self.cancelPending()
            self.apply(.failed)
        }
    }

    private func apply(_ outcome: QuickTranslation.Outcome) {
        pending = false
        switch outcome {
        case .translated(let text): display(text, translated: true)
        case .download:
            if setupFailure { showDownloadFailure() }
            else { display("本机尚未下载该语种的苹果免费离线语言包（下载一次后永久离线秒翻）", download: true, browser: true) }
        case .unsupported: display("系统暂不支持该语种离线翻译", browser: true)
        case .failed:
            if setupFailure { showDownloadFailure() }
            else { display("苹果离线翻译暂时不可用", browser: true) }
        case .visibleSession: useVisibleSession(prepare: false)
        }
    }

    private func showDownloadFailure() {
        pending = false
        display("语言包未下载完成。也可前往系统设置 → 通用 → 语言与地区 → 翻译语言。", download: true, browser: true)
    }

    @objc private func downloadPack() { useVisibleSession(prepare: true) }

    private func useVisibleSession(prepare: Bool) {
        #if canImport(Translation) && canImport(_Translation_SwiftUI)
        if #available(macOS 15.0, *) {
            cancelPending()
            pending = true
            let token = generation
            display(prepare ? "请在系统窗口确认下载。" : "正在使用苹果离线翻译…", browser: true)
            let view = translationTaskView(text: original, direction: direction, prepare: prepare) { [weak self] result in
                guard let self, self.generation == token, !self.closed else { return }
                self.setup.close()
                self.sessionView?.removeFromSuperview()
                self.sessionView = nil
                self.pending = false
                switch result {
                case .success(let text):
                    if prepare { self.start(afterDownload: true) }
                    else { self.apply(.translated(text)) }
                case .failure:
                    if prepare { self.showDownloadFailure() }
                    else { self.apply(.failed) }
                }
            }
            if prepare {
                setup.show(view: view) { [weak self] in
                    guard let self, self.generation == token else { return }
                    self.generation = UUID()
                    self.showDownloadFailure()
                }
            } else {
                view.frame = scroll.frame
                background.addSubview(view, positioned: .above, relativeTo: scroll)
                sessionView = view
            }
            return
        }
        #endif
        apply(.unsupported)
    }

    @objc private func changeLanguage() {
        guard let code = language.selectedItem?.representedObject as? String, code != direction.target else { return }
        direction.target = code
        start()
    }

    @objc private func togglePin() {
        pinned.toggle()
        pin.title = pinned ? "取消钉住" : "钉住"
        if !pinned { onUnpin?() }
    }

    @objc private func openGoogle() {
        if let url = QuickTranslation.googleURL(text: original, target: direction.target) { NSWorkspace.shared.open(url) }
    }

    @objc private func deepChat() { discuss(original, translation) }

    @objc private func readResult() {
        if let translation, QuickTranslation.resultTextIsValid(translation) { read(translation) }
    }

    @objc private func copyResult() {
        guard let translation else { return }
        let selection = textView.selectedRange()
        let text = selection.length > 0 ? (translation as NSString).substring(with: selection) : translation
        let clipboard = NSPasteboard.general
        clipboard.clearContents()
        guard clipboard.setString(text, forType: .string) else { return }
        copy.title = "已复制"
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in self?.copy.title = "复制" }
    }
}
