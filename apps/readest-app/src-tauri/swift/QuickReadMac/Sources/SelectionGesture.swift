import AppKit
import Carbon

enum SelectionGesture: Equatable {
    case drag(SelectionDragDirection)
    case multipleClick
    case shiftClick
    case rightClick
    case keyboard

    var isMouse: Bool { self != .keyboard }
    var direction: SelectionDragDirection {
        if case .drag(let direction) = self { return direction }
        return .level
    }

    static func mouse(start: CGPoint, end: CGPoint, maximumDisplacement: CGFloat, clickCount: Int,
                      shift: Bool, right: Bool, sameSource: Bool) -> Self? {
        guard sameSource else { return nil }
        if right { return .rightClick }
        let dy = end.y - start.y
        // In particular, sub-6 pt single-character micro-drags do not qualify.
        if max(maximumDisplacement, hypot(end.x - start.x, dy)) >= 6 {
            return .drag(dy >= 4 ? .up : dy <= -4 ? .down : .level)
        }
        if shift { return .shiftClick }
        return clickCount >= 2 ? .multipleClick : nil
    }

    static func isKeyboardSelection(keyCode: UInt16, modifiers: NSEvent.ModifierFlags) -> Bool {
        let modifiers = modifiers.intersection([.command, .control, .option, .shift])
        if keyCode == UInt16(kVK_ANSI_A) { return modifiers == [.command] }
        let arrows = [kVK_LeftArrow, kVK_RightArrow, kVK_DownArrow, kVK_UpArrow]
        return modifiers.contains(.shift) && !modifiers.contains(.control) && arrows.contains(Int(keyCode))
    }

    func verifies(hasText: Bool, hasMouseBounds: Bool, hasRangeDelta: Bool, hasPriorSelection: Bool,
                  mouseInsideWebFallback: Bool, hasNoBounds: Bool = false,
                  menuBarCopyEnabled: Bool? = nil, cursorInsideWindow: Bool = true) -> Bool {
        guard hasText else { return false }
        if isMouse && !mouseInsideWebFallback { return false }
        if isMouse && !hasMouseBounds {
            let canUseCursorFallback = hasNoBounds && cursorInsideWindow && menuBarCopyEnabled != false &&
                (self == .rightClick ? hasPriorSelection : hasRangeDelta)
            guard canUseCursorFallback else { return false }
        }
        if self == .shiftClick { return hasRangeDelta }
        if self == .rightClick { return hasPriorSelection }
        return true
    }
}

struct SelectionRole {
    let role: String
    var subrole: String = ""
    var editable = false

    var secure: Bool { role == "AXSecureTextField" || subrole == "AXSecureTextField" }

    private static let controls: Set<String> = [
        "AXButton", "AXTab", "AXMenu", "AXMenuItem", "AXToolbar", "AXImage", "AXRadioButton", "AXPopUpButton",
    ]
    private static let strictRows: Set<String> = ["AXRow", "AXOutlineRow"]
    private static let rows: Set<String> = ["AXRow", "AXOutlineRow", "AXList"]
    private static let text: Set<String> = ["AXStaticText", "AXTextArea", "AXTextField", "AXSearchField"]

    /// Paths start at the element itself. A verified text descendant can live in a row or list.
    static func allows(hit: [Self], focus: [Self], provider: [Self], isMouse: Bool) -> Bool {
        guard let source = provider.first, !(hit + focus + provider).contains(where: { $0.secure }) else { return false }
        if provider.contains(where: { controls.contains($0.role) }) || rows.contains(source.role) { return false }
        if isMouse && hit.contains(where: { controls.contains($0.role) }) { return false }
        let hitWithinText = hit.prefix { !rows.contains($0.role) }.contains { text.contains($0.role) || $0.editable }
        let inWebListProse = source.role == "AXWebArea" &&
            hit.contains(where: { $0.role == "AXWebArea" }) &&
            hit.first.map { !rows.contains($0.role) } == true &&
            !hit.contains(where: { strictRows.contains($0.role) })
        if isMouse && hit.contains(where: { rows.contains($0.role) }) && !hitWithinText && !inWebListProse { return false }
        if let focused = focus.first, controls.contains(focused.role) || rows.contains(focused.role) {
            return isMouse && hitWithinText
        }
        return true
    }

    /// Prefer `AXWebArea` ahead of non-editable leaf text/group nodes so multi-span web selections
    /// (bold, links, inline code, paragraphs) read full text and marker bounds, while editable web
    /// inputs (`<textarea>`, `<input>`) still keep priority over `AXWebArea`.
    static func shouldPrioritizeWebArea(hit: [Self]) -> Bool {
        guard hit.contains(where: { $0.role == "AXWebArea" }) else { return false }
        let beforeWeb = hit.prefix { $0.role != "AXWebArea" }
        let inputs: Set<String> = ["AXTextArea", "AXTextField", "AXSearchField"]
        return !beforeWeb.contains(where: { inputs.contains($0.role) || $0.editable })
    }

    static func shouldInvalidateOnFocusChange(pressCaptureInFlight: Bool, matchesKnownIdentity: Bool) -> Bool {
        !pressCaptureInFlight && !matchesKnownIdentity
    }
}

struct SelectionReverification {
    let generation: UInt64
    private(set) var remaining = 3

    mutating func beginCheck(generation: UInt64) -> Bool {
        guard self.generation == generation, remaining > 0 else { return false }
        remaining -= 1
        return true
    }

    func acceptsDelta(generation: UInt64, changed: Bool) -> Bool {
        self.generation == generation && changed
    }
}
