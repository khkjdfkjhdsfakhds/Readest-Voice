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
    private final class MouseDown {
        let eventNumber: Int
        let generation: UInt64
        let source: AXExtractor.ToolbarSource
        let pointer: AXExtractor.ToolbarPointer
        let modifiers: NSEvent.ModifierFlags
        let button: Int
        var isContextClick: Bool { button == 1 || (button == 0 && modifiers.contains(.control)) }
        var maximumDisplacement: CGFloat = 0
        var capture: AXExtractor.ToolbarPress?

        init(event: NSEvent, generation: UInt64, source: AXExtractor.ToolbarSource, pointer: AXExtractor.ToolbarPointer) {
            eventNumber = event.eventNumber
            self.generation = generation
            self.source = source
            self.pointer = pointer
            modifiers = event.modifierFlags
            button = event.buttonNumber
        }
    }

    private final class ActiveGesture {
        let generation: UInt64
        let source: AXExtractor.ToolbarSource
        let pointer: AXExtractor.ToolbarPointer
        let gesture: SelectionGesture
        let down: MouseDown?
        var window: AXUIElement?
        var checked: SelectionFingerprint?
        var waitingForMenuClose = false
        var menuRetries = 3
        var warmupRetries = 2
        var observerChecks: SelectionReverification
        var expires = Date().addingTimeInterval(1.2)
        var verifying = false
        var selectionNotification = false

        init(generation: UInt64, source: AXExtractor.ToolbarSource, pointer: AXExtractor.ToolbarPointer,
             gesture: SelectionGesture, down: MouseDown? = nil) {
            self.generation = generation
            self.source = source
            self.pointer = pointer
            self.gesture = gesture
            self.down = down
            observerChecks = SelectionReverification(generation: generation)
        }
    }

    private let extractor: AXExtractor
    private let show: (SelectionActionSnapshot, Int) -> SelectionToolbarPlacement.Decision
    private let hide: () -> Void
    private let containsPanel: (CGPoint) -> Bool
    private var settings = QuickReadSettings.default
    private var observer: AXObserver?
    private var observedPID: pid_t?
    private var activation: NSObjectProtocol?
    private var displayChange: NSObjectProtocol?
    private var monitors: [Any] = []
    private var pending: DispatchWorkItem?
    private var capture: DispatchWorkItem?
    private var pressCapture: DispatchWorkItem?
    private var generation: UInt64 = 0
    private var down: MouseDown?
    private var active: ActiveGesture?
    private var menuHint: SelectionMenuState?
    private var menuRevision = 0

    init(extractor: AXExtractor, show: @escaping (SelectionActionSnapshot, Int) -> SelectionToolbarPlacement.Decision,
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
            displayChange = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
            ) { [weak self] _ in self?.invalidate() }
            let mask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged,
                                               .leftMouseUp, .rightMouseUp, .scrollWheel, .keyDown]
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
        invalidate()
        detach()
        if let activation { NSWorkspace.shared.notificationCenter.removeObserver(activation) }
        activation = nil
        if let displayChange { NotificationCenter.default.removeObserver(displayChange) }
        displayChange = nil
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
    }

    private func invalidate(hideToolbar: Bool = true) {
        generation &+= 1
        pending?.cancel()
        capture?.cancel()
        pressCapture?.cancel()
        pending = nil
        capture = nil
        pressCapture = nil
        down = nil
        active = nil
        menuHint = nil
        menuRevision = 0
        if hideToolbar { hide() }
    }

    private func detach() {
        if let observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        observer = nil
        observedPID = nil
    }

    private func attach() {
        invalidate()
        detach()
        guard let source = currentSource() else { return }
        let pid = source.pid
        extractor.prewarmSelection(pid: pid, bundleId: source.bundleId)
        var created: AXObserver?
        guard AXObserverCreate(pid, { observer, element, notification, ref in
            guard let ref else { return }
            let monitor = Unmanaged<SelectionBubbleMonitor>.fromOpaque(ref).takeUnretainedValue()
            guard let current = monitor.observer, CFEqual(current, observer) else { return }
            monitor.observe(notification as String, element: element)
        }, &created) == .success, let created else { return }
        observer = created
        observedPID = pid
        let element = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(element, 0.035)
        let context = Unmanaged.passUnretained(self).toOpaque()
        for name in [kAXSelectedTextChangedNotification, kAXFocusedUIElementChangedNotification,
                     kAXFocusedWindowChangedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification] {
            AXObserverAddNotification(created, element, name as CFString, context)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .commonModes)
    }

    private func observe(_ notification: String, element: AXUIElement) {
        guard let pid = observedPID, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
        switch notification {
        case kAXFocusedWindowChangedNotification:
            invalidate()
        case kAXFocusedUIElementChangedNotification:
            // Mouse-down can focus the text which is about to be selected. An active
            // verification may never move to a new focus, except into its own context menu.
            if let active {
                if active.gesture == .rightClick {
                    if !active.verifying && (active.waitingForMenuClose || Date() < active.expires) {
                        schedule(active, after: 0.04)
                    }
                } else {
                    let press = active.down?.capture
                    let identities = [active.checked?.anchor, press?.hit, press?.focused].compactMap { $0 } + (press?.hitAncestors ?? [])
                    let matches = identities.contains(where: { CFEqual($0, element) })
                    if SelectionRole.shouldInvalidateOnFocusChange(pressCaptureInFlight: pressCapture != nil,
                                                                   matchesKnownIdentity: matches) {
                        invalidate()
                    }
                }
            } else if down == nil { hide() }
        case kAXMenuOpenedNotification:
            guard down?.isContextClick == true || active != nil else { return }
            let coordinates = down?.pointer.coordinates ?? active?.pointer.coordinates
            menuRevision += 1
            menuHint = .open(coordinates.flatMap { extractor.toolbarMenuFrame(element, coordinates: $0) })
            if let active {
                hide()
                if !active.verifying { schedule(active, after: 0.04) }
            }
        case kAXMenuClosedNotification:
            guard active != nil || down?.isContextClick == true else { return }
            menuRevision += 1
            menuHint = .closed
            if let active, active.waitingForMenuClose || active.gesture == .rightClick {
                active.expires = Date().addingTimeInterval(0.5)
                if !active.verifying { schedule(active, after: 0.06) }
            }
        case kAXSelectedTextChangedNotification:
            guard let active, active.waitingForMenuClose || Date() < active.expires else { return }
            if active.observerChecks.remaining == 0 {
                if active.waitingForMenuClose { invalidate() }
                return
            }
            active.selectionNotification = true
            if !active.verifying, pending == nil { schedule(active, after: 0.04, observerOnly: true) }
        default: break
        }
    }

    private func currentSource() -> AXExtractor.ToolbarSource? {
        guard AXExtractor.isAccessibilityTrusted(), let app = NSWorkspace.shared.frontmostApplication,
              eligible(app), let id = app.bundleIdentifier else { return nil }
        return AXExtractor.ToolbarSource(pid: app.processIdentifier, bundleId: id, name: app.localizedName ?? id)
    }

    private func pointer(_ event: NSEvent, coordinates: SelectionDisplayCoordinates? = nil) -> AXExtractor.ToolbarPointer {
        let space = coordinates ?? SelectionDisplayCoordinates(primaryTop: NSScreen.screens.first?.frame.maxY ?? CGDisplayBounds(CGMainDisplayID()).height)
        // Capture the event's location now, never the cursor position in a delayed AX callback.
        let cursor = { event.window?.convertPoint(toScreen: event.locationInWindow) ?? NSEvent.mouseLocation }
        let quartz = event.type == .keyDown ? space.point(NSEvent.mouseLocation) : event.cgEvent?.location ?? space.point(cursor())
        return AXExtractor.ToolbarPointer(quartz: quartz, coordinates: space)
    }

    private func handle(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            let point = pointer(event)
            let owned = containsPanel(point.logical)
            invalidate(hideToolbar: !owned)
            guard !owned, let source = currentSource() else { return }
            let press = MouseDown(event: event, generation: generation, source: source, pointer: point)
            down = press
            pressCapture = extractor.captureToolbarPress(source: source, pointer: point, right: press.isContextClick) { [weak self, weak press] captured in
                guard let self, let press, self.generation == press.generation else { return }
                press.capture = captured
                self.pressCapture = nil
            }
        case .leftMouseDragged:
            guard let down else { return }
            let point = pointer(event, coordinates: down.pointer.coordinates).logical
            let start = down.pointer.logical
            down.maximumDisplacement = max(down.maximumDisplacement, hypot(point.x - start.x, point.y - start.y))
        case .leftMouseUp, .rightMouseUp:
            guard let down, down.button == event.buttonNumber, down.eventNumber == event.eventNumber,
                  let source = currentSource() else { return }
            self.down = nil
            let point = pointer(event, coordinates: down.pointer.coordinates)
            let command = down.modifiers.intersection([.command, .control, .option, .shift])
            let right = down.isContextClick
            guard !containsPanel(point.logical), let qualified = SelectionGesture.mouse(start: down.pointer.logical, end: point.logical,
                maximumDisplacement: down.maximumDisplacement, clickCount: event.clickCount, shift: command.contains(.shift),
                right: right, sameSource: down.source.pid == source.pid) else { invalidate(); return }
            let accepted = ActiveGesture(generation: generation, source: source, pointer: point, gesture: qualified, down: down)
            active = accepted
            schedule(accepted, after: right ? 0.095 : 0.055)
        case .scrollWheel:
            invalidate()
        case .keyDown:
            invalidate()
            guard SelectionGesture.isKeyboardSelection(keyCode: event.keyCode, modifiers: event.modifierFlags),
                  let source = currentSource() else { return }
            let selected = ActiveGesture(generation: generation, source: source, pointer: pointer(event), gesture: .keyboard)
            active = selected
            pressCapture = extractor.captureToolbarWindow(source: source) { [weak self, weak selected] window in
                guard let self, let selected, self.active === selected else { return }
                guard let window else { self.invalidate(); return }
                selected.window = window
                self.pressCapture = nil
                self.schedule(selected, after: 0.055)
            }
        default: break
        }
    }

    private func schedule(_ gesture: ActiveGesture, after delay: TimeInterval, observerOnly: Bool = false) {
        pending?.cancel()
        let work = DispatchWorkItem { [weak self, weak gesture] in
            guard let self, let gesture, self.active === gesture, self.generation == gesture.generation,
                  self.currentSource()?.pid == gesture.source.pid else { return }
            self.pending = nil
            if self.pressCapture != nil {
                if Date() < gesture.expires { self.schedule(gesture, after: 0.025, observerOnly: observerOnly) }
                else { self.invalidate() }
                return
            }
            if gesture.gesture.isMouse && gesture.down?.capture == nil { self.invalidate(); return }
            if observerOnly && !gesture.observerChecks.beginCheck(generation: self.generation) { return }
            let menuRevision = self.menuRevision
            gesture.selectionNotification = false
            gesture.verifying = true
            self.capture = self.extractor.captureToolbarSelection(source: gesture.source, press: gesture.down?.capture,
                keyboardWindow: gesture.window, pointer: gesture.pointer, gesture: gesture.gesture,
                menuHint: self.menuHint, allowWarmupRetry: gesture.warmupRetries > 0
            ) { [weak self, weak gesture] result in
                guard let self, let gesture, self.active === gesture, self.generation == gesture.generation,
                      self.currentSource()?.pid == gesture.source.pid else { return }
                self.capture = nil
                gesture.verifying = false
                if self.menuRevision != menuRevision {
                    self.schedule(gesture, after: 0.045, observerOnly: observerOnly)
                    return
                }
                self.apply(result, to: gesture, observerOnly: observerOnly)
            }
        }
        pending = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func apply(_ result: AXExtractor.ToolbarVerification, to gesture: ActiveGesture, observerOnly: Bool) {
        guard let snapshot = result.snapshot else {
            hide()
            if result.needsWarmupRetry && gesture.warmupRetries > 0 && Date() < gesture.expires {
                gesture.warmupRetries -= 1
                schedule(gesture, after: 0.15, observerOnly: observerOnly)
                return
            }
            switch result.menu {
            case .open(nil) where gesture.checked != nil:
                gesture.waitingForMenuClose = true
            case .unknown where gesture.menuRetries > 0:
                gesture.menuRetries -= 1
                schedule(gesture, after: 0.09, observerOnly: observerOnly)
            default:
                if gesture.waitingForMenuClose { invalidate() }
                else if gesture.selectionNotification { schedule(gesture, after: 0.045, observerOnly: true) }
            }
            return
        }
        gesture.window = snapshot.window
        let changed = gesture.checked.map { snapshot.fingerprint.differs(from: $0) }
            ?? (gesture.down?.capture?.initial.contains { snapshot.fingerprint.hasRangeDelta(from: $0) } ?? false)
        if gesture.waitingForMenuClose && changed { invalidate(); return }
        if observerOnly && !gesture.observerChecks.acceptsDelta(generation: generation, changed: changed) { return }
        gesture.checked = snapshot.fingerprint
        switch show(snapshot, gesture.menuRetries) {
        case .show:
            gesture.waitingForMenuClose = false
        case .waitForMenuClose:
            gesture.waitingForMenuClose = true
        case .reverifyMenu:
            gesture.waitingForMenuClose = true
            gesture.menuRetries -= 1
            schedule(gesture, after: 0.09)
        case .hide:
            invalidate()
        }
        if gesture.selectionNotification && pending == nil && !gesture.waitingForMenuClose {
            schedule(gesture, after: 0.045, observerOnly: true)
        }
    }
}
