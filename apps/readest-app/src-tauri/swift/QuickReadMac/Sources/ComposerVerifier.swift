import ApplicationServices
import Foundation

struct ComposerVerifier {
    static let selectionArtifacts = CharacterSet(charactersIn: "\u{FFFC}\u{200B}\u{2060}\u{FEFF}")
    private static let ignoredReadbackCharacters = selectionArtifacts.union(CharacterSet(charactersIn:
        "\u{00AD}\u{200E}\u{200F}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"
    ))

    struct Evidence {
        var value: String?
        var range: String?
        var leaves: String?
        var completeTree = true

        var safelyEmpty: Bool {
            completeTree && (value != nil || range != nil) &&
                [value, range, leaves].compactMap { $0 }.allSatisfy {
                    $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                }
        }

        func matches(_ prompt: String) -> Bool {
            let expected = normalize(prompt)
            let direct = [value, range].compactMap { $0 }.map(normalize).filter { !$0.isEmpty }
            guard !expected.isEmpty else { return false }
            if !direct.isEmpty { return direct.allSatisfy { $0.utf16.elementsEqual(expected.utf16) } }
            return completeTree && leaves.map { normalize($0).utf16.elementsEqual(expected.utf16) } == true
        }
    }

    static func normalize(_ text: String) -> String {
        let spacing = text.precomposedStringWithCanonicalMapping
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\u{2028}", with: "\n")
            .replacingOccurrences(of: "\u{2029}", with: "\n")
            .replacingOccurrences(of: "\u{00A0}", with: " ")
            .replacingOccurrences(of: "\u{2007}", with: " ")
            .replacingOccurrences(of: "\u{202F}", with: " ")
        return spacing.components(separatedBy: ignoredReadbackCharacters).joined()
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static let pollOffsets: [Double] = [0.1, 0.22, 0.4, 0.65] + (1...9).map { 0.65 + Double($0) * 0.2 } + [2.5]

    enum Decision: Equatable { case abort, wait, filled, submit, unverified }

    static func decide(_ evidence: Evidence, prompt: String, stillTarget: Bool, submit: Bool,
                       expired: Bool) -> Decision {
        guard stillTarget else { return .abort }
        if evidence.matches(prompt) { return submit ? .submit : .filled }
        return expired ? .unverified : .wait
    }

    static func text(_ value: Any?) -> String? {
        (value as? String) ?? (value as? NSAttributedString)?.string
    }

    static func read(_ input: AXUIElement) -> Evidence {
        read(input, attribute: attribute, children: { node in
            var value: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(node, "AXChildren" as CFString, &value)
            if status == .noValue || status == .attributeUnsupported { return [] }
            guard status == .success else { return nil }
            return value as? [AXUIElement]
        }, rangeValue: { input, count in
            var range = CFRange(location: 0, length: count)
            guard let parameter = AXValueCreate(.cfRange, &range) else { return nil }
            var result: CFTypeRef?
            guard AXUIElementCopyParameterizedAttributeValue(input, "AXStringForRange" as CFString,
                                                              parameter, &result) == .success else { return nil }
            return result
        })
    }

    static func read<Node>(_ input: Node, attribute: (Node, String) -> Any?,
                           children: (Node) -> [Node]?, rangeValue: (Node, Int) -> Any?) -> Evidence {
        let value = text(attribute(input, "AXValue"))
        let count = attribute(input, "AXNumberOfCharacters") as? Int
        var rangeText: String?
        if let count, (0...200_000).contains(count) {
            if count == 0 { rangeText = "" }
            else if let string = text(rangeValue(input, count)), string.utf16.count == count,
                    attribute(input, "AXNumberOfCharacters") as? Int == count {
                rangeText = string
            }
        }
        let placeholder = text(attribute(input, "AXPlaceholderValue"))
        var budget = 180
        let deadline = DispatchTime.now() + 0.16
        var complete = true
        func readLeaves(_ node: Node, root: Bool = false) -> String {
            guard budget > 0, DispatchTime.now() < deadline else { complete = false; return "" }
            budget -= 1
            let role = attribute(node, "AXRole") as? String ?? ""
            if !root {
                guard !role.isEmpty else { complete = false; return "" }
                let subrole = (attribute(node, "AXSubrole") as? String ?? "").lowercased()
                if ["AXButton", "AXMenu", "AXMenuItem", "AXImage", "AXPopUpButton"].contains(role) ||
                    subrole.contains("suggestion") || subrole.contains("placeholder") ||
                    attribute(node, "AXHidden") as? Bool == true { return "" }
            }
            guard let children = children(node) else { complete = false; return "" }
            if !children.isEmpty {
                var parts: [String] = []
                for child in children {
                    parts.append(readLeaves(child))
                    if !complete { break }
                }
                return parts.joined(separator: role == "AXWebArea" ? "\n" : "")
                    + (role == "AXParagraph" ? "\n" : "")
            }
            guard !root, role == "AXStaticText" else { return "" }
            guard let string = text(attribute(node, "AXValue")) ?? text(attribute(node, "AXTitle")) else {
                complete = false
                return ""
            }
            return string == placeholder && value?.isEmpty != false && (count ?? 0) == 0 ? "" : string
        }
        let leaves = readLeaves(input, root: true)
        if let count, count > 0, rangeText == nil, value?.utf16.count != count, leaves.utf16.count != count {
            complete = false
        }
        return Evidence(value: value, range: rangeText, leaves: leaves, completeTree: complete)
    }

    static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }
}
