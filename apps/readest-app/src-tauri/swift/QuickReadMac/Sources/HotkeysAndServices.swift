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
    private let onReadSelection: (String, QuickReadSourcePrivacy) -> Void
    private let onReadFromHere: (String, QuickReadSourcePrivacy) -> Void

    public init(
        onReadSelection: @escaping (String, QuickReadSourcePrivacy) -> Void,
        onReadFromHere: @escaping (String, QuickReadSourcePrivacy) -> Void
    ) {
        self.onReadSelection = onReadSelection
        self.onReadFromHere = onReadFromHere
        super.init()
    }

    private func serviceText(_ pboard: NSPasteboard) -> String? {
        for type in [NSPasteboard.PasteboardType.string, .init("NSPasteboardTypeString"), .init("NSStringPboardType")] {
            if let text = pboard.string(forType: type), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return text
            }
        }
        return nil
    }

    @objc public func readSelectionService(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>?
    ) {
        guard let text = serviceText(pboard) else {
            error?.pointee = "服务未收到选中文字。"
            return
        }
        onReadSelection(text, QuickReadSourcePrivacy(.macosService))
    }

    @objc public func readFromHereService(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>?
    ) {
        guard let text = serviceText(pboard) else {
            error?.pointee = "服务未收到选中文字。"
            return
        }
        onReadFromHere(text, QuickReadSourcePrivacy(.macosService))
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

// MARK: - Passive selection detection

final class SelectionBubbleMonitor {
    private let extractor: AXExtractor
    private let show: (SelectionActionSnapshot) -> Void
    private let hide: () -> Void
    private let containsPanel: (CGPoint) -> Bool
    private var settings = QuickReadSettings.default
    private var observer: AXObserver?
    private var activation: NSObjectProtocol?
    private var monitors: [Any] = []
    private var pending: DispatchWorkItem?
    private var generation = 0
    private var suppressedUntil = Date.distantPast
    private var lastRightClick = Date.distantPast
    private var lastSelection: SelectionActionSnapshot?

    init(extractor: AXExtractor, show: @escaping (SelectionActionSnapshot) -> Void,
         hide: @escaping () -> Void, containsPanel: @escaping (CGPoint) -> Bool) {
        self.extractor = extractor
        self.show = show
        self.hide = hide
        self.containsPanel = containsPanel
    }

    private func eligible(_ app: NSRunningApplication) -> Bool {
        guard settings.selectionBubbleMode != "off", let id = app.bundleIdentifier,
              app.processIdentifier != ProcessInfo.processInfo.processIdentifier,
              !AXExtractionRules.terminalBundles.contains(id),
              !settings.disabledBubbleBundleIds.contains(id) else { return false }
        return settings.selectionBubbleMode == "all_apps" || settings.aiBundleIds.contains(id)
    }

    func configure(_ next: QuickReadSettings) {
        let changed = next.selectionBubbleMode != settings.selectionBubbleMode ||
            next.aiBundleIds != settings.aiBundleIds || next.disabledBubbleBundleIds != settings.disabledBubbleBundleIds
        settings = next
        guard next.selectionBubbleMode != "off" else { stop(); return }
        if activation == nil {
            activation = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
            ) { [weak self] _ in self?.attach() }
            let mask: NSEvent.EventTypeMask = [.leftMouseDown, .leftMouseUp, .rightMouseUp, .scrollWheel, .keyDown]
            if let global = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] in self?.handle($0) }) {
                monitors.append(global)
            }
            if let local = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak self] event in
                self?.handle(event)
                return event
            }) { monitors.append(local) }
            attach()
        } else if changed || observer == nil {
            attach()
        }
    }

    func stop() {
        dismiss()
        detach()
        if let activation { NSWorkspace.shared.notificationCenter.removeObserver(activation) }
        activation = nil
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
    }

    private func dismiss() {
        generation += 1
        pending?.cancel()
        pending = nil
        lastSelection = nil
        hide()
    }

    private func detach() {
        if let observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        observer = nil
    }

    private func attach() {
        dismiss()
        detach()
        guard let app = NSWorkspace.shared.frontmostApplication, eligible(app), AXExtractor.isAccessibilityTrusted() else { return }
        let pid = app.processIdentifier
        extractor.prewarmSelection(pid: pid, bundleId: app.bundleIdentifier ?? "")
        var created: AXObserver?
        guard AXObserverCreate(pid, { _, _, notification, ref in
            guard let ref else { return }
            let monitor = Unmanaged<SelectionBubbleMonitor>.fromOpaque(ref).takeUnretainedValue()
            if notification as String == kAXFocusedUIElementChangedNotification {
                monitor.dismiss()
            } else if Date() >= monitor.suppressedUntil {
                monitor.schedule(rightClick: false)
            }
        }, &created) == .success, let created else { return }
        observer = created
        let element = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(element, 0.08)
        let context = Unmanaged.passUnretained(self).toOpaque()
        for name in [kAXSelectedTextChangedNotification, kAXFocusedUIElementChangedNotification] {
            AXObserverAddNotification(created, element, name as CFString, context)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .commonModes)
    }

    private func handle(_ event: NSEvent) {
        if event.type == .keyDown {
            if event.modifierFlags.contains(.shift) && [115, 116, 119, 121, 123, 124, 125, 126].contains(event.keyCode) {
                suppressedUntil = .distantPast
                schedule(rightClick: false)
            }
            return
        }
        switch event.type {
        case .leftMouseUp, .rightMouseUp:
            guard !containsPanel(NSEvent.mouseLocation) else { return }
            if observer == nil { attach() }
            suppressedUntil = .distantPast
            if event.type == .rightMouseUp { lastRightClick = Date() }
            schedule(rightClick: event.type == .rightMouseUp)
        case .leftMouseDown, .scrollWheel:
            if event.type == .leftMouseDown && containsPanel(NSEvent.mouseLocation) { return }
            suppressedUntil = Date().addingTimeInterval(0.4)
            dismiss()
        default: break
        }
    }

    private func schedule(rightClick: Bool) {
        guard NSEvent.pressedMouseButtons & 1 == 0, AXExtractor.isAccessibilityTrusted(),
              let app = NSWorkspace.shared.frontmostApplication, eligible(app), let id = app.bundleIdentifier else { return }
        pending?.cancel()
        generation += 1
        let sequence = generation
        let pid = app.processIdentifier
        let name = app.localizedName ?? id
        let cursor = NSEvent.mouseLocation
        guard !containsPanel(cursor) else { return }
        let rightClick = rightClick || Date().timeIntervalSince(lastRightClick) < 0.2
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.generation == sequence else { return }
            self.extractor.captureFastSelection(pid: pid, bundleId: id, name: name, cursor: cursor, rightClick: rightClick, previous: self.lastSelection) { [weak self] snapshot in
                guard let self, self.generation == sequence, !self.containsPanel(NSEvent.mouseLocation),
                      NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
                self.lastSelection = snapshot
                if let snapshot {
                    self.show(snapshot)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                        if self?.lastSelection?.id == snapshot.id { self?.lastSelection = nil }
                    }
                } else {
                    self.hide()
                }
            }
        }
        pending = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.055, execute: work)
    }
}
