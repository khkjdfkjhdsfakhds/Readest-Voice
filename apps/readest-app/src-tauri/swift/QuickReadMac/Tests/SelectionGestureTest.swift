import AppKit
import Carbon

@main struct SelectionGestureTest {
    static func main() {
        let start = CGPoint(x: 80, y: 110)
        func mouse(_ distance: CGFloat = 0, clicks: Int = 1, shift: Bool = false,
                   right: Bool = false, sameSource: Bool = true) -> SelectionGesture? {
            SelectionGesture.mouse(start: start, end: start, maximumDisplacement: distance,
                                   clickCount: clicks, shift: shift, right: right, sameSource: sameSource)
        }
        precondition(mouse() == nil)
        precondition(mouse(5.99) == nil && mouse(6) == .drag(.level))
        precondition(mouse(100, sameSource: false) == nil)
        precondition(mouse(clicks: 2) == .multipleClick && mouse(clicks: 3) == .multipleClick)
        precondition(mouse(shift: true) == .shiftClick && mouse(right: true) == .rightClick)
        func verifies(_ gesture: SelectionGesture, text: Bool = true, bounds: Bool = true,
                      delta: Bool = true, prior: Bool = true, insideWeb: Bool = true) -> Bool {
            gesture.verifies(hasText: text, hasMouseBounds: bounds, hasRangeDelta: delta,
                             hasPriorSelection: prior, mouseInsideWebFallback: insideWeb)
        }
        precondition(!verifies(.multipleClick, text: false) && !verifies(.multipleClick, bounds: false))
        precondition(verifies(.multipleClick) && !verifies(.shiftClick, delta: false) && verifies(.shiftClick))
        precondition(!verifies(.rightClick, prior: false) && verifies(.rightClick))
        precondition(!verifies(.drag(.down), insideWeb: false) && verifies(.keyboard, bounds: false, insideWeb: false))
        precondition(!verifies(.keyboard, text: false))
        // TextAreaEmpty cursor-fallback gating
        precondition(SelectionGesture.drag(.down).verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true, menuBarCopyEnabled: true, cursorInsideWindow: true
        ))
        precondition(SelectionGesture.multipleClick.verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true, menuBarCopyEnabled: nil, cursorInsideWindow: true
        ))
        precondition(!SelectionGesture.drag(.down).verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: false, menuBarCopyEnabled: true, cursorInsideWindow: true
        ))
        precondition(!SelectionGesture.drag(.down).verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: false, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true, menuBarCopyEnabled: true, cursorInsideWindow: true
        ))
        precondition(!SelectionGesture.drag(.down).verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true, menuBarCopyEnabled: false, cursorInsideWindow: true
        ))
        precondition(!SelectionGesture.drag(.down).verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true, menuBarCopyEnabled: true, cursorInsideWindow: false
        ))
        precondition(!SelectionGesture.rightClick.verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true, menuBarCopyEnabled: true, cursorInsideWindow: true
        ))
        precondition(SelectionGesture.rightClick.verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: false, hasPriorSelection: true,
            mouseInsideWebFallback: true, hasNoBounds: true, menuBarCopyEnabled: true, cursorInsideWindow: true
        ))
        precondition(SelectionGesture.isKeyboardSelection(keyCode: UInt16(kVK_ANSI_A), modifiers: [.command]))
        for arrow in [kVK_LeftArrow, kVK_RightArrow, kVK_UpArrow, kVK_DownArrow] {
            precondition(SelectionGesture.isKeyboardSelection(keyCode: UInt16(arrow), modifiers: [.shift]))
            precondition(!SelectionGesture.isKeyboardSelection(keyCode: UInt16(arrow), modifiers: []))
        }
        for key in [kVK_ANSI_C, kVK_ANSI_V, kVK_Space, kVK_Return] {
            precondition(!SelectionGesture.isKeyboardSelection(keyCode: UInt16(key), modifiers: [.command]))
        }
        let row = SelectionRole(role: "AXRow")
        let list = SelectionRole(role: "AXList")
        let table = SelectionRole(role: "AXTable")
        let cell = SelectionRole(role: "AXCell", editable: true)
        let text = SelectionRole(role: "AXStaticText")
        let area = SelectionRole(role: "AXTextArea")
        let field = SelectionRole(role: "AXTextField")
        let group = SelectionRole(role: "AXGroup")
        let editableGroup = SelectionRole(role: "AXGroup", editable: true)
        let listMarker = SelectionRole(role: "AXListMarker")
        let web = SelectionRole(role: "AXWebArea")
        let secure = SelectionRole(role: "AXTextField", subrole: "AXSecureTextField")
        precondition(!SelectionRole.allows(hit: [row, list], focus: [field], provider: [field], isMouse: true))
        precondition(!SelectionRole.allows(hit: [group, row], focus: [row], provider: [web], isMouse: true))
        precondition(SelectionRole.allows(hit: [text, group, row, list], focus: [row], provider: [text, group, row], isMouse: true))
        precondition(SelectionRole.allows(hit: [group, cell, row, table], focus: [field], provider: [cell, row, table], isMouse: true))
        precondition(SelectionRole.allows(hit: [group, web], focus: [group, web], provider: [web], isMouse: true))
        precondition(!SelectionRole.allows(hit: [field], focus: [secure], provider: [web], isMouse: false))
        // Deep Chrome bullet list (<ul><li>) prose & margins/markers inside AXWebArea
        let deepChromeBullet = [text, group, list] + Array(repeating: group, count: 12) + [web]
        precondition(SelectionRole.allows(hit: deepChromeBullet, focus: [web], provider: [web], isMouse: true))
        precondition(SelectionRole.allows(hit: [group, list, group, web], focus: [web], provider: [web], isMouse: true))
        precondition(SelectionRole.allows(hit: [listMarker, group, list, web], focus: [web], provider: [web], isMouse: true))
        precondition(SelectionRole.allows(hit: [text, group, row, list, web], focus: [web], provider: [web], isMouse: true))
        // Sidebar rows / raw AXList / non-web AXList remain strictly blocked
        precondition(!SelectionRole.allows(hit: [group, row, list, web], focus: [row], provider: [web], isMouse: true))
        precondition(!SelectionRole.allows(hit: [list, group, web], focus: [web], provider: [web], isMouse: true))
        precondition(!SelectionRole.allows(hit: [group, list], focus: [field], provider: [field], isMouse: true))
        // WebArea candidate ordering vs editable web inputs & focus invalidation race guard
        precondition(SelectionRole.shouldPrioritizeWebArea(hit: [text, group, list, web]))
        precondition(SelectionRole.shouldPrioritizeWebArea(hit: [group, web]))
        precondition(!SelectionRole.shouldPrioritizeWebArea(hit: [area, group, web]))
        precondition(!SelectionRole.shouldPrioritizeWebArea(hit: [field, web]))
        precondition(!SelectionRole.shouldPrioritizeWebArea(hit: [editableGroup, web]))
        precondition(!SelectionRole.shouldPrioritizeWebArea(hit: [text, group]))
        precondition(!SelectionRole.shouldInvalidateOnFocusChange(pressCaptureInFlight: true, matchesKnownIdentity: false))
        precondition(!SelectionRole.shouldInvalidateOnFocusChange(pressCaptureInFlight: false, matchesKnownIdentity: true))
        precondition(SelectionRole.shouldInvalidateOnFocusChange(pressCaptureInFlight: false, matchesKnownIdentity: false))
        for role in ["AXRow", "AXOutlineRow", "AXButton", "AXTab", "AXMenuItem", "AXList",
                     "AXToolbar", "AXImage", "AXRadioButton", "AXPopUpButton"] {
            precondition(!SelectionRole.allows(hit: [SelectionRole(role: role)], focus: [field], provider: [field], isMouse: true))
            precondition(!SelectionRole.allows(hit: [text], focus: [field], provider: [SelectionRole(role: role)], isMouse: true))
        }
        var check = SelectionReverification(generation: 10)
        // A new single click revokes the earlier generation even when AX reports actual changed text later.
        precondition(!check.beginCheck(generation: 11) && !check.acceptsDelta(generation: 11, changed: true))
        precondition(check.beginCheck(generation: 10) && !check.acceptsDelta(generation: 10, changed: false))
        precondition(check.beginCheck(generation: 10) && check.acceptsDelta(generation: 10, changed: true))
        precondition(check.beginCheck(generation: 10) && !check.beginCheck(generation: 10))
        print("PASS mouse and keyboard qualification, QQ roles, secure fields, and bounded AX verification")
    }
}
