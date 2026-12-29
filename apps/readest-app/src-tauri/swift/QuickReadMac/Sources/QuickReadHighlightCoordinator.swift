import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum QuickReadHighlightColor: String, Codable, CaseIterable {
    case blue, amber, green, pink, purple

    struct RGBA: Equatable {
        let red, green, blue: Int
        let alpha: CGFloat
        init(_ r: Int, _ g: Int, _ b: Int, _ a: CGFloat) { (red, green, blue, alpha) = (r, g, b, a) }
        var color: NSColor { NSColor(srgbRed: CGFloat(red) / 255, green: CGFloat(green) / 255, blue: CGFloat(blue) / 255, alpha: alpha) }
    }

    func fill(dark: Bool) -> RGBA {
        switch (self, dark) {
        case (.blue, false): return RGBA(59, 130, 246, 0.20)
        case (.blue, true): return RGBA(96, 165, 250, 0.24)
        case (.amber, false): return RGBA(250, 204, 21, 0.22)
        case (.amber, true): return RGBA(250, 204, 21, 0.20)
        case (.green, false): return RGBA(74, 222, 128, 0.22)
        case (.green, true): return RGBA(74, 222, 128, 0.22)
        case (.pink, false): return RGBA(244, 114, 182, 0.20)
        case (.pink, true): return RGBA(244, 114, 182, 0.22)
        case (.purple, false): return RGBA(167, 139, 250, 0.22)
        case (.purple, true): return RGBA(167, 139, 250, 0.24)
        }
    }
}

struct QuickReadHighlightWindow {
    let id: CGWindowID
    let pid: pid_t
    let frame: CGRect
    let layer: Int

    private static let systemChromeBundleIds: Set<String> = [
        "com.apple.dock",
        "com.apple.WindowManager",
        "com.apple.systemuiserver",
    ]

    static func isSystemChromeWindow(ownerName: String?, bundleIdentifier: String?, layer: Int, dockLayer: Int) -> Bool {
        if ownerName == "Window Server" { return true }
        guard layer >= dockLayer, let bundleIdentifier else { return false }
        return systemChromeBundleIds.contains(bundleIdentifier)
    }

    static func onScreen() -> [Self]? {
        let dockLayer = Int(CGWindowLevelForKey(.dockWindow))
        // Only public window metadata is used. No window image or screen permission.
        return (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]])?.compactMap { item in
            guard let number = item[kCGWindowNumber as String] as? NSNumber,
                  let owner = item[kCGWindowOwnerPID as String] as? NSNumber,
                  let layer = item[kCGWindowLayer as String] as? NSNumber,
                  let bounds = item[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds), QuickReadHighlightGeometry.usable(rect),
                  (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0 > 0.01 else { return nil }
            let layerValue = layer.intValue
            let ownerName = item[kCGWindowOwnerName as String] as? String
            let bundleId = layerValue >= dockLayer
                ? NSRunningApplication(processIdentifier: owner.int32Value)?.bundleIdentifier
                : nil
            if isSystemChromeWindow(ownerName: ownerName, bundleIdentifier: bundleId, layer: layerValue, dockLayer: dockLayer) {
                return nil
            }
            return Self(id: number.uint32Value, pid: owner.int32Value, frame: rect, layer: layerValue)
        }
    }

    static func visibleFrame(windows: [Self], source: CGWindowID, pid: pid_t, frontmost: pid_t?,
                             ownPid: pid_t, excluding overlays: Set<CGWindowID>, rects: [CGRect]) -> CGRect? {
        guard frontmost == pid, let index = windows.firstIndex(where: { $0.id == source && $0.pid == pid }) else { return nil }
        let target = windows[index].frame
        for window in windows[..<index] where !overlays.contains(window.id) {
            if !rects.isEmpty {
                if rects.contains(where: { $0.intersects(window.frame) }) { return nil }
            } else if window.layer == 0 && window.pid != ownPid && window.frame.contains(target) {
                return nil
            }
        }
        return target
    }
}

struct QuickReadHighlightGeometry {
    static let maxRects = 14
    static let maxQueries = 64
    static let queryMilliseconds = 90.0

    static func usable(_ rect: CGRect) -> Bool {
        rect.minX.isFinite && rect.minY.isFinite && rect.width.isFinite && rect.height.isFinite &&
            rect.width > 0 && rect.height > 0
    }

    static func sameLine(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
        let overlap = min(lhs.maxY, rhs.maxY) - max(lhs.minY, rhs.minY)
        return abs(lhs.midY - rhs.midY) <= max(1, min(lhs.height, rhs.height) * 0.25) &&
            overlap >= min(lhs.height, rhs.height) * 0.75
    }

    static func merge(_ rects: [CGRect]) -> [CGRect] {
        var result: [CGRect] = []
        for rect in rects {
            if let last = result.last, sameLine(last, rect),
               max(rect.minX - last.maxX, last.minX - rect.maxX) <= 2 {
                result[result.count - 1] = last.union(rect)
            } else { result.append(rect) }
        }
        return result
    }

    // At least two distinct grapheme ranges of the underlying element must have
    // distinct bounds, even when the spoken span itself has just one grapheme.
    static func hasVariance(text: NSString, range: NSRange, bounds: (NSRange) -> CGRect?) -> Bool {
        let start = text.rangeOfComposedCharacterSequence(at: range.location)
        guard let first = bounds(start), usable(first) else { return false }
        let secondIndices = [NSMaxRange(range) - 1, NSMaxRange(start), start.location - 1]
        for index in secondIndices where index >= 0 && index < text.length {
            let sample = text.rangeOfComposedCharacterSequence(at: index)
            if sample == start { continue }
            if let other = bounds(sample), usable(other),
               abs(first.minX - other.minX) > 0.5 || abs(first.minY - other.minY) > 0.5 ||
                abs(first.width - other.width) > 0.5 || abs(first.height - other.height) > 0.5 { return true }
        }
        return false
    }

    static func split(text: NSString, range: NSRange, line: (Int) -> NSRange?,
                      bounds: (NSRange) -> CGRect?) -> [CGRect]? {
        let end = NSMaxRange(range)
        var start = range.location
        var rects: [CGRect] = []
        while start < end {
            guard rects.count < maxRects else { return nil }
            let first = text.rangeOfComposedCharacterSequence(at: start)
            let character = text.substring(with: first)
            if character.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { start = NSMaxRange(first); continue }
            var lineEnd: Int
            if let indexed = line(start), indexed.location <= start, NSMaxRange(indexed) > start,
               let baseline = bounds(first), usable(baseline) {
                lineEnd = min(end, NSMaxRange(indexed))
                let suffix = text.rangeOfComposedCharacterSequence(at: lineEnd - 1)
                // Some engines report logical lines even when text wraps visually.
                if let box = bounds(suffix), usable(box), !sameLine(baseline, box) {
                    guard let found = searchLineEnd(text: text, first: first, end: lineEnd, box: baseline, bounds: bounds) else { return nil }
                    lineEnd = found
                }
            } else {
                guard let baseline = bounds(first), usable(baseline),
                      let found = searchLineEnd(text: text, first: first, end: end, box: baseline, bounds: bounds) else { return nil }
                lineEnd = found
            }
            // Keep the border around text rather than a trailing line break.
            var visibleEnd = lineEnd
            while visibleEnd > start {
                let tail = text.rangeOfComposedCharacterSequence(at: visibleEnd - 1)
                if !text.substring(with: tail).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { break }
                visibleEnd = max(start, tail.location)
            }
            if visibleEnd > start {
                guard let rect = bounds(NSRange(location: start, length: visibleEnd - start)), usable(rect),
                      let baseline = bounds(first), sameLine(rect, baseline), rect.height <= baseline.height * 1.45 else { return nil }
                rects.append(rect)
            }
            guard lineEnd > start else { return nil }
            start = lineEnd
        }
        return rects
    }

    static func translateLineRange(_ globalLine: NSRange, offset: Int, textLength: Int) -> NSRange? {
        guard offset >= 0, textLength > 0, globalLine.location != NSNotFound, globalLine.length > 0,
              globalLine.location <= Int.max - globalLine.length else { return nil }
        let lineStart = globalLine.location
        let lineEnd = globalLine.location + globalLine.length
        let start = max(lineStart, offset)
        let end = min(lineEnd, offset + textLength)
        guard end > start else { return nil }
        return NSRange(location: start - offset, length: end - start)
    }

    private static func searchLineEnd(text: NSString, first: NSRange, end: Int, box: CGRect,
                                      bounds: (NSRange) -> CGRect?) -> Int? {
        var low = NSMaxRange(first)
        var high = end
        while low < high {
            let mid = low + (high - low) / 2
            let probe = text.rangeOfComposedCharacterSequence(at: mid)
            let range = NSRange(location: first.location, length: min(end, NSMaxRange(probe)) - first.location)
            guard let rect = bounds(range), usable(rect) else { return nil }
            if sameLine(box, rect) && rect.height <= box.height * 1.45 {
                low = min(end, NSMaxRange(probe))
            } else {
                high = max(low, probe.location)
            }
        }
        return low
    }
}

struct QuickReadHighlightTarget {
    let element: AXUIElement
    let value: String
    let range: NSRange
    var clipElements: [AXUIElement] = []
    var indexOffset: Int = 0
}

struct QuickReadHighlightSource {
    let map: QuickReadSourceMap
    let window: AXUIElement
    let document: AXUIElement
    let targets: [String: QuickReadHighlightTarget]

    func withoutHighlighting() -> Self {
        Self(map: QuickReadSourceMap(pid: map.pid, windowIdentity: map.windowIdentity, elementIdentity: map.elementIdentity,
            contentRevision: map.contentRevision, originalRange: map.originalRange, allowFollowHighlight: false),
            window: window, document: document, targets: [:])
    }

    // AXWindowNumber is not consistently exposed. Require a unique window with
    // the same PID and AX frame before trusting its public CGWindowID.
    static func capture(window: AXUIElement?, document: AXUIElement?, pid: pid_t,
                        targets: [String: QuickReadHighlightTarget], originalRange: QuickReadSourceSpan) -> Self? {
        guard let window, let document,
              let frame = HighlightAX.frame(window), let windows = QuickReadHighlightWindow.onScreen() else { return nil }
        let candidates = windows.filter { $0.pid == pid && $0.layer == 0 && HighlightAX.sameFrame($0.frame, frame) }
        guard candidates.count == 1, let candidate = candidates.first else { return nil }
        return Self(map: QuickReadSourceMap(pid: pid, windowIdentity: candidate.id, elementIdentity: UUID().uuidString,
                                          contentRevision: UUID().uuidString, originalRange: originalRange,
                                          allowFollowHighlight: !targets.isEmpty),
                    window: window, document: document, targets: targets)
    }
}

private enum HighlightAX {
    static func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
    }

    static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    static func unpack<T>(_ value: CFTypeRef?, _ type: AXValueType, into result: inout T) -> Bool {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return false }
        return withUnsafeMutablePointer(to: &result) { AXValueGetValue(value as! AXValue, type, $0) }
    }

    static func frame(_ element: AXUIElement, _ query: (AXUIElement, String) -> CFTypeRef? = value) -> CGRect? {
        AXUIElementSetMessagingTimeout(element, 0.012)
        var position = CGPoint.zero
        var size = CGSize.zero
        guard unpack(query(element, kAXPositionAttribute), .cgPoint, into: &position),
              unpack(query(element, kAXSizeAttribute), .cgSize, into: &size) else { return nil }
        let rect = CGRect(origin: position, size: size)
        return QuickReadHighlightGeometry.usable(rect) ? rect : nil
    }

    static func sameFrame(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
        abs(lhs.minX - rhs.minX) <= 2 && abs(lhs.minY - rhs.minY) <= 2 &&
            abs(lhs.width - rhs.width) <= 2 && abs(lhs.height - rhs.height) <= 2
    }
}

private final class HighlightAXQuery {
    private var count = 0
    private let started = ProcessInfo.processInfo.systemUptime
    var withinBudget: Bool {
        count < QuickReadHighlightGeometry.maxQueries &&
            (ProcessInfo.processInfo.systemUptime - started) * 1000 < QuickReadHighlightGeometry.queryMilliseconds
    }

    func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        guard withinBudget else { return nil }
        count += 1
        AXUIElementSetMessagingTimeout(element, 0.012)
        return HighlightAX.value(element, attribute)
    }

    func multiple(_ element: AXUIElement, _ attributes: CFArray) -> [Any]? {
        guard withinBudget else { return nil }
        count += 1
        AXUIElementSetMessagingTimeout(element, 0.012)
        var values: CFArray?
        return AXUIElementCopyMultipleAttributeValues(element, attributes, [], &values) == .success ? (values as? [Any]) : nil
    }

    func parameter(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef? {
        guard withinBudget else { return nil }
        count += 1
        AXUIElementSetMessagingTimeout(element, 0.012)
        var value: CFTypeRef?
        return AXUIElementCopyParameterizedAttributeValue(element, attribute as CFString, parameter, &value) == .success ? value : nil
    }

    func bounds(_ element: AXUIElement, _ range: NSRange) -> CGRect? {
        var cfRange = CFRange(location: range.location, length: range.length)
        guard let argument = AXValueCreate(.cfRange, &cfRange) else { return nil }
        var rect = CGRect.zero
        return HighlightAX.unpack(parameter(element, kAXBoundsForRangeParameterizedAttribute, argument), .cgRect, into: &rect) ? rect : nil
    }

    func line(_ element: AXUIElement, _ index: Int) -> NSRange? {
        guard let number = parameter(element, kAXLineForIndexParameterizedAttribute, NSNumber(value: index)) as? NSNumber else { return nil }
        var range = CFRange()
        guard HighlightAX.unpack(parameter(element, kAXRangeForLineParameterizedAttribute, number), .cfRange, into: &range),
              range.location >= 0, range.length > 0, range.location <= Int.max - range.length else { return nil }
        return NSRange(location: range.location, length: range.length)
    }
}

private final class HighlightPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class HighlightView: NSView {
    var fill: QuickReadHighlightColor.RGBA = QuickReadHighlightColor.blue.fill(dark: false)
    override func draw(_ dirtyRect: NSRect) {
        let radius = min(4, bounds.height * 0.25)
        let path = NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius)
        fill.color.setFill()
        path.fill()
    }
}

final class QuickReadHighlightCoordinator {
    private enum Resolution { case visible([CGRect]), unavailable, sourceChanged }
    private let work = DispatchQueue(label: "com.readest.voice.quickread.highlight", qos: .userInitiated)
    private var requestId: String?
    private var source: QuickReadHighlightSource?
    private var update: QuickReadHighlightUpdate?
    private var lastGeneration: UInt64 = 0
    private var lastRevision: UInt64 = 0
    private(set) var highlightRevision: UInt64 = 0
    private var active = false
    private var panels: [HighlightPanel] = []
    private var notifications: [(NotificationCenter, NSObjectProtocol)] = []
    private var events: [Any] = []
    private var observer: AXObserver?
    private var timer: Timer?
    private var querying = false
    private(set) var settleUntil: TimeInterval = 0
    private var visibleFrame: CGRect?
    private var sourceChanged = false
    private var color: QuickReadHighlightColor = .blue
    private var sourceBundleId: String = ""
    private var boundsDropTracker = AXVisibleBoundsDropTracker()
    var onVisibleBoundsMissing: ((pid_t, String) -> Void)?

    func setRequest(_ id: String, active: Bool) {
        if requestId == id, self.active == active { return }
        if requestId != id {
            requestId = id
            lastGeneration = 0
            lastRevision = 0
            source = nil
            sourceChanged = false
            sourceBundleId = ""
        }
        self.active = active
        update = nil
        boundsDropTracker.resetCounter()
        invalidate()
        stopMonitoring()
    }

    func install(_ source: QuickReadHighlightSource?, for id: String, bundleId: String? = nil) {
        guard id == requestId else { return }
        stopMonitoring()
        invalidate()
        self.source = source
        self.sourceBundleId = bundleId ?? ""
        boundsDropTracker.resetCounter()
        sourceChanged = false
    }

    func noteVisibleBoundsOutcome(uniformMissing: Bool, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard active, !sourceChanged, let source else {
            boundsDropTracker.resetCounter()
            return
        }
        if boundsDropTracker.recordTick(
            pid: source.map.pid,
            allowFollowHighlight: source.map.allowFollowHighlight,
            visibleBoundsMissing: uniformMissing,
            now: now
        ) {
            let resolvedBundleId = !sourceBundleId.isEmpty
                ? sourceBundleId
                : (NSRunningApplication(processIdentifier: source.map.pid)?.bundleIdentifier ?? "")
            guard !resolvedBundleId.isEmpty else { return }
            onVisibleBoundsMissing?(source.map.pid, resolvedBundleId)
        }
    }

    func setColor(_ color: QuickReadHighlightColor) {
        guard self.color != color else { return }
        self.color = color
        invalidate()
        refresh()
    }

    func receive(_ incoming: QuickReadHighlightUpdate) {
        guard incoming.requestId == requestId,
              incoming.playbackGeneration >= lastGeneration,
              incoming.highlightRevision > lastRevision else { return }
        lastGeneration = incoming.playbackGeneration
        lastRevision = incoming.highlightRevision
        invalidate()
        guard active, let source, source.map.allowFollowHighlight, source.map == incoming.sourceMap,
              !sourceChanged, !incoming.sourceSpans.isEmpty, incoming.sourceSpans.count <= QuickReadHighlightGeometry.maxRects else {
            update = nil
            stopMonitoring()
            return
        }
        update = incoming
        startMonitoring(source, spans: incoming.sourceSpans)
        refresh()
    }

    // All UI and revision changes live on the main queue. Results from a query
    // started before any invalidation can never be painted by its completion.
    func invalidate(settle: Bool = false) {
        highlightRevision += 1
        if settle { settleUntil = ProcessInfo.processInfo.systemUptime + 0.120 }
        for panel in panels where panel.isVisible { panel.orderOut(nil) }
        visibleFrame = nil
    }

    private func startMonitoring(_ source: QuickReadHighlightSource, spans: [QuickReadSourceSpan]) {
        stopMonitoring()
        let workspace = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification,
                     NSWorkspace.didHideApplicationNotification, NSWorkspace.didTerminateApplicationNotification] {
            let token = workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.invalidate(settle: true) }
            notifications.append((workspace, token))
        }
        let center = NotificationCenter.default
        let token = center.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.invalidate(settle: true)
        }
        notifications.append((center, token))
        let mask: NSEvent.EventTypeMask = [.scrollWheel, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .keyDown]
        if let event = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] _ in self?.invalidate(settle: true) }) {
            events.append(event)
        }
        if let event = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak self] event in
            self?.invalidate(settle: true)
            return event
        }) { events.append(event) }
        let poll = Timer(timeInterval: 0.040, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.main.add(poll, forMode: .common)
        timer = poll
        let ticket = highlightRevision
        work.async { [weak self] in
            guard let self else { return }
            let observer = self.observe(source, spans: spans)
            DispatchQueue.main.async { [weak self] in
                guard let self, self.update?.sourceMap == source.map, self.highlightRevision >= ticket,
                      self.update?.sourceSpans == spans, self.timer != nil, let observer else { return }
                self.stopObserving()
                self.observer = observer
                CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
            }
        }
    }

    private func observe(_ source: QuickReadHighlightSource, spans: [QuickReadSourceSpan]) -> AXObserver? {
        var observer: AXObserver?
        guard AXObserverCreate(source.map.pid, { observer, _, notification, context in
            guard let context else { return }
            let coordinator = Unmanaged<QuickReadHighlightCoordinator>.fromOpaque(context).takeUnretainedValue()
            guard let current = coordinator.observer, CFEqual(current, observer) else { return }
            let name = notification as String
            if name == kAXValueChangedNotification || name == kAXUIElementDestroyedNotification {
                coordinator.sourceChanged = true
            }
            coordinator.invalidate(settle: true)
        }, &observer) == .success, let observer else { return nil }
        let context = Unmanaged.passUnretained(self).toOpaque()
        let subscribe: (AXUIElement, [String]) -> Void = { element, notifications in
            AXUIElementSetMessagingTimeout(element, 0.012)
            for name in notifications { AXObserverAddNotification(observer, element, name as CFString, context) }
        }
        subscribe(source.window, [kAXMovedNotification, kAXResizedNotification, kAXWindowMiniaturizedNotification, kAXUIElementDestroyedNotification])
        subscribe(source.document, [kAXLayoutChangedNotification, kAXValueChangedNotification, kAXUIElementDestroyedNotification])
        for id in Set(spans.map(\.blockId)).prefix(6) {
            if let target = source.targets[id], !CFEqual(target.element, source.document) {
                subscribe(target.element, [kAXValueChangedNotification, kAXUIElementDestroyedNotification])
            }
        }
        return observer
    }

    private func stopObserving() {
        if let observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        observer = nil
    }

    private func stopMonitoring() {
        timer?.invalidate()
        timer = nil
        stopObserving()
        for (center, token) in notifications { center.removeObserver(token) }
        notifications.removeAll()
        events.forEach(NSEvent.removeMonitor)
        events.removeAll()
    }

    func stop() {
        requestId = nil
        active = false
        source = nil
        sourceBundleId = ""
        update = nil
        boundsDropTracker.resetCounter()
        invalidate()
        stopMonitoring()
        for panel in panels { panel.close() }
        panels.removeAll()
    }

    private var displayed: [CGRect] = []

    private func windowFrame(_ source: QuickReadHighlightSource, rects: [CGRect]) -> CGRect? {
        guard AXIsProcessTrusted(), let windows = QuickReadHighlightWindow.onScreen() else { return nil }
        let overlays = Set(panels.filter { $0.windowNumber > 0 }.map { CGWindowID($0.windowNumber) })
        return QuickReadHighlightWindow.visibleFrame(windows: windows, source: source.map.windowIdentity,
            pid: source.map.pid, frontmost: NSWorkspace.shared.frontmostApplication?.processIdentifier,
            ownPid: ProcessInfo.processInfo.processIdentifier, excluding: overlays, rects: rects)
    }

    private func refresh() {
        guard active, !sourceChanged, let source, let update else { return }
        let visible = panels.contains(where: \.isVisible)
        guard let frame = windowFrame(source, rects: visible ? displayed : []) else {
            if visible || querying { invalidate(settle: true) }
            return
        }
        if let previous = visibleFrame, previous != frame { invalidate(settle: true) }
        guard !querying, ProcessInfo.processInfo.systemUptime >= settleUntil else { return }
        let ticket = highlightRevision
        querying = true
        work.async { [weak self] in
            let result = Self.resolve(source, spans: update.sourceSpans, frame: frame)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.querying = false
                guard self.highlightRevision == ticket, self.active else { return }
                switch result {
                case .sourceChanged:
                    self.sourceChanged = true
                    self.invalidate()
                    self.stopMonitoring()
                case .unavailable:
                    if self.panels.contains(where: \.isVisible) { self.invalidate(settle: true) }
                case .visible(let rects):
                    self.noteVisibleBoundsOutcome(uniformMissing: false)
                    guard !rects.isEmpty, self.windowFrame(source, rects: rects) == frame else {
                        self.invalidate(settle: true)
                        return
                    }
                    self.draw(rects, relativeTo: source.map.windowIdentity)
                    self.visibleFrame = frame
                }
            }
        }
    }

    private static func resolve(_ source: QuickReadHighlightSource, spans: [QuickReadSourceSpan], frame: CGRect) -> Resolution {
        let query = HighlightAXQuery()
        let app = AXUIElementCreateApplication(source.map.pid)
        guard let focused = HighlightAX.element(query.value(app, kAXFocusedWindowAttribute)), CFEqual(focused, source.window),
              let window = HighlightAX.frame(source.window, query.value), HighlightAX.sameFrame(window, frame),
              (query.value(source.window, kAXMinimizedAttribute) as? Bool) != true else { return .unavailable }
        var rects: [CGRect] = []
        var verified: [String: (text: NSString, viewport: CGRect)] = [:]
        for span in spans {
            guard let target = source.targets[span.blockId], let start = span.startUtf16, let end = span.endUtf16,
                  start >= target.range.location, end <= NSMaxRange(target.range), end > start, query.withinBudget else { return .unavailable }
            let entry: (text: NSString, viewport: CGRect)
            if let known = verified[span.blockId] { entry = known }
            else {
                var pid: pid_t = 0
                guard AXUIElementGetPid(target.element, &pid) == .success, pid == source.map.pid,
                      let actual = query.value(target.element, kAXValueAttribute) as? String else { return .unavailable }
                guard actual.utf16.elementsEqual(target.value.utf16) else { return .sourceChanged }
                guard let viewport = viewportFor(target, source: source, window: window, query: query) else { return .unavailable }
                entry = (actual as NSString, viewport)
                verified[span.blockId] = entry
            }
            let range = NSRange(location: start, length: end - start)
            guard NSMaxRange(range) <= entry.text.length else { return .sourceChanged }
            let bounds = { (localRange: NSRange) -> CGRect? in
                query.bounds(target.element, NSRange(location: localRange.location + target.indexOffset, length: localRange.length))
            }
            guard QuickReadHighlightGeometry.hasVariance(text: entry.text, range: range, bounds: bounds) else {
                // Offscreen Word pages (1px placeholder) and scrolled-off Chromium nodes may report
                // dummy uniform bounds temporarily; treat as unavailable without killing monitoring.
                let offscreenFrame = (HighlightAX.frame(target.element, query.value)?.height ?? 99) <= 2
                if target.indexOffset > 0 || offscreenFrame { return .unavailable }
                // Whole-block bounds cannot be used as a clause highlight.
                return query.withinBudget ? .sourceChanged : .unavailable
            }
            guard let pieces = QuickReadHighlightGeometry.split(text: entry.text, range: range,
                      line: { localIdx in
                          query.line(target.element, localIdx + target.indexOffset).flatMap {
                              QuickReadHighlightGeometry.translateLineRange($0, offset: target.indexOffset, textLength: entry.text.length)
                          }
                      }, bounds: bounds) else { return .unavailable }
            rects += pieces.map { $0.intersection(entry.viewport) }.filter(QuickReadHighlightGeometry.usable)
            guard rects.count <= QuickReadHighlightGeometry.maxRects else { return .unavailable }
        }
        guard query.withinBudget else { return .unavailable }
        return .visible(QuickReadHighlightGeometry.merge(rects))
    }

    private static func viewportFor(_ target: QuickReadHighlightTarget, source: QuickReadHighlightSource,
                                    window: CGRect, query: HighlightAXQuery) -> CGRect? {
        var viewport = window
        if !target.clipElements.isEmpty,
           let attached = HighlightAX.element(query.value(target.element, kAXWindowAttribute)), CFEqual(attached, source.window),
           let documentWindow = HighlightAX.element(query.value(source.document, kAXWindowAttribute)), CFEqual(documentWindow, source.window) {
            for clip in target.clipElements {
                guard let frame = HighlightAX.frame(clip, query.value) else { return nil }
                viewport = viewport.intersection(frame)
            }
            return QuickReadHighlightGeometry.usable(viewport) ? viewport : nil
        }
        var cursor = target.element
        var matchedDocument = CFEqual(cursor, source.document)
        // Deep Chromium DOMs often expose an AXWindow on the leaf. For a native
        // full-size text area the visible range can be inside a parent scroll area.
        if let targetFrame = HighlightAX.frame(target.element, query.value) { viewport = viewport.intersection(targetFrame) }
        let stepAttrs = [kAXParentAttribute, kAXRoleAttribute] as CFArray
        for _ in 0..<56 {
            guard QuickReadHighlightGeometry.usable(viewport) else { return nil }
            if CFEqual(cursor, source.window) { return matchedDocument ? viewport : nil }
            let step = query.multiple(cursor, stepAttrs)
            if !CFEqual(cursor, target.element) {
                let role = (step != nil && step!.count > 1 ? step![1] as? String : nil)
                    ?? (step == nil ? (query.value(cursor, kAXRoleAttribute) as? String) : nil)
                if role == kAXScrollAreaRole || role == "AXWebArea" {
                    guard let clip = HighlightAX.frame(cursor, query.value) else { return nil }
                    viewport = viewport.intersection(clip)
                    guard QuickReadHighlightGeometry.usable(viewport) else { return nil }
                }
            }
            let parent = (step?.first.flatMap { HighlightAX.element($0 as CFTypeRef) })
                ?? HighlightAX.element(query.value(cursor, kAXParentAttribute))
            guard let parent, !CFEqual(cursor, parent) else { return nil }
            if CFEqual(parent, source.document) { matchedDocument = true }
            cursor = parent
        }
        return nil
    }

    private func draw(_ rects: [CGRect], relativeTo window: CGWindowID) {
        guard let main = NSScreen.screens.first else { return }
        let screens = NSScreen.screens.map(\.visibleFrame)
        let frames = rects.flatMap { rect -> [CGRect] in
            let padded = rect.insetBy(dx: -3, dy: 0)
            let appKit = CGRect(x: padded.minX, y: main.frame.maxY - padded.maxY, width: padded.width, height: padded.height)
            return screens.map { appKit.intersection($0) }.filter(QuickReadHighlightGeometry.usable)
        }
        guard frames.count <= QuickReadHighlightGeometry.maxRects else { invalidate(); return }
        let dark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let fill = color.fill(dark: dark)
        for (index, frame) in frames.enumerated() {
            let panel: HighlightPanel
            if index < panels.count { panel = panels[index] }
            else {
                panel = HighlightPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
                panel.isOpaque = false
                panel.backgroundColor = .clear
                panel.hasShadow = false
                panel.ignoresMouseEvents = true
                panel.hidesOnDeactivate = false
                panel.isExcludedFromWindowsMenu = true
                panel.level = .normal
                panel.collectionBehavior = [.transient, .ignoresCycle, .moveToActiveSpace, .fullScreenAuxiliary]
                panel.contentView = HighlightView()
                panels.append(panel)
            }
            let view = panel.contentView as! HighlightView
            if view.fill != fill { view.fill = fill; view.needsDisplay = true }
            if panel.frame != frame { panel.setFrame(frame, display: true) }
            if !panel.isVisible { panel.order(.above, relativeTo: Int(window)) }
        }
        for panel in panels.dropFirst(frames.count) where panel.isVisible { panel.orderOut(nil) }
        displayed = rects
    }
}
