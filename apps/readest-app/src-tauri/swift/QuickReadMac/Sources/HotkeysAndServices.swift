import AppKit
import Carbon
import CoreAudio
import Foundation

// MARK: - Global Hotkeys (Carbon RegisterEventHotKey)
// Defaults avoid Option key (which produces special chars on macOS), Spotlight, and IME shortcuts:
//   ⌃⇧⌘1     -> Read selection
//   ⌃⇧⌘2     -> Read from here
//   ⌃⇧⌘Space -> Play / Pause toggle
//   ⌃⇧⌘.     -> Stop

public final class GlobalHotkeyManager {
    public struct HotkeySpec {
        public let id: UInt32
        public let action: String
        public let shortcutLabel: String
        public let keyCode: UInt32
        public let modifiers: UInt32
    }

    public static let defaultSpecs: [HotkeySpec] = [
        HotkeySpec(
            id: 1,
            action: "read_selection",
            shortcutLabel: "⌃⇧⌘1",
            keyCode: UInt32(kVK_ANSI_1),
            modifiers: UInt32(controlKey | shiftKey | cmdKey)
        ),
        HotkeySpec(
            id: 2,
            action: "read_from_here",
            shortcutLabel: "⌃⇧⌘2",
            keyCode: UInt32(kVK_ANSI_2),
            modifiers: UInt32(controlKey | shiftKey | cmdKey)
        ),
        HotkeySpec(
            id: 3,
            action: "toggle_pause",
            shortcutLabel: "⌃⇧⌘Space",
            keyCode: UInt32(kVK_Space),
            modifiers: UInt32(controlKey | shiftKey | cmdKey)
        ),
        HotkeySpec(
            id: 4,
            action: "stop",
            shortcutLabel: "⌃⇧⌘.",
            keyCode: UInt32(kVK_ANSI_Period),
            modifiers: UInt32(controlKey | shiftKey | cmdKey)
        ),
    ]

    private let signature: OSType = 0x5256_5152 // 'RVQR'
    private var hotKeyRefs: [EventHotKeyRef?] = []
    private var eventHandlerRef: EventHandlerRef?
    private var statuses: [HotkeyRegistrationStatus] = []
    private var lastFireTimes: [UInt32: Date] = [:]
    private let debounceInterval: TimeInterval = 0.28
    private let onTrigger: (String) -> Void

    public init(onTrigger: @escaping (String) -> Void) {
        self.onTrigger = onTrigger
    }

    public func registerDefaults() {
        unregisterAll()

        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let handlerStatus = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let event = event, let userData = userData else { return OSStatus(eventNotHandledErr) }
                var hotKeyID = EventHotKeyID()
                let err = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hotKeyID
                )
                guard err == noErr else { return err }
                let manager = Unmanaged<GlobalHotkeyManager>.fromOpaque(userData).takeUnretainedValue()
                manager.handleHotKey(id: hotKeyID.id)
                return noErr
            },
            1,
            &eventType,
            selfPtr,
            &eventHandlerRef
        )

        var newStatuses: [HotkeyRegistrationStatus] = []
        for spec in Self.defaultSpecs {
            var ref: EventHotKeyRef?
            let hkID = EventHotKeyID(signature: signature, id: spec.id)
            let status: OSStatus = handlerStatus == noErr
                ? RegisterEventHotKey(spec.keyCode, spec.modifiers, hkID, GetApplicationEventTarget(), 0, &ref)
                : handlerStatus
            hotKeyRefs.append(ref)
            newStatuses.append(HotkeyRegistrationStatus(
                action: spec.action,
                shortcut: spec.shortcutLabel,
                registered: status == noErr && ref != nil,
                osStatus: status
            ))
        }
        statuses = newStatuses
    }

    public func currentStatuses() -> [HotkeyRegistrationStatus] {
        statuses
    }

    public func unregisterAll() {
        for ref in hotKeyRefs {
            if let ref = ref { UnregisterEventHotKey(ref) }
        }
        hotKeyRefs.removeAll()
        if let h = eventHandlerRef {
            RemoveEventHandler(h)
            eventHandlerRef = nil
        }
    }

    private func handleHotKey(id: UInt32) {
        let now = Date()
        if let last = lastFireTimes[id], now.timeIntervalSince(last) < debounceInterval {
            return
        }
        lastFireTimes[id] = now
        guard let spec = Self.defaultSpecs.first(where: { $0.id == id }) else { return }
        DispatchQueue.main.async { [weak self] in
            self?.onTrigger(spec.action)
        }
    }

    deinit {
        unregisterAll()
    }
}

// MARK: - macOS System Services Provider (Right-Click -> Services)

public final class QuickReadServicesProvider: NSObject {
    private let onReadSelection: (String?) -> Void
    private let onReadFromHere: (String?) -> Void

    public init(
        onReadSelection: @escaping (String?) -> Void,
        onReadFromHere: @escaping (String?) -> Void
    ) {
        self.onReadSelection = onReadSelection
        self.onReadFromHere = onReadFromHere
        super.init()
    }

    @objc public func readSelectionService(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>?
    ) {
        let text = pboard.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines)
        onReadSelection(text?.isEmpty == true ? nil : text)
    }

    @objc public func readFromHereService(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>?
    ) {
        let text = pboard.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines)
        onReadFromHere(text?.isEmpty == true ? nil : text)
    }
}

// MARK: - System Sleep & Audio Output Route Change Observer
// Auto-pauses Quick-Read when Mac sleeps or Bluetooth headphones disconnect,
// preventing private AI replies from suddenly blasting out of built-in speakers.

public final class SystemAudioAndSleepMonitor {
    private var sleepObserver: NSObjectProtocol?
    private var screenSleepObserver: NSObjectProtocol?
    private var defaultDeviceID: AudioObjectID = kAudioObjectUnknown
    private var listenerBlock: AudioObjectPropertyListenerBlock?
    private let onShouldPause: (String) -> Void

    public init(onShouldPause: @escaping (String) -> Void) {
        self.onShouldPause = onShouldPause
    }

    public func start() {
        let wsnc = NSWorkspace.shared.notificationCenter
        sleepObserver = wsnc.addObserver(
            forName: NSWorkspace.willSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.onShouldPause("system_sleep")
        }
        screenSleepObserver = wsnc.addObserver(
            forName: NSWorkspace.screensDidSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            // Only log or pause if needed; sleep handles lid close/suspend. Keep playing while just display dims?
            // Safer to stay silent on display sleep only if user locked; we leave willSleep as primary pause.
            _ = self
        }
        installDefaultOutputListener()
    }

    public func stop() {
        let wsnc = NSWorkspace.shared.notificationCenter
        if let o = sleepObserver { wsnc.removeObserver(o); sleepObserver = nil }
        if let o = screenSleepObserver { wsnc.removeObserver(o); screenSleepObserver = nil }
        removeDefaultOutputListener()
    }

    private func readDefaultOutputDeviceID() -> AudioObjectID {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID: AudioObjectID = kAudioObjectUnknown
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &deviceID)
        return status == noErr ? deviceID : kAudioObjectUnknown
    }

    private func installDefaultOutputListener() {
        defaultDeviceID = readDefaultOutputDeviceID()
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self = self else { return }
            let nextID = self.readDefaultOutputDeviceID()
            let prevID = self.defaultDeviceID
            self.defaultDeviceID = nextID
            if prevID != kAudioObjectUnknown && nextID != prevID {
                DispatchQueue.main.async { [weak self] in
                    self?.onShouldPause("audio_route_changed")
                }
            }
        }
        listenerBlock = block
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            DispatchQueue.main,
            block
        )
    }

    private func removeDefaultOutputListener() {
        guard let block = listenerBlock else { return }
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectRemovePropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            DispatchQueue.main,
            block
        )
        listenerBlock = nil
    }

    deinit {
        stop()
    }
}

// MARK: - Optional Read-Only AXObserver Selection Bubble Monitor (Default OFF)
// NEVER simulates Cmd+C, NEVER reads clipboard text, NEVER triggers TTS or network.

public final class SelectionBubbleMonitor {
    private var observer: AXObserver?
    private var observedPid: pid_t = 0
    private var debounceWork: DispatchWorkItem?
    private var lastSelectionFingerprint: String = ""
    private var mode: String = "off" // "off" | "ai_apps_only" | "manual"
    private var aiBundleIds: Set<String> = Set(QuickReadSettings.default.aiBundleIds)
    private var appSwitchObserver: NSObjectProtocol?
    private let onShowBubble: (CGRect) -> Void
    private let onHideBubble: () -> Void

    public init(
        onShowBubble: @escaping (CGRect) -> Void,
        onHideBubble: @escaping () -> Void
    ) {
        self.onShowBubble = onShowBubble
        self.onHideBubble = onHideBubble
    }

    public func configure(mode: String, aiBundleIds: [String]) {
        self.mode = mode
        self.aiBundleIds = Set(aiBundleIds)
        if mode != "ai_apps_only" {
            stop()
            onHideBubble()
        } else {
            start()
        }
    }

    public func start() {
        guard appSwitchObserver == nil else { return }
        appSwitchObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            self?.onHideBubble()
            self?.lastSelectionFingerprint = ""
            if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
                self?.attachIfEligible(app)
            }
        }
        if let front = NSWorkspace.shared.frontmostApplication {
            attachIfEligible(front)
        }
    }

    public func stop() {
        debounceWork?.cancel()
        debounceWork = nil
        detachObserver()
        if let o = appSwitchObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(o)
            appSwitchObserver = nil
        }
    }

    private func attachIfEligible(_ app: NSRunningApplication) {
        detachObserver()
        guard mode == "ai_apps_only",
              AXExtractor.isAccessibilityTrusted(prompt: false),
              let bid = app.bundleIdentifier,
              bid != Bundle.main.bundleIdentifier,
              aiBundleIds.contains(bid) else {
            return
        }

        let pid = app.processIdentifier
        var obs: AXObserver?
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let err = AXObserverCreate(pid, { _, element, _, refcon in
            guard let refcon = refcon else { return }
            let monitor = Unmanaged<SelectionBubbleMonitor>.fromOpaque(refcon).takeUnretainedValue()
            monitor.scheduleSelectionCheck(element: element)
        }, &obs)
        guard err == .success, let obs = obs else { return }

        let axApp = AXUIElementCreateApplication(pid)
        AXObserverAddNotification(obs, axApp, kAXSelectedTextChangedNotification as CFString, selfPtr)
        AXObserverAddNotification(obs, axApp, kAXFocusedUIElementChangedNotification as CFString, selfPtr)
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
        self.observer = obs
        self.observedPid = pid
    }

    private func detachObserver() {
        if let obs = observer {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
            observer = nil
        }
        observedPid = 0
    }

    private func scheduleSelectionCheck(element: AXUIElement) {
        debounceWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.checkSelectionStability(element: element)
        }
        debounceWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.30, execute: work)
    }

    private func checkSelectionStability(element: AXUIElement) {
        guard mode == "ai_apps_only" else { return }
        AXUIElementSetMessagingTimeout(element, 0.2)

        var roleVal: AnyObject?
        var subroleVal: AnyObject?
        _ = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleVal)
        _ = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subroleVal)
        let role = roleVal as? String ?? ""
        let subrole = subroleVal as? String ?? ""

        // Never show bubble inside editable fields, passwords, or terminals
        if subrole == "AXSecureTextField" || role == "AXTextField" || role == "AXComboBox" || role == "AXSearchField" {
            onHideBubble()
            return
        }
        if role == "AXTextArea" {
            var settable: DarwinBoolean = false
            if AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
                onHideBubble()
                return
            }
        }

        // Read selection length & bounds ONLY (never copy, never send to TTS)
        var selVal: AnyObject?
        var selLen = 0
        if AXUIElementCopyAttributeValue(element, kAXSelectedTextAttribute as CFString, &selVal) == .success,
           let s = selVal as? String {
            selLen = s.trimmingCharacters(in: .whitespacesAndNewlines).count
        }
        guard selLen >= 2 else {
            onHideBubble()
            lastSelectionFingerprint = ""
            return
        }

        let mouse = NSEvent.mouseLocation
        let fp = "\(observedPid):\(selLen):\(Int(mouse.x / 24)):\(Int(mouse.y / 24))"
        guard fp != lastSelectionFingerprint else { return }
        lastSelectionFingerprint = fp

        let anchorRect = CGRect(x: mouse.x - 8, y: mouse.y - 46, width: 16, height: 16)
        onShowBubble(anchorRect)
    }

    deinit {
        stop()
    }
}
