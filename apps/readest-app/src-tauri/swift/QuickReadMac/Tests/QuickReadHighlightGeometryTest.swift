import ApplicationServices
import CoreGraphics
import Foundation

@main
struct QuickReadHighlightGeometryTest {
    static func main() {
        let source = "abcdEFGHijkl" as NSString
        let range = NSRange(location: 1, length: 10)
        let bounds: (NSRange) -> CGRect? = { range in
            (range.location..<NSMaxRange(range)).map { offset in
                CGRect(x: (offset % 4) * 8, y: (offset / 4) * 14, width: 8, height: 12)
            }.reduce(nil) { result, rect in result?.union(rect) ?? rect }
        }
        let expected = [CGRect(x: 8, y: 0, width: 24, height: 12), CGRect(x: 0, y: 14, width: 32, height: 12),
                        CGRect(x: 0, y: 28, width: 24, height: 12)]
        let realLines = { (index: Int) -> NSRange? in NSRange(location: index / 4 * 4, length: 4) }
        precondition(QuickReadHighlightGeometry.split(text: source, range: range, line: realLines, bounds: bounds) == expected)
        precondition(QuickReadHighlightGeometry.split(text: source, range: range, line: { _ in nil }, bounds: bounds) == expected)
        precondition(QuickReadHighlightGeometry.split(text: source, range: range, line: { _ in NSRange(location: 0, length: source.length) }, bounds: bounds) == expected)
        precondition(QuickReadHighlightGeometry.hasVariance(text: source, range: range, bounds: bounds))
        precondition(!QuickReadHighlightGeometry.hasVariance(text: source, range: range, bounds: { _ in CGRect(x: 0, y: 0, width: 50, height: 50) }))
        let merged = QuickReadHighlightGeometry.merge([CGRect(x: 0, y: 0, width: 5, height: 12), CGRect(x: 6, y: 0, width: 5, height: 12),
                                                       CGRect(x: 0, y: 14, width: 10, height: 12), CGRect(x: 19, y: 14, width: 10, height: 12)])
        precondition(merged.count == 3 && merged[0] == CGRect(x: 0, y: 0, width: 11, height: 12))
        precondition(QuickReadHighlightGeometry.maxRects == 14)
        precondition(QuickReadHighlightGeometry.maxInputSpans == 48)
        precondition(QuickReadHighlightGeometry.maxQueries == 120)
        precondition(QuickReadHighlightGeometry.queryMilliseconds == 140.0)
        precondition(abs(QuickReadHighlightGeometry.messagingTimeout - 0.015) < 0.0001)
        precondition(QuickReadHighlightGeometry.isValidLineNumber(0))
        precondition(!QuickReadHighlightGeometry.isValidLineNumber(-1))
        precondition(!QuickReadHighlightGeometry.isValidLineNumber(9_223_372_036_854_775_807))
        precondition(!QuickReadHighlightGeometry.isValidLineNumber(Int64(Int.max / 2)))
        precondition(QuickReadHighlightGeometry.isValidLineNumber(Int64(Int.max / 2) - 1))
        precondition(QuickReadHighlightGeometry.translateLineRange(NSRange(location: 46859, length: 44), offset: 46653, textLength: 634)
            == NSRange(location: 206, length: 44))
        precondition(QuickReadHighlightGeometry.translateLineRange(NSRange(location: 46640, length: 30), offset: 46653, textLength: 634)
            == NSRange(location: 0, length: 17))
        precondition(QuickReadHighlightGeometry.translateLineRange(NSRange(location: 47280, length: 20), offset: 46653, textLength: 634)
            == NSRange(location: 627, length: 7))
        precondition(QuickReadHighlightGeometry.translateLineRange(NSRange(location: 46500, length: 10), offset: 46653, textLength: 634) == nil)
        provenance()
        visibility()
        palette()
        print("QuickReadHighlightGeometryTest passed")
    }

    private static func provenance() {
        let element = AXUIElementCreateApplication(123)
        let frame = CGRect(x: 50, y: 30, width: 200, height: 50)
        var left = AXNodeSnapshot(id: "left", role: "AXStaticText", value: " 🙂", frame: frame)
        var right = AXNodeSnapshot(id: "right", role: "AXStaticText", value: " e\u{0301}。  ", frame: frame)
        left.element = element
        right.element = element
        let group = AXNodeSnapshot(id: "group", role: "AXGroup", frame: frame, children: [left, right])
        var blocks: [ExtractedBlock] = []
        var cursor = 0
        AXExtractionRules.collectBlocks(from: group, into: &blocks, utf16Cursor: &cursor)
        precondition(blocks.count == 1 && blocks[0].text == "🙂 e\u{0301}。" && blocks[0].startUtf16 == nil)
        let spans = blocks[0].sourceSpans
        precondition(spans == [
            QuickReadSourceSpan(blockId: "left", startUtf16: 1, endUtf16: 3, blockOffsetUtf16: 0),
            QuickReadSourceSpan(blockId: "right", startUtf16: 0, endUtf16: 4, blockOffsetUtf16: 2),
        ])
        let sliced = AXExtractionRules.sliceBlocks(blocks, fromBlock: 0, localUtf16Offset: 3)
        precondition(sliced.first?.blockId == "group")
        precondition(sliced.first?.sourceSpans == [QuickReadSourceSpan(blockId: "right", startUtf16: 1, endUtf16: 4, blockOffsetUtf16: 0)])
    }

    private static func visibility() {
        let rect = CGRect(x: 80, y: 80, width: 45, height: 18)
        let frame = CGRect(x: 0, y: 0, width: 300, height: 200)
        let source = QuickReadHighlightWindow(id: 9, pid: 4, frame: frame, layer: 0)
        let cornerNormal = QuickReadHighlightWindow(id: 7, pid: 3, frame: CGRect(x: 250, y: 10, width: 95, height: 80), layer: 0)
        let textOccluder = QuickReadHighlightWindow(id: 10, pid: 3, frame: CGRect(x: 90, y: 70, width: 60, height: 40), layer: 0)
        let fullOccluder = QuickReadHighlightWindow(id: 11, pid: 3, frame: CGRect(x: -10, y: -10, width: 400, height: 300), layer: 0)
        let overlay = QuickReadHighlightWindow(id: 6, pid: 8, frame: rect, layer: 0)
        let floatingNonOverlapping = QuickReadHighlightWindow(id: 5, pid: 3, frame: CGRect(x: 200, y: 10, width: 90, height: 50), layer: 3)
        let floatingOverlapping = QuickReadHighlightWindow(id: 4, pid: 3, frame: rect, layer: 3)
        let menuLayerThirdParty = QuickReadHighlightWindow(id: 3, pid: 99, frame: rect, layer: 24)
        precondition(QuickReadHighlightWindow.isSystemChromeWindow(ownerName: "Window Server", bundleIdentifier: nil, layer: 24, dockLayer: 20))
        precondition(QuickReadHighlightWindow.isSystemChromeWindow(ownerName: "Dock", bundleIdentifier: "com.apple.dock", layer: 20, dockLayer: 20))
        precondition(!QuickReadHighlightWindow.isSystemChromeWindow(ownerName: "ControlCenter", bundleIdentifier: "com.apple.controlcenter", layer: 24, dockLayer: 20))
        precondition(!QuickReadHighlightWindow.isSystemChromeWindow(ownerName: "NotificationCenter", bundleIdentifier: "com.apple.notificationcenterui", layer: 24, dockLayer: 20))
        precondition(!QuickReadHighlightWindow.isSystemChromeWindow(ownerName: "Spotlight", bundleIdentifier: "com.apple.Spotlight", layer: 24, dockLayer: 20))
        precondition(!QuickReadHighlightWindow.isSystemChromeWindow(ownerName: "SecurityAgent", bundleIdentifier: "com.apple.SecurityAgent", layer: 24, dockLayer: 20))
        precondition(!QuickReadHighlightWindow.isSystemChromeWindow(ownerName: "ThirdPartyHUD", bundleIdentifier: "com.example.hud", layer: 24, dockLayer: 20))
        let visible = { (windows: [QuickReadHighlightWindow], front: pid_t, overlays: Set<CGWindowID>) in
            QuickReadHighlightWindow.visibleFrame(windows: windows, source: 9, pid: 4, frontmost: front, ownPid: 8, excluding: overlays, rects: [rect])
        }
        precondition(visible([source], 4, []) == frame)
        precondition(visible([floatingNonOverlapping, source], 4, []) == frame)
        precondition(visible([floatingOverlapping, source], 4, []) == nil)
        precondition(visible([menuLayerThirdParty, source], 4, []) == nil)
        precondition(visible([cornerNormal, source], 4, []) == frame)
        precondition(visible([textOccluder, source], 4, []) == nil)
        precondition(QuickReadHighlightWindow.visibleFrame(windows: [cornerNormal, source], source: 9, pid: 4, frontmost: 4, ownPid: 8, excluding: [], rects: []) == frame)
        precondition(QuickReadHighlightWindow.visibleFrame(windows: [fullOccluder, source], source: 9, pid: 4, frontmost: 4, ownPid: 8, excluding: [], rects: []) == nil)
        precondition(visible([overlay, source], 4, []) == nil)
        precondition(visible([overlay, source], 4, [6]) == frame)
        precondition(visible([source], 3, []) == nil)
        precondition(visible([], 4, []) == nil)
        let coordinator = QuickReadHighlightCoordinator()
        coordinator.setRequest("qr-1", active: true)
        let before = coordinator.highlightRevision
        let now = ProcessInfo.processInfo.systemUptime
        coordinator.invalidate(settle: true)
        precondition(coordinator.highlightRevision == before + 1 && coordinator.settleUntil >= now + 0.119)
        coordinator.setRequest("qr-2", active: true)
        let revision = coordinator.highlightRevision
        coordinator.receive(QuickReadHighlightUpdate(requestId: "qr-1", playbackGeneration: 8, highlightRevision: 8, sourceMap: nil, sourceSpans: []))
        precondition(coordinator.highlightRevision == revision)
        coordinator.receive(QuickReadHighlightUpdate(requestId: "qr-2", playbackGeneration: 8, highlightRevision: 8, sourceMap: nil, sourceSpans: []))
        coordinator.receive(QuickReadHighlightUpdate(requestId: "qr-2", playbackGeneration: 7, highlightRevision: 9, sourceMap: nil, sourceSpans: []))
        precondition(coordinator.highlightRevision == revision + 1)
        coordinator.setRequest("qr-2", active: false)
        coordinator.stop()
        precondition(coordinator.highlightRevision == revision + 3)
    }

    private static func palette() {
        let values: [[Double]] = [
            [59,130,246,0.20,96,165,250,0.24],
            [250,204,21,0.22,250,204,21,0.20],
            [74,222,128,0.22,74,222,128,0.22],
            [244,114,182,0.20,244,114,182,0.22],
            [167,139,250,0.22,167,139,250,0.24],
        ]
        for (index, color) in QuickReadHighlightColor.allCases.enumerated() {
            let light = color.fill(dark: false)
            let dark = color.fill(dark: true)
            let unwrapped = [light, dark].flatMap { value in
                [Double(value.red), Double(value.green), Double(value.blue), Double(value.alpha)]
            }
            precondition(unwrapped == values[index])
        }
    }
}
