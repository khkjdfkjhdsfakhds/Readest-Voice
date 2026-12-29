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
    static let maxInputSpans = 48
    static let maxQueries = 120
    static let queryMilliseconds = 140.0
    static let messagingTimeout: Float = 0.015

    static func isValidLineNumber(_ line: Int64) -> Bool {
        line >= 0 && line < Int64(Int.max / 2)
    }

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

    static func isSingleGraphemeElement(_ text: NSString) -> Bool {
        guard text.length > 0 else { return false }
        return text.rangeOfComposedCharacterSequence(at: 0).length == text.length
    }

    static func isPlausibleSingleGlyphBox(_ box: CGRect, containerFrame: CGRect?, lineHeight: CGFloat? = nil) -> Bool {
        guard usable(box) else { return false }
        let refHeight = max(lineHeight ?? 0, box.height)
        guard box.width <= max(48, refHeight * 3), box.height <= 64 else { return false }
        if let container = containerFrame, usable(container) {
            let containerIsLarger = container.width > max(48, refHeight * 2.2) || container.height > 64 ||
                (container.width > box.width + 1 && container.height > box.height + 1)
            if containerIsLarger {
                return box.width < container.width - 1 || box.height < container.height - 1
            }
        }
        return true
    }

    static func sameBox(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
        abs(lhs.minX - rhs.minX) <= 0.5 && abs(lhs.minY - rhs.minY) <= 0.5 &&
            abs(lhs.width - rhs.width) <= 0.5 && abs(lhs.height - rhs.height) <= 0.5
    }

    static func split(text: NSString, range: NSRange, line: (Int) -> NSRange?,
                      bounds: (NSRange) -> CGRect?) -> [CGRect]? {
        let end = NSMaxRange(range)
        var start = range.location
        var rects: [CGRect] = []
        while start < end {
            guard rects.count < maxInputSpans else { return nil }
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
                guard let baseline = bounds(first), usable(baseline) else { return nil }
                let whole = NSRange(location: start, length: end - start)
                if let wholeBox = bounds(whole), usable(wholeBox), sameLine(baseline, wholeBox),
                   wholeBox.height <= baseline.height * 1.45 {
                    lineEnd = end
                } else {
                    guard let found = searchLineEnd(text: text, first: first, end: end, box: baseline, bounds: bounds) else { return nil }
                    lineEnd = found
                }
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

    static func checkedGlobalOffset(_ localOffset: Int, indexOffset: Int) -> Int? {
        guard localOffset >= 0, indexOffset >= 0, indexOffset < Int.max / 2 else { return nil }
        let (sum, overflow) = localOffset.addingReportingOverflow(indexOffset)
        return overflow ? nil : sum
    }

    static func translateLineRange(_ globalLine: NSRange, offset: Int, textLength: Int) -> NSRange? {
        guard offset >= 0, offset < Int.max / 2, textLength > 0, globalLine.location != NSNotFound, globalLine.length > 0,
              globalLine.location <= Int.max - globalLine.length,
              let endBound = checkedGlobalOffset(textLength, indexOffset: offset) else { return nil }
        let lineStart = globalLine.location
        let lineEnd = globalLine.location + globalLine.length
        let start = max(lineStart, offset)
        let end = min(lineEnd, endBound)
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
    let webArea: AXUIElement?
    let targets: [String: QuickReadHighlightTarget]

    init(
        map: QuickReadSourceMap,
        window: AXUIElement,
        document: AXUIElement,
        webArea: AXUIElement? = nil,
        targets: [String: QuickReadHighlightTarget]
    ) {
        self.map = map
        self.window = window
        self.document = document
        self.webArea = webArea
        self.targets = targets
    }

    func withoutHighlighting() -> Self {
        Self(map: QuickReadSourceMap(pid: map.pid, windowIdentity: map.windowIdentity, elementIdentity: map.elementIdentity,
            contentRevision: map.contentRevision, originalRange: map.originalRange, allowFollowHighlight: false),
            window: window, document: document, webArea: nil, targets: [:])
    }

    // AXWindowNumber is not consistently exposed. Require a unique window with
    // the same PID and AX frame before trusting its public CGWindowID.
    static func capture(window: AXUIElement?, document: AXUIElement?, webArea: AXUIElement? = nil, pid: pid_t,
                        targets: [String: QuickReadHighlightTarget], originalRange: QuickReadSourceSpan) -> Self? {
        guard let window, let document,
              let frame = HighlightAX.frame(window), let windows = QuickReadHighlightWindow.onScreen() else { return nil }
        let candidates = windows.filter { $0.pid == pid && $0.layer == 0 && HighlightAX.sameFrame($0.frame, frame) }
        guard candidates.count == 1, let candidate = candidates.first else { return nil }
        let resolvedWebArea: AXUIElement? = webArea
            ?? (((HighlightAX.value(document, kAXRoleAttribute) as? String) == "AXWebArea") ? document : nil)
            ?? targets.values.lazy.flatMap { $0.clipElements.reversed() }.first(where: {
                (HighlightAX.value($0, kAXRoleAttribute) as? String) == "AXWebArea"
            })
        return Self(map: QuickReadSourceMap(pid: pid, windowIdentity: candidate.id, elementIdentity: UUID().uuidString,
                                          contentRevision: UUID().uuidString, originalRange: originalRange,
                                          allowFollowHighlight: !targets.isEmpty),
                    window: window, document: document, webArea: resolvedWebArea, targets: targets)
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
        AXUIElementSetMessagingTimeout(element, QuickReadHighlightGeometry.messagingTimeout)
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

@_silgen_name("AXTextMarkerRangeGetTypeID")
private func highlightAXTextMarkerRangeGetTypeID() -> CFTypeID

@_silgen_name("AXTextMarkerRangeCopyStartMarker")
private func highlightAXTextMarkerRangeCopyStartMarker(_ range: CFTypeRef) -> Unmanaged<AnyObject>?

@_silgen_name("AXTextMarkerRangeCopyEndMarker")
private func highlightAXTextMarkerRangeCopyEndMarker(_ range: CFTypeRef) -> Unmanaged<AnyObject>?

protocol HighlightAXQuerying: AnyObject {
    var withinBudget: Bool { get }
    var budgetExhausted: Bool { get }
    func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef?
    func multiple(_ element: AXUIElement, _ attributes: CFArray) -> [Any]?
    func parameter(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef?
    func targetAttributes(_ element: AXUIElement) -> (value: String?, window: AXUIElement?, rawBounds: CGRect?)
    func rawBounds(_ element: AXUIElement) -> CGRect?
    func frame(_ element: AXUIElement) -> CGRect?
    func bounds(_ element: AXUIElement, _ range: NSRange) -> CGRect?
    func line(_ element: AXUIElement, _ index: Int) -> NSRange?
    func elementPid(_ element: AXUIElement) -> pid_t?
    func isSameElement(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool
    func markerEdge(_ element: AXUIElement, markers: AnyObject, isStart: Bool) -> AnyObject?
}

extension HighlightAXQuerying {
    var budgetExhausted: Bool { !withinBudget }

    func targetAttributes(_ element: AXUIElement) -> (value: String?, window: AXUIElement?, rawBounds: CGRect?) {
        (
            value(element, kAXValueAttribute) as? String,
            HighlightAX.element(value(element, kAXWindowAttribute)),
            rawBounds(element)
        )
    }
}

class HighlightAXQuery: HighlightAXQuerying {
    private var count = 0
    private var budgetExhaustedFlag = false
    private let started = ProcessInfo.processInfo.systemUptime

    var withinBudget: Bool {
        count < QuickReadHighlightGeometry.maxQueries &&
            (ProcessInfo.processInfo.systemUptime - started) * 1000 < QuickReadHighlightGeometry.queryMilliseconds
    }

    var budgetExhausted: Bool { budgetExhaustedFlag }

    func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        guard withinBudget else { budgetExhaustedFlag = true; return nil }
        count += 1
        AXUIElementSetMessagingTimeout(element, QuickReadHighlightGeometry.messagingTimeout)
        return HighlightAX.value(element, attribute)
    }

    func multiple(_ element: AXUIElement, _ attributes: CFArray) -> [Any]? {
        guard withinBudget else { budgetExhaustedFlag = true; return nil }
        count += 1
        AXUIElementSetMessagingTimeout(element, QuickReadHighlightGeometry.messagingTimeout)
        var values: CFArray?
        return AXUIElementCopyMultipleAttributeValues(element, attributes, [], &values) == .success ? (values as? [Any]) : nil
    }

    func parameter(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef? {
        guard withinBudget else { budgetExhaustedFlag = true; return nil }
        count += 1
        AXUIElementSetMessagingTimeout(element, QuickReadHighlightGeometry.messagingTimeout)
        var value: CFTypeRef?
        return AXUIElementCopyParameterizedAttributeValue(element, attribute as CFString, parameter, &value) == .success ? value : nil
    }

    func targetAttributes(_ element: AXUIElement) -> (value: String?, window: AXUIElement?, rawBounds: CGRect?) {
        guard withinBudget else { budgetExhaustedFlag = true; return (nil, nil, nil) }
        if let arr = multiple(
            element,
            [kAXValueAttribute, kAXWindowAttribute, kAXPositionAttribute, kAXSizeAttribute] as CFArray
        ), arr.count >= 4 {
            let val = arr[0] as? String
            let win = HighlightAX.element(arr[1] as CFTypeRef)
            var position = CGPoint.zero
            var size = CGSize.zero
            let raw: CGRect? = (HighlightAX.unpack(arr[2] as CFTypeRef, .cgPoint, into: &position)
                && HighlightAX.unpack(arr[3] as CFTypeRef, .cgSize, into: &size))
                ? CGRect(origin: position, size: size)
                : nil
            return (val, win, raw)
        }
        return (
            value(element, kAXValueAttribute) as? String,
            HighlightAX.element(value(element, kAXWindowAttribute)),
            rawBounds(element)
        )
    }

    func rawBounds(_ element: AXUIElement) -> CGRect? {
        var position = CGPoint.zero
        var size = CGSize.zero
        if let pair = multiple(element, [kAXPositionAttribute, kAXSizeAttribute] as CFArray),
           pair.count >= 2,
           HighlightAX.unpack(pair[0] as CFTypeRef, .cgPoint, into: &position),
           HighlightAX.unpack(pair[1] as CFTypeRef, .cgSize, into: &size) {
            return CGRect(origin: position, size: size)
        }
        guard HighlightAX.unpack(value(element, kAXPositionAttribute), .cgPoint, into: &position),
              HighlightAX.unpack(value(element, kAXSizeAttribute), .cgSize, into: &size) else { return nil }
        return CGRect(origin: position, size: size)
    }

    func frame(_ element: AXUIElement) -> CGRect? {
        guard let rect = rawBounds(element), QuickReadHighlightGeometry.usable(rect) else { return nil }
        return rect
    }

    func bounds(_ element: AXUIElement, _ range: NSRange) -> CGRect? {
        var cfRange = CFRange(location: range.location, length: range.length)
        guard let argument = AXValueCreate(.cfRange, &cfRange) else { return nil }
        var rect = CGRect.zero
        return HighlightAX.unpack(parameter(element, kAXBoundsForRangeParameterizedAttribute, argument), .cgRect, into: &rect) ? rect : nil
    }

    func line(_ element: AXUIElement, _ index: Int) -> NSRange? {
        guard let number = parameter(element, kAXLineForIndexParameterizedAttribute, NSNumber(value: index)) as? NSNumber,
              QuickReadHighlightGeometry.isValidLineNumber(number.int64Value) else { return nil }
        var range = CFRange()
        guard HighlightAX.unpack(parameter(element, kAXRangeForLineParameterizedAttribute, number), .cfRange, into: &range),
              range.location >= 0, range.length > 0, range.location <= Int.max - range.length else { return nil }
        return NSRange(location: range.location, length: range.length)
    }

    func elementPid(_ element: AXUIElement) -> pid_t? {
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success ? pid : nil
    }

    func isSameElement(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool {
        CFEqual(lhs, rhs)
    }

    func markerEdge(_ element: AXUIElement, markers: AnyObject, isStart: Bool) -> AnyObject? {
        let attr = isStart ? "AXStartTextMarkerForTextMarkerRange" : "AXEndTextMarkerForTextMarkerRange"
        if let edge = parameter(element, attr, markers) { return edge }
        guard CFGetTypeID(markers) == highlightAXTextMarkerRangeGetTypeID() else { return nil }
        return (isStart ? highlightAXTextMarkerRangeCopyStartMarker(markers) : highlightAXTextMarkerRangeCopyEndMarker(markers))?.takeRetainedValue()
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
    enum Resolution: Equatable {
        case visible([CGRect])
        case unavailable(visibleUniformBounds: Bool)
        case blockChanged(String)
    }

    struct ObserverInstallation {
        let activate: () -> Void
        let deactivate: () -> Void
    }

    typealias ObserverFactory = (
        _ source: QuickReadHighlightSource,
        _ plan: QuickReadObserverPlan,
        _ generation: UInt64,
        _ deliver: @escaping (_ notification: String, _ element: AXUIElement) -> Void
    ) -> ObserverInstallation?

    private final class ObserverBinding {
        weak var coordinator: QuickReadHighlightCoordinator?
        let generation: UInt64
        let sourceMap: QuickReadSourceMap
        let window: AXUIElement
        let observedTargets: [QuickReadObservedTarget]

        init(coordinator: QuickReadHighlightCoordinator, generation: UInt64, sourceMap: QuickReadSourceMap,
             window: AXUIElement, observedTargets: [QuickReadObservedTarget]) {
            self.coordinator = coordinator
            self.generation = generation
            self.sourceMap = sourceMap
            self.window = window
            self.observedTargets = observedTargets
        }
    }

    private let work = DispatchQueue(label: "com.readest.voice.quickread.highlight", qos: .userInitiated)
    private let windowFrameProvider: ((QuickReadHighlightSource, [CGRect]) -> CGRect?)?
    private let frontmostPidProvider: () -> pid_t?
    private let uptimeProvider: () -> TimeInterval
    private let observerFactory: ObserverFactory?
    private let resolver: (QuickReadHighlightSource, [QuickReadSourceSpan], CGRect, Set<String>) -> Resolution

    private var requestId: String?
    private var source: QuickReadHighlightSource?
    private var sourceBundleId: String = ""
    private var update: QuickReadHighlightUpdate?
    private var lastGeneration: UInt64 = 0
    private var lastRevision: UInt64 = 0
    private(set) var highlightRevision: UInt64 = 0
    private var active = false
    private var panels: [HighlightPanel] = []
    private var notifications: [(NotificationCenter, NSObjectProtocol)] = []
    private var events: [Any] = []
    private var installedObserver: ObserverInstallation?
    private var activeObserverBinding: ObserverBinding?
    private(set) var observerGeneration: UInt64 = 0
    private(set) var hasPendingObserverInstall = false
    private var monitoredSourceMap: QuickReadSourceMap?
    private var monitoredObservedElements: [AXUIElement] = []
    private var currentObserverPlan: QuickReadObserverPlan?
    private var timer: Timer?
    private var querying = false
    private(set) var pendingRefresh = false
    private(set) var settleUntil: TimeInterval = 0
    private var visibleFrame: CGRect?
    private(set) var sourceTerminated = false
    private(set) var invalidatedBlockIds: Set<String> = []
    private var boundsDropTracker = AXVisibleBoundsDropTracker()
    var onVisibleBoundsMissing: ((pid_t, String) -> Void)?
    private var color: QuickReadHighlightColor = .blue
    private(set) var displayed: [CGRect] = []
    var isMonitoringActive: Bool { timer != nil }

    init(
        windowFrameProvider: ((QuickReadHighlightSource, [CGRect]) -> CGRect?)? = nil,
        frontmostPidProvider: @escaping () -> pid_t? = { NSWorkspace.shared.frontmostApplication?.processIdentifier },
        uptimeProvider: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        observerFactory: ObserverFactory? = nil,
        resolver: @escaping (QuickReadHighlightSource, [QuickReadSourceSpan], CGRect, Set<String>) -> Resolution = QuickReadHighlightCoordinator.resolve
    ) {
        self.windowFrameProvider = windowFrameProvider
        self.frontmostPidProvider = frontmostPidProvider
        self.uptimeProvider = uptimeProvider
        self.observerFactory = observerFactory
        self.resolver = resolver
    }

    deinit {
        let timer = timer
        let installedObserver = installedObserver
        let activeObserverBinding = activeObserverBinding
        let notifications = notifications
        let events = events
        let panels = panels
        let cleanup = {
            timer?.invalidate()
            installedObserver?.deactivate()
            withExtendedLifetime(activeObserverBinding) {}
            for (center, token) in notifications { center.removeObserver(token) }
            events.forEach(NSEvent.removeMonitor)
            for panel in panels { panel.close() }
        }
        if Thread.isMainThread { cleanup() } else { DispatchQueue.main.async(execute: cleanup) }
    }

    func setRequest(_ id: String, active: Bool) {
        if requestId == id, self.active == active { return }
        if requestId != id {
            requestId = id
            lastGeneration = 0
            lastRevision = 0
            source = nil
            sourceTerminated = false
            sourceBundleId = ""
            invalidatedBlockIds.removeAll()
        }
        self.active = active
        update = nil
        pendingRefresh = false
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
        sourceTerminated = false
        invalidatedBlockIds.removeAll()
        pendingRefresh = false
        boundsDropTracker.resetCounter()
    }

    func noteVisibleBoundsOutcome(uniformMissing: Bool, now: TimeInterval? = nil) {
        guard active, !sourceTerminated, let source else {
            boundsDropTracker.resetCounter()
            return
        }
        let timestamp = now ?? uptimeProvider()
        if boundsDropTracker.recordTick(
            pid: source.map.pid,
            allowFollowHighlight: source.map.allowFollowHighlight,
            visibleBoundsMissing: uniformMissing,
            now: timestamp
        ) {
            let resolvedBundleId = !sourceBundleId.isEmpty
                ? sourceBundleId
                : (NSRunningApplication(processIdentifier: source.map.pid)?.bundleIdentifier ?? "")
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
        pendingRefresh = false
        boundsDropTracker.resetCounter()
        invalidate()
        guard active, let source, source.map.allowFollowHighlight, source.map == incoming.sourceMap,
              !sourceTerminated, !incoming.sourceSpans.isEmpty,
              incoming.sourceSpans.count <= QuickReadHighlightGeometry.maxInputSpans else {
            update = nil
            stopMonitoring()
            return
        }
        update = incoming
        startOrReuseMonitoring(source, spans: incoming.sourceSpans)
        refresh()
    }

    // All UI and revision changes live on the main queue. Results from a query
    // started before any invalidation can never be painted by its completion.
    func invalidate(settle: Bool = false) {
        highlightRevision += 1
        if settle { settleUntil = uptimeProvider() + 0.120 }
        for panel in panels where panel.isVisible { panel.orderOut(nil) }
        visibleFrame = nil
        displayed = []
    }

    func handleObservedEvent() {
        guard QuickReadHighlightPolicy.shouldSettleOnEvent(
            active: active,
            sourcePid: source?.map.pid,
            frontmostPid: frontmostPidProvider()
        ) else { return }
        invalidate(settle: true)
    }

    func handleAXNotification(_ notification: String, element: AXUIElement, generation: UInt64, sourceMap: QuickReadSourceMap) {
        guard !sourceTerminated, let source, source.map == sourceMap else { return }
        let expectedGeneration: UInt64
        let observedTargets: [QuickReadObservedTarget]
        if let installed = activeObserverBinding {
            guard installed.sourceMap == sourceMap else { return }
            expectedGeneration = installed.generation
            observedTargets = installed.observedTargets
        } else {
            guard let plan = currentObserverPlan else { return }
            expectedGeneration = observerGeneration
            observedTargets = plan.spanTargets
        }
        guard generation == expectedGeneration else { return }
        let action = QuickReadHighlightPolicy.classifyNotification(
            notification,
            element: element,
            window: source.window,
            observedTargets: observedTargets
        )
        switch action {
        case .ignore:
            return
        case .terminateSource:
            sourceTerminated = true
            update = nil
            pendingRefresh = false
            boundsDropTracker.resetCounter()
            invalidate(settle: false)
            stopMonitoring()
        case .invalidateWindowGeometry:
            invalidate(settle: true)
        case .invalidateBlocks(let ids):
            invalidatedBlockIds.formUnion(ids)
            invalidate(settle: false)
        case .scheduleCoalescedRefresh:
            pendingRefresh = true
            refresh()
        }
    }

    func triggerRefreshForTesting() {
        refresh()
    }

    private func startOrReuseMonitoring(_ source: QuickReadHighlightSource, spans: [QuickReadSourceSpan]) {
        let plan = QuickReadHighlightPolicy.observerPlan(
            window: source.window,
            document: source.document,
            spans: spans,
            targets: source.targets
        )
        let newObserved = plan.spanTargets.map(\.element)
        let decision = QuickReadHighlightPolicy.reuseDecision(
            currentMap: monitoredSourceMap,
            newMap: source.map,
            hasActiveMonitors: timer != nil,
            currentObserved: monitoredObservedElements,
            newObserved: newObserved,
            hasObserverOrPending: (activeObserverBinding != nil || hasPendingObserverInstall) && monitoredSourceMap == source.map
        )
        switch decision {
        case .reuseAll:
            if activeObserverBinding == nil {
                currentObserverPlan = plan
            }
            return
        case .reuseMonitorsSwapObserver:
            if activeObserverBinding == nil {
                currentObserverPlan = plan
            }
            monitoredObservedElements = newObserved
            scheduleObserverInstall(source, plan: plan)
        case .restartMonitorsAndObserver:
            stopMonitoring()
            currentObserverPlan = plan
            installMonitorsAndTimer()
            monitoredSourceMap = source.map
            monitoredObservedElements = newObserved
            scheduleObserverInstall(source, plan: plan)
        }
    }

    private func installMonitorsAndTimer() {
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
        if let event = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] _ in self?.handleObservedEvent() }) {
            events.append(event)
        }
        if let event = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak self] event in
            self?.handleObservedEvent()
            return event
        }) { events.append(event) }
        let poll = Timer(timeInterval: 0.040, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.main.add(poll, forMode: .common)
        timer = poll
    }

    private func scheduleObserverInstall(_ source: QuickReadHighlightSource, plan: QuickReadObserverPlan) {
        observerGeneration += 1
        let gen = observerGeneration
        hasPendingObserverInstall = true
        work.async { [weak self] in
            guard let self else { return }
            let created = self.observe(source, plan: plan, generation: gen)
            DispatchQueue.main.async { [weak self] in
                guard let self,
                      self.observerGeneration == gen,
                      self.active,
                      !self.sourceTerminated,
                      self.source?.map == source.map,
                      self.timer != nil else { return }
                self.hasPendingObserverInstall = false
                guard let (installation, binding) = created else {
                    if let installed = self.activeObserverBinding {
                        self.monitoredObservedElements = installed.observedTargets.map(\.element)
                    }
                    return
                }
                self.stopObserving()
                self.installedObserver = installation
                self.activeObserverBinding = binding
                self.currentObserverPlan = plan
                self.monitoredObservedElements = plan.spanTargets.map(\.element)
                installation.activate()
            }
        }
    }

    private func observe(_ source: QuickReadHighlightSource, plan: QuickReadObserverPlan, generation: UInt64) -> (ObserverInstallation, ObserverBinding)? {
        let binding = ObserverBinding(
            coordinator: self,
            generation: generation,
            sourceMap: source.map,
            window: source.window,
            observedTargets: plan.spanTargets
        )
        if let observerFactory {
            guard let installation = observerFactory(source, plan, generation, { [weak binding] notification, element in
                guard let binding,
                      let coordinator = binding.coordinator,
                      let currentBinding = coordinator.activeObserverBinding,
                      currentBinding === binding else { return }
                coordinator.handleAXNotification(
                    notification,
                    element: element,
                    generation: binding.generation,
                    sourceMap: binding.sourceMap
                )
            }) else { return nil }
            return (installation, binding)
        }
        var observer: AXObserver?
        guard AXObserverCreate(source.map.pid, { observer, element, notification, context in
            guard let context else { return }
            let binding = Unmanaged<ObserverBinding>.fromOpaque(context).takeUnretainedValue()
            guard let coordinator = binding.coordinator,
                  let currentBinding = coordinator.activeObserverBinding,
                  currentBinding === binding else { return }
            _ = observer
            coordinator.handleAXNotification(
                notification as String,
                element: element,
                generation: binding.generation,
                sourceMap: binding.sourceMap
            )
        }, &observer) == .success, let observer else { return nil }
        let context = Unmanaged.passUnretained(binding).toOpaque()
        var subscribedAny = false
        let subscribe: (AXUIElement, [String]) -> Void = { element, notifications in
            AXUIElementSetMessagingTimeout(element, QuickReadHighlightGeometry.messagingTimeout)
            for name in notifications {
                let err = AXObserverAddNotification(observer, element, name as CFString, context)
                if err == .success || err == .notificationAlreadyRegistered {
                    subscribedAny = true
                }
            }
        }
        subscribe(source.window, plan.windowNotifications)
        for target in plan.spanTargets {
            subscribe(target.element, target.notifications)
        }
        guard subscribedAny else { return nil }
        let installation = ObserverInstallation(
            activate: { CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) },
            deactivate: { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        )
        return (installation, binding)
    }

    private func stopObserving() {
        installedObserver?.deactivate()
        installedObserver = nil
        activeObserverBinding = nil
    }

    private func stopMonitoring() {
        timer?.invalidate()
        timer = nil
        hasPendingObserverInstall = false
        monitoredSourceMap = nil
        monitoredObservedElements = []
        currentObserverPlan = nil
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
        sourceTerminated = false
        invalidatedBlockIds.removeAll()
        pendingRefresh = false
        boundsDropTracker.resetCounter()
        invalidate()
        stopMonitoring()
        for panel in panels { panel.close() }
        panels.removeAll()
    }

    private func currentWindowFrame(_ source: QuickReadHighlightSource, rects: [CGRect]) -> CGRect? {
        if let windowFrameProvider { return windowFrameProvider(source, rects) }
        guard AXIsProcessTrusted(), let windows = QuickReadHighlightWindow.onScreen() else { return nil }
        let overlays = Set(panels.filter { $0.windowNumber > 0 }.map { CGWindowID($0.windowNumber) })
        return QuickReadHighlightWindow.visibleFrame(windows: windows, source: source.map.windowIdentity,
            pid: source.map.pid, frontmost: frontmostPidProvider(),
            ownPid: ProcessInfo.processInfo.processIdentifier, excluding: overlays, rects: rects)
    }

    private func refresh() {
        guard active, !sourceTerminated, let source, let update else { return }
        let visible = panels.contains(where: \.isVisible) || !displayed.isEmpty
        guard let frame = currentWindowFrame(source, rects: visible ? displayed : []) else {
            if visible || querying { invalidate(settle: false) }
            return
        }
        if let previous = visibleFrame, previous != frame { invalidate(settle: true) }
        guard !querying, uptimeProvider() >= settleUntil else { return }
        let ticket = highlightRevision
        let expectedRequestId = requestId
        let invalidated = invalidatedBlockIds
        pendingRefresh = false
        querying = true
        work.async { [weak self] in
            guard let self else { return }
            let result = self.resolver(source, update.sourceSpans, frame, invalidated)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.querying = false
                let sameContext = self.requestId == expectedRequestId && self.source?.map == source.map
                guard self.highlightRevision == ticket, self.active, !self.sourceTerminated, sameContext else { return }
                switch result {
                case .blockChanged(let blockId):
                    self.noteVisibleBoundsOutcome(uniformMissing: false)
                    self.invalidatedBlockIds.insert(blockId)
                    self.invalidate(settle: false)
                case .unavailable(let visibleUniformBounds):
                    if self.panels.contains(where: \.isVisible) || !self.displayed.isEmpty {
                        self.invalidate(settle: false)
                    }
                    self.noteVisibleBoundsOutcome(uniformMissing: visibleUniformBounds)
                case .visible(let rects):
                    self.noteVisibleBoundsOutcome(uniformMissing: false)
                    guard !rects.isEmpty, self.currentWindowFrame(source, rects: rects) == frame else {
                        self.pendingRefresh = false
                        self.invalidate(settle: true)
                        return
                    }
                    self.draw(rects, relativeTo: source.map.windowIdentity)
                    self.visibleFrame = frame
                }
                if self.pendingRefresh {
                    self.pendingRefresh = false
                    self.refresh()
                }
            }
        }
    }

    private struct ElementTextMarkerBase {
        let webArea: AXUIElement
        let startIndex: Int
        let endIndex: Int
    }

    private struct VerifiedTargetEntry {
        let text: NSString
        let viewport: CGRect
        let enclosingContainer: CGRect
    }

    private struct PendingSingleGlyph {
        let target: QuickReadHighlightTarget
        let text: NSString
        let range: NSRange
        let rawRect: CGRect
        let clippedRect: CGRect
        let enclosingContainer: CGRect
        let viewport: CGRect
        let blockId: String
    }

    private struct HashableNSRange: Hashable {
        let location: Int
        let length: Int
        init(_ r: NSRange) { (location, length) = (r.location, r.length) }
    }

    private struct HashableAXElement: Hashable {
        let element: AXUIElement
        func hash(into hasher: inout Hasher) {
            hasher.combine(CFHash(element))
        }
        static func == (lhs: Self, rhs: Self) -> Bool {
            CFEqual(lhs.element, rhs.element)
        }
    }

    private enum SpanRectSlot {
        case resolved([CGRect])
        case pendingSingleGlyph(PendingSingleGlyph)
    }

    static func resolve(_ source: QuickReadHighlightSource, spans: [QuickReadSourceSpan], frame: CGRect,
                        invalidatedBlockIds: Set<String> = []) -> Resolution {
        resolve(source, spans: spans, frame: frame, invalidatedBlockIds: invalidatedBlockIds,
                query: HighlightAXQuery(), appElement: nil)
    }

    static func resolve(_ source: QuickReadHighlightSource, spans: [QuickReadSourceSpan], frame: CGRect,
                        invalidatedBlockIds: Set<String>, query: HighlightAXQuerying, appElement: AXUIElement?) -> Resolution {
        let app = appElement ?? AXUIElementCreateApplication(source.map.pid)
        guard let focused = HighlightAX.element(query.value(app, kAXFocusedWindowAttribute)),
              query.isSameElement(focused, source.window),
              let window = query.frame(source.window), HighlightAX.sameFrame(window, frame),
              (query.value(source.window, kAXMinimizedAttribute) as? Bool) != true else {
            return .unavailable(visibleUniformBounds: false)
        }

        let validWebArea: AXUIElement? = source.webArea.flatMap { webArea in
            guard query.elementPid(webArea) == source.map.pid else { return nil }
            if let webWin = HighlightAX.element(query.value(webArea, kAXWindowAttribute)),
               !query.isSameElement(webWin, source.window) {
                return nil
            }
            return webArea
        }

        var slots: [SpanRectSlot] = []
        var resolvedRawRects: [CGRect] = []
        var pendingSingleGlyphs: [PendingSingleGlyph] = []
        var verified: [String: VerifiedTargetEntry] = [:]
        var markerBases: [String: ElementTextMarkerBase?] = [:]
        var markerSubrangeCache: [String: [HashableNSRange: (rect: CGRect, distinct: Bool)?]] = [:]
        var directBoundsCache: [String: [HashableNSRange: CGRect?]] = [:]
        var clipFrameCache: [HashableAXElement: CGRect?] = [:]
        var documentWindowQueried = false
        var cachedDocumentWindow: AXUIElement?

        func cachedFrame(for clip: AXUIElement) -> CGRect? {
            let key = HashableAXElement(element: clip)
            if let hit = clipFrameCache[key] { return hit }
            let computed = query.frame(clip)
            clipFrameCache[key] = .some(computed)
            return computed
        }

        func documentWindow() -> AXUIElement? {
            if !documentWindowQueried {
                documentWindowQueried = true
                cachedDocumentWindow = HighlightAX.element(query.value(source.document, kAXWindowAttribute))
            }
            return cachedDocumentWindow
        }

        func resolveMarkerBounds(blockId: String, target: QuickReadHighlightTarget, text: NSString, localRange: NSRange) -> (rect: CGRect, distinct: Bool)? {
            let key = HashableNSRange(localRange)
            if let cached = markerSubrangeCache[blockId]?[key] {
                return cached
            }
            let base: ElementTextMarkerBase?
            if let cachedBase = markerBases[blockId] {
                base = cachedBase
            } else {
                let computed = validWebArea.flatMap {
                    markerBase(for: target, expectedText: text, webArea: $0, query: query)
                }
                markerBases[blockId] = .some(computed)
                base = computed
            }
            guard let base else { return nil }
            let result = verifiedMarkerBounds(for: localRange, base: base, expectedText: text, query: query)
            var cache = markerSubrangeCache[blockId] ?? [:]
            cache[key] = .some(result)
            markerSubrangeCache[blockId] = cache
            return result
        }

        for span in spans {
            guard !invalidatedBlockIds.contains(span.blockId),
                  let target = source.targets[span.blockId], let start = span.startUtf16, let end = span.endUtf16,
                  start >= target.range.location, end <= NSMaxRange(target.range), end > start, !query.budgetExhausted else {
                return .unavailable(visibleUniformBounds: false)
            }
            let entry: VerifiedTargetEntry
            if let known = verified[span.blockId] {
                entry = known
            } else {
                guard let pid = query.elementPid(target.element), pid == source.map.pid else {
                    return .unavailable(visibleUniformBounds: false)
                }
                let attrs = query.targetAttributes(target.element)
                guard let actual = attrs.value else {
                    return .unavailable(visibleUniformBounds: false)
                }
                guard actual.utf16.elementsEqual(target.value.utf16) else { return .blockChanged(span.blockId) }
                var cachedRawTargetFrame = attrs.rawBounds
                guard let viewport = viewportFor(target, source: source, window: window, query: query,
                                                 documentWindow: documentWindow, clipFrame: cachedFrame,
                                                 targetWindow: attrs.window,
                                                 targetRawFrame: &cachedRawTargetFrame) else {
                    return .unavailable(visibleUniformBounds: false)
                }
                let rawFrame = cachedRawTargetFrame
                if let rf = rawFrame {
                    if rf.width <= 0 || rf.height <= 2 || !QuickReadHighlightGeometry.usable(rf.intersection(viewport)) {
                        return .unavailable(visibleUniformBounds: false)
                    }
                }
                let enclosingContainer: CGRect = target.clipElements.last.flatMap { cachedFrame(for: $0) } ?? viewport
                entry = VerifiedTargetEntry(text: actual as NSString, viewport: viewport, enclosingContainer: enclosingContainer)
                verified[span.blockId] = entry
            }

            let range = NSRange(location: start, length: end - start)
            guard NSMaxRange(range) <= entry.text.length else { return .blockChanged(span.blockId) }
            let directBounds: (NSRange) -> CGRect? = { localRange in
                let key = HashableNSRange(localRange)
                if let hit = directBoundsCache[span.blockId]?[key] { return hit }
                guard let globalLoc = QuickReadHighlightGeometry.checkedGlobalOffset(localRange.location, indexOffset: target.indexOffset) else {
                    return nil
                }
                let rect = query.bounds(target.element, NSRange(location: globalLoc, length: localRange.length))
                var cache = directBoundsCache[span.blockId] ?? [:]
                cache[key] = .some(rect)
                directBoundsCache[span.blockId] = cache
                return rect
            }

            if QuickReadHighlightGeometry.isSingleGraphemeElement(entry.text) {
                if let directBox = directBounds(range),
                   QuickReadHighlightGeometry.isPlausibleSingleGlyphBox(directBox, containerFrame: entry.enclosingContainer) {
                    let clipped = directBox.intersection(entry.viewport)
                    guard QuickReadHighlightGeometry.usable(clipped) else { return .unavailable(visibleUniformBounds: false) }
                    let glyph = PendingSingleGlyph(
                        target: target,
                        text: entry.text,
                        range: range,
                        rawRect: directBox,
                        clippedRect: clipped,
                        enclosingContainer: entry.enclosingContainer,
                        viewport: entry.viewport,
                        blockId: span.blockId
                    )
                    pendingSingleGlyphs.append(glyph)
                    slots.append(.pendingSingleGlyph(glyph))
                    continue
                }
                guard let markerRes = resolveMarkerBounds(blockId: span.blockId, target: target, text: entry.text, localRange: range),
                      markerRes.distinct,
                      QuickReadHighlightGeometry.isPlausibleSingleGlyphBox(markerRes.rect, containerFrame: entry.enclosingContainer) else {
                    return .unavailable(visibleUniformBounds: !query.budgetExhausted && target.indexOffset == 0)
                }
                let clipped = markerRes.rect.intersection(entry.viewport)
                guard QuickReadHighlightGeometry.usable(clipped) else { return .unavailable(visibleUniformBounds: false) }
                slots.append(.resolved([clipped]))
                resolvedRawRects.append(markerRes.rect)
                continue
            }

            let activeBounds: (NSRange) -> CGRect?
            if QuickReadHighlightGeometry.hasVariance(text: entry.text, range: range, bounds: directBounds) {
                activeBounds = directBounds
            } else if validWebArea != nil {
                let markerBoundsFn: (NSRange) -> CGRect? = { localRange in
                    resolveMarkerBounds(blockId: span.blockId, target: target, text: entry.text, localRange: localRange)?.rect
                }
                guard QuickReadHighlightGeometry.hasVariance(text: entry.text, range: range, bounds: markerBoundsFn) else {
                    return .unavailable(visibleUniformBounds: !query.budgetExhausted && target.indexOffset == 0)
                }
                activeBounds = markerBoundsFn
            } else {
                return .unavailable(visibleUniformBounds: !query.budgetExhausted && target.indexOffset == 0)
            }

            guard let pieces = QuickReadHighlightGeometry.split(text: entry.text, range: range,
                      line: { localIdx in
                          guard let globalIdx = QuickReadHighlightGeometry.checkedGlobalOffset(localIdx, indexOffset: target.indexOffset) else {
                              return nil
                          }
                          return query.line(target.element, globalIdx).flatMap {
                              QuickReadHighlightGeometry.translateLineRange($0, offset: target.indexOffset, textLength: entry.text.length)
                          }
                      }, bounds: activeBounds) else { return .unavailable(visibleUniformBounds: false) }
            resolvedRawRects.append(contentsOf: pieces.filter(QuickReadHighlightGeometry.usable))
            slots.append(.resolved(pieces.map { $0.intersection(entry.viewport) }.filter(QuickReadHighlightGeometry.usable)))
        }

        var rects: [CGRect] = []
        for slot in slots {
            switch slot {
            case .resolved(let pieces):
                rects.append(contentsOf: pieces)
            case .pendingSingleGlyph(let glyph):
                var hasDistinctSibling = resolvedRawRects.contains { !QuickReadHighlightGeometry.sameBox($0, glyph.rawRect) }
                    || pendingSingleGlyphs.contains { $0.blockId != glyph.blockId && !QuickReadHighlightGeometry.sameBox($0.rawRect, glyph.rawRect) }
                if !hasDistinctSibling {
                    for (otherId, otherTarget) in source.targets where otherId != glyph.blockId && !invalidatedBlockIds.contains(otherId) {
                        guard query.withinBudget, otherTarget.range.length > 0 else { break }
                        let otherNS = otherTarget.value as NSString
                        let safeLoc = min(max(0, otherTarget.range.location), max(0, otherNS.length - 1))
                        let sample = otherNS.rangeOfComposedCharacterSequence(at: safeLoc)
                        if let globalLoc = QuickReadHighlightGeometry.checkedGlobalOffset(sample.location, indexOffset: otherTarget.indexOffset),
                           let otherBox = query.bounds(otherTarget.element, NSRange(location: globalLoc, length: sample.length)),
                           QuickReadHighlightGeometry.usable(otherBox),
                           !QuickReadHighlightGeometry.sameBox(otherBox, glyph.rawRect) {
                            hasDistinctSibling = true
                            break
                        }
                    }
                }
                if hasDistinctSibling {
                    rects.append(glyph.clippedRect)
                    continue
                }
                guard let markerRes = resolveMarkerBounds(blockId: glyph.blockId, target: glyph.target, text: glyph.text, localRange: glyph.range),
                      markerRes.distinct,
                      QuickReadHighlightGeometry.isPlausibleSingleGlyphBox(markerRes.rect, containerFrame: glyph.enclosingContainer) else {
                    return .unavailable(visibleUniformBounds: !query.budgetExhausted && glyph.target.indexOffset == 0)
                }
                let clipped = markerRes.rect.intersection(glyph.viewport)
                guard QuickReadHighlightGeometry.usable(clipped) else { return .unavailable(visibleUniformBounds: false) }
                rects.append(clipped)
            }
        }

        guard !query.budgetExhausted else { return .unavailable(visibleUniformBounds: false) }
        let merged = QuickReadHighlightGeometry.merge(rects)
        guard !merged.isEmpty, merged.count <= QuickReadHighlightGeometry.maxRects else {
            return .unavailable(visibleUniformBounds: false)
        }
        return .visible(merged)
    }

    private static func markerBase(for target: QuickReadHighlightTarget, expectedText: NSString,
                                   webArea: AXUIElement, query: HighlightAXQuerying) -> ElementTextMarkerBase? {
        guard target.indexOffset == 0,
              let elRange = query.parameter(webArea, "AXTextMarkerRangeForUIElement", target.element),
              let elStartMarker = query.markerEdge(webArea, markers: elRange, isStart: true),
              let elEndMarker = query.markerEdge(webArea, markers: elRange, isStart: false),
              let startNum = query.parameter(webArea, "AXIndexForTextMarker", elStartMarker) as? NSNumber,
              let endNum = query.parameter(webArea, "AXIndexForTextMarker", elEndMarker) as? NSNumber else {
            return nil
        }
        let s64 = startNum.int64Value
        let e64 = endNum.int64Value
        guard s64 >= 0, e64 > s64, e64 <= Int64(Int.max) else { return nil }
        let elStartIdx = Int(s64)
        let elEndIdx = Int(e64)
        guard elEndIdx - elStartIdx == expectedText.length,
              let elString = query.parameter(webArea, "AXStringForTextMarkerRange", elRange) as? String,
              elString.utf16.elementsEqual(target.value.utf16) else {
            return nil
        }
        return ElementTextMarkerBase(webArea: webArea, startIndex: elStartIdx, endIndex: elEndIdx)
    }

    static func checkedMarkerOffsetRange(baseStart: Int, baseEnd: Int, localRange: NSRange) -> (start: Int, end: Int)? {
        guard baseStart >= 0, localRange.location >= 0, localRange.length > 0 else { return nil }
        let (absStart, overflow1) = baseStart.addingReportingOverflow(localRange.location)
        let (absEnd, overflow2) = absStart.addingReportingOverflow(localRange.length)
        guard !overflow1, !overflow2, absStart >= baseStart, absEnd <= baseEnd, absEnd > absStart else {
            return nil
        }
        return (absStart, absEnd)
    }

    private static func verifiedMarkerBounds(for localRange: NSRange, base: ElementTextMarkerBase,
                                             expectedText: NSString, query: HighlightAXQuerying) -> (rect: CGRect, distinct: Bool)? {
        guard localRange.location >= 0, localRange.length > 0,
              localRange.location <= expectedText.length - localRange.length,
              let (absStart, absEnd) = checkedMarkerOffsetRange(baseStart: base.startIndex, baseEnd: base.endIndex, localRange: localRange) else {
            return nil
        }
        guard let subStartMarker = query.parameter(base.webArea, "AXTextMarkerForIndex", NSNumber(value: absStart)),
              let subEndMarker = query.parameter(base.webArea, "AXTextMarkerForIndex", NSNumber(value: absEnd)) else {
            return nil
        }
        let distinct = !CFEqual(subStartMarker, subEndMarker)
        guard distinct,
              let subRange = query.parameter(base.webArea, "AXTextMarkerRangeForUnorderedTextMarkers", [subStartMarker, subEndMarker] as CFArray) else {
            return nil
        }
        let expectedSlice = expectedText.substring(with: localRange)
        guard let actualSlice = query.parameter(base.webArea, "AXStringForTextMarkerRange", subRange) as? String,
              actualSlice.utf16.elementsEqual(expectedSlice.utf16) else {
            return nil
        }
        var rect = CGRect.zero
        guard HighlightAX.unpack(query.parameter(base.webArea, "AXBoundsForTextMarkerRange", subRange), .cgRect, into: &rect),
              QuickReadHighlightGeometry.usable(rect) else {
            return nil
        }
        return (rect, distinct)
    }

    private static func viewportFor(_ target: QuickReadHighlightTarget, source: QuickReadHighlightSource,
                                    window: CGRect, query: HighlightAXQuerying,
                                    documentWindow: () -> AXUIElement?,
                                    clipFrame: (AXUIElement) -> CGRect?,
                                    targetWindow: AXUIElement? = nil,
                                    targetRawFrame: inout CGRect?) -> CGRect? {
        var viewport = window
        if !target.clipElements.isEmpty,
           let attached = targetWindow ?? HighlightAX.element(query.value(target.element, kAXWindowAttribute)),
           query.isSameElement(attached, source.window),
           let docWindow = documentWindow(), query.isSameElement(docWindow, source.window) {
            for clip in target.clipElements {
                guard let frame = clipFrame(clip) else { return nil }
                viewport = viewport.intersection(frame)
            }
            return QuickReadHighlightGeometry.usable(viewport) ? viewport : nil
        }
        var cursor = target.element
        var matchedDocument = query.isSameElement(cursor, source.document)
        if let rawFrame = targetRawFrame ?? query.rawBounds(target.element) {
            targetRawFrame = rawFrame
            guard QuickReadHighlightGeometry.usable(rawFrame) else { return nil }
            viewport = viewport.intersection(rawFrame)
        }
        let stepAttrs = [kAXParentAttribute, kAXRoleAttribute] as CFArray
        for _ in 0..<64 {
            guard QuickReadHighlightGeometry.usable(viewport) else { return nil }
            if query.isSameElement(cursor, source.window) { return matchedDocument ? viewport : nil }
            let step = query.multiple(cursor, stepAttrs)
            if !query.isSameElement(cursor, target.element) {
                let role = (step != nil && step!.count > 1 ? step![1] as? String : nil)
                    ?? (step == nil ? (query.value(cursor, kAXRoleAttribute) as? String) : nil)
                if role == kAXScrollAreaRole || role == "AXWebArea" {
                    guard let clip = clipFrame(cursor) else { return nil }
                    viewport = viewport.intersection(clip)
                    guard QuickReadHighlightGeometry.usable(viewport) else { return nil }
                }
            }
            let parent = (step?.first.flatMap { HighlightAX.element($0 as CFTypeRef) })
                ?? HighlightAX.element(query.value(cursor, kAXParentAttribute))
            guard let parent, !query.isSameElement(cursor, parent) else { return nil }
            if query.isSameElement(parent, source.document) { matchedDocument = true }
            cursor = parent
        }
        return nil
    }

    private func draw(_ rects: [CGRect], relativeTo window: CGWindowID) {
        guard let app = NSApp, let main = NSScreen.screens.first else {
            displayed = rects
            return
        }
        let screens = NSScreen.screens.map(\.visibleFrame)
        let frames = rects.flatMap { rect -> [CGRect] in
            let padded = rect.insetBy(dx: -3, dy: 0)
            let appKit = CGRect(x: padded.minX, y: main.frame.maxY - padded.maxY, width: padded.width, height: padded.height)
            return screens.map { appKit.intersection($0) }.filter(QuickReadHighlightGeometry.usable)
        }
        guard frames.count <= QuickReadHighlightGeometry.maxRects else { invalidate(); return }
        let dark = app.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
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
