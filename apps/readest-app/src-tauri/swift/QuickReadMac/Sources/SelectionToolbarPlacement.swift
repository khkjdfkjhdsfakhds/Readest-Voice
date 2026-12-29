import CoreGraphics

/// AX and CGEvent use logical Quartz points. AppKit flips the Y axis at the primary display's top.
struct SelectionDisplayCoordinates {
    let primaryTop: CGFloat

    func point(_ quartz: CGPoint) -> CGPoint { CGPoint(x: quartz.x, y: primaryTop - quartz.y) }
    func rect(_ quartz: CGRect) -> CGRect {
        CGRect(x: quartz.minX, y: primaryTop - quartz.maxY, width: quartz.width, height: quartz.height)
    }
}

enum SelectionDragDirection { case up, down, level }

enum SelectionMenuState: Equatable {
    case closed
    case open(CGRect?)
    case unknown
}

struct SelectionToolbarGeometry {
    var selection: CGRect?
    var firstLine: CGRect?
    var lastLine: CGRect?
    var lineHeight: CGFloat
    var multiline: Bool

    var lines: [CGRect] { [firstLine, lastLine].compactMap { $0 } }
}

struct SelectionToolbarPlacement {
    enum Decision: Equatable {
        case show(frame: CGRect, visibleActions: Int)
        case waitForMenuClose
        case reverifyMenu
        case hide
    }

    static let gap: CGFloat = 9

    static func isRectUsable(_ rect: CGRect) -> Bool {
        !rect.isNull && [rect.minX, rect.minY, rect.width, rect.height].allSatisfy { $0.isFinite } &&
            rect.width > 0 && rect.height > 0
    }

    static func trustworthySelection(_ rect: CGRect?, in window: CGRect?, subranges: [CGRect]) -> CGRect? {
        guard let rect, isRectUsable(rect) else { return nil }
        guard let window, rect.width >= window.width * 0.85 && rect.height >= window.height * 0.85 else { return rect }
        let samples = subranges.filter { isRectUsable($0) && window.intersects($0) && $0.height < window.height * 0.4 }
        guard let first = samples.first, samples.dropFirst().contains(where: {
            abs($0.midX - first.midX) > 1 || abs($0.midY - first.midY) > 1
        }) else { return nil }
        return rect
    }

    static func distance(from point: CGPoint, to rect: CGRect) -> CGFloat {
        let dx = max(rect.minX - point.x, 0, point.x - rect.maxX)
        let dy = max(rect.minY - point.y, 0, point.y - rect.maxY)
        return hypot(dx, dy)
    }

    static func nearSelection(_ pointer: CGPoint, tail: CGRect, lineHeight: CGFloat) -> Bool {
        isRectUsable(tail) && distance(from: pointer, to: tail) <= max(24, 1.5 * lineHeight)
    }

    static func resolve(geometry: SelectionToolbarGeometry, window: CGRect?, cursor: CGPoint,
                        gesture: SelectionGesture, menu: SelectionMenuState, screens: [CGRect],
                        sizes: [CGSize], unknownRetriesRemaining: Int,
                        allowCursorFallback: Bool = false) -> Decision {
        let excluded: CGRect?
        switch menu {
        case .closed: excluded = nil
        case .open(let rect):
            guard let rect, isRectUsable(rect) else { return .waitForMenuClose }
            excluded = rect.insetBy(dx: -4, dy: -4)
        case .unknown: return unknownRetriesRemaining > 0 ? .reverifyMenu : .hide
        }

        let mouseTail = gesture.isMouse ? tail(geometry: geometry, cursor: cursor, direction: gesture.direction) : nil
        var usingCursorFallback = false
        if gesture.isMouse {
            if let mouseTail {
                guard nearSelection(cursor, tail: mouseTail, lineHeight: geometry.lineHeight) else { return .hide }
            } else {
                guard allowCursorFallback else { return .hide }
                if let window, !window.insetBy(dx: -8, dy: -8).contains(cursor) { return .hide }
                usingCursorFallback = true
            }
        }
        let target = mouseTail ?? (usingCursorFallback ? nil : (geometry.selection ?? geometry.lines.first ?? window))
        guard let screen = bestScreen(for: target, point: cursor, window: window, keyboard: !gesture.isMouse,
                                      screens: screens) else { return .hide }
        let safe = screen.insetBy(dx: 8, dy: 8)
        guard isRectUsable(safe) else { return .hide }
        let text = usingCursorFallback ? nil : geometry.selection?.intersection(screen)
        let visibleText = text.flatMap { isRectUsable($0) ? $0 : nil }
        let visibleLine = usingCursorFallback ? nil : (mouseTail ?? geometry.lines.first { screen.intersects($0) })
        let visibleWindow = window.map { $0.intersection(screen) }.flatMap { isRectUsable($0) ? $0 : nil }
        let fallback = visibleWindow.map { CGPoint(x: $0.midX, y: max($0.midY, $0.maxY - 64)) } ?? cursor
        let cursorAnchor = CGRect(x: cursor.x, y: cursor.y - geometry.lineHeight / 2, width: 0, height: geometry.lineHeight)
        let reference = usingCursorFallback
            ? cursorAnchor
            : ((geometry.multiline ? visibleLine ?? visibleText : visibleText ?? visibleLine)
                ?? CGRect(origin: fallback, size: .zero))
        let preferBelow = (geometry.multiline || usingCursorFallback) && gesture.direction == .down
        if let fit = fittingCard(sizes: sizes, safe: safe, reference: reference, text: visibleText,
                                 excluded: excluded, preferBelow: preferBelow) { return fit }
        // Select All can fill the viewport. Keep its verified boundary line clear.
        if !gesture.isMouse, let visibleText, visibleText.contains(safe),
           let line = geometry.lines.first(where: { screen.intersects($0) }) {
            return fittingCard(sizes: sizes, safe: safe, reference: line, text: line,
                               excluded: excluded, preferBelow: false) ?? .hide
        }
        return .hide
    }

    private static func fittingCard(sizes: [CGSize], safe: CGRect, reference: CGRect, text: CGRect?,
                                    excluded: CGRect?, preferBelow: Bool) -> Decision? {
        for (count, size) in sizes.enumerated().reversed() {
            guard size.width <= safe.width, size.height <= safe.height else { continue }
            if let frame = place(size: size, safe: safe, reference: reference, text: text,
                                 excluded: excluded, preferBelow: preferBelow) {
                return .show(frame: frame, visibleActions: count)
            }
        }
        return nil
    }

    static func tail(geometry: SelectionToolbarGeometry, cursor: CGPoint, direction: SelectionDragDirection) -> CGRect? {
        if geometry.multiline {
            switch direction {
            case .up: return geometry.firstLine ?? geometry.selection
            case .down: return geometry.lastLine ?? geometry.selection
            case .level:
                return geometry.lines.min { distance(from: cursor, to: $0) < distance(from: cursor, to: $1) }
                    ?? geometry.selection
            }
        }
        return geometry.selection ?? geometry.lines.first
    }

    private static func bestScreen(for target: CGRect?, point: CGPoint, window: CGRect?, keyboard: Bool,
                                   screens: [CGRect]) -> CGRect? {
        let preferred = keyboard ? window.map { CGPoint(x: $0.midX, y: $0.midY) } ?? point : point
        if let target {
            let areas = screens.map { screen -> CGFloat in
                let intersection = screen.intersection(target)
                return isRectUsable(intersection) ? intersection.width * intersection.height : 0
            }
            if let largest = areas.max(), largest > 0 {
                let tied = screens.indices.filter { areas[$0] == largest }.map { screens[$0] }
                return tied.first { $0.contains(preferred) } ?? tied.first
            }
        }
        return screens.first { $0.contains(preferred) } ?? screens.first { $0.contains(point) } ?? screens.first
    }

    private static func place(size: CGSize, safe: CGRect, reference: CGRect, text: CGRect?,
                              excluded: CGRect?, preferBelow: Bool) -> CGRect? {
        let above = reference.maxY + gap
        let below = reference.minY - size.height - gap
        let centered = reference.midX - size.width / 2
        let clampX = { (x: CGFloat) in min(max(x, safe.minX), safe.maxX - size.width) }
        let clampY = { (y: CGFloat) in min(max(y, safe.minY), safe.maxY - size.height) }
        var xs = [clampX(centered)]
        if let excluded { xs += [clampX(excluded.minX - size.width - 1), clampX(excluded.maxX + 1)] }
        func available(_ frame: CGRect) -> Bool {
            safe.contains(frame) && text?.intersects(frame) != true && excluded?.intersects(frame) != true
        }
        let rows = preferBelow ? [below, above] : [above, below]
        for y in rows + rows.map(clampY) {
            for x in xs {
                let frame = CGRect(origin: CGPoint(x: x, y: y), size: size)
                if available(frame) { return frame }
            }
        }
        if let text {
            for x in [text.minX - gap - size.width, text.maxX + gap] {
                let frame = CGRect(origin: CGPoint(x: x, y: clampY(reference.midY - size.height / 2)), size: size)
                if available(frame) { return frame }
            }
        }
        return nil
    }
}
