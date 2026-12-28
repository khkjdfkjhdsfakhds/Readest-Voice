import CoreGraphics
import Foundation

@main struct ComposerVerifierTest {
    private struct Node {
        var attributes: [String: Any]
        var children: [Node]? = []
        var range: String?
    }

    static func main() {
        let shortcutFlags = GeminiRouter.menuShortcutFlags
        precondition(shortcutFlags(10) == [.maskAlternate])
        precondition(shortcutFlags(0) == [.maskCommand])
        precondition(shortcutFlags(1) == [.maskCommand, .maskShift])
        precondition(shortcutFlags(12) == [.maskControl])
        precondition(shortcutFlags(8) == nil)
        precondition(shortcutFlags(9) == nil)
        precondition(shortcutFlags(16) == nil)

        let isTargetActive = GeminiRouter.isTargetActive
        precondition(isTargetActive(101, 202, true, true), "Mini Chat can own AX focus while the source app stays frontmost")
        precondition(!isTargetActive(101, 202, true, false), "Mini Chat must stop when it loses AX focus")
        precondition(!isTargetActive(101, 202, false, true), "A regular window requires workspace foreground ownership")
        precondition(isTargetActive(202, 202, false, false), "The workspace foreground PID is sufficient for a regular window")
        precondition(isTargetActive(202, 202, true, false), "Mini Chat can also own the workspace foreground")
        precondition(!isTargetActive(nil, 202, false, true), "Missing workspace foreground ownership does not allow a regular window")

        typealias Evidence = ComposerVerifier.Evidence
        let prompt = "首段😺\n中段 A B\n\n尾段\n结尾"
        let value = "\r\n首段😺\r\n中段 A\u{00A0}B\r\r尾段\u{2028}结尾\u{2029}\n"
        precondition(ComposerVerifier.text(NSAttributedString(string: value)) == value)
        precondition(Evidence(value: value).matches(prompt))
        precondition(Evidence(value: "", range: value).matches(prompt))
        precondition(Evidence(value: "", leaves: value).matches(prompt))
        precondition(!Evidence(value: "", leaves: value, completeTree: false).matches(prompt))
        let family = "👨‍👩‍👧‍👦"
        let dirty = "\u{FEFF}Cafe\u{0301}\u{2007}甲\u{FFFC}乙\u{200B}\u{202F}丙\u{2060}\u{00AD}\n" +
            "\u{200E}\u{200F}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}" +
            "\u{2066}\u{2067}\u{2068}\u{2069}" + family + "\n丁"
        let clean = "Café 甲乙 丙\n" + family + "\n丁"
        precondition(ComposerVerifier.normalize(dirty).utf16.elementsEqual(clean.utf16))
        precondition(Evidence(value: clean).matches(dirty))
        precondition(Evidence(range: dirty).matches(clean))
        precondition(!Evidence(value: "Café 甲乙 丙\n" + family).matches(dirty))
        precondition(!Evidence(value: clean.replacingOccurrences(of: "乙", with: "")).matches(dirty))
        precondition(!Evidence(value: "Café 甲乙 丙\n👨👩👧👦\n丁").matches(dirty))
        precondition(!Evidence(value: "\u{FFFC}\u{200B}").safelyEmpty)
        for missing in ["首段😺\n尾段\n结尾", "首段😺\n中段 X Y\n\n尾段\n结尾", "首段😺", prompt + " extra"] {
            precondition(!Evidence(value: missing).matches(prompt))
        }
        precondition(!Evidence(value: prompt, range: "旧稿").matches(prompt))
        precondition(Evidence(value: " \n ", range: "", leaves: "").safelyEmpty)
        precondition(!Evidence(value: "", leaves: "旧稿").safelyEmpty)
        precondition(!Evidence(value: nil, range: nil, leaves: "").safelyEmpty)
        precondition(!Evidence(value: "", completeTree: false).safelyEmpty)
        precondition(!Evidence(value: "未发出").safelyEmpty)
        let decide = ComposerVerifier.decide
        precondition(decide(Evidence(value: value), prompt, true, true, false) == .submit)
        precondition(decide(Evidence(value: value), prompt, true, false, false) == .filled)
        precondition(decide(Evidence(value: value), prompt, false, true, false) == .abort)
        precondition(decide(Evidence(), prompt, true, true, false) == .wait)
        precondition(decide(Evidence(), prompt, true, true, true) == .unverified)
        precondition(Array(ComposerVerifier.pollOffsets.prefix(4)) == [0.1, 0.22, 0.4, 0.65])
        precondition(ComposerVerifier.pollOffsets.last == 2.5)
        let staticText = Node(attributes: ["AXRole": "AXStaticText", "AXValue": "首段😺"])
        let editor = Node(attributes: ["AXRole": "AXTextArea", "AXValue": "", "AXNumberOfCharacters": value.utf16.count],
                          children: [staticText], range: value)
        var lengths: [Int] = []
        let rangeEvidence = ComposerVerifier.read(editor, attribute: { $0.attributes[$1] }, children: { $0.children },
                                                 rangeValue: { lengths.append($1); return $0.range })
        precondition(lengths == [value.utf16.count] && rangeEvidence.matches(prompt))
        let hidden = Node(attributes: ["AXRole": "AXStaticText", "AXHidden": true, "AXValue": "hidden"])
        let button = Node(attributes: ["AXRole": "AXButton"], children: [staticText])
        let suggestion = Node(attributes: ["AXRole": "AXGroup", "AXSubrole": "AXSuggestion"], children: [staticText])
        let placeholder = Node(attributes: ["AXRole": "AXStaticText", "AXValue": "Ask Gemini"])
        let paragraph = Node(attributes: ["AXRole": "AXParagraph", "AXValue": "首段😺"], children: [staticText])
        var tree = Node(attributes: ["AXRole": "AXTextArea", "AXValue": "", "AXPlaceholderValue": "Ask Gemini"],
                        children: [placeholder, hidden, button, suggestion])
        func readTree() -> Evidence {
            ComposerVerifier.read(tree, attribute: { $0.attributes[$1] }, children: { $0.children }, rangeValue: { _, _ in nil })
        }
        precondition(readTree().safelyEmpty)
        tree.children?.append(paragraph)
        tree.children?.append(Node(attributes: ["AXRole": "AXStaticText", "AXValue": "第二段"]))
        precondition(readTree().matches("首段😺\n第二段") && !readTree().safelyEmpty)
        tree.children = nil
        precondition(!readTree().safelyEmpty)
        print("PASS Gemini full readback, draft protection, polling, submit and Mini Chat focus changes")
    }
}
