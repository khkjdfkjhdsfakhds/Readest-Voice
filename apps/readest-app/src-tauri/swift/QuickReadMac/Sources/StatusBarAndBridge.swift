import AppKit
import Foundation

// MARK: - Native Menu Bar StatusItem & Coordinator

public typealias QuickReadEventCallback = @convention(c) (UnsafePointer<CChar>?) -> Void

private final class QuickReadMacRuntime: NSObject {
    static let shared = QuickReadMacRuntime()

    private let clipboardTracker = ClipboardChangeTracker()
    private let axExtractor = AXExtractor()
    private lazy var panelController = QuickReadFloatingPanelController()
    private var hotkeyManager: GlobalHotkeyManager?
    private var servicesProvider: QuickReadServicesProvider?
    private var audioSleepMonitor: SystemAudioAndSleepMonitor?
    private var selectionBubbleMonitor: SelectionBubbleMonitor?
    private var statusItem: NSStatusItem?

    private var callback: QuickReadEventCallback?
    private let callbackLock = NSLock()
    private let requestLock = NSLock()
    private var requestId: String?
    private var requestSeq: UInt64 = 0
    private var requestLifecycle = "cancelled"
    private var settings: QuickReadSettings = .default
    private var currentState: QuickReadPanelState = .initial
    private var voices: [QuickReadVoiceOption] = []
    private var started = false
    private let gemini = GeminiRouter()
    private var results: [UUID: QuickResultPanel] = [:]
    private var newestResult: UUID?
    private var pendingSelection: (String, SelectionActionSnapshot)?
    private var recentExternalApp: (NSRunningApplication, Date)?
    private var applicationObserver: NSObjectProtocol?
    private let encoder = JSONEncoder()

    func start() {
        guard !started else { return }
        started = true

        clipboardTracker.start()
        setupPanelCallbacks()
        setupStatusBar()
        setupHotkeys()
        setupServicesProvider()
        setupSystemMonitors()
        recordExternalApp()
        applicationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] _ in self?.recordExternalApp() }
        panelController.setSelectionBubbleActions(settings.selectionBubbleActions)
        panelController.showInitialIfNeeded(orbVisible: settings.orbVisible)
    }

    func setCallback(_ cb: QuickReadEventCallback?) {
        callbackLock.lock()
        callback = cb
        callbackLock.unlock()
    }

    func setRequestState(id: String, seq: UInt64, lifecycle: String) {
        requestLock.lock()
        defer { requestLock.unlock() }
        guard seq >= requestSeq else { return }
        requestId = id
        requestSeq = seq
        requestLifecycle = lifecycle
        if lifecycle == "cancelled" { axExtractor.clearCachedTurns() }
    }

    private func acceptsRequest(_ id: String, activeOnly: Bool = false) -> Bool {
        requestLock.lock()
        defer { requestLock.unlock() }
        return requestId == id && (activeOnly ? requestLifecycle == "active" : requestLifecycle != "cancelled")
    }

    func updateStateJSON(_ json: String) {
        guard let data = json.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(QuickReadPanelState.self, from: data) else {
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard decoded.stateSeq >= self.currentState.stateSeq else { return }
            var state = decoded
            state.orbVisible = self.settings.orbVisible
            state.selectionBubbleMode = self.settings.selectionBubbleMode
            self.currentState = state
            self.panelController.updateState(state)
            self.rebuildStatusBarMenu()
        }
    }

    func updateSettingsJSON(_ json: String) {
        guard let data = json.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(QuickReadSettings.self, from: data) else {
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.settings = decoded
            self.panelController.setOrbVisible(decoded.orbVisible)
            self.panelController.setSelectionBubbleActions(decoded.selectionBubbleActions)
            self.selectionBubbleMonitor?.configure(decoded)
            self.rebuildStatusBarMenu()
        }
    }

    func updateVoicesJSON(_ json: String) {
        guard let data = json.data(using: .utf8),
              let decoded = try? JSONDecoder().decode([QuickReadVoiceOption].self, from: data) else {
            return
        }
        DispatchQueue.main.async { [weak self] in
            self?.voices = decoded
            self?.panelController.updateVoices(decoded)
            self?.rebuildStatusBarMenu()
        }
    }

    func hotkeyStatusesJSON() -> String {
        let statuses = hotkeyManager?.currentStatuses() ?? []
        guard let data = try? encoder.encode(statuses), let str = String(data: data, encoding: .utf8) else {
            return "[]"
        }
        return str
    }

    func triggerMode(requestId: String, mode: QuickReadMode, explicitServiceText: String? = nil) {
        guard acceptsRequest(requestId) else { return }
        // Capture lightweight source identity synchronously BEFORE expanding any UI!
        let recentApp = recentExternalApp.flatMap { app, date in
            Date().timeIntervalSince(date) < 30 && !app.isTerminated ? app : nil
        }
        let snapshot = axExtractor.captureSnapshot(requestId: requestId, clipboardTracker: clipboardTracker, fallbackApp: recentApp)

        if let serviceText = explicitServiceText, !serviceText.isEmpty,
           mode == .selection || (mode == .fromHere && !AXExtractor.isAccessibilityTrusted()) {
            let block = ExtractedBlock(kind: .paragraph, text: serviceText, isCodeBlock: false, startUtf16: 0, endUtf16: (serviceText as NSString).length)
            let payload = QuickReadTriggerPayload(
                requestId: requestId,
                mode: mode,
                sourceKind: .selection,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "ns_service",
                privacy: QuickReadSourcePrivacy(.macosService),
                text: serviceText,
                blocks: [block],
                partialContentWarning: mode == .fromHere,
                confidence: mode == .fromHere ? "selection_only" : "high"
            )
            emit(QuickReadNativeEvent(event: "extracted", payload: payload))
            return
        }

        axExtractor.extractAsync(
            snapshot: snapshot,
            mode: mode,
            clipboardTracker: clipboardTracker,
            explicitServiceText: explicitServiceText
        ) { [weak self] payload in
            self?.emit(QuickReadNativeEvent(event: "extracted", payload: payload))
        }
    }

    func extractNextReply(requestId: String, nextReplyKey: String) {
        guard acceptsRequest(requestId) else { return }
        let payload = axExtractor.readNextReply(requestId: requestId, nextReplyKey: nextReplyKey)
        emit(QuickReadNativeEvent(event: "extracted", payload: payload))
    }

    func playEarcon(kind: String, requestId: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.settings.earconEnabled, self.acceptsRequest(requestId, activeOnly: true) else { return }
            let soundName = kind == "end" ? "Pop" : "Tink"
            if let sound = NSSound(named: NSSound.Name(soundName)) {
                sound.volume = 0.18
                sound.play()
            }
        }
    }

    func shutdown() {
        clipboardTracker.stop()
        hotkeyManager?.unregisterAll()
        audioSleepMonitor?.stop()
        selectionBubbleMonitor?.stop()
        pendingSelection = nil
        gemini.cancel()
        for result in Array(results.values) { result.close() }
        if let applicationObserver { NSWorkspace.shared.notificationCenter.removeObserver(applicationObserver) }
        applicationObserver = nil
        recentExternalApp = nil
        panelController.shutdown()
        if let item = statusItem {
            NSStatusBar.system.removeStatusItem(item)
            statusItem = nil
        }
        started = false
    }

    private func setupPanelCallbacks() {
        panelController.onSelectionAction = { [weak self] in self?.handleSelection($0, snapshot: $1) }
        gemini.onRecovery = { [weak self] message, retry, copy in
            var actions: [(String, () -> Void)] = []
            if let retry { actions.append(("重试", retry)) }
            actions.append(contentsOf: [("复制提示词", copy), ("关闭", {})])
            self?.panelController.showTransientFeedback(message, actions: actions)
        }
        panelController.resultIsTemporary = { [weak self] in self?.dismissibleResult != nil }
        panelController.closeTemporaryResult = { [weak self] in self?.dismissibleResult?.close() }
        panelController.containsResultPoint = { [weak self] point in
            self?.results.values.contains { $0.contains(point) } == true
        }
        panelController.containsTemporaryResultPoint = { [weak self] point in
            self?.temporaryResult?.contains(point) == true
        }
        panelController.onAction = { [weak self] action in
            guard let self = self else { return }
            switch action {
            case "read_selection":
                self.emit(QuickReadNativeEvent(event: "trigger_requested", action: "selection"))
            case "read_from_here":
                self.emit(QuickReadNativeEvent(event: "trigger_requested", action: "from_here"))
            case "read_clipboard":
                self.emit(QuickReadNativeEvent(event: "trigger_requested", action: "clipboard"))
            case "hide_orb":
                self.settings.orbVisible = false
                self.panelController.setOrbVisible(false)
                self.emit(QuickReadNativeEvent(event: "setting_changed", settingKey: "orbVisible", settingValue: "false"))
            default:
                self.emit(QuickReadNativeEvent(event: "control", action: action, requestId: self.currentState.requestId))
            }
        }
        panelController.onSelectVoice = { [weak self] engine, voiceId in
            self?.emit(QuickReadNativeEvent(event: "select_voice", voiceId: voiceId, engine: engine))
        }
        panelController.onSetRate = { [weak self] rate in
            self?.emit(QuickReadNativeEvent(event: "set_rate", rate: rate))
        }
        panelController.onSetBubbleMode = { [weak self] mode in
            guard let self = self else { return }
            self.settings.selectionBubbleMode = mode
            self.selectionBubbleMonitor?.configure(self.settings)
            self.emit(QuickReadNativeEvent(event: "setting_changed", settingKey: "selectionBubbleMode", settingValue: mode))
        }
        panelController.onOpenAccessibilitySettings = {
            AXExtractor.openAccessibilitySettings()
        }
        panelController.onOpenMainWindow = { [weak self] in
            self?.emit(QuickReadNativeEvent(event: "control", action: "open_main_window"))
        }
    }

    private func setupHotkeys() {
        let manager = GlobalHotkeyManager { [weak self] action in
            guard let self = self else { return }
            switch action {
            case "read_selection":
                self.emit(QuickReadNativeEvent(event: "trigger_requested", action: "selection"))
            case "read_from_here":
                self.emit(QuickReadNativeEvent(event: "trigger_requested", action: "from_here"))
            case "toggle_pause", "stop":
                self.emit(QuickReadNativeEvent(event: "control", action: action))
            default:
                break
            }
        }
        manager.registerDefaults()
        hotkeyManager = manager
    }

    private func setupServicesProvider() {
        let provider = QuickReadServicesProvider(
            onReadSelection: { [weak self] text, privacy in
                self?.emit(QuickReadNativeEvent(event: "trigger_requested", action: "selection", explicitText: text, sourcePrivacy: privacy))
            },
            onReadFromHere: { [weak self] text, privacy in
                self?.emit(QuickReadNativeEvent(event: "trigger_requested", action: "from_here", explicitText: text, sourcePrivacy: privacy))
            }
        )
        servicesProvider = provider
        NSApp.servicesProvider = provider
        NSUpdateDynamicServices()
    }

    private func setupSystemMonitors() {
        let monitor = SystemAudioAndSleepMonitor { [weak self] reason in
            self?.emit(QuickReadNativeEvent(event: "control", action: "auto_pause", reason: reason))
        }
        monitor.start()
        audioSleepMonitor = monitor

        selectionBubbleMonitor = SelectionBubbleMonitor(
            extractor: axExtractor,
            show: { [weak self] in self?.panelController.showSelectionBubble(snapshot: $0) },
            hide: { [weak self] in self?.panelController.hideSelectionBubble() },
            containsPanel: { [weak self] in self?.panelController.containsOwnPanelPoint($0) ?? false }
        )
    }

    private func recordExternalApp() {
        guard let app = NSWorkspace.shared.frontmostApplication,
              app.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return }
        recentExternalApp = (app, Date())
    }

    private func handleSelection(_ action: SelectionAction, snapshot: SelectionActionSnapshot) {
        switch action {
        case .selection, .fromHere:
            let token = UUID().uuidString
            pendingSelection = (token, snapshot)
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
                if self?.pendingSelection?.0 == token { self?.pendingSelection = nil }
            }
            emit(QuickReadNativeEvent(event: "trigger_requested", action: action == .selection ? "selection" : "from_here", selectionToken: token))
        case .explain, .translate, .summarize:
            switch QuickActionRouter.route(action, text: snapshot.text, templates: settings.geminiPromptTemplates) {
            case .translation(let direction): showTranslation(snapshot, direction: direction)
            case .geminiMiniChat(let prompt): openGemini(prompt)
            case nil: break
            }
        case .disableApp:
            guard !settings.disabledBubbleBundleIds.contains(snapshot.bundleId) else { return }
            settings.disabledBubbleBundleIds.append(snapshot.bundleId)
            selectionBubbleMonitor?.configure(settings)
            guard let data = try? encoder.encode(settings.disabledBubbleBundleIds), let value = String(data: data, encoding: .utf8) else {
                panelController.showTransientFeedback("无法保存禁用应用设置")
                return
            }
            emit(QuickReadNativeEvent(event: "setting_changed", settingKey: "disabledBubbleBundleIds", settingValue: value))
        default: break
        }
    }

    private var temporaryResult: QuickResultPanel? {
        guard let newestResult, let result = results[newestResult], !result.pinned else { return nil }
        return result
    }

    private var dismissibleResult: QuickResultPanel? {
        guard let result = temporaryResult, !result.preparingLanguagePack else { return nil }
        return result
    }

    private func showTranslation(_ snapshot: SelectionActionSnapshot, direction: QuickTranslation.Direction) {
        temporaryResult?.close()
        for result in results.values { result.cancelPending() }
        let result = QuickResultPanel(snapshot: snapshot, direction: direction, read: { [weak self] text in
            self?.emit(QuickReadNativeEvent(event: "trigger_requested", action: "result_read", explicitText: text,
                                            sourcePrivacy: QuickReadSourcePrivacy(.derivedTranslation, parent: snapshot.sourcePrivacy)))
        }, discuss: { [weak self] original, translation in
            guard let self else { return }
            self.openGemini(QuickActionRouter.discussion(text: original, translation: translation,
                                                       template: self.settings.geminiPromptTemplates.translate))
        })
        let id = result.id
        newestResult = id
        results[id] = result
        result.onClose = { [weak self] in
            self?.results.removeValue(forKey: id)
            if self?.newestResult == id { self?.newestResult = nil }
        }
        result.onUnpin = { [weak self] in
            guard let self, self.newestResult != id else { return }
            self.temporaryResult?.close()
            self.newestResult = id
        }
        result.show()
    }

    private func openGemini(_ prompt: String) {
        gemini.start(prompt: prompt, preference: settings.geminiTarget, submit: settings.geminiAutoSubmit) { [weak self] in
            self?.panelController.showTransientFeedback($0)
        }
    }

    func readResult(requestId: String, text: String, parent: QuickReadSourcePrivacy?) {
        guard acceptsRequest(requestId) else { return }
        guard QuickTranslation.resultTextIsValid(text) else {
            emit(QuickReadNativeEvent(event: "extracted", payload: QuickReadTriggerPayload(
                requestId: requestId, mode: .selection, sourceKind: .none, sourceBundleId: "",
                sourceAppName: "", extractorName: "quick_result", errorCode: "empty_text"
            )))
            return
        }
        let block = ExtractedBlock(kind: .paragraph, text: text, startUtf16: 0, endUtf16: text.utf16.count)
        let payload = QuickReadTriggerPayload(requestId: requestId, mode: .selection, sourceKind: .selection,
                                              sourceBundleId: "com.readest.voice.local", sourceAppName: "翻译结果",
                                              extractorName: "quick_result", privacy: QuickReadSourcePrivacy(.quickResult, parent: parent),
                                              text: text, blocks: [block])
        emit(QuickReadNativeEvent(event: "extracted", payload: payload))
    }

    func triggerSelection(requestId: String, mode: QuickReadMode, token: String) {
        guard acceptsRequest(requestId) else { return }
        guard let (expected, selection) = pendingSelection, expected == token else {
            emit(QuickReadNativeEvent(event: "extracted", payload: QuickReadTriggerPayload(
                requestId: requestId, mode: mode, sourceKind: .none, sourceBundleId: "", sourceAppName: "",
                extractorName: "selection_snapshot", errorCode: "selection_expired", errorMessage: "选区已过期，请重新选择文字。"
            )))
            return
        }
        pendingSelection = nil
        let chat = ["com.google.antigravity", "com.openai.codex", "com.deepseek.dsh"].contains(selection.bundleId)
        if mode == .selection || !chat || NSRunningApplication(processIdentifier: selection.pid) == nil {
            let partial = mode == .fromHere
            let payload = QuickReadTriggerPayload(
                requestId: requestId, mode: mode, sourceKind: .selection,
                sourceBundleId: selection.bundleId, sourceAppName: selection.appName,
                extractorName: "selection_snapshot", privacy: selection.sourcePrivacy, text: selection.text,
                blocks: [ExtractedBlock(kind: .paragraph, text: selection.text, endUtf16: selection.text.utf16.count)],
                partialContentWarning: partial, confidence: partial ? "selection_only" : "high"
            )
            emit(QuickReadNativeEvent(event: "extracted", payload: payload))
            return
        }
        var source = SourceSnapshot(requestId: requestId, pid: selection.pid, bundleId: selection.bundleId,
                                    appName: selection.appName, windowElement: selection.window, focusedElement: selection.anchor,
                                    focusedIsEditable: false, focusedIsSecure: false, selectionText: selection.text,
                                    selectionBounds: selection.bounds, mouseLocation: selection.cursor,
                                    pasteboardChangeCount: 0, capturedAt: selection.capturedAt)
        source.capturedSelectionRange = selection.selectedRange
        axExtractor.extractAsync(snapshot: source, mode: mode, clipboardTracker: clipboardTracker, verifyFrontmost: false) { [weak self] payload in
            self?.emit(QuickReadNativeEvent(event: "extracted", payload: payload))
        }
    }

    func revealOrb() {
        settings.orbVisible = true
        panelController.revealOrb()
        rebuildStatusBarMenu()
        emit(QuickReadNativeEvent(event: "setting_changed", settingKey: "orbVisible", settingValue: "true"))
    }

    func ensureOrbVisible() { panelController.ensureOrbVisible() }

    private func setupStatusBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let btn = item.button {
            if let img = NSImage(systemSymbolName: "waveform.circle.fill", accessibilityDescription: "Readest Voice") {
                img.isTemplate = true
                btn.image = img
            } else {
                btn.title = "听"
            }
            btn.toolTip = "Readest Voice 随手朗读"
        }
        statusItem = item
        rebuildStatusBarMenu()
    }

    private func rebuildStatusBarMenu() {
        guard let item = statusItem else { return }
        let menu = NSMenu()

        let reveal = menu.addItem(withTitle: "显示 / 展开悬浮球", action: #selector(menuRevealOrb), keyEquivalent: "")
        reveal.target = self
        let readSel = NSMenuItem(title: "读这段文字（⌃⇧⌘1）", action: #selector(menuReadSelection), keyEquivalent: "")
        readSel.target = self
        menu.addItem(readSel)

        let readFrom = NSMenuItem(title: "从这里开始读（⌃⇧⌘2）", action: #selector(menuReadFromHere), keyEquivalent: "")
        readFrom.target = self
        menu.addItem(readFrom)

        let readClip = NSMenuItem(title: "读剪贴板", action: #selector(menuReadClipboard), keyEquivalent: "")
        readClip.target = self
        menu.addItem(readClip)

        menu.addItem(NSMenuItem.separator())

        let pauseItem = NSMenuItem(
            title: currentState.status == "playing" ? "暂停（⌃⇧⌘Space）" : "继续 / 暂停（⌃⇧⌘Space）",
            action: #selector(menuTogglePause),
            keyEquivalent: ""
        )
        pauseItem.target = self
        menu.addItem(pauseItem)

        let stopItem = NSMenuItem(title: "停止（⌃⇧⌘.）", action: #selector(menuStop), keyEquivalent: "")
        stopItem.target = self
        menu.addItem(stopItem)

        menu.addItem(NSMenuItem.separator())

        let orbItem = NSMenuItem(
            title: settings.orbVisible ? "隐藏悬浮球" : "显示悬浮球",
            action: #selector(menuToggleOrb),
            keyEquivalent: ""
        )
        orbItem.target = self
        menu.addItem(orbItem)

        if currentState.status != "idle" {
            let expandPlayerItem = NSMenuItem(
                title: "展开悬浮播放条",
                action: #selector(menuExpandPlayer),
                keyEquivalent: ""
            )
            expandPlayerItem.target = self
            menu.addItem(expandPlayerItem)
        }

        let voiceParent = NSMenuItem(title: "快速切换音色", action: nil, keyEquivalent: "")
        let voiceMenu = NSMenu()
        if voices.isEmpty {
            let empty = NSMenuItem(title: "请先打开主窗口配置音色", action: #selector(menuOpenMain), keyEquivalent: "")
            empty.target = self
            voiceMenu.addItem(empty)
        } else {
            for v in voices {
                let tag = v.localOnly ? "本地" : "云端"
                let entry = NSMenuItem(title: "[\(tag)] \(v.label)", action: #selector(menuPickVoice(_:)), keyEquivalent: "")
                entry.target = self
                entry.representedObject = [v.engine, v.id]
                entry.state = v.id == currentState.voiceId ? .on : .off
                voiceMenu.addItem(entry)
            }
        }
        voiceParent.submenu = voiceMenu
        menu.addItem(voiceParent)

        let trusted = AXExtractor.isAccessibilityTrusted(prompt: false)
        let axItem = NSMenuItem(
            title: trusted ? "辅助功能权限：已开启" : "辅助功能权限：未开启（点此设置）",
            action: #selector(menuOpenAX),
            keyEquivalent: ""
        )
        axItem.target = self
        menu.addItem(axItem)

        menu.addItem(NSMenuItem.separator())

        let openMain = NSMenuItem(title: "打开 Readest Voice 主窗口", action: #selector(menuOpenMain), keyEquivalent: "")
        openMain.target = self
        menu.addItem(openMain)

        let quitItem = NSMenuItem(title: "彻底退出 Readest Voice", action: #selector(menuQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu
    }

    @objc private func menuRevealOrb() { revealOrb() }
    @objc private func menuReadSelection() { emit(QuickReadNativeEvent(event: "trigger_requested", action: "selection")) }
    @objc private func menuReadFromHere() { emit(QuickReadNativeEvent(event: "trigger_requested", action: "from_here")) }
    @objc private func menuReadClipboard() { emit(QuickReadNativeEvent(event: "trigger_requested", action: "clipboard")) }
    @objc private func menuTogglePause() { emit(QuickReadNativeEvent(event: "control", action: "toggle_pause")) }
    @objc private func menuStop() { emit(QuickReadNativeEvent(event: "control", action: "stop")) }
    @objc private func menuToggleOrb() {
        settings.orbVisible.toggle()
        panelController.setOrbVisible(settings.orbVisible)
        rebuildStatusBarMenu()
        emit(QuickReadNativeEvent(event: "setting_changed", settingKey: "orbVisible", settingValue: settings.orbVisible ? "true" : "false"))
    }
    @objc private func menuExpandPlayer() {
        panelController.expandPlayer()
    }
    @objc private func menuPickVoice(_ sender: NSMenuItem) {
        if let pair = sender.representedObject as? [String], pair.count == 2 {
            emit(QuickReadNativeEvent(event: "select_voice", voiceId: pair[1], engine: pair[0]))
        }
    }
    @objc private func menuOpenAX() { AXExtractor.openAccessibilitySettings() }
    @objc private func menuOpenMain() { emit(QuickReadNativeEvent(event: "control", action: "open_main_window")) }
    @objc private func menuQuit() { NSApp.terminate(nil) }

    private func emit(_ evt: QuickReadNativeEvent) {
        guard let data = try? encoder.encode(evt), let json = String(data: data, encoding: .utf8) else { return }
        callbackLock.lock()
        let cb = callback
        callbackLock.unlock()
        guard let cb = cb else { return }
        json.withCString { cstr in
            cb(cstr)
        }
    }
}

// MARK: - C ABI Exports for Rust

@_cdecl("qr_mac_init")
public func qr_mac_init() {
    DispatchQueue.main.async {
        QuickReadMacRuntime.shared.start()
    }
}

@_cdecl("qr_mac_set_callback")
public func qr_mac_set_callback(_ cb: QuickReadEventCallback?) {
    QuickReadMacRuntime.shared.setCallback(cb)
}

@_cdecl("qr_mac_trigger")
public func qr_mac_trigger(
    _ requestIdPtr: UnsafePointer<CChar>?,
    _ modePtr: UnsafePointer<CChar>?,
    _ explicitTextPtr: UnsafePointer<CChar>?
) {
    guard let requestIdPtr else { return }
    let requestId = String(cString: requestIdPtr)
    let modeStr = modePtr.map { String(cString: $0) } ?? "selection"
    let mode = QuickReadMode(rawValue: modeStr) ?? .selection
    let explicitText = explicitTextPtr.map { String(cString: $0) }
    DispatchQueue.main.async {
        QuickReadMacRuntime.shared.triggerMode(requestId: requestId, mode: mode, explicitServiceText: explicitText)
    }
}

@_cdecl("qr_mac_read_result")
public func qr_mac_read_result(_ request: UnsafePointer<CChar>?, _ text: UnsafePointer<CChar>?, _ privacy: UnsafePointer<CChar>?) {
    guard let request, let text else { return }
    let requestId = String(cString: request)
    let result = String(cString: text)
    let parent = privacy.flatMap { try? JSONDecoder().decode(QuickReadSourcePrivacy.self, from: Data(String(cString: $0).utf8)) }
    DispatchQueue.main.async { QuickReadMacRuntime.shared.readResult(requestId: requestId, text: result, parent: parent) }
}

@_cdecl("qr_mac_extract_next_reply")
public func qr_mac_extract_next_reply(
    _ requestIdPtr: UnsafePointer<CChar>?,
    _ nextReplyKeyPtr: UnsafePointer<CChar>?
) {
    guard let requestIdPtr else { return }
    let requestId = String(cString: requestIdPtr)
    let key = nextReplyKeyPtr.map { String(cString: $0) } ?? ""
    DispatchQueue.main.async {
        QuickReadMacRuntime.shared.extractNextReply(requestId: requestId, nextReplyKey: key)
    }
}

@_cdecl("qr_mac_update_state")
public func qr_mac_update_state(_ jsonPtr: UnsafePointer<CChar>?) {
    guard let jsonPtr = jsonPtr else { return }
    QuickReadMacRuntime.shared.updateStateJSON(String(cString: jsonPtr))
}

@_cdecl("qr_mac_update_settings")
public func qr_mac_update_settings(_ jsonPtr: UnsafePointer<CChar>?) {
    guard let jsonPtr = jsonPtr else { return }
    QuickReadMacRuntime.shared.updateSettingsJSON(String(cString: jsonPtr))
}

@_cdecl("qr_mac_update_voices")
public func qr_mac_update_voices(_ jsonPtr: UnsafePointer<CChar>?) {
    guard let jsonPtr = jsonPtr else { return }
    QuickReadMacRuntime.shared.updateVoicesJSON(String(cString: jsonPtr))
}

@_cdecl("qr_mac_is_ax_trusted")
public func qr_mac_is_ax_trusted() -> Bool {
    AXExtractor.isAccessibilityTrusted(prompt: false)
}

@_cdecl("qr_mac_prompt_ax_permission")
public func qr_mac_prompt_ax_permission() -> Bool {
    AXExtractor.isAccessibilityTrusted(prompt: true)
}

@_cdecl("qr_mac_open_ax_settings")
public func qr_mac_open_ax_settings() {
    DispatchQueue.main.async {
        AXExtractor.openAccessibilitySettings()
    }
}

@_cdecl("qr_mac_set_request_state")
public func qr_mac_set_request_state(_ id: UnsafePointer<CChar>?, _ seq: UInt64, _ lifecycle: UnsafePointer<CChar>?) {
    guard let id, let lifecycle else { return }
    QuickReadMacRuntime.shared.setRequestState(id: String(cString: id), seq: seq, lifecycle: String(cString: lifecycle))
}

@_cdecl("qr_mac_play_earcon")
public func qr_mac_play_earcon(_ kind: UnsafePointer<CChar>?, _ id: UnsafePointer<CChar>?) {
    guard let kind, let id else { return }
    QuickReadMacRuntime.shared.playEarcon(kind: String(cString: kind), requestId: String(cString: id))
}

@_cdecl("qr_mac_copy_hotkey_status_json")
public func qr_mac_copy_hotkey_status_json() -> UnsafeMutablePointer<CChar>? {
    let json = QuickReadMacRuntime.shared.hotkeyStatusesJSON()
    return strdup(json)
}

@_cdecl("qr_mac_free_string")
public func qr_mac_free_string(_ ptr: UnsafeMutablePointer<CChar>?) {
    if let ptr = ptr { free(ptr) }
}

@_cdecl("qr_mac_shutdown")
public func qr_mac_shutdown() {
    DispatchQueue.main.async {
        QuickReadMacRuntime.shared.shutdown()
    }
}

@_cdecl("qr_mac_trigger_selection")
public func qr_mac_trigger_selection(_ request: UnsafePointer<CChar>?, _ mode: UnsafePointer<CChar>?, _ token: UnsafePointer<CChar>?) {
    guard let request, let mode, let token, let kind = QuickReadMode(rawValue: String(cString: mode)),
          kind == .selection || kind == .fromHere else { return }
    let id = String(cString: request)
    let value = String(cString: token)
    DispatchQueue.main.async { QuickReadMacRuntime.shared.triggerSelection(requestId: id, mode: kind, token: value) }
}

@_cdecl("qr_mac_reveal_orb")
public func qr_mac_reveal_orb() {
    DispatchQueue.main.async { QuickReadMacRuntime.shared.revealOrb() }
}

@_cdecl("qr_mac_ensure_orb_visible")
public func qr_mac_ensure_orb_visible() {
    DispatchQueue.main.async { QuickReadMacRuntime.shared.ensureOrbVisible() }
}
