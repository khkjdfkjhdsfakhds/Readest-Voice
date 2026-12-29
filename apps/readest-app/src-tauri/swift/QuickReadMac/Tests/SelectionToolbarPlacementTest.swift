import CoreGraphics

@main struct SelectionToolbarPlacementTest {
    static func main() {
        let coordinates = SelectionDisplayCoordinates(primaryTop: 900)
        // AX coordinates are already in logical points, even with different screen backing scales.
        precondition(coordinates.rect(CGRect(x: -1100, y: -250, width: 90, height: 20)) ==
                     CGRect(x: -1100, y: 1130, width: 90, height: 20))
        precondition(coordinates.rect(CGRect(x: 40, y: 1200, width: 90, height: 20)) ==
                     CGRect(x: 40, y: -320, width: 90, height: 20))
        precondition(coordinates.point(CGPoint(x: -40, y: -20)) == CGPoint(x: -40, y: 920))
        let primary = CGRect(x: 0, y: 0, width: 1200, height: 900)
        let upperLeft = CGRect(x: -1400, y: 900, width: 1400, height: 800)
        let bottom = CGRect(x: 0, y: -800, width: 1200, height: 800)
        let screens = [primary, upperLeft, bottom]
        let single = CGRect(x: -950, y: 1100, width: 200, height: 16)
        let cursor = CGPoint(x: 300, y: -350)
        let sizes = [CGSize(width: 40, height: 38), CGSize(width: 175, height: 38), CGSize(width: 380, height: 38)]
        func resolve(_ geometry: SelectionToolbarGeometry, cursor: CGPoint, window: CGRect? = nil,
                     gesture: SelectionGesture = .keyboard, menu: SelectionMenuState = .closed,
                     screens: [CGRect] = screens, retries: Int = 3) -> SelectionToolbarPlacement.Decision {
            SelectionToolbarPlacement.resolve(geometry: geometry, window: window, cursor: cursor, gesture: gesture,
                                              menu: menu, screens: screens, sizes: sizes, unknownRetriesRemaining: retries)
        }
        let oneLine = SelectionToolbarGeometry(selection: single, lineHeight: 16, multiline: false)
        let expected = CGRect(x: -1040, y: 1125, width: 380, height: 38)
        precondition(resolve(oneLine, cursor: cursor, window: primary) == .show(frame: expected, visibleActions: 2))
        for x in [single.minX, single.maxX] {
            precondition(resolve(oneLine, cursor: CGPoint(x: x, y: single.midY), gesture: .drag(.level)) ==
                         .show(frame: expected, visibleActions: 2))
        }
        precondition(resolve(oneLine, cursor: cursor, gesture: .drag(.level)) == .hide)
        precondition(SelectionToolbarPlacement.nearSelection(CGPoint(x: single.maxX + 24, y: 1100), tail: single, lineHeight: 12))
        precondition(!SelectionToolbarPlacement.nearSelection(CGPoint(x: single.maxX + 24.1, y: 1100), tail: single, lineHeight: 12))
        precondition(SelectionToolbarPlacement.nearSelection(CGPoint(x: single.minX, y: 1070), tail: single, lineHeight: 20))
        precondition(!SelectionToolbarPlacement.nearSelection(CGPoint(x: single.minX, y: 1069.9), tail: single, lineHeight: 20))
        precondition(!SelectionToolbarPlacement.nearSelection(CGPoint(x: single.minX - 20, y: 1080), tail: single, lineHeight: 16))
        let topLine = CGRect(x: 310, y: 650, width: 250, height: 18)
        let endLine = CGRect(x: 90, y: 550, width: 110, height: 18)
        let multiline = SelectionToolbarGeometry(selection: topLine.union(endLine), firstLine: topLine, lastLine: endLine,
                                                 lineHeight: 18, multiline: true)
        guard case let .show(up, _) = resolve(multiline, cursor: CGPoint(x: 310, y: 659), gesture: .drag(.up)),
              case let .show(down, _) = resolve(multiline, cursor: CGPoint(x: 200, y: 556), gesture: .drag(.down)) else { fatalError() }
        precondition(up.minY == 677 && down.maxY == 541)
        precondition(resolve(multiline, cursor: CGPoint(x: 200, y: 556), gesture: .drag(.up)) == .hide)
        let missing = SelectionToolbarGeometry(lineHeight: 16, multiline: false)
        let sourceWindow = CGRect(x: 200, y: 70, width: 600, height: 520)
        guard case let .show(byWindow, _) = resolve(missing, cursor: cursor, window: sourceWindow),
              case let .show(byCursor, _) = resolve(missing, cursor: cursor) else { fatalError() }
        precondition(primary.contains(byWindow) && byWindow.midX == sourceWindow.midX)
        precondition(bottom.contains(byCursor) && byCursor.midX == cursor.x)
        precondition(SelectionToolbarPlacement.trustworthySelection(sourceWindow, in: sourceWindow,
                                                                   subranges: [sourceWindow, sourceWindow]) == nil)
        precondition(SelectionToolbarPlacement.trustworthySelection(sourceWindow, in: sourceWindow,
            subranges: [CGRect(x: 228, y: 450, width: 80, height: 16), CGRect(x: 360, y: 180, width: 12, height: 16)]) == sourceWindow)
        let selectAllLine = CGRect(x: 90, y: 860, width: 180, height: 18)
        let selectAll = SelectionToolbarGeometry(selection: primary, firstLine: selectAllLine,
            lastLine: CGRect(x: 120, y: 80, width: 115, height: 18), lineHeight: 18, multiline: true)
        guard case let .show(selectAllCard, _) = resolve(selectAll, cursor: cursor, window: primary) else { fatalError() }
        precondition(primary.contains(selectAllCard) && !selectAllCard.intersects(selectAllLine))
        precondition(resolve(oneLine, cursor: cursor, menu: .open(nil)) == .waitForMenuClose)
        precondition(resolve(oneLine, cursor: cursor, menu: .unknown) == .reverifyMenu)
        precondition(resolve(oneLine, cursor: cursor, menu: .unknown, retries: 0) == .hide)
        guard case let .show(avoiding, _) = resolve(oneLine, cursor: cursor, menu: .open(expected)) else { fatalError() }
        precondition(!avoiding.intersects(expected))
        let narrow = CGRect(x: -960, y: 1000, width: 215, height: 220)
        guard case let .show(folded, 1) = resolve(oneLine, cursor: cursor, screens: [narrow]) else { fatalError() }
        precondition(narrow.insetBy(dx: 8, dy: 8).contains(folded))
        let tiny = CGRect(x: -900, y: 1000, width: 55, height: 100)
        precondition(resolve(oneLine, cursor: cursor, screens: [tiny]) == .hide)
        let edge = SelectionToolbarGeometry(selection: CGRect(x: 5, y: 865, width: 80, height: 15), lineHeight: 15, multiline: false)
        guard case let .show(clamped, _) = resolve(edge, cursor: .zero) else { fatalError() }
        precondition(clamped.minX == 8 && clamped.maxY == 856)

        // Cursor-fallback placement when text bounds are completely missing (TextAreaEmpty)
        let cursorPt = CGPoint(x: 420, y: 400)
        precondition(SelectionToolbarPlacement.resolve(
            geometry: missing, window: sourceWindow, cursor: cursorPt, gesture: .drag(.down),
            menu: .closed, screens: screens, sizes: sizes, unknownRetriesRemaining: 0,
            allowCursorFallback: false
        ) == .hide)
        guard case let .show(fbDown, _) = SelectionToolbarPlacement.resolve(
            geometry: missing, window: sourceWindow, cursor: cursorPt, gesture: .drag(.down),
            menu: .closed, screens: screens, sizes: sizes, unknownRetriesRemaining: 0,
            allowCursorFallback: true
        ) else { fatalError() }
        precondition(fbDown.maxY < cursorPt.y)
        guard case let .show(fbUp, _) = SelectionToolbarPlacement.resolve(
            geometry: missing, window: sourceWindow, cursor: cursorPt, gesture: .drag(.up),
            menu: .closed, screens: screens, sizes: sizes, unknownRetriesRemaining: 0,
            allowCursorFallback: true
        ) else { fatalError() }
        precondition(fbUp.minY > cursorPt.y)
        guard case let .show(fbMulti, _) = SelectionToolbarPlacement.resolve(
            geometry: missing, window: sourceWindow, cursor: cursorPt, gesture: .multipleClick,
            menu: .closed, screens: screens, sizes: sizes, unknownRetriesRemaining: 0,
            allowCursorFallback: true
        ) else { fatalError() }
        precondition(fbMulti.minY > cursorPt.y)
        precondition(SelectionToolbarPlacement.resolve(
            geometry: missing, window: sourceWindow, cursor: CGPoint(x: 900, y: 400), gesture: .drag(.down),
            menu: .closed, screens: screens, sizes: sizes, unknownRetriesRemaining: 0,
            allowCursorFallback: true
        ) == .hide)
        precondition(SelectionToolbarPlacement.resolve(
            geometry: oneLine, window: sourceWindow, cursor: cursor, gesture: .drag(.level),
            menu: .closed, screens: screens, sizes: sizes, unknownRetriesRemaining: 0,
            allowCursorFallback: true
        ) == .hide)
        print("PASS primary coordinates, distance, drag directions, keyboard fallback, menu states and overflow")
    }
}
