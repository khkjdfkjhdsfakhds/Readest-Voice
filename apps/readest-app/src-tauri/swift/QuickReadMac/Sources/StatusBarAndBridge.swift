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
    private var settings: QuickReadSettings = .default
    private var currentState: QuickReadPanelState = .initial
    private var voices: [QuickReadVoiceOption] = []
    private var started = false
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
        panelController.showInitialIfNeeded(orbVisible: settings.orbVisible)
    }

    func setCallback(_ cb: QuickReadEventCallback?) {
        callbackLock.lock()
        callback = cb
        callbackLock.unlock()
    }

    func updateStateJSON(_ json: String) {
        guard let data = json.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(QuickReadPanelState.self, from: data) else {
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.currentState = decoded
            self.panelController.updateState(decoded)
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
            self.selectionBubbleMonitor?.configure(mode: decoded.selectionBubbleMode, aiBundleIds: decoded.aiBundleIds)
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

    func clearCachedTurns() {
        axExtractor.clearCachedTurns()
    }

    func triggerMode(requestId: String, mode: QuickReadMode, explicitServiceText: String? = nil) {
        // Capture lightweight source identity synchronously BEFORE expanding any UI!
        let snapshot = axExtractor.captureSnapshot(requestId: requestId, clipboardTracker: clipboardTracker)

        if let serviceText = explicitServiceText, !serviceText.isEmpty, mode == .selection {
            let block = ExtractedBlock(kind: .paragraph, text: serviceText, isCodeBlock: false, startUtf16: 0, endUtf16: (serviceText as NSString).length)
            let payload = QuickReadTriggerPayload(
                requestId: requestId,
                mode: .selection,
                sourceKind: .selection,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "ns_service",
                text: serviceText,
                blocks: [block],
                confidence: "high"
            )
            emit(QuickReadNativeEvent(event: "extracted", payload: payload))
            return
        }

        // Notify UI immediately before background AX IPC runs (so Cancel works instantly).
        emit(QuickReadNativeEvent(event: "control", action: "begin_extract", reason: requestId))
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
        let payload = axExtractor.readNextReply(requestId: requestId, nextReplyKey: nextReplyKey)
        emit(QuickReadNativeEvent(event: "extracted", payload: payload))
    }

    func playEarcon(kind: String) {
        guard settings.earconEnabled else { return }
        DispatchQueue.main.async {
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
        panelController.shutdown()
        if let item = statusItem {
            NSStatusBar.system.removeStatusItem(item)
            statusItem = nil
        }
        started = false
    }

    private func setupPanelCallbacks() {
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
                self.emit(QuickReadNativeEvent(event: "control", action: action))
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
            self.selectionBubbleMonitor?.configure(mode: mode, aiBundleIds: self.settings.aiBundleIds)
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
            onReadSelection: { [weak self] text in
                self?.emit(QuickReadNativeEvent(event: "trigger_requested", action: "selection", reason: text))
            },
            onReadFromHere: { [weak self] text in
                self?.emit(QuickReadNativeEvent(event: "trigger_requested", action: "from_here", reason: text))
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

        let bubble = SelectionBubbleMonitor(
            onShowBubble: { [weak self] rect in
                self?.panelController.showSelectionBubble(near: rect)
            },
            onHideBubble: { [weak self] in
                self?.panelController.hideSelectionBubble()
            }
        )
        bubble.configure(mode: settings.selectionBubbleMode, aiBundleIds: settings.aiBundleIds)
        selectionBubbleMonitor = bubble
    }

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
    let requestId = requestIdPtr.map { String(cString: $0) } ?? UUID().uuidString
    let modeStr = modePtr.map { String(cString: $0) } ?? "selection"
    let mode = QuickReadMode(rawValue: modeStr) ?? .selection
    let explicitText = explicitTextPtr.map { String(cString: $0) }
    DispatchQueue.main.async {
        QuickReadMacRuntime.shared.triggerMode(requestId: requestId, mode: mode, explicitServiceText: explicitText)
    }
}

@_cdecl("qr_mac_extract_next_reply")
public func qr_mac_extract_next_reply(
    _ requestIdPtr: UnsafePointer<CChar>?,
    _ nextReplyKeyPtr: UnsafePointer<CChar>?
) {
    let requestId = requestIdPtr.map { String(cString: $0) } ?? UUID().uuidString
    let key = nextReplyKeyPtr.map { String(cString: $0) } ?? ""
    QuickReadMacRuntime.shared.extractNextReply(requestId: requestId, nextReplyKey: key)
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

@_cdecl("qr_mac_play_earcon")
public func qr_mac_play_earcon(_ kindPtr: UnsafePointer<CChar>?) {
    let kind = kindPtr.map { String(cString: $0) } ?? "start"
    QuickReadMacRuntime.shared.playEarcon(kind: kind)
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

@_cdecl("qr_mac_clear_cached_turns")
public func qr_mac_clear_cached_turns() {
    QuickReadMacRuntime.shared.clearCachedTurns()
}

@_cdecl("qr_mac_shutdown")
public func qr_mac_shutdown() {
    DispatchQueue.main.async {
        QuickReadMacRuntime.shared.shutdown()
    }
}
