import AppKit
import ApplicationServices
import Foundation

@_silgen_name("AXTextMarkerRangeGetTypeID")
private func axTextMarkerRangeGetTypeID() -> CFTypeID

@_silgen_name("AXTextMarkerRangeCopyStartMarker")
private func axTextMarkerRangeCopyStartMarker(_ range: CFTypeRef) -> Unmanaged<AnyObject>?

@_silgen_name("AXTextMarkerRangeCopyEndMarker")
private func axTextMarkerRangeCopyEndMarker(_ range: CFTypeRef) -> Unmanaged<AnyObject>?

// MARK: - Pure Testable AX Snapshot Model
// Decouples extraction, filtering, reply-boundary slicing, and UTF-16 offset
// math from live AXUIElement IPC so all tricky cases are unit-tested cleanly.

public struct AXNodeSnapshot {
    public var id: String
    public var role: String
    public var subrole: String
    public var title: String
    public var description: String
    public var value: String
    public var domClasses: [String]
    public var frame: CGRect
    public var isEditable: Bool
    public var isSecure: Bool
    public var isSelectedTextContainer: Bool
    public var children: [AXNodeSnapshot]
    public var identifier: String
    public var rawChildCount: Int
    var element: AXUIElement?
    var clipElements: [AXUIElement] = []

    public init(
        id: String = UUID().uuidString,
        role: String,
        subrole: String = "",
        title: String = "",
        description: String = "",
        value: String = "",
        domClasses: [String] = [],
        frame: CGRect = .zero,
        isEditable: Bool = false,
        isSecure: Bool = false,
        isSelectedTextContainer: Bool = false,
        children: [AXNodeSnapshot] = [],
        identifier: String = "",
        rawChildCount: Int = 0
    ) {
        self.id = id
        self.role = role
        self.subrole = subrole
        self.title = title
        self.description = description
        self.value = value
        self.domClasses = domClasses
        self.frame = frame
        self.isEditable = isEditable
        self.isSecure = isSecure
        self.isSelectedTextContainer = isSelectedTextContainer
        self.children = children
        self.identifier = identifier
        self.rawChildCount = rawChildCount
    }
}

public struct AXCollectedTurn {
    public var key: String
    public var role: String // "assistant" | "user" | "unknown"
    public var blocks: [ExtractedBlock]
    public var fullText: String
    public var partialWarning: Bool
}

public struct AXExtractionOutput {
    public var blocks: [ExtractedBlock]
    public var slicedText: String
    public var hasNextReply: Bool
    public var nextReplyKey: String?
    public var partialWarning: Bool
    public var confidence: String // "high" | "medium" | "low" | "selection_only"
    public var candidates: [QuickReadCandidate]?
    var followSource: QuickReadHighlightSource? = nil
    var resolvedAnchorElement: AXUIElement? = nil
}

// MARK: - Shared Pure Rules (tested directly via Swift unit tests)

public enum AXExtractionRules {
    public static let knownElectronBundles: Set<String> = [
        "com.google.antigravity",
        "com.deepseek.dsh",
        "com.openai.codex",
        "com.anthropic.claudefordesktop",
    ]

    public static let knownBrowserBundles: Set<String> = [
        "com.google.Chrome",
        "com.google.Chrome.canary",
        "com.google.Chrome.beta",
        "com.google.Chrome.dev",
        "com.microsoft.edgemac",
        "com.microsoft.edgemac.Beta",
        "com.microsoft.edgemac.Dev",
        "com.microsoft.edgemac.Canary",
        "com.brave.Browser",
        "com.brave.Browser.beta",
        "com.brave.Browser.nightly",
        "company.thebrowser.Browser",
        "company.thebrowser.dia",
        "org.chromium.Chromium",
        "com.vivaldi.Vivaldi",
        "com.operasoftware.Opera",
        "com.operasoftware.OperaGX",
        "com.operasoftware.OperaAir",
        "ai.perplexity.comet",
        "com.openai.atlas",
        "org.mozilla.firefox",
        "org.mozilla.firefoxdeveloperedition",
        "org.mozilla.nightly",
        "app.zen-browser.zen",
    ]

    public static let terminalBundles: Set<String> = [
        "com.apple.Terminal",
        "com.googlecode.iterm2",
        "com.mitchellh.ghostty",
        "dev.warp.Warp-Stable",
        "net.kovidgoyal.kitty",
        "org.alacritty",
    ]

    /// True ONLY for explicit screen-reader-only hidden classes or true zero-size containers.
    /// IMPORTANT: Chromium clips off-screen scrolled-above real prose to `height == 1`,
    /// so we NEVER reject nodes solely because `frame.height <= 1`!
    public static func isHiddenNode(_ node: AXNodeSnapshot) -> Bool {
        let lowerClasses = Set(node.domClasses.map { $0.lowercased() })
        if lowerClasses.contains("sr-only") || lowerClasses.contains("visually-hidden") {
            return true
        }
        if node.domClasses.contains(where: { $0.contains("sr-only") }) {
            return true
        }
        // Only treat truly 0x0 leaf text nodes as hidden when they carry zero layout dimensions
        if node.role == "AXStaticText" && node.frame != .zero && node.frame.width == 0 && node.frame.height == 0 {
            return true
        }
        return false
    }

    public static func isExcludedRole(_ node: AXNodeSnapshot) -> Bool {
        if node.isSecure { return true }
        switch node.role {
        case "AXButton", "AXPopUpButton", "AXMenuButton", "AXCheckBox", "AXRadioButton",
             "AXSlider", "AXSplitter", "AXScrollBar", "AXToolbar", "AXTabGroup",
             "AXListMarker", "AXImage", "AXTextField", "AXComboBox", "AXSearchField",
             "AXMenu", "AXMenuBar", "AXMenuItem":
            return true
        case "AXTextArea":
            return node.isEditable
        default:
            break
        }
        switch node.subrole {
        case "AXLandmarkNavigation", "AXLandmarkBanner", "AXLandmarkContentInfo",
             "AXLandmarkComplementary", "AXLandmarkSearch", "AXToggleButton":
            return true
        default:
            return false
        }
    }

    /// Detects message action toolbars (copy / thumbs-up / regenerate / timestamp) inside `AXFieldset`
    /// without blindly throwing away arbitrary fieldsets that contain prose.
    public static func isActionToolbarFieldset(_ node: AXNodeSnapshot) -> Bool {
        guard node.subrole == "AXFieldset" || node.domClasses.contains("toast-viewport") else {
            return false
        }
        if node.domClasses.contains("toast-viewport") { return true }
        var controlCount = 0
        var proseCharCount = 0
        for child in node.children {
            if ["AXButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXMenuButton"].contains(child.role) {
                controlCount += 1
            } else if child.role == "AXStaticText" {
                proseCharCount += child.value.trimmingCharacters(in: .whitespacesAndNewlines).count
            }
        }
        // Toolbar has >= 2 buttons/toggles and only short label/timestamp text (<= 40 chars).
        return controlCount >= 2 && proseCharCount <= 40
    }

    public static func isUserBubble(_ node: AXNodeSnapshot, bundleId: String) -> Bool {
        if bundleId == "com.google.antigravity" {
            return node.domClasses.contains(where: { $0.contains("agy-user-bubble") })
        }
        if bundleId == "com.openai.codex" {
            return node.domClasses.contains(where: { $0.contains("bg-user-message") || $0.contains("text-user-message") })
        }
        let lowerClasses = node.domClasses.joined(separator: " ").lowercased()
        return lowerClasses.contains("user-bubble")
            || lowerClasses.contains("user-message")
            || lowerClasses.contains("bg-user-message")
            || node.description.lowercased().contains("user message")
            || node.title.lowercased().contains("you said")
    }

    public static func isFooterOrComposer(_ node: AXNodeSnapshot) -> Bool {
        let lower = node.domClasses.joined(separator: " ").lowercased()
        if lower.contains("footer-") || lower.contains("shiftwithtranscript") || lower.contains("toast-viewport") {
            return true
        }
        if node.domClasses.contains(where: { $0 == "sticky" || $0 == "h-0" }) && node.children.count <= 1 {
            return true
        }
        return false
    }

    /// Skips standalone short timestamps (`2h ago`, `5m ago`, `刚刚`, `23:27`, `昨天 23:27`)
    /// or muted timestamp groups without touching normal prose sentences.
    public static func isStandaloneMetadataTimestamp(_ node: AXNodeSnapshot) -> Bool {
        let lowerClasses = node.domClasses.joined(separator: " ").lowercased()
        let text = collectRawTextForCheck(node).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty && text.count <= 20 else { return false }
        if lowerClasses.contains("text-tertiary") || lowerClasses.contains("text-muted") {
            return true
        }
        let patterns = [
            #"^\d{1,2}:\d{2}$"#,
            #"^\d+\s*(?:s|m|h|d|w|sec|min|hr|day|wk)s?\s*ago$"#,
            #"^\d+\s*(?:秒|分钟|小时|天|周)前$"#,
            #"^(?:刚刚|刚才|今天|昨天|前天)(?:\s*\d{1,2}:\d{2})?$"#,
            #"^(?:just now|yesterday|today)(?:\s*\d{1,2}:\d{2})?$"#,
        ]
        for p in patterns {
            if text.range(of: p, options: [.regularExpression, .caseInsensitive]) != nil {
                return true
            }
        }
        return false
    }

    private static func collectRawTextForCheck(_ node: AXNodeSnapshot) -> String {
        if node.children.isEmpty { return node.value }
        return node.children.map { collectRawTextForCheck($0) }.joined()
    }

    /// Classifies an `sr-only` heading as a turn role marker ("user" | "assistant" | nil).
    public static func classifySrOnlyTurnHeading(_ node: AXNodeSnapshot) -> String? {
        let text = (node.children.map(\.value).joined() + " " + node.title)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard !text.isEmpty else { return nil }
        // Ignore transcript container landmarks like "对话日志"
        if text.contains("对话日志") || text.contains("transcript") || text.contains("conversation log") {
            return nil
        }
        if text.contains("您说") || text.contains("你说") || text.contains("用户")
            || text.contains("you said") || text.contains("user message") || text == "user" {
            return "user"
        }
        if text.contains("智能体说") || text.contains("助手") || text.contains("回复")
            || text.contains("assistant") || text.contains("model") || text.contains("codex")
            || text.contains("chatgpt") || text.contains("agent said") {
            return "assistant"
        }
        return nil
    }

    /// Detects short inline code vs multi-line/long code block.
    public static func isCodeGroup(_ node: AXNodeSnapshot) -> Bool {
        node.subrole == "AXCodeStyleGroup"
            || node.domClasses.contains(where: { $0 == "hljs" || $0.hasPrefix("language-") || $0 == "code-block" })
    }

    public static func isMultiLineCodeBlock(_ node: AXNodeSnapshot, text: String) -> Bool {
        if node.domClasses.contains(where: { $0.hasPrefix("language-") || $0 == "hljs" || $0 == "code-block" || $0 == "monaco-editor" }) {
            return true
        }
        let lineCount = text.split(separator: "\n", omittingEmptySubsequences: false).count
        if lineCount >= 3 { return true }
        if text.count > 80 && (text.contains("{") || text.contains(";") || text.contains("=>") || text.contains("def ")) {
            return true
        }
        // Short single-line inline code like `pnpm install` stays inline!
        if node.subrole == "AXCodeStyleGroup" && lineCount <= 1 && text.count <= 48 {
            return false
        }
        return lineCount >= 2 && text.count > 48
    }

    /// Collects leaf-only text from a node WITHOUT double-reading parent + child values.
    public static func collectInlineText(_ node: AXNodeSnapshot) -> String {
        if isHiddenNode(node) || isExcludedRole(node) || isActionToolbarFieldset(node) || isFooterOrComposer(node) {
            return ""
        }
        if node.children.isEmpty {
            if !node.value.isEmpty { return node.value }
            if node.role == "AXLink" {
                return node.title.isEmpty ? node.description : node.title
            }
            return ""
        }
        var out = ""
        for child in node.children {
            let chunk = collectInlineText(child)
            if !chunk.isEmpty {
                out += chunk
            }
        }
        if out.isEmpty && node.role == "AXLink" {
            return node.title.isEmpty ? node.description : node.title
        }
        if out.isEmpty && node.role == "AXTextArea" && !node.isEditable && !node.value.isEmpty && !hasAnyCollectableProseChild(node) {
            return node.value
        }
        return out
    }

    /// Flattens a container node into typed blocks using leaf-only text collection.
    public static func collectBlocks(from root: AXNodeSnapshot, into blocks: inout [ExtractedBlock], utf16Cursor: inout Int) {
        if isHiddenNode(root) || isExcludedRole(root) || isActionToolbarFieldset(root) || isFooterOrComposer(root) {
            return
        }
        if (root.role == "AXStaticText" || root.role == "AXGroup") && isStandaloneMetadataTimestamp(root) {
            return
        }
        if root.role == "AXHeading" {
            let txt = collectInlineText(root).trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty {
                appendBlock(kind: .heading, text: txt, node: root, isCodeBlock: false, into: &blocks, utf16Cursor: &utf16Cursor)
            }
            return
        }
        if isCodeGroup(root) {
            let txt = collectInlineText(root).trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty {
                let isBlock = isMultiLineCodeBlock(root, text: txt)
                appendBlock(
                    kind: isBlock ? .codeBlock : .inlineCode,
                    text: txt,
                    node: root,
                    isCodeBlock: isBlock,
                    into: &blocks,
                    utf16Cursor: &utf16Cursor
                )
            }
            return
        }
        if root.role == "AXGroup" && root.subrole == "AXCodeBlock" {
            let txt = collectInlineText(root).trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty {
                appendBlock(kind: .codeBlock, text: txt, node: root, isCodeBlock: true, into: &blocks, utf16Cursor: &utf16Cursor)
            }
            return
        }
        if root.role == "AXList" {
            for item in root.children {
                let txt = collectListItemText(item).trimmingCharacters(in: .whitespacesAndNewlines)
                if !txt.isEmpty {
                    appendBlock(kind: .listItem, text: txt, node: item, isCodeBlock: false, into: &blocks, utf16Cursor: &utf16Cursor)
                }
            }
            return
        }
        if isAllInlineGroup(root) {
            let txt = collectInlineText(root).trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty {
                let isBlock = txt.split(separator: "\n", omittingEmptySubsequences: false).count >= 4
                    && (txt.contains("{") || txt.contains("func ") || txt.contains("const ") || txt.contains("def "))
                appendBlock(
                    kind: isBlock ? .codeBlock : .paragraph,
                    text: txt,
                    node: root,
                    isCodeBlock: isBlock,
                    into: &blocks,
                    utf16Cursor: &utf16Cursor
                )
            }
            return
        }
        if (root.role == "AXStaticText" && root.children.isEmpty)
            || (root.role == "AXTextArea" && !root.isEditable
                && !root.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && (root.children.isEmpty || !hasAnyCollectableProseChild(root))) {
            let txt = root.value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty {
                let isBlock = txt.split(separator: "\n", omittingEmptySubsequences: false).count >= 3
                    && (txt.contains("{") || txt.contains(";") || txt.contains("import "))
                appendBlock(
                    kind: isBlock ? .codeBlock : .paragraph,
                    text: txt,
                    node: root,
                    isCodeBlock: isBlock,
                    into: &blocks,
                    utf16Cursor: &utf16Cursor
                )
            }
            return
        }
        for child in root.children {
            collectBlocks(from: child, into: &blocks, utf16Cursor: &utf16Cursor)
        }
    }

    private static func collectListItemText(_ item: AXNodeSnapshot) -> String {
        if isHiddenNode(item) || isExcludedRole(item) || isActionToolbarFieldset(item) {
            return ""
        }
        if item.children.isEmpty {
            return item.value
        }
        let joined = item.children.map { child -> String in
            if child.role == "AXList" {
                let nested = child.children.map { collectListItemText($0).trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                return nested.isEmpty ? "" : "\n" + nested.joined(separator: "\n")
            }
            return collectInlineText(child)
        }.joined()
        if joined.isEmpty && item.role == "AXTextArea" && !item.isEditable && !item.value.isEmpty && !hasAnyCollectableProseChild(item) {
            return item.value
        }
        return joined
    }

    static func exactTrimmedRange(raw: String, text: String) -> NSRange? {
        let original = raw as NSString
        let leading = original.rangeOfCharacter(from: CharacterSet.whitespacesAndNewlines.inverted)
        guard leading.location != NSNotFound else { return nil }
        let trailing = original.rangeOfCharacter(from: CharacterSet.whitespacesAndNewlines.inverted, options: .backwards)
        let range = NSRange(location: leading.location, length: NSMaxRange(trailing) - leading.location)
        guard original.substring(with: range).utf16.elementsEqual(text.utf16) else { return nil }
        return range
    }

    private static func inlineSourceSpans(_ node: AXNodeSnapshot, text: String) -> [QuickReadSourceSpan] {
        var fragments: [(node: AXNodeSnapshot, text: String)] = []
        func visit(_ element: AXNodeSnapshot) {
            guard !isHiddenNode(element), !isExcludedRole(element), !isActionToolbarFieldset(element), !isFooterOrComposer(element) else { return }
            if element.children.isEmpty
                || (element.role == "AXTextArea" && !element.isEditable
                    && !element.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && !hasAnyCollectableProseChild(element)) {
                let value = collectInlineText(element)
                if !value.isEmpty { fragments.append((element, value)) }
            } else {
                for child in element.children { visit(child) }
            }
        }
        visit(node)
        guard let trimmed = exactTrimmedRange(raw: fragments.map(\.text).joined(), text: text) else { return [] }
        var cursor = 0
        var spans: [QuickReadSourceSpan] = []
        for fragment in fragments {
            let origin = NSRange(location: cursor, length: fragment.text.utf16.count)
            cursor = NSMaxRange(origin)
            let intersection = NSIntersectionRange(trimmed, origin)
            guard intersection.length > 0, fragment.node.element != nil,
                  fragment.node.value.utf16.elementsEqual(fragment.text.utf16) else { continue }
            let start = intersection.location - origin.location
            spans.append(QuickReadSourceSpan(blockId: fragment.node.id, startUtf16: start, endUtf16: start + intersection.length,
                                             blockOffsetUtf16: intersection.location - trimmed.location))
        }
        return spans
    }

    static func appendBlock(
        kind: QuickReadBlockKind, text: String, node: AXNodeSnapshot, isCodeBlock: Bool,
        into blocks: inout [ExtractedBlock], utf16Cursor: inout Int
    ) {
        guard !text.isEmpty else { return }
        // A wrapper can expose a single textual leaf. Prefer that leaf only
        // when its structure identifies it unambiguously.
        var source = node
        while source.value.isEmpty, source.children.count == 1 { source = source.children[0] }
        let range = source.element == nil ? nil : exactTrimmedRange(raw: source.value, text: text)
        blocks.append(ExtractedBlock(kind: kind, text: text, isCodeBlock: isCodeBlock,
                                     blockId: range == nil ? node.id : source.id,
                                     startUtf16: range?.location, endUtf16: range.map(NSMaxRange),
                                     sourceSpans: range == nil ? inlineSourceSpans(node, text: text) : []))
        utf16Cursor += text.utf16.count + 1
    }

    public static func findMatchesWithContextScores(
        blocks: [ExtractedBlock],
        selectedText: String,
        precedingContext: String? = nil,
        followingContext: String? = nil,
        preferredBlockIndex: Int? = nil
    ) -> [(range: NSRange, blockIdx: Int, localOffsetUtf16: Int, score: Int)] {
        let needle = selectedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return [] }
        let joined = blocks.map(\.text).joined(separator: "\n")
        let nsJoined = joined as NSString

        var cursor = 0
        let joinedRanges = blocks.map { block -> NSRange in
            let range = NSRange(location: cursor, length: block.text.utf16.count)
            cursor = NSMaxRange(range) + 1
            return range
        }
        var matches: [(range: NSRange, blockIdx: Int, localOffsetUtf16: Int)] = []
        var searchRange = NSRange(location: 0, length: nsJoined.length)
        while searchRange.location < nsJoined.length {
            let found = nsJoined.range(of: needle, options: [], range: searchRange)
            if found.location == NSNotFound { break }
            let blockIdx = joinedRanges.firstIndex { found.location <= NSMaxRange($0) } ?? 0
            let localOffset = max(0, found.location - joinedRanges[blockIdx].location)
            matches.append((found, blockIdx, localOffset))
            let nextLoc = found.location + 1
            searchRange = NSRange(location: nextLoc, length: max(0, nsJoined.length - nextLoc))
        }
        return matches.map { m in
            var score = 0
            if let pbi = preferredBlockIndex, m.blockIdx == pbi {
                score += 100
            }
            if let pre = precedingContext?.trimmingCharacters(in: .whitespacesAndNewlines), !pre.isEmpty {
                let preLen = min(m.range.location, (pre as NSString).length + 24)
                let beforeRange = NSRange(location: m.range.location - preLen, length: preLen)
                let beforeText = nsJoined.substring(with: beforeRange)
                let tail = String(pre.suffix(min(16, pre.count)))
                if beforeText.hasSuffix(pre) { score += 50 }
                else if !tail.isEmpty && beforeText.contains(tail) { score += 25 }
            }
            if let post = followingContext?.trimmingCharacters(in: .whitespacesAndNewlines), !post.isEmpty {
                let startAfter = m.range.location + m.range.length
                let postLen = min(nsJoined.length - startAfter, (post as NSString).length + 24)
                if postLen > 0 {
                    let afterText = nsJoined.substring(with: NSRange(location: startAfter, length: postLen))
                    let head = String(post.prefix(min(16, post.count)))
                    if afterText.hasPrefix(post) { score += 50 }
                    else if !head.isEmpty && afterText.contains(head) { score += 25 }
                }
            }
            return (m.range, m.blockIdx, m.localOffsetUtf16, score)
        }
    }

    /// Slices a turn's blocks strictly from the anchor position forward (BEFORE cleaning!).
    /// Handles UTF-16 ranges accurately for CJK and emoji, and supports duplicate-phrase
    /// disambiguation via `precedingContext`, `followingContext`, or `preferredBlockIndex`.
    public static func sliceFromAnchor(
        blocks: [ExtractedBlock],
        selectedText: String,
        precedingContext: String? = nil,
        followingContext: String? = nil,
        preferredBlockIndex: Int? = nil
    ) -> (sliced: [ExtractedBlock], ambiguousCandidates: [QuickReadCandidate]?) {
        let needle = selectedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else {
            return (blocks, nil)
        }

        let joined = blocks.map(\.text).joined(separator: "\n")
        let nsJoined = joined as NSString
        let matches = findMatchesWithContextScores(
            blocks: blocks,
            selectedText: needle,
            precedingContext: precedingContext,
            followingContext: followingContext,
            preferredBlockIndex: preferredBlockIndex
        )

        guard !matches.isEmpty else {
            // Try whitespace-normalized fallback match inside individual blocks
            if let fallback = findNormalizedMatch(blocks: blocks, needle: needle) {
                return (sliceBlocks(blocks, fromBlock: fallback.blockIdx, localUtf16Offset: fallback.offsetUtf16), nil)
            }
            return ([], nil)
        }

        let chosen: (range: NSRange, blockIdx: Int, localOffsetUtf16: Int, score: Int)
        if matches.count == 1 {
            chosen = matches[0]
        } else {
            let scored = matches.sorted { $0.score > $1.score }
            if scored[0].score > scored[1].score && scored[0].score > 0 {
                chosen = scored[0]
            } else {
                // Truly ambiguous — return candidate previews so caller asks user instead of guessing blindly!
                let candidates = matches.prefix(5).enumerated().map { idx, m -> QuickReadCandidate in
                    let previewStart = max(0, m.range.location - 14)
                    let previewEnd = min(nsJoined.length, m.range.location + m.range.length + 22)
                    let snippet = nsJoined
                        .substring(with: NSRange(location: previewStart, length: previewEnd - previewStart))
                        .replacingOccurrences(of: "\n", with: " ")
                    return QuickReadCandidate(
                        id: "cand-\(idx)",
                        preview: snippet,
                        blockIndex: m.blockIdx,
                        charOffsetUtf16: m.localOffsetUtf16
                    )
                }
                return ([], candidates)
            }
        }

        return (sliceBlocks(blocks, fromBlock: chosen.blockIdx, localUtf16Offset: chosen.localOffsetUtf16), nil)
    }

    public static func sliceBlocks(_ blocks: [ExtractedBlock], fromBlock idx: Int, localUtf16Offset: Int) -> [ExtractedBlock] {
        guard idx >= 0 && idx < blocks.count else { return [] }
        var result: [ExtractedBlock] = []
        let first = blocks[idx]
        let nsFirst = first.text as NSString
        let safeOffset = min(max(0, localUtf16Offset), nsFirst.length)
        let suffix = safeSubstringUtf16(first.text, location: safeOffset, length: nsFirst.length - safeOffset)
        let tail = suffix.trimmingCharacters(in: .whitespacesAndNewlines)
        if let range = exactTrimmedRange(raw: suffix, text: tail) {
            let actualOffset = nsFirst.length - suffix.utf16.count + range.location
            let start = first.startUtf16.map { $0 + actualOffset }
            let slicedRange = NSRange(location: actualOffset, length: range.length)
            let spans = first.sourceSpans.compactMap { source -> QuickReadSourceSpan? in
                guard let blockOffset = source.blockOffsetUtf16, let sourceStart = source.startUtf16,
                      let sourceEnd = source.endUtf16 else { return nil }
                let overlap = NSIntersectionRange(slicedRange, NSRange(location: blockOffset, length: sourceEnd - sourceStart))
                guard overlap.length > 0 else { return nil }
                let offset = sourceStart + overlap.location - blockOffset
                return QuickReadSourceSpan(blockId: source.blockId, startUtf16: offset, endUtf16: offset + overlap.length,
                                           blockOffsetUtf16: overlap.location - slicedRange.location)
            }
            result.append(ExtractedBlock(
                kind: first.kind,
                text: tail,
                isCodeBlock: first.isCodeBlock,
                blockId: first.blockId,
                startUtf16: start,
                endUtf16: start.map { $0 + range.length },
                sourceSpans: spans
            ))
        }
        if idx + 1 < blocks.count {
            result.append(contentsOf: blocks[(idx + 1)...])
        }
        return result
    }

    private static func findNormalizedMatch(blocks: [ExtractedBlock], needle: String) -> (blockIdx: Int, offsetUtf16: Int)? {
        // Build compact needle (collapse whitespace runs to single space)
        let compactNeedle = compactWhitespaceWithOffsets(needle).compact
        guard compactNeedle.count >= 4 else { return nil }
        var match: (blockIdx: Int, offsetUtf16: Int)?
        for (idx, block) in blocks.enumerated() {
            let mapped = compactWhitespaceWithOffsets(block.text)
            let nsCompact = mapped.compact as NSString
            let found = nsCompact.range(of: compactNeedle)
            if found.location != NSNotFound && found.location < mapped.origUtf16Indices.count {
                // Exact original UTF-16 offset — NEVER blindly fall back to 0!
                let nextStart = found.location + 1
                let rest = NSRange(location: nextStart, length: nsCompact.length - nextStart)
                guard match == nil, nsCompact.range(of: compactNeedle, options: [], range: rest).location == NSNotFound else { return nil }
                match = (idx, mapped.origUtf16Indices[found.location])
            }
        }
        return match
    }

    /// Collapses whitespace runs while recording the original UTF-16 index of each UTF-16 code unit.
    static func compactWhitespaceWithOffsets(_ input: String) -> (compact: String, origUtf16Indices: [Int]) {
        let ns = input as NSString
        var out = ""
        var indices: [Int] = []
        var prevWasSpace = true
        var i = 0
        while i < ns.length {
            let unit = ns.character(at: i)
            let isSpace = unit == 0x20 || unit == 0x09 || unit == 0x0A || unit == 0x0D || unit == 0xA0
            if isSpace {
                if !prevWasSpace {
                    out.append(" ")
                    indices.append(i)
                    prevWasSpace = true
                }
            } else {
                if let scalar = UnicodeScalar(unit) {
                    out.append(Character(scalar))
                    indices.append(i)
                } else if i + 1 < ns.length {
                    // UTF-16 surrogate pair (e.g., emoji)
                    let low = ns.character(at: i + 1)
                    let pair = ns.substring(with: NSRange(location: i, length: 2))
                    out.append(pair)
                    indices.append(i)
                    indices.append(i + 1)
                    _ = low
                    i += 1
                }
                prevWasSpace = false
            }
            i += 1
        }
        // Trim trailing space
        while out.hasSuffix(" ") {
            out.removeLast()
            indices.removeLast()
        }
        return (out, indices)
    }

    /// Partitions a chat transcript container into turns using user bubbles & assistant headers.
    /// Stops each assistant turn before the next user bubble or assistant message header.
    public static func partitionTranscriptTurns(
        children: [AXNodeSnapshot],
        bundleId: String
    ) -> [AXCollectedTurn] {
        var turns: [AXCollectedTurn] = []
        var currentRole = "assistant"
        var currentNodes: [AXNodeSnapshot] = []
        var turnIndex = 0

        func flushCurrent() {
            guard !currentNodes.isEmpty else { return }
            var blocks: [ExtractedBlock] = []
            var cursor = 0
            for node in currentNodes {
                collectBlocks(from: node, into: &blocks, utf16Cursor: &cursor)
            }
            let text = blocks.map(\.text).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                turns.append(AXCollectedTurn(
                    key: "turn-\(turnIndex)",
                    role: currentRole,
                    blocks: blocks,
                    fullText: text,
                    partialWarning: false
                ))
                turnIndex += 1
            }
            currentNodes.removeAll()
        }

        for child in children {
            if isFooterOrComposer(child) {
                continue
            }
            if isHiddenNode(child) {
                // Detect explicit sr-only turn boundary headings ("您说"/"智能体说", "You said"/"Assistant")
                if let role = classifySrOnlyTurnHeading(child) {
                    flushCurrent()
                    currentRole = role
                }
                continue
            }
            if isStandaloneMetadataTimestamp(child) {
                continue
            }
            if isUserBubble(child, bundleId: bundleId) {
                flushCurrent()
                currentRole = "user"
                currentNodes.append(child)
                flushCurrent()
                currentRole = "assistant"
                continue
            }
            if isActionToolbarFieldset(child) {
                // Action toolbar marks the end of a message in Antigravity!
                if !currentNodes.isEmpty {
                    flushCurrent()
                    currentRole = "assistant"
                }
                continue
            }
            // Tool-status button like "已工作 30s" marks a new assistant turn segment when preceded by prose
            if child.role == "AXGroup" && child.children.count <= 3 {
                let hasWorkBtn = child.children.contains { ch in
                    ch.role == "AXButton" && (ch.title.contains("已工作") || ch.title.lowercased().contains("worked for") || ch.title.lowercased().contains("thought for"))
                }
                if hasWorkBtn && !currentNodes.isEmpty {
                    flushCurrent()
                    currentRole = "assistant"
                    // Include only non-button static text inside this group, if any
                    currentNodes.append(child)
                    continue
                }
            }
            if isExcludedRole(child) {
                continue
            }
            currentNodes.append(child)
        }
        flushCurrent()
        return turns
    }

    /// Descends through single-child AND spacer/empty/footer sibling wrappers to locate
    /// the actual message list node containing turn headings, bubbles, and prose blocks.
    public static func findMessageListContainer(in container: AXNodeSnapshot, bundleId: String) -> AXNodeSnapshot {
        var cur = container
        for _ in 0..<10 {
            let meaningful = cur.children.filter { child in
                child.subrole != "AXEmptyGroup"
                    && !isFooterOrComposer(child)
                    && !child.domClasses.contains("h-0")
            }
            if meaningful.isEmpty { break }

            // If this node already holds multiple turn children or explicit turn markers, we arrived!
            let hasDirectTurnMarker = meaningful.contains { ch in
                isUserBubble(ch, bundleId: bundleId)
                    || isActionToolbarFieldset(ch)
                    || (isHiddenNode(ch) && classifySrOnlyTurnHeading(ch) != nil)
            }
            if hasDirectTurnMarker || meaningful.count >= 4 {
                return cur
            }

            // Otherwise descend into the dominant non-spacer, non-footer child that holds the most nodes
            guard let dominant = meaningful.max(by: { countSubtreeNodes($0) < countSubtreeNodes($1) }),
                  !dominant.children.isEmpty else {
                break
            }
            // Stop if dominant is a single leaf user bubble or prose paragraph
            if isUserBubble(dominant, bundleId: bundleId) || dominant.role == "AXHeading" {
                break
            }
            cur = dominant
        }
        return cur
    }

    private static func countSubtreeNodes(_ node: AXNodeSnapshot) -> Int {
        1 + node.children.reduce(0) { $0 + countSubtreeNodes($1) }
    }
    public struct SharedTextSegment {
        public let id: String
        public let value: String
        public let sharedLocation: Int

        public init(id: String = UUID().uuidString, value: String, sharedLocation: Int) {
            self.id = id
            self.value = value
            self.sharedLocation = sharedLocation
        }
    }

    static func truncateUtf16Boundary(_ text: String, maxUtf16: Int) -> String {
        let ns = text as NSString
        guard maxUtf16 > 0 else { return "" }
        guard ns.length > maxUtf16 else { return text }
        let seq = ns.rangeOfComposedCharacterSequence(at: maxUtf16)
        let cut = seq.location > 0 ? seq.location : NSMaxRange(seq)
        return ns.substring(with: NSRange(location: 0, length: cut))
    }

    static func findSharedAnchorOffset(
        in value: String,
        sharedLocation: Int,
        selectedRange: CFRange?,
        needle: String
    ) -> Int? {
        let ns = value as NSString
        let len = ns.length
        let safeShared = (sharedLocation >= 0 && sharedLocation < Int.max / 2) ? sharedLocation : 0
        var candidate: Int?
        if let sr = selectedRange, sr.location >= 0, sr.location < Int.max / 2 {
            let rel = sr.location - safeShared
            if rel >= 0 && rel <= len {
                candidate = rel
            } else if sr.location >= 0 && sr.location <= len && (safeShared == 0 || needle.isEmpty) {
                candidate = sr.location
            }
        }
        if needle.isEmpty {
            return candidate
        }
        let needleLen = needle.utf16.count
        if let cand = candidate, cand >= 0, cand <= len - needleLen,
           ns.substring(with: NSRange(location: cand, length: needleLen)).utf16.elementsEqual(needle.utf16) {
            return cand
        }
        var search = NSRange(location: 0, length: len)
        var matches: [Int] = []
        while search.location < len {
            let hit = ns.range(of: needle, options: [], range: search)
            if hit.location == NSNotFound { break }
            matches.append(hit.location)
            let next = hit.location + 1
            search = NSRange(location: next, length: max(0, len - next))
        }
        if !matches.isEmpty {
            if let cand = candidate {
                return matches.min { lhs, rhs in
                    let dl = abs(lhs - cand)
                    let dr = abs(rhs - cand)
                    if dl != dr { return dl < dr }
                    return lhs < rhs
                }
            }
            return matches[0]
        }
        let compactNeedle = compactWhitespaceWithOffsets(needle).compact
        if compactNeedle.count >= 4 {
            let mapped = compactWhitespaceWithOffsets(value)
            let hit = (mapped.compact as NSString).range(of: compactNeedle)
            if hit.location != NSNotFound && hit.location < mapped.origUtf16Indices.count {
                return mapped.origUtf16Indices[hit.location]
            }
        }
        return nil
    }

    public static func extractSharedTextSegments(
        segments: [SharedTextSegment],
        anchorIndex: Int,
        selectedRange: CFRange?,
        selectedText: String,
        maxUtf16Chars: Int = 24_000
    ) -> (blocks: [ExtractedBlock], truncated: Bool, matchedAnchor: Bool) {
        guard anchorIndex >= 0, anchorIndex < segments.count else {
            return ([], false, false)
        }
        let anchor = segments[anchorIndex]
        let needle = selectedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let anchorOffset = findSharedAnchorOffset(
            in: anchor.value,
            sharedLocation: anchor.sharedLocation,
            selectedRange: selectedRange,
            needle: needle
        ) else {
            return ([], false, false)
        }

        var blocks: [ExtractedBlock] = []
        var totalUtf16 = 0
        var truncated = false
        for idx in anchorIndex..<segments.count {
            let seg = segments[idx]
            let ns = seg.value as NSString
            let startAt = idx == anchorIndex ? min(max(0, anchorOffset), ns.length) : 0
            if startAt >= ns.length { continue }
            let rawTail = safeSubstringUtf16(seg.value, location: startAt, length: ns.length - startAt)
            let trimmedFull = rawTail.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedFull.isEmpty { continue }

            let remaining = maxUtf16Chars - totalUtf16
            if remaining <= 0 {
                truncated = true
                break
            }

            let sliceRaw: String
            let didCap = rawTail.utf16.count > remaining
            if didCap {
                sliceRaw = truncateUtf16Boundary(rawTail, maxUtf16: remaining)
                let sliceTrimmed = sliceRaw.trimmingCharacters(in: .whitespacesAndNewlines)
                if let r = exactTrimmedRange(raw: sliceRaw, text: sliceTrimmed) {
                    let blockStart = startAt + r.location
                    blocks.append(ExtractedBlock(
                        kind: .paragraph,
                        text: sliceTrimmed,
                        blockId: seg.id,
                        startUtf16: blockStart,
                        endUtf16: blockStart + r.length
                    ))
                    totalUtf16 += sliceTrimmed.utf16.count
                }
                truncated = true
                break
            } else {
                sliceRaw = rawTail
                if let r = exactTrimmedRange(raw: sliceRaw, text: trimmedFull) {
                    let blockStart = startAt + r.location
                    blocks.append(ExtractedBlock(
                        kind: .paragraph,
                        text: trimmedFull,
                        blockId: seg.id,
                        startUtf16: blockStart,
                        endUtf16: blockStart + r.length
                    ))
                    totalUtf16 += trimmedFull.utf16.count
                }
            }
        }
        return (blocks, truncated, true)
    }

    public static func isScrollableWebContainer(role: String, subrole: String, domClasses: [String], frame: CGRect) -> Bool {
        let excludedSubroles: Set<String> = [
            "AXLandmarkNavigation", "AXLandmarkComplementary", "AXLandmarkBanner",
            "AXLandmarkContentInfo", "AXLandmarkSearch",
        ]
        if excludedSubroles.contains(subrole) { return false }
        if frame != .zero && (frame.width < 300 || frame.height < 180) { return false }
        if role == "AXScrollArea" { return true }
        let lower = domClasses.joined(separator: " ").lowercased()
        return lower.contains("overflow-y-auto")
            || lower.contains("overflow-auto")
            || lower.contains("thread-scroll-con")
            || lower.contains("scrollcontainer")
            || lower.contains("scrollregion")
            || lower.contains("scrollbody")
            || lower.contains("_scroll")
            || lower.contains("-scroll")
            || lower.contains("scroll-")
    }

    public static func selectWebContainerIndex(ancestors: [AXNodeSnapshot]) -> Int? {
        let excludedSubroles: Set<String> = [
            "AXLandmarkNavigation", "AXLandmarkComplementary", "AXLandmarkBanner",
            "AXLandmarkContentInfo", "AXLandmarkSearch",
        ]
        let webIndex = ancestors.firstIndex(where: { $0.role == "AXWebArea" })
        let limit = webIndex ?? (ancestors.count - 1)
        guard limit >= 0 else { return nil }

        func insideExcludedLandmark(from idx: Int) -> Bool {
            for i in idx...limit {
                if excludedSubroles.contains(ancestors[i].subrole) { return true }
            }
            return false
        }

        if let articleIdx = (0...limit).first(where: { i in
            let n = ancestors[i]
            return n.subrole == "AXDocumentArticle"
                && !insideExcludedLandmark(from: i)
                && (n.frame == .zero || (n.frame.width >= 260 && n.frame.height >= 120))
        }) {
            return articleIdx
        }
        if let mainIdx = (0...limit).first(where: { i in
            ancestors[i].subrole == "AXLandmarkMain" && !insideExcludedLandmark(from: i)
        }) {
            return mainIdx
        }
        if let scrollIdx = (0...limit).first(where: { i in
            let n = ancestors[i]
            guard n.role != "AXWebArea", !insideExcludedLandmark(from: i) else { return false }
            let wideEnough = n.frame == .zero || n.frame.width >= 320
            return wideEnough && isScrollableWebContainer(role: n.role, subrole: n.subrole, domClasses: n.domClasses, frame: n.frame)
        }) {
            return scrollIdx
        }
        return webIndex
    }

    public static func selectBestLandmark(
        in root: AXNodeSnapshot,
        subroles: Set<String>,
        selectionText: String
    ) -> AXNodeSnapshot? {
        let needle = selectionText.trimmingCharacters(in: .whitespacesAndNewlines)
        var best: (score: Int, node: AXNodeSnapshot)?

        func containsNeedle(_ node: AXNodeSnapshot) -> Bool {
            if needle.isEmpty { return false }
            if node.value.contains(needle) { return true }
            if node.children.map(\.value).joined().contains(needle) { return true }
            return node.children.contains { containsNeedle($0) }
        }

        func approxLen(_ node: AXNodeSnapshot) -> Int {
            if isHiddenNode(node) || isExcludedRole(node) { return 0 }
            if node.children.isEmpty { return node.value.count }
            return node.children.reduce(0) { $0 + approxLen($1) }
        }

        func visit(_ node: AXNodeSnapshot, inExcluded: Bool) {
            let excluded = inExcluded
                || node.subrole == "AXLandmarkNavigation"
                || node.subrole == "AXLandmarkComplementary"
                || node.subrole == "AXLandmarkBanner"
                || node.subrole == "AXLandmarkContentInfo"
            if excluded { return }
            if subroles.contains(node.subrole) {
                let textLen = approxLen(node)
                if textLen > 0 || containsNeedle(node) {
                    var score = 0
                    if node.subrole == "AXDocumentArticle" { score += 30 }
                    if containsNeedle(node) { score += 500 }
                    if node.frame.width >= 300 && node.frame.height >= 180 { score += 40 }
                    score += min(50, textLen / 200)
                    if best == nil || score > best!.score {
                        best = (score, node)
                    }
                }
            }
            for child in node.children {
                visit(child, inExcluded: false)
            }
        }
        visit(root, inExcluded: false)
        return best?.node
    }

    public static func isEditMenuTitle(_ title: String) -> Bool {
        ["edit", "编辑", "編輯"].contains(title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    public static func isMenuBarCopyItem(cmdChar: String?, cmdModifiers: Int?, title: String? = nil) -> Bool {
        _ = title
        return cmdChar?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "C" && (cmdModifiers ?? 0) == 0
    }

    public struct WebLeafProvenance {
        public let id: String
        public let fullValue: String
        public let sliceStartUtf16: Int
        public let sliceEndUtf16: Int

        public init(id: String, fullValue: String, sliceStartUtf16: Int, sliceEndUtf16: Int) {
            self.id = id
            self.fullValue = fullValue
            self.sliceStartUtf16 = sliceStartUtf16
            self.sliceEndUtf16 = sliceEndUtf16
        }
    }

    private static func skipLeadingWhitespace(in text: NSString, from start: Int, end: Int) -> Int {
        let ws = CharacterSet.whitespacesAndNewlines
        var pos = start
        while pos < end {
            let seq = text.rangeOfComposedCharacterSequence(at: pos)
            if !text.substring(with: seq).trimmingCharacters(in: ws).isEmpty { break }
            pos = NSMaxRange(seq)
        }
        return pos
    }

    static func trimmedBounds(in text: NSString, range: NSRange) -> (start: Int, end: Int)? {
        let ws = CharacterSet.whitespacesAndNewlines
        let start = skipLeadingWhitespace(in: text, from: range.location, end: NSMaxRange(range))
        var end = NSMaxRange(range)
        while end > start {
            let seq = text.rangeOfComposedCharacterSequence(at: end - 1)
            if !text.substring(with: seq).trimmingCharacters(in: ws).isEmpty { break }
            end = max(start, seq.location)
        }
        return end > start ? (start, end) : nil
    }

    public static func buildWebTailFallbackBlocks(
        raw: String,
        leaves: [WebLeafProvenance],
        selectionText: String,
        maxUtf16Chars: Int = 24_000
    ) -> (blocks: [ExtractedBlock], truncated: Bool, usedLeafRangeById: [String: NSRange])? {
        let nsRaw = raw as NSString
        let rawLen = nsRaw.length
        let ws = CharacterSet.whitespacesAndNewlines
        guard let initial = trimmedBounds(in: nsRaw, range: NSRange(location: 0, length: rawLen)) else { return nil }
        var bodyStart = initial.start
        var bodyEnd = initial.end

        let needle = selectionText.trimmingCharacters(in: ws)
        if !needle.isEmpty {
            let prefixLen = min(needle.utf16.count, bodyEnd - bodyStart)
            let currentPrefix = nsRaw.substring(with: NSRange(location: bodyStart, length: prefixLen))
            if !currentPrefix.utf16.elementsEqual(needle.utf16) {
                let searchLim = min(bodyEnd - bodyStart, needle.utf16.count + 256)
                let hit = nsRaw.range(of: needle, options: [], range: NSRange(location: bodyStart, length: searchLim))
                if hit.location != NSNotFound {
                    bodyStart = skipLeadingWhitespace(in: nsRaw, from: hit.location, end: bodyEnd)
                }
            }
        }
        guard bodyEnd > bodyStart else { return nil }

        let truncated = (bodyEnd - bodyStart) > maxUtf16Chars
        if truncated {
            let rawLimit = bodyStart + maxUtf16Chars
            let seq = nsRaw.rangeOfComposedCharacterSequence(at: rawLimit)
            let cut = seq.location > bodyStart ? seq.location : NSMaxRange(seq)
            bodyEnd = min(bodyEnd, cut)
        }
        guard bodyEnd > bodyStart else { return nil }

        struct RawCharOrigin {
            let leafId: String
            let offsetUtf16: Int
        }
        var rawOrigins = Array<RawCharOrigin?>(repeating: nil, count: rawLen)
        var cursor = 0

        func tryAlign(_ frag: String, leafId: String, leafStart: Int, from searchStart: Int) -> Int? {
            let nsFrag = frag as NSString
            let wsCursor = skipLeadingWhitespace(in: nsRaw, from: searchStart, end: rawLen)
            for candidateStart in [searchStart, wsCursor] {
                if candidateStart + nsFrag.length <= rawLen,
                   nsRaw.substring(with: NSRange(location: candidateStart, length: nsFrag.length)).utf16.elementsEqual(frag.utf16) {
                    for k in 0..<nsFrag.length {
                        rawOrigins[candidateStart + k] = RawCharOrigin(leafId: leafId, offsetUtf16: leafStart + k)
                    }
                    return candidateStart + nsFrag.length
                }
            }
            let fragTrim = frag.trimmingCharacters(in: ws)
            if let trimRange = exactTrimmedRange(raw: frag, text: fragTrim) {
                let fragCore = nsFrag.substring(with: trimRange)
                if wsCursor + trimRange.length <= rawLen,
                   nsRaw.substring(with: NSRange(location: wsCursor, length: trimRange.length)).utf16.elementsEqual(fragCore.utf16) {
                    for k in 0..<trimRange.length {
                        rawOrigins[wsCursor + k] = RawCharOrigin(leafId: leafId, offsetUtf16: leafStart + trimRange.location + k)
                    }
                    return wsCursor + trimRange.length
                }
            }
            return nil
        }

        for leaf in leaves {
            let fullLen = leaf.fullValue.utf16.count
            let s = min(max(0, leaf.sliceStartUtf16), fullLen)
            let e = min(max(s, leaf.sliceEndUtf16), fullLen)
            guard e > s else { continue }
            let frag = safeSubstringUtf16(leaf.fullValue, location: s, length: e - s)
            if frag.trimmingCharacters(in: ws).isEmpty {
                let nsFrag = frag as NSString
                if cursor + nsFrag.length <= rawLen,
                   nsRaw.substring(with: NSRange(location: cursor, length: nsFrag.length)).utf16.elementsEqual(frag.utf16) {
                    for k in 0..<nsFrag.length {
                        rawOrigins[cursor + k] = RawCharOrigin(leafId: leaf.id, offsetUtf16: s + k)
                    }
                    cursor += nsFrag.length
                }
                continue
            }
            if let next = tryAlign(frag, leafId: leaf.id, leafStart: s, from: cursor) {
                cursor = next
                continue
            }
            if cursor == 0, bodyStart > 0, let next = tryAlign(frag, leafId: leaf.id, leafStart: s, from: bodyStart) {
                cursor = next
                continue
            }
            // Stop mapping if alignment hits an unprovable gap so duplicate text later never falsely aligns.
            break
        }

        let newlineSet = CharacterSet.newlines
        var lineRanges: [NSRange] = []
        var pos = bodyStart
        var lineStart = bodyStart
        while pos < bodyEnd {
            let codeUnit = nsRaw.character(at: pos)
            if let scalar = UnicodeScalar(codeUnit), newlineSet.contains(scalar) {
                lineRanges.append(NSRange(location: lineStart, length: pos - lineStart))
                pos += 1
                lineStart = pos
            } else {
                pos += 1
            }
        }
        if lineStart <= bodyEnd {
            lineRanges.append(NSRange(location: lineStart, length: bodyEnd - lineStart))
        }

        var blocks: [ExtractedBlock] = []
        var usedLeafRangeById: [String: NSRange] = [:]
        for lr in lineRanges {
            guard let trimmed = trimmedBounds(in: nsRaw, range: lr) else { continue }
            let tStart = trimmed.start
            let tEnd = trimmed.end
            let lineText = nsRaw.substring(with: NSRange(location: tStart, length: tEnd - tStart))
            var spans: [QuickReadSourceSpan] = []
            var idx = tStart
            while idx < tEnd {
                guard let origin = rawOrigins[idx] else {
                    idx += 1
                    continue
                }
                let runStartRaw = idx
                let leafId = origin.leafId
                let runStartLeaf = origin.offsetUtf16
                var runEndLeaf = origin.offsetUtf16 + 1
                idx += 1
                while idx < tEnd,
                      let nextOrigin = rawOrigins[idx],
                      nextOrigin.leafId == leafId,
                      nextOrigin.offsetUtf16 == runEndLeaf {
                    runEndLeaf += 1
                    idx += 1
                }
                spans.append(QuickReadSourceSpan(
                    blockId: leafId,
                    startUtf16: runStartLeaf,
                    endUtf16: runEndLeaf,
                    blockOffsetUtf16: runStartRaw - tStart
                ))
                let spanRange = NSRange(location: runStartLeaf, length: runEndLeaf - runStartLeaf)
                usedLeafRangeById[leafId] = usedLeafRangeById[leafId].map { NSUnionRange($0, spanRange) } ?? spanRange
            }
            blocks.append(ExtractedBlock(kind: .paragraph, text: lineText, sourceSpans: spans))
        }
        guard !blocks.isEmpty else { return nil }
        return (blocks, truncated, usedLeafRangeById)
    }

    public static func buildSingleStaticTextFallback(
        fullValue: String,
        selectionText: String,
        precedingContext: String?,
        followingContext: String?,
        maxUtf16Chars: Int = 24_000
    ) -> (blocks: [ExtractedBlock], truncated: Bool, candidates: [QuickReadCandidate]?)? {
        let trimmedFull = fullValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedFull.isEmpty,
              trimmedFull.count > selectionText.trimmingCharacters(in: .whitespacesAndNewlines).count else {
            return nil
        }
        let trimmedRange = exactTrimmedRange(raw: fullValue, text: trimmedFull)
        let baseBlock = ExtractedBlock(
            kind: .paragraph,
            text: trimmedFull,
            startUtf16: trimmedRange?.location,
            endUtf16: trimmedRange.map(NSMaxRange)
        )
        let res: (sliced: [ExtractedBlock], ambiguousCandidates: [QuickReadCandidate]?) = selectionText.isEmpty
            ? ([baseBlock], nil)
            : sliceFromAnchor(
                blocks: [baseBlock],
                selectedText: selectionText,
                precedingContext: precedingContext,
                followingContext: followingContext
            )
        if let candidates = res.ambiguousCandidates, res.sliced.isEmpty {
            return ([], false, candidates)
        }
        guard let first = res.sliced.first else { return nil }
        let truncated = first.text.utf16.count > maxUtf16Chars
        if truncated {
            let cut = truncateUtf16Boundary(first.text, maxUtf16: maxUtf16Chars)
            let finalTrimmed = cut.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !finalTrimmed.isEmpty else { return nil }
            let trimRange = exactTrimmedRange(raw: cut, text: finalTrimmed)
            let newStart = trimRange.flatMap { r in first.startUtf16.map { $0 + r.location } }
            let newEnd = trimRange.flatMap { r in newStart.map { $0 + r.length } }
            let truncatedBlock = ExtractedBlock(
                kind: first.kind,
                text: finalTrimmed,
                isCodeBlock: first.isCodeBlock,
                blockId: first.blockId,
                startUtf16: newStart,
                endUtf16: newEnd
            )
            return ([truncatedBlock], true, res.ambiguousCandidates)
        }
        return (res.sliced, false, res.ambiguousCandidates)
    }

    /// Slices the exact UTF-16 range inside `text` safely (handling reverse drag ranges).
    public static func safeSubstringUtf16(_ text: String, location: Int, length: Int) -> String {
        let ns = text as NSString
        let total = ns.length
        guard total > 0 else { return "" }
        let start = min(max(0, location), total)
        let end = min(max(start, start + max(0, length)), total)
        return ns.substring(with: NSRange(location: start, length: end - start))
    }
}

// MARK: - Live macOS AX Helper & Snapshotter

public struct SourceSnapshot {
    public let requestId: String
    public let pid: pid_t
    public let bundleId: String
    public let appName: String
    public let windowElement: AXUIElement?
    public let focusedElement: AXUIElement?
    public let focusedIsEditable: Bool
    public let focusedIsSecure: Bool
    public let selectionText: String
    public let selectionBounds: CGRect?
    public let mouseLocation: CGPoint
    public let pasteboardChangeCount: Int
    public let capturedAt: Date
    var capturedSelectionRange: CFRange? = nil
    var capturedSelectionMarkers: AnyObject? = nil
    var sourcePrivacy = QuickReadSourcePrivacy(.unknown)
}

public final class AXExtractor {
    private final class WeakBox {
        weak var value: AXExtractor?
    }

    private let queue = DispatchQueue(label: "com.readest.voice.quickread.ax", qos: .userInitiated)
    private var cachedCopyMenuItems: [pid_t: AXUIElement] = [:]
    private let copyMenuLock = NSLock()
    private let wakeController: AXWakeController
    /// Stores the last transcript turns bound to a random snapshot UUID for `[继续读下一条回复]`.
    private var lastTranscriptLock = NSLock()
    private var lastSnapshotId: String = ""
    private var lastBundleId: String = ""
    private var lastTurns: [AXCollectedTurn] = []
    private var lastSourcePrivacy = QuickReadSourcePrivacy(.unknown)
    private var lastFollowSources: [String: QuickReadHighlightSource] = [:]

    public init() {
        let box = WeakBox()
        self.wakeController = AXWakeController { pid in
            box.value?.makeLiveWakeBackend(pid: pid) ?? .noop
        }
        box.value = self
    }

    private let selectionQueue = DispatchQueue(label: "com.readest.voice.quickread.selection", qos: .userInteractive)

    func prewarmSelection(pid: pid_t, bundleId: String) {
        wakeController.prewarmSelection(pid: pid, bundleId: bundleId)
    }

    func rewakeIfNeeded(pid: pid_t, bundleId: String) {
        wakeController.scheduleRuntimeRewake(pid: pid, bundleId: bundleId)
    }

    struct ToolbarSource {
        let pid: pid_t
        let bundleId: String
        let name: String
    }

    struct ToolbarPointer {
        let quartz: CGPoint
        let coordinates: SelectionDisplayCoordinates
        var logical: CGPoint { coordinates.point(quartz) }
    }

    struct ToolbarPress {
        let window: AXUIElement
        let hit: AXUIElement
        let hitAncestors: [AXUIElement]
        let focused: AXUIElement?
        let initial: [SelectionFingerprint]
        let rightSelection: SelectionActionSnapshot?
    }

    struct ToolbarVerification {
        let snapshot: SelectionActionSnapshot?
        let menu: SelectionMenuState
        let needsWarmupRetry: Bool

        init(snapshot: SelectionActionSnapshot?, menu: SelectionMenuState, needsWarmupRetry: Bool = false) {
            self.snapshot = snapshot
            self.menu = menu
            self.needsWarmupRetry = needsWarmupRetry
        }
    }

    func captureToolbarPress(source: ToolbarSource, pointer: ToolbarPointer, right: Bool,
                             completion: @escaping (ToolbarPress?) -> Void) -> DispatchWorkItem {
        let deadline = Date().addingTimeInterval(0.24)
        return enqueueToolbarCapture({
            guard Date() < deadline else { return nil }
            let app = self.toolbarApp(source)
            guard let hit = self.toolbarHit(pointer, pid: source.pid),
                  let window = self.toolbarWindow(of: hit) ?? self.axElement(app, kAXFocusedWindowAttribute) else { return nil }
            let focus = self.axElement(app, kAXFocusedUIElementAttribute)
            let hitPath = self.toolbarPath(hit, deadline: deadline)
            let focusPath = focus.map { self.toolbarPath($0, deadline: deadline) } ?? []
            guard Date() < deadline, !(hitPath + focusPath).contains(where: { $0.role.secure }) else { return nil }
            let initial = self.toolbarCandidates(hit: hitPath, focused: focusPath, window: window, deadline: deadline,
                                                 searchWeb: false).prefix(8).compactMap { element in
                Date() < deadline ? self.selectionFingerprint(element, text: "", readBaselineIfNeeded: true) : nil
            }
            let selection = right ? self.readToolbarSelection(app: app, source: source, window: window, hit: hitPath, focus: focusPath,
                                                              pointer: pointer, gesture: .rightClick, menu: .closed,
                                                              deadline: deadline).snapshot : nil
            return ToolbarPress(window: window, hit: hit, hitAncestors: hitPath.map(\.element), focused: focus,
                                initial: initial, rightSelection: selection)
        }, completion: completion)
    }

    func captureToolbarWindow(source: ToolbarSource, completion: @escaping (AXUIElement?) -> Void) -> DispatchWorkItem {
        enqueueToolbarCapture({ self.axElement(self.toolbarApp(source), kAXFocusedWindowAttribute) }, completion: completion)
    }

    func toolbarMenuFrame(_ element: AXUIElement, coordinates: SelectionDisplayCoordinates) -> CGRect? {
        AXUIElementSetMessagingTimeout(element, 0.035)
        guard axString(element, kAXRoleAttribute) == "AXMenu" else { return nil }
        return axFrame(element).map(coordinates.rect)
    }

    func captureToolbarSelection(source: ToolbarSource, press: ToolbarPress?, keyboardWindow: AXUIElement?,
                                 pointer: ToolbarPointer, gesture: SelectionGesture, menuHint: SelectionMenuState?,
                                 allowWarmupRetry: Bool = false,
                                 completion: @escaping (ToolbarVerification) -> Void) -> DispatchWorkItem {
        let deadline = Date().addingTimeInterval(0.35)
        return enqueueToolbarCapture({
            self.verifyToolbarSelection(source: source, press: press, keyboardWindow: keyboardWindow,
                                        pointer: pointer, gesture: gesture, menuHint: menuHint,
                                        allowWarmupRetry: allowWarmupRetry, deadline: deadline)
        }, completion: completion)
    }

    private func enqueueToolbarCapture<Result>(_ read: @escaping () -> Result,
                                                completion: @escaping (Result) -> Void) -> DispatchWorkItem {
        let work = DispatchWorkItem {
            let result = read()
            DispatchQueue.main.async { completion(result) }
        }
        selectionQueue.async(execute: work)
        return work
    }

    private func verifyToolbarSelection(source: ToolbarSource, press: ToolbarPress?, keyboardWindow: AXUIElement?,
                                        pointer: ToolbarPointer, gesture: SelectionGesture,
                                        menuHint: SelectionMenuState?, allowWarmupRetry: Bool,
                                        deadline: Date) -> ToolbarVerification {
        let none = ToolbarVerification(snapshot: nil, menu: .closed)
        guard Date() < deadline else { return none }
        let app = toolbarApp(source)
        let focus = axElement(app, kAXFocusedUIElementAttribute)
        let hit = gesture.isMouse ? toolbarHit(pointer, pid: source.pid) : nil
        let focusPath = focus.map { toolbarPath($0, deadline: deadline) } ?? []
        let hitPath = hit.map { toolbarPath($0, deadline: deadline) } ?? []
        let menuElement = (focusPath + hitPath).first { $0.role.role == "AXMenu" }?.element
        let menu: SelectionMenuState
        if let menuElement { menu = .open(axFrame(menuElement).map(pointer.coordinates.rect)) }
        else if let menuHint { menu = menuHint }
        else if (focusPath + hitPath).contains(where: { $0.role.role == "AXMenuItem" }) || gesture == .rightClick ||
                    (focus == nil && (!gesture.isMouse || hit == nil)) {
            menu = .unknown
        } else { menu = .closed }
        guard Date() < deadline else { return none }
        let currentWindow = axElement(app, kAXFocusedWindowAttribute)
        guard let window = currentWindow ?? (gesture == .rightClick && menu != .closed ? press?.window : nil),
              press.map({ CFEqual($0.window, window) }) ?? true,
              keyboardWindow.map({ CFEqual($0, window) }) ?? true else { return none }
        if gesture.isMouse {
            guard let press else { return none }
            if let endWindow = hit.flatMap(toolbarWindow), !CFEqual(endWindow, window), menu == .closed { return none }
            if (hit == nil || hit.flatMap(toolbarWindow) == nil) && menu == .closed {
                guard hit != nil, axFrame(window)?.contains(pointer.quartz) == true else { return none }
            }
            if gesture == .rightClick, let initialFocus = press.focused, let focus,
               !CFEqual(initialFocus, focus), !focusPath.contains(where: { ["AXMenu", "AXMenuItem"].contains($0.role.role) }) {
                return none
            }
            if gesture == .rightClick, let prior = press.rightSelection, menu != .closed {
                let snapshot = SelectionActionSnapshot(pid: prior.pid, bundleId: prior.bundleId, appName: prior.appName,
                    text: prior.text, window: prior.window, fingerprint: prior.fingerprint, geometry: prior.geometry,
                    windowFrame: prior.windowFrame, cursor: pointer.logical, gesture: gesture, menu: menu,
                    sourcePrivacy: prior.sourcePrivacy)
                return ToolbarVerification(snapshot: snapshot, menu: menu)
            }
        }
        let startHitPath = press.map { toolbarPath($0.hit, deadline: deadline) } ?? []
        let result = readToolbarSelection(app: app, source: source, window: window, hit: hitPath, focus: focusPath,
            pointer: pointer, gesture: gesture, menu: menu, deadline: deadline,
            allowWarmupRetry: allowWarmupRetry, press: press, startHit: startHitPath)
        return ToolbarVerification(snapshot: result.snapshot, menu: menu, needsWarmupRetry: result.needsWarmupRetry)
    }

    private typealias RolePath = [(element: AXUIElement, role: SelectionRole)]

    private func toolbarApp(_ source: ToolbarSource) -> AXUIElement {
        let app = AXUIElementCreateApplication(source.pid)
        AXUIElementSetMessagingTimeout(app, 0.035)
        wakeController.toolbarOnAccess(pid: source.pid, bundleId: source.bundleId)
        return app
    }

    private func requestWebBoundsWarmupRetry(app: AXUIElement, source: ToolbarSource, allowWarmupRetry: Bool) -> Bool {
        let backend = makeLiveWakeBackend(pid: source.pid, existingApp: app)
        let clampedBackend = AXWakeBackend(
            setMessagingTimeout: { backend.setMessagingTimeout($0, min($1, 0.035)) },
            setAttribute: { backend.setAttribute($0, $1, $2, min($3, 0.035)) },
            readBoolAttribute: { backend.readBoolAttribute($0, $1, min($2, 0.035)) },
            hasWebAreaChildren: { backend.hasWebAreaChildren($0, min($1, 0.035)) },
            sleep: { _ in }
        )
        return wakeController.evaluateWebBoundsWarmupRetry(
            pid: source.pid,
            bundleId: source.bundleId,
            allowWarmupRetry: allowWarmupRetry,
            backend: clampedBackend
        )
    }

    private func toolbarHit(_ pointer: ToolbarPointer, pid: pid_t) -> AXUIElement? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.035)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(pointer.quartz.x), Float(pointer.quartz.y), &hit) == .success,
              let hit else { return nil }
        var hitPID: pid_t = 0
        return AXUIElementGetPid(hit, &hitPID) == .success && hitPID == pid ? hit : nil
    }

    private func toolbarWindow(of element: AXUIElement) -> AXUIElement? {
        if let window = axElement(element, kAXWindowAttribute) { return window }
        return toolbarPath(element, deadline: Date().addingTimeInterval(0.04)).first { $0.role.role == "AXWindow" }?.element
    }

    private func toolbarPath(_ element: AXUIElement, deadline: Date) -> RolePath {
        var path: RolePath = []
        var next: AXUIElement? = element
        let attrs: [String] = [kAXRoleAttribute, kAXSubroleAttribute, kAXParentAttribute, "AXEditable"]
        while let node = next, path.count < 48, Date() < deadline {
            AXUIElementSetMessagingTimeout(node, 0.035)
            var valuesRef: CFArray?
            let role: String
            let subrole: String
            let parent: AXUIElement?
            let editableAttr: Bool
            if AXUIElementCopyMultipleAttributeValues(node, attrs as CFArray, [], &valuesRef) == .success,
               let arr = valuesRef as? [Any], arr.count >= 3,
               let r = arr[0] as? String {
                role = r
                subrole = (arr[1] as? String) ?? ""
                parent = CFGetTypeID(arr[2] as CFTypeRef) == AXUIElementGetTypeID() ? (arr[2] as! AXUIElement) : nil
                editableAttr = arr.count > 3 && (arr[3] as? Bool == true)
            } else if let r = axString(node, kAXRoleAttribute) {
                role = r
                subrole = axString(node, kAXSubroleAttribute) ?? ""
                parent = axElement(node, kAXParentAttribute)
                editableAttr = false
            } else {
                break
            }
            let editable = (role == "AXCell" || role == "AXGroup") && (editableAttr || isElementEditable(node))
            path.append((node, SelectionRole(role: role, subrole: subrole, editable: editable)))
            if role == "AXWindow" || role == "AXApplication" { break }
            next = parent
        }
        return path
    }

    private func toolbarCandidates(hit: RolePath, focused: RolePath, window: AXUIElement, deadline: Date,
                                   searchWeb: Bool = true) -> [AXUIElement] {
        var candidates: [AXUIElement] = []
        if SelectionRole.shouldPrioritizeWebArea(hit: hit.map(\.role)),
           let web = hit.first(where: { $0.role.role == "AXWebArea" })?.element {
            candidates.append(web)
        }
        for entry in hit + focused where ["AXTextArea", "AXTextField", "AXSearchField", "AXStaticText", "AXGroup", "AXWebArea", "AXCell"].contains(entry.role.role) {
            if !candidates.contains(where: { CFEqual($0, entry.element) }) { candidates.append(entry.element) }
        }
        if searchWeb, !(hit + focused).contains(where: { $0.role.role == "AXWebArea" }), Date() < deadline,
           let web = findShallowWebArea(window, maxDepth: 12, budget: 200, deadline: deadline),
           !candidates.contains(where: { CFEqual($0, web) }) { candidates.append(web) }
        return candidates
    }

    private func readToolbarSelection(app: AXUIElement, source: ToolbarSource, window: AXUIElement, hit: RolePath, focus: RolePath,
                                      pointer: ToolbarPointer, gesture: SelectionGesture, menu: SelectionMenuState,
                                      deadline: Date, allowWarmupRetry: Bool = false, press: ToolbarPress? = nil, startHit: RolePath = []) -> (snapshot: SelectionActionSnapshot?, needsWarmupRetry: Bool) {
        let windowFrame = axFrame(window).map(pointer.coordinates.rect)
        var needsWarmupRetry = false
        for element in toolbarCandidates(hit: hit, focused: focus, window: window, deadline: deadline) {
            guard Date() < deadline else { return (nil, false) }
            let provider = hit.firstIndex(where: { CFEqual($0.element, element) }).map { Array(hit[$0...]) }
                ?? focus.firstIndex(where: { CFEqual($0.element, element) }).map { Array(focus[$0...]) }
                ?? toolbarPath(element, deadline: deadline)
            let roles = provider.map(\.role)
            guard SelectionRole.allows(hit: hit.map(\.role), focus: focus.map(\.role), provider: roles, isMouse: gesture.isMouse),
                  startHit.isEmpty || SelectionRole.allows(hit: startHit.map(\.role), focus: [], provider: roles, isMouse: true) else { continue }
            if gesture.isMouse, hit.contains(where: { ["AXRow", "AXOutlineRow", "AXList"].contains($0.role.role) }),
               !hit.contains(where: { CFEqual($0.element, element) }) { continue }
            let usesWebFallback = gesture.isMouse && roles.first?.role == "AXWebArea" &&
                !hit.contains(where: { CFEqual($0.element, element) })
            let insideWeb = !usesWebFallback || axFrame(element)?.contains(pointer.quartz) == true
            guard insideWeb, Date() < deadline, let text = readSelectedText(from: element),
                  text.contains(where: { !$0.isWhitespace }) else { continue }
            let fingerprint = selectionFingerprint(element, text: text)
            let geometry = toolbarGeometry(fingerprint, windowFrame: windowFrame, coordinates: pointer.coordinates)
            let tail = SelectionToolbarPlacement.tail(geometry: geometry, cursor: pointer.logical, direction: gesture.direction)
            let mouseBounds = tail.map {
                SelectionToolbarPlacement.nearSelection(pointer.logical, tail: $0, lineHeight: geometry.lineHeight)
            } ?? false
            let hasNoBounds = geometry.selection == nil && geometry.lines.isEmpty
            if gesture.isMouse && !mouseBounds && roles.first?.role == "AXWebArea" &&
                hasNoBounds &&
                requestWebBoundsWarmupRetry(app: app, source: source, allowWarmupRetry: allowWarmupRetry) {
                needsWarmupRetry = true
            }
            let rangeDelta = press?.initial.contains { fingerprint.hasRangeDelta(from: $0) } == true
            let prior = press?.rightSelection?.fingerprint
            // A right-down baseline itself must be verified before it can authorize right-up.
            let hasPrior = prior.map { !fingerprint.differs(from: $0) } ?? (press == nil)
            let fallbackEligible = gesture.isMouse && !mouseBounds && hasNoBounds && !needsWarmupRetry
            let cursorInsideWindow = windowFrame.map { $0.insetBy(dx: -8, dy: -8).contains(pointer.logical) } ?? true
            let copyEnabled = fallbackEligible ? menuBarCopyEnabled(app: app, pid: source.pid, deadline: deadline) : nil
            guard gesture.verifies(hasText: true, hasMouseBounds: mouseBounds, hasRangeDelta: rangeDelta,
                                   hasPriorSelection: hasPrior, mouseInsideWebFallback: insideWeb,
                                   hasNoBounds: hasNoBounds && !needsWarmupRetry,
                                   menuBarCopyEnabled: copyEnabled, cursorInsideWindow: cursorInsideWindow) else { continue }
            let snapshot = SelectionActionSnapshot(pid: source.pid, bundleId: source.bundleId, appName: source.name, text: text,
                window: window, fingerprint: fingerprint, geometry: geometry, windowFrame: windowFrame,
                cursor: pointer.logical, gesture: gesture, menu: menu, sourcePrivacy: QuickReadSourcePrivacy(.axSelection),
                allowCursorFallback: fallbackEligible)
            return (snapshot, false)
        }
        return (nil, needsWarmupRetry)
    }

    private func markerEdge(_ element: AXUIElement, markers: AnyObject, isStart: Bool) -> AnyObject? {
        let attr = isStart ? "AXStartTextMarkerForTextMarkerRange" : "AXEndTextMarkerForTextMarkerRange"
        if let edge = axParameter(element, attr, markers) { return edge }
        guard CFGetTypeID(markers) == axTextMarkerRangeGetTypeID() else { return nil }
        return (isStart ? axTextMarkerRangeCopyStartMarker(markers) : axTextMarkerRangeCopyEndMarker(markers))?.takeRetainedValue()
    }

    private func menuBarCopyEnabled(app: AXUIElement, pid: pid_t, deadline: Date) -> Bool? {
        copyMenuLock.lock()
        let cached = cachedCopyMenuItems[pid]
        copyMenuLock.unlock()
        if let cached {
            AXUIElementSetMessagingTimeout(cached, 0.025)
            let cmdChar = axString(cached, "AXMenuItemCmdChar")
            let cmdMods = axRawAttr(cached, "AXMenuItemCmdModifiers") as? Int
            if AXExtractionRules.isMenuBarCopyItem(cmdChar: cmdChar, cmdModifiers: cmdMods, title: axString(cached, kAXTitleAttribute)) {
                return axRawAttr(cached, kAXEnabledAttribute) as? Bool
            }
            copyMenuLock.lock()
            cachedCopyMenuItems.removeValue(forKey: pid)
            copyMenuLock.unlock()
        }
        guard Date() < deadline, let bar = axElement(app, kAXMenuBarAttribute),
              let barItems = axChildren(bar) else { return nil }
        let ordered = barItems.sorted { lhs, rhs in
            let lt = AXExtractionRules.isEditMenuTitle(axString(lhs, kAXTitleAttribute) ?? "") ? 0 : 1
            let rt = AXExtractionRules.isEditMenuTitle(axString(rhs, kAXTitleAttribute) ?? "") ? 0 : 1
            return lt < rt
        }
        for topItem in ordered.prefix(5) {
            if Date() >= deadline { break }
            guard let menu = axChildren(topItem)?.first, let entries = axChildren(menu) else { continue }
            for entry in entries {
                if Date() >= deadline { break }
                let cmdChar = axString(entry, "AXMenuItemCmdChar")
                let cmdMods = axRawAttr(entry, "AXMenuItemCmdModifiers") as? Int
                if AXExtractionRules.isMenuBarCopyItem(cmdChar: cmdChar, cmdModifiers: cmdMods, title: axString(entry, kAXTitleAttribute)) {
                    copyMenuLock.lock()
                    if cachedCopyMenuItems.count > 64 { cachedCopyMenuItems.removeAll() }
                    cachedCopyMenuItems[pid] = entry
                    copyMenuLock.unlock()
                    return axRawAttr(entry, kAXEnabledAttribute) as? Bool
                }
            }
        }
        return nil
    }

    private func selectionFingerprint(_ element: AXUIElement, text: String, readBaselineIfNeeded: Bool = false) -> SelectionFingerprint {
        let range = selectedRange(from: element)
        let markers = axRawAttr(element, "AXSelectedTextMarkerRange")
        if range == nil && markers == nil {
            let revisionText = readBaselineIfNeeded ? (readSelectedText(from: element) ?? "") : text
            return SelectionFingerprint(anchor: element, selectedRange: nil, markers: nil,
                                        contentRevision: revisionText.hashValue, hasBaselineText: true)
        }
        return SelectionFingerprint(anchor: element, selectedRange: range,
                                    markers: markers, contentRevision: text.hashValue, hasBaselineText: false)
    }

    private func toolbarGeometry(_ selection: SelectionFingerprint, windowFrame: CGRect?,
                                 coordinates: SelectionDisplayCoordinates) -> SelectionToolbarGeometry {
        let element = selection.anchor
        var whole: CGRect?
        var first: CGRect?
        var last: CGRect?
        var lineHeight: CGFloat?
        let lineLimit = min(80, (windowFrame?.height ?? 200) * 0.4)
        if let range = selection.selectedRange, range.location >= 0, range.length > 0,
           range.location <= Int.max - range.length {
            whole = boundsForRange(range, in: element)
            let end = range.location + range.length - 1
            let firstChar = boundsForRange(CFRange(location: range.location, length: 1), in: element)
            let lastChar = boundsForRange(CFRange(location: end, length: 1), in: element)
            lineHeight = firstChar?.height ?? lastChar?.height
            first = boundsOfEdgeLine(range.location, selection: range, in: element) ?? firstChar
            last = boundsOfEdgeLine(end, selection: range, in: element) ?? lastChar
        }
        if let markers = selection.markers, whole == nil || first == nil || last == nil {
            let markerBounds = "AXBoundsForTextMarkerRange"
            whole = whole ?? parameterRect(element, markerBounds, markers)
            for isStart in [true, false] {
                guard let edge = markerEdge(element, markers: markers, isStart: isStart) else { continue }
                let step = isStart ? "AXNextTextMarkerForTextMarker" : "AXPreviousTextMarkerForTextMarker"
                let edgeChar = axParameter(element, step, edge)
                    .flatMap { axParameter(element, "AXTextMarkerRangeForUnorderedTextMarkers", [edge, $0] as CFArray) }
                    .flatMap { parameterRect(element, markerBounds, $0) }
                let lineAttr = isStart ? "AXRightLineTextMarkerRangeForTextMarker" : "AXLeftLineTextMarkerRangeForTextMarker"
                let clippedLine = axParameter(element, lineAttr, edge)
                    .flatMap { parameterRect(element, markerBounds, $0) }
                    .flatMap { rect -> CGRect? in
                        let candidate = whole.map { rect.intersection($0) } ?? rect
                        return SelectionToolbarPlacement.isRectUsable(candidate) && candidate.height <= lineLimit ? candidate : nil
                    }
                let bounds = clippedLine ?? edgeChar
                if let bounds {
                    if isStart { first = first ?? bounds } else { last = last ?? bounds }
                }
                lineHeight = lineHeight ?? edgeChar?.height ?? bounds?.height
            }
        }
        first = first.flatMap { $0.height <= lineLimit ? coordinates.rect($0) : nil }
        last = last.flatMap { $0.height <= lineLimit ? coordinates.rect($0) : nil }
        let height = lineHeight.flatMap { $0 <= lineLimit ? $0 : nil } ?? 16
        let usable = SelectionToolbarPlacement.trustworthySelection(whole.map(coordinates.rect), in: windowFrame,
                                                                     subranges: [first, last].compactMap { $0 })
        let separatedLines = first.flatMap { first in last.map { abs(first.midY - $0.midY) > height * 0.65 } } ?? false
        let multiline = (usable?.height ?? 0) > 1.6 * height || separatedLines
        return SelectionToolbarGeometry(selection: usable, firstLine: first, lastLine: last, lineHeight: height, multiline: multiline)
    }

    private func axParameter(_ element: AXUIElement, _ attr: String, _ argument: AnyObject) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyParameterizedAttributeValue(element, attr as CFString, argument, &value) == .success ? value : nil
    }

    private func parameterRect(_ element: AXUIElement, _ attr: String, _ argument: AnyObject) -> CGRect? {
        guard let value = axParameter(element, attr, argument), CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var rect = CGRect.zero
        return AXValueGetValue(value as! AXValue, .cgRect, &rect) && SelectionToolbarPlacement.isRectUsable(rect) ? rect : nil
    }

    private func boundsForRange(_ range: CFRange, in element: AXUIElement) -> CGRect? {
        var range = range
        guard let value = AXValueCreate(.cfRange, &range) else { return nil }
        return parameterRect(element, kAXBoundsForRangeParameterizedAttribute, value)
    }

    private func boundsOfEdgeLine(_ index: Int, selection: CFRange, in element: AXUIElement) -> CGRect? {
        guard let line = axParameter(element, kAXLineForIndexParameterizedAttribute, NSNumber(value: index)),
              let raw = axParameter(element, kAXRangeForLineParameterizedAttribute, line),
              CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range), range.location >= 0, range.length > 0,
              range.location <= Int.max - range.length else { return nil }
        let start = max(range.location, selection.location)
        let end = min(range.location + range.length, selection.location + selection.length)
        return end > start ? boundsForRange(CFRange(location: start, length: end - start), in: element) : nil
    }

    private func axFrame(_ element: AXUIElement) -> CGRect? {
        guard let point = axRawAttr(element, kAXPositionAttribute), CFGetTypeID(point) == AXValueGetTypeID(),
              let size = axRawAttr(element, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(point as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
        let frame = CGRect(origin: origin, size: dimensions)
        return SelectionToolbarPlacement.isRectUsable(frame) ? frame : nil
    }

    public func clearCachedTurns() {
        lastTranscriptLock.lock()
        lastSnapshotId = ""
        lastBundleId = ""
        lastTurns.removeAll()
        lastFollowSources.removeAll()
        lastSourcePrivacy = QuickReadSourcePrivacy(.unknown)
        lastTranscriptLock.unlock()
    }

    public static func isAccessibilityTrusted(prompt: Bool = false) -> Bool {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        let options = [key: prompt] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    public static func openAccessibilitySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    /// Lightweight main-thread source identity capture BEFORE any panel activates or expands.
    /// Avoids multi-node AX tree walks on the AppKit main thread so clicking buttons never stalls.
    public func captureSnapshot(requestId: String, clipboardTracker: ClipboardChangeTracker, fallbackApp: NSRunningApplication? = nil) -> SourceSnapshot {
        let mouse = NSEvent.mouseLocation
        let pbSnap = clipboardTracker.snapshot()
        let myPid = ProcessInfo.processInfo.processIdentifier

        var targetApp = NSWorkspace.shared.frontmostApplication
        if targetApp?.processIdentifier == myPid {
            targetApp = fallbackApp
        }

        let pid = targetApp?.processIdentifier ?? 0
        let bundleId = targetApp?.bundleIdentifier ?? ""
        let appName = targetApp?.localizedName ?? ""

        return SourceSnapshot(
            requestId: requestId,
            pid: pid,
            bundleId: bundleId,
            appName: appName,
            windowElement: nil,
            focusedElement: nil,
            focusedIsEditable: false,
            focusedIsSecure: false,
            selectionText: "",
            selectionBounds: nil,
            mouseLocation: mouse,
            pasteboardChangeCount: pbSnap.changeCount,
            capturedAt: Date()
        )
    }

    /// Reads the next assistant reply ONLY if snapshot UUID matches AND role is "assistant".
    public func readNextReply(requestId: String, nextReplyKey: String) -> QuickReadTriggerPayload {
        let parts = nextReplyKey.split(separator: "|", maxSplits: 1)
        guard parts.count == 2 else {
            return QuickReadTriggerPayload(
                requestId: requestId,
                mode: .nextReply,
                sourceKind: .none,
                sourceBundleId: "",
                sourceAppName: "",
                extractorName: "cached_turns",
                confidence: "low",
                errorCode: "next_reply_missing",
                errorMessage: "未找到下一条回复，请重新选择起点。"
            )
        }
        let expectedSnapshot = String(parts[0])
        let turnKey = String(parts[1])

        lastTranscriptLock.lock()
        let snapId = lastSnapshotId
        let bundleId = lastBundleId
        let turns = lastTurns
        let privacy = lastSourcePrivacy
        let follow = lastFollowSources[turnKey]
        lastTranscriptLock.unlock()

        guard !snapId.isEmpty, snapId == expectedSnapshot,
              let idx = turns.firstIndex(where: { $0.key == turnKey && $0.role == "assistant" }) else {
            return QuickReadTriggerPayload(
                requestId: requestId,
                mode: .nextReply,
                sourceKind: .none,
                sourceBundleId: bundleId,
                sourceAppName: appDisplayName(for: bundleId),
                extractorName: "cached_turns",
                confidence: "low",
                errorCode: "next_reply_missing",
                errorMessage: "对话已更新或已停止，请重新选择起点。"
            )
        }

        let turn = turns[idx]
        let nextAssistant = turns[(idx + 1)...].first(where: { $0.role == "assistant" })
        var payload = QuickReadTriggerPayload(
            requestId: requestId,
            mode: .nextReply,
            sourceKind: .mainContent,
            sourceBundleId: bundleId,
            sourceAppName: appDisplayName(for: bundleId),
            extractorName: "cached_turns",
            privacy: privacy,
            text: turn.fullText,
            blocks: turn.blocks,
            selectionTruncatedToReplyEnd: true,
            partialContentWarning: turn.partialWarning,
            hasNextReply: nextAssistant != nil,
            nextReplyKey: nextAssistant.map { "\(snapId)|\($0.key)" },
            confidence: "high"
        )
        payload.followSource = follow
        payload.sourceMap = follow?.map
        return payload
    }

    /// Performs extraction off the main thread with strict timeout & source-stability checks.
    public func extractAsync(
        snapshot: SourceSnapshot,
        mode: QuickReadMode,
        clipboardTracker: ClipboardChangeTracker,
        explicitServiceText: String? = nil,
        verifyFrontmost: Bool = true,
        completion: @escaping (QuickReadTriggerPayload) -> Void
    ) {
        queue.async { [weak self] in
            guard let self = self else { return }
            var result = self.performExtraction(
                snapshot: snapshot,
                mode: mode,
                clipboardTracker: clipboardTracker,
                explicitServiceText: explicitServiceText,
                verifyFrontmost: verifyFrontmost
            )
            result.sourceMap = result.followSource?.map
            completion(result)
        }
    }

    func prepareToolbarSelection(_ payload: QuickReadTriggerPayload, selection: SelectionActionSnapshot,
                                 completion: @escaping (QuickReadTriggerPayload) -> Void) {
        queue.async { [weak self] in
            guard let self else { return }
            if !AXExtractionRules.accessibilityWakeAttributes(for: selection.bundleId).isEmpty, selection.pid > 0 {
                let axApp = AXUIElementCreateApplication(selection.pid)
                _ = self.ensureAccessibilityAwake(
                    axApp: axApp,
                    pid: selection.pid,
                    bundleId: selection.bundleId,
                    deadline: Date().addingTimeInterval(0.6),
                    restoreTimeout: 0
                )
            }
            var payload = payload
            let result = self.selectionSource(text: selection.text, element: selection.anchor, window: selection.window,
                                              pid: selection.pid, range: selection.selectedRange,
                                              markers: selection.fingerprint.markers)
            payload.blocks = [result.block]
            payload.followSource = result.follow
            payload.sourceMap = result.follow?.map
            completion(payload)
        }
    }

    private func normalizeWebTextElement(_ el: AXUIElement) -> AXUIElement {
        let role = axString(el, kAXRoleAttribute)
        if role == "AXStaticText" { return el }
        if role == "AXInlineTextBox", let parent = axElement(el, kAXParentAttribute),
           axString(parent, kAXRoleAttribute) == "AXStaticText" {
            return parent
        }
        return el
    }

    private func sharedCharacterRange(for el: AXUIElement) -> CFRange? {
        guard let raw = axRawAttr(el, "AXSharedCharacterRange"), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range) else { return nil }
        return AXExtractionRules.validatedSharedCharacterRange(range)
    }

    private func enclosingClipElements(of element: AXUIElement, upTo window: AXUIElement?) -> [AXUIElement] {
        var reversed: [AXUIElement] = []
        var cur: AXUIElement? = axElement(element, kAXParentAttribute)
        for _ in 0..<48 {
            guard let node = cur else { break }
            let role = axString(node, kAXRoleAttribute) ?? ""
            if role == kAXScrollAreaRole || role == "AXWebArea" {
                reversed.append(node)
            }
            if role == "AXWindow" || (window.map { CFEqual(node, $0) } ?? false) { break }
            cur = axElement(node, kAXParentAttribute)
        }
        return reversed.reversed()
    }

    private func verifiedClipElements(for element: AXUIElement, document: AXUIElement, window: AXUIElement?, clips: [AXUIElement]) -> [AXUIElement] {
        guard !clips.isEmpty, let window,
              let elemWin = axElement(element, kAXWindowAttribute), CFEqual(elemWin, window),
              let docWin = axElement(document, kAXWindowAttribute), CFEqual(docWin, window) else {
            return []
        }
        return clips
    }

    private func markerOffsetInElement(_ element: AXUIElement, marker: AnyObject, host: AXUIElement) -> Int? {
        guard let elRange = axParameter(host, "AXTextMarkerRangeForUIElement", element),
              let elStart = markerEdge(host, markers: elRange, isStart: true),
              let prefixRange = axParameter(host, "AXTextMarkerRangeForUnorderedTextMarkers", [elStart, marker] as CFArray),
              let prefixStr = axParameter(host, "AXStringForTextMarkerRange", prefixRange) as? String else {
            return nil
        }
        return prefixStr.utf16.count
    }

    private func lowestCommonAncestor(_ lhs: AXUIElement, _ rhs: AXUIElement, stopAt limit: AXUIElement) -> AXUIElement? {
        var lhsChain: [AXUIElement] = []
        var cur: AXUIElement? = lhs
        for _ in 0..<48 {
            guard let node = cur else { break }
            lhsChain.append(node)
            if CFEqual(node, limit) || axString(node, kAXRoleAttribute) == "AXWindow" { break }
            cur = axElement(node, kAXParentAttribute)
        }
        cur = rhs
        for _ in 0..<48 {
            guard let node = cur else { break }
            if lhsChain.contains(where: { CFEqual($0, node) }) { return node }
            if CFEqual(node, limit) || axString(node, kAXRoleAttribute) == "AXWindow" { break }
            cur = axElement(node, kAXParentAttribute)
        }
        return nil
    }

    private func collectWebLeafElements(
        from root: AXUIElement,
        startEl: AXUIElement,
        endEl: AXUIElement,
        maxNodes: Int = 800,
        deadline: Date = .distantFuture,
        allowPartial: Bool = false
    ) -> [AXUIElement] {
        var leaves: [AXUIElement] = []
        var visited = 0
        var started = false
        var finished = false

        func walk(_ el: AXUIElement) {
            if finished || visited >= maxNodes || Date() >= deadline { return }
            visited += 1
            if CFEqual(el, startEl) { started = true }
            let role = axString(el, kAXRoleAttribute) ?? ""
            let subrole = axString(el, kAXSubroleAttribute) ?? ""
            if subrole == "AXSecureTextField" || role == "AXButton" || role == "AXPopUpButton"
                || role == "AXMenuButton" || role == "AXListMarker"
                || subrole == "AXLandmarkNavigation" || subrole == "AXLandmarkBanner" || subrole == "AXLandmarkComplementary" {
                if CFEqual(el, endEl) { finished = true }
                return
            }
            let children = axChildren(el) ?? []
            if role == "AXStaticText" || children.isEmpty {
                if started && role == "AXStaticText" {
                    leaves.append(el)
                }
            } else {
                for child in children {
                    walk(child)
                    if finished || visited >= maxNodes || Date() >= deadline { break }
                }
            }
            if CFEqual(el, endEl) { finished = true }
        }
        walk(root)
        return (finished || allowPartial) ? leaves : []
    }

    private func webSelectionSource(
        text: String,
        webArea: AXUIElement,
        window: AXUIElement?,
        pid: pid_t,
        markers: AnyObject,
        block: ExtractedBlock,
        unverified: () -> QuickReadHighlightSource?
    ) -> (block: ExtractedBlock, follow: QuickReadHighlightSource?) {
        guard let startMarker = markerEdge(webArea, markers: markers, isStart: true),
              let endMarker = markerEdge(webArea, markers: markers, isStart: false),
              let rawStartEl = axParameter(webArea, "AXUIElementForTextMarker", startMarker),
              CFGetTypeID(rawStartEl) == AXUIElementGetTypeID(),
              let rawEndEl = axParameter(webArea, "AXUIElementForTextMarker", endMarker),
              CFGetTypeID(rawEndEl) == AXUIElementGetTypeID() else {
            return (block, unverified())
        }
        let startEl = normalizeWebTextElement(rawStartEl as! AXUIElement)
        let endEl = normalizeWebTextElement(rawEndEl as! AXUIElement)
        let rawClips = enclosingClipElements(of: startEl, upTo: window)

        if CFEqual(startEl, endEl) {
            guard let full = axString(startEl, kAXValueAttribute), !full.isEmpty else {
                return (block, unverified())
            }
            let nsFull = full as NSString
            var resolvedRange: NSRange?
            if let sLoc = markerOffsetInElement(startEl, marker: startMarker, host: webArea),
               let eLoc = markerOffsetInElement(startEl, marker: endMarker, host: webArea),
               sLoc >= 0, eLoc > sLoc, eLoc <= nsFull.length {
                let raw = nsFull.substring(with: NSRange(location: sLoc, length: eLoc - sLoc))
                if let trimmed = raw.utf16.elementsEqual(text.utf16)
                    ? NSRange(location: 0, length: raw.utf16.count)
                    : AXExtractionRules.exactTrimmedRange(raw: raw, text: text) {
                    resolvedRange = NSRange(location: sLoc + trimmed.location, length: trimmed.length)
                }
            }
            if resolvedRange == nil {
                let firstHit = nsFull.range(of: text)
                if firstHit.location != NSNotFound {
                    let restStart = firstHit.location + 1
                    let secondHit = restStart < nsFull.length
                        ? nsFull.range(of: text, options: [], range: NSRange(location: restStart, length: nsFull.length - restStart))
                        : NSRange(location: NSNotFound, length: 0)
                    if secondHit.location == NSNotFound {
                        resolvedRange = firstHit
                    }
                }
            }
            guard let original = resolvedRange else { return (block, unverified()) }
            let mapped = ExtractedBlock(kind: .paragraph, text: text, blockId: block.blockId,
                                        startUtf16: original.location, endUtf16: NSMaxRange(original))
            let clips = verifiedClipElements(for: startEl, document: webArea, window: window, clips: rawClips)
            let target = QuickReadHighlightTarget(element: startEl, value: full, range: original, clipElements: clips)
            return (mapped, QuickReadHighlightSource.capture(window: window, document: webArea, webArea: webArea, pid: pid,
                                                             targets: [block.blockId: target], originalRange: mapped.sourceSpans[0]))
        }

        guard let lca = lowestCommonAncestor(startEl, endEl, stopAt: webArea) else {
            return (block, unverified())
        }
        let leaves = collectWebLeafElements(from: lca, startEl: startEl, endEl: endEl)
        guard !leaves.isEmpty else { return (block, unverified()) }

        let nsText = text as NSString
        var cursor = 0
        var spans: [QuickReadSourceSpan] = []
        var targets: [String: QuickReadHighlightTarget] = [:]

        for leaf in leaves {
            guard let full = axString(leaf, kAXValueAttribute), !full.isEmpty else { continue }
            let fullLen = full.utf16.count
            let isFirst = CFEqual(leaf, startEl)
            let isLast = CFEqual(leaf, endEl)
            let rawStart = isFirst ? (markerOffsetInElement(leaf, marker: startMarker, host: webArea) ?? 0) : 0
            let rawEnd = isLast ? (markerOffsetInElement(leaf, marker: endMarker, host: webArea) ?? fullLen) : fullLen
            let s = min(max(0, rawStart), fullLen)
            let e = min(max(s, rawEnd), fullLen)
            guard e > s else { continue }
            let frag = AXExtractionRules.safeSubstringUtf16(full, location: s, length: e - s)
            let fragTrim = frag.trimmingCharacters(in: .whitespacesAndNewlines)
            if fragTrim.isEmpty { continue }

            while cursor < nsText.length {
                let seq = nsText.rangeOfComposedCharacterSequence(at: cursor)
                if !nsText.substring(with: seq).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { break }
                cursor = NSMaxRange(seq)
            }
            let remainingLen = nsText.length - cursor
            guard remainingLen >= fragTrim.utf16.count,
                  nsText.substring(with: NSRange(location: cursor, length: fragTrim.utf16.count)) == fragTrim,
                  let trimInFrag = AXExtractionRules.exactTrimmedRange(raw: frag, text: fragTrim) else {
                return (block, unverified())
            }
            let leafId = UUID().uuidString
            let leafStart = s + trimInFrag.location
            let leafRange = NSRange(location: leafStart, length: trimInFrag.length)
            spans.append(QuickReadSourceSpan(blockId: leafId, startUtf16: leafStart,
                                             endUtf16: NSMaxRange(leafRange), blockOffsetUtf16: cursor))
            let leafClips = verifiedClipElements(for: leaf, document: webArea, window: window,
                                                 clips: enclosingClipElements(of: leaf, upTo: window))
            targets[leafId] = QuickReadHighlightTarget(element: leaf, value: full, range: leafRange, clipElements: leafClips)
            cursor += fragTrim.utf16.count
        }
        while cursor < nsText.length {
            let seq = nsText.rangeOfComposedCharacterSequence(at: cursor)
            if !nsText.substring(with: seq).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return (block, unverified())
            }
            cursor = NSMaxRange(seq)
        }
        guard !spans.isEmpty else { return (block, unverified()) }
        let mapped = ExtractedBlock(kind: .paragraph, text: text, blockId: block.blockId, sourceSpans: spans)
        return (mapped, QuickReadHighlightSource.capture(window: window, document: webArea, webArea: webArea, pid: pid,
                                                         targets: targets, originalRange: QuickReadSourceSpan(blockId: block.blockId, startUtf16: nil, endUtf16: nil)))
    }

    private func selectionSource(text: String, element: AXUIElement?, window: AXUIElement?, pid: pid_t,
                                 range: CFRange?, markers: AnyObject? = nil) -> (block: ExtractedBlock, follow: QuickReadHighlightSource?) {
        let block = ExtractedBlock(kind: .paragraph, text: text)
        guard let element, AXIsProcessTrusted() else { return (block, nil) }
        AXUIElementSetMessagingTimeout(element, 0.04)
        let unverified = { QuickReadHighlightSource.capture(window: window, document: element, pid: pid,
                                                            targets: [:], originalRange: block.sourceSpans[0]) }
        if let range, range.location >= 0, range.length > 0,
           let full = axString(element, kAXValueAttribute), !full.isEmpty {
            let sharedOffset = sharedCharacterRange(for: element)?.location ?? 0
            let localLocation = (sharedOffset > 0 && range.location >= sharedOffset) ? (range.location - sharedOffset) : range.location
            let fullUtf16 = full.utf16.count
            if localLocation >= 0 && localLocation <= fullUtf16 && range.length <= fullUtf16 - localLocation {
                let selected = (full as NSString).substring(with: NSRange(location: localLocation, length: range.length))
                // Snapshot selection can include leading/trailing whitespace. Confirm
                // the exact UTF-16 range on the captured AX element before using it.
                let trimmed = selected.utf16.elementsEqual(text.utf16)
                    ? NSRange(location: 0, length: selected.utf16.count)
                    : AXExtractionRules.exactTrimmedRange(raw: selected, text: text)
                if let trimmed {
                    let original = NSRange(location: localLocation + trimmed.location, length: trimmed.length)
                    let mapped = ExtractedBlock(kind: .paragraph, text: text, blockId: block.blockId,
                                                startUtf16: original.location, endUtf16: NSMaxRange(original))
                    let clips = sharedOffset > 0
                        ? verifiedClipElements(for: element, document: element, window: window,
                                               clips: enclosingClipElements(of: element, upTo: window))
                        : []
                    let target = QuickReadHighlightTarget(element: element, value: full, range: original,
                                                          clipElements: clips, indexOffset: sharedOffset)
                    return (mapped, QuickReadHighlightSource.capture(window: window, document: element, pid: pid,
                                                                     targets: [block.blockId: target], originalRange: mapped.sourceSpans[0]))
                }
            }
        }
        if let m = markers ?? axRawAttr(element, "AXSelectedTextMarkerRange") {
            let host = (axString(element, kAXRoleAttribute) == "AXWebArea")
                ? element
                : (window.flatMap { findShallowWebArea($0, maxDepth: 12, budget: 200) } ?? element)
            return webSelectionSource(text: text, webArea: host, window: window, pid: pid, markers: m,
                                      block: block, unverified: unverified)
        }
        return (block, unverified())
    }

    private func sourceRanges(_ blocks: [ExtractedBlock]) -> [String: NSRange] {
        var ranges: [String: NSRange] = [:]
        for block in blocks {
            for span in block.sourceSpans {
                guard let start = span.startUtf16, let end = span.endUtf16 else { continue }
                let range = NSRange(location: start, length: end - start)
                ranges[span.blockId] = ranges[span.blockId].map { NSUnionRange($0, range) } ?? range
            }
        }
        return ranges
    }

    private func structuredTargets(_ root: AXNodeSnapshot, blocks: [ExtractedBlock]) -> [String: QuickReadHighlightTarget] {
        let ranges = sourceRanges(blocks)
        var result: [String: QuickReadHighlightTarget] = [:]
        func visit(_ node: AXNodeSnapshot) {
            if let range = ranges[node.id], let element = node.element {
                result[node.id] = QuickReadHighlightTarget(element: element, value: node.value, range: range, clipElements: node.clipElements)
            }
            for child in node.children { visit(child) }
        }
        visit(root)
        return result
    }

    private func structuredSource(_ document: AXNodeSnapshot, win: AXUIElement, blocks: [ExtractedBlock],
                                  targets: [String: QuickReadHighlightTarget]) -> QuickReadHighlightSource? {
        var pid: pid_t = 0
        guard AXUIElementGetPid(win, &pid) == .success else { return nil }
        let range = blocks.count == 1 && blocks[0].sourceSpans.count == 1 ? blocks[0].sourceSpans.first : nil
        return QuickReadHighlightSource.capture(window: win, document: document.element, pid: pid, targets: targets,
            originalRange: range ?? QuickReadSourceSpan(blockId: document.id, startUtf16: nil, endUtf16: nil))
    }

    private func performExtraction(
        snapshot: SourceSnapshot,
        mode: QuickReadMode,
        clipboardTracker: ClipboardChangeTracker,
        explicitServiceText: String?,
        verifyFrontmost: Bool
    ) -> QuickReadTriggerPayload {
        // Explicit clipboard request bypasses AX requirement completely, checking changeCount stability!
        if mode == .clipboard {
            return makeClipboardPayload(snapshot: snapshot, clipboardTracker: clipboardTracker)
        }

        let trusted = AXExtractor.isAccessibilityTrusted(prompt: false)
        if !trusted {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: mode,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "permission_guard",
                confidence: "low",
                errorCode: "ax_permission_denied",
                errorMessage: "尚未开启「辅助功能」权限。仍可点击「读剪贴板」直接朗读已复制文字。"
            )
        }

        guard snapshot.pid > 0 else {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: mode,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "none",
                confidence: "low",
                errorCode: "no_source_app",
                errorMessage: "未检测到外部应用窗口。可以先选一段文字，或复制后点击「读剪贴板」。"
            )
        }

        let deadline = Date().addingTimeInterval(2.5)
        let axApp = AXUIElementCreateApplication(snapshot.pid)
        AXUIElementSetMessagingTimeout(axApp, 0.8)

        // Inspect focused element on background queue (never blocking AppKit main thread!)
        let windowEl = snapshot.windowElement ?? axElement(axApp, kAXFocusedWindowAttribute)
        let focusedEl = snapshot.focusedElement ?? axElement(axApp, kAXFocusedUIElementAttribute)
        var focusedIsSecure = snapshot.focusedIsSecure
        var selectionText = (explicitServiceText ?? snapshot.selectionText).trimmingCharacters(in: .whitespacesAndNewlines)
        var privacy = explicitServiceText == nil ? snapshot.sourcePrivacy : QuickReadSourcePrivacy(.macosService)
        var anchorElement = focusedEl

        if let f = focusedEl {
            AXUIElementSetMessagingTimeout(f, 0.4)
            if toolbarPath(f, deadline: deadline).contains(where: { $0.role.secure }) {
                focusedIsSecure = true
            } else if selectionText.isEmpty {
                selectionText = (readSelectedText(from: f) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        if focusedIsSecure {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: mode,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "privacy_guard",
                confidence: "low",
                errorCode: "secure_field_blocked",
                errorMessage: "当前光标位于密码输入框，已出于隐私安全禁止读取。"
            )
        }

        // Step 1: Safe Electron / Browser AX wake-up if needed
        if !AXExtractionRules.accessibilityWakeAttributes(for: snapshot.bundleId).isEmpty {
            _ = ensureAccessibilityAwake(
                axApp: axApp,
                pid: snapshot.pid,
                bundleId: snapshot.bundleId,
                deadline: deadline,
                restoreTimeout: 0.8
            )
        }

        // Re-check selection on AXWebArea after waking Electron AX
        if selectionText.isEmpty, let win = windowEl {
            if let webArea = findShallowWebArea(win, maxDepth: 12, budget: 200) {
                let lateSelection = (readSelectedText(from: webArea) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !lateSelection.isEmpty {
                    selectionText = lateSelection
                    anchorElement = webArea
                }
            }
        }

        let resolvedMarkers = snapshot.capturedSelectionMarkers ?? anchorElement.flatMap { axRawAttr($0, "AXSelectedTextMarkerRange") }

        if !selectionText.isEmpty && privacy.sourceOrigin == .unknown { privacy = QuickReadSourcePrivacy(.axSelection) }

        // Mode: Read Selection — NEVER silently fall back to clipboard!
        if mode == .selection {
            if !selectionText.isEmpty {
                let source = privacy.sourceOrigin == .axSelection
                    ? selectionSource(text: selectionText, element: anchorElement, window: windowEl, pid: snapshot.pid,
                                      range: snapshot.capturedSelectionRange ?? anchorElement.flatMap(selectedRange),
                                      markers: resolvedMarkers)
                    : (block: ExtractedBlock(kind: .paragraph, text: selectionText), follow: nil)
                var payload = QuickReadTriggerPayload(
                    requestId: snapshot.requestId,
                    mode: .selection,
                    sourceKind: .selection,
                    sourceBundleId: snapshot.bundleId,
                    sourceAppName: snapshot.appName,
                    extractorName: "selection_exact",
                    privacy: privacy,
                    text: selectionText,
                    blocks: [source.block],
                    confidence: "high"
                )
                payload.followSource = source.follow
                return payload
            }
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: .selection,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "selection_empty",
                confidence: "low",
                errorCode: "no_selection",
                errorMessage: "未获取到选中文字。出于隐私保护不会自动读取剪贴板，如需朗读已复制内容请点「读剪贴板」。"
            )
        }

        // Mode: Read From Here (main content area up to end of current AI reply)
        if AXExtractionRules.terminalBundles.contains(snapshot.bundleId) {
            if !selectionText.isEmpty {
                let block = ExtractedBlock(kind: .paragraph, text: selectionText)
                return QuickReadTriggerPayload(
                    requestId: snapshot.requestId,
                    mode: .fromHere,
                    sourceKind: .selection,
                    sourceBundleId: snapshot.bundleId,
                    sourceAppName: snapshot.appName,
                    extractorName: "terminal_selection_only",
                    privacy: privacy,
                    text: selectionText,
                    blocks: [block],
                    confidence: "selection_only",
                    errorMessage: "终端界面已自动改为仅朗读所选文字，避免误念历史命令。"
                )
            }
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: .fromHere,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "terminal_selection_only",
                confidence: "selection_only",
                errorCode: "no_selection",
                errorMessage: "终端内请先选中想听的文字。"
            )
        }

        // Abort if user switched away to another app during extraction
        if verifyFrontmost,
           let front = NSWorkspace.shared.frontmostApplication,
           front.processIdentifier != snapshot.pid,
           front.processIdentifier != ProcessInfo.processInfo.processIdentifier {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: mode,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "source_changed",
                confidence: "low",
                errorCode: "source_changed",
                errorMessage: "提取期间切换了窗口，已取消本次朗读以防读错内容。"
            )
        }

        guard let win = snapshot.windowElement ?? axElement(axApp, kAXFocusedWindowAttribute) else {
            return fallbackOrError(snapshot: snapshot, selectionText: selectionText, privacy: privacy, errorCode: "window_unavailable", message: "未获取到窗口内容，请复制该条回复后点击「读剪贴板」。")
        }

        // Try extracting structured main content by app-specific strategy
        let contentPrivacy = QuickReadSourcePrivacy(.axMainContent, parent: privacy.sourceOrigin == .unknown ? nil : privacy)
        let (preceding, following) = readSelectionContext(from: anchorElement,
                                                          capturedRange: snapshot.capturedSelectionRange,
                                                          capturedMarkers: resolvedMarkers)
        let extracted: (output: AXExtractionOutput, extractorName: String)?

        if snapshot.bundleId == "com.google.antigravity" {
            extracted = (extractChatApp(win: win, bundleId: snapshot.bundleId, privacy: contentPrivacy, selectionText: selectionText, preceding: preceding, following: following, deadline: deadline), "antigravity_ax")
        } else if snapshot.bundleId == "com.openai.codex" {
            extracted = (extractChatApp(win: win, bundleId: snapshot.bundleId, privacy: contentPrivacy, selectionText: selectionText, preceding: preceding, following: following, deadline: deadline), "codex_ax")
        } else if snapshot.bundleId == "com.deepseek.dsh" {
            extracted = (extractChatApp(win: win, bundleId: snapshot.bundleId, privacy: contentPrivacy, selectionText: selectionText, preceding: preceding, following: following, deadline: deadline), "deepseek_harness_ax")
        } else if snapshot.bundleId == "com.google.GeminiMacOS" {
            extracted = (extractGeminiMac(win: win, anchor: anchorElement, bundleId: snapshot.bundleId, privacy: contentPrivacy, selectionText: selectionText, capturedRange: snapshot.capturedSelectionRange, preceding: preceding, following: following, deadline: deadline), "gemini_mac_ax")
        } else {
            extracted = (extractGenericApp(win: win, anchor: anchorElement, bundleId: snapshot.bundleId, selectionText: selectionText,
                                           capturedRange: snapshot.capturedSelectionRange, capturedMarkers: resolvedMarkers,
                                           preceding: preceding, following: following, deadline: deadline), "generic_ax")
        }

        guard let res = extracted else {
            return fallbackOrError(snapshot: snapshot, selectionText: selectionText, privacy: privacy, errorCode: "extract_failed", message: "未能定位正文区域。")
        }

        if let candidates = res.output.candidates, !candidates.isEmpty {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: .fromHere,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: res.extractorName,
                confidence: "low",
                errorCode: "ambiguous_anchor",
                errorMessage: "这段文字在当前回复里出现了多次，请多选几个字后再试。",
                candidates: candidates
            )
        }

        if res.output.blocks.isEmpty {
            if !selectionText.isEmpty {
                let source = privacy.sourceOrigin == .axSelection
                    ? selectionSource(text: selectionText, element: anchorElement, window: win, pid: snapshot.pid,
                                      range: snapshot.capturedSelectionRange ?? anchorElement.flatMap(selectedRange),
                                      markers: resolvedMarkers)
                    : (block: ExtractedBlock(kind: .paragraph, text: selectionText), follow: nil)
                var payload = QuickReadTriggerPayload(
                    requestId: snapshot.requestId,
                    mode: .fromHere,
                    sourceKind: .selection,
                    sourceBundleId: snapshot.bundleId,
                    sourceAppName: snapshot.appName,
                    extractorName: res.extractorName + "_fallback_selection",
                    privacy: privacy,
                    text: selectionText,
                    blocks: [source.block],
                    confidence: "selection_only",
                    errorMessage: "未能确认后续正文边界，已只朗读你选中的这段文字。"
                )
                payload.followSource = source.follow
                return payload
            }
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: .fromHere,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: res.extractorName,
                confidence: "low",
                errorCode: "no_anchor",
                errorMessage: "请先选中正文中的一句作为起点，或复制该条回复后点「读剪贴板」。"
            )
        }

        var payload = QuickReadTriggerPayload(
            requestId: snapshot.requestId,
            mode: .fromHere,
            sourceKind: .mainContent,
            sourceBundleId: snapshot.bundleId,
            sourceAppName: snapshot.appName,
            extractorName: res.extractorName,
            privacy: contentPrivacy,
            text: res.output.slicedText,
            blocks: res.output.blocks,
            selectionTruncatedToReplyEnd: true,
            partialContentWarning: res.output.partialWarning,
            hasNextReply: res.output.hasNextReply,
            nextReplyKey: res.output.nextReplyKey,
            confidence: res.output.confidence
        )
        if explicitServiceText == nil, let follow = res.output.followSource {
            let firstTarget = res.output.blocks.first?.sourceSpans.first.flatMap { follow.targets[$0.blockId] }
                ?? res.output.blocks.lazy.flatMap(\.sourceSpans).first.flatMap { follow.targets[$0.blockId] }
            let matchesAnchor: Bool = {
                if selectionText.isEmpty { return true }
                guard let target = firstTarget else { return false }
                if let anchor = anchorElement {
                    if CFEqual(anchor, target.element) || CFEqual(anchor, follow.document) { return true }
                    if target.clipElements.contains(where: { CFEqual(anchor, $0) }) { return true }
                    if isAncestor(anchor, of: target.element, maxHops: 64) { return true }
                    if res.output.blocks.first?.sourceSpans.isEmpty == true,
                       isAncestor(follow.document, of: anchor, maxHops: 64),
                       isAncestor(follow.document, of: target.element, maxHops: 64) {
                        return true
                    }
                    if let anchorRole = axString(anchor, kAXRoleAttribute),
                       AXExtractionRules.isGeminiDecorativeAnchorRole(anchorRole),
                       isAncestor(target.element, of: anchor, maxHops: 4) {
                        return true
                    }
                }
                if let resolved = res.output.resolvedAnchorElement, CFEqual(resolved, target.element) { return true }
                return false
            }()
            payload.followSource = matchesAnchor ? follow : follow.withoutHighlighting()
        }
        return payload
    }

    private func fallbackOrError(snapshot: SourceSnapshot, selectionText: String, privacy: QuickReadSourcePrivacy, errorCode: String, message: String) -> QuickReadTriggerPayload {
        if !selectionText.isEmpty {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: .fromHere,
                sourceKind: .selection,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "fallback_selection",
                privacy: privacy,
                text: selectionText,
                blocks: [ExtractedBlock(kind: .paragraph, text: selectionText)],
                confidence: "selection_only"
            )
        }
        return QuickReadTriggerPayload(
            requestId: snapshot.requestId,
            mode: .fromHere,
            sourceKind: .none,
            sourceBundleId: snapshot.bundleId,
            sourceAppName: snapshot.appName,
            extractorName: "none",
            confidence: "low",
            errorCode: errorCode,
            errorMessage: message
        )
    }

    private func makeClipboardPayload(snapshot: SourceSnapshot, clipboardTracker: ClipboardChangeTracker) -> QuickReadTriggerPayload {
        let currentSnap = clipboardTracker.snapshot()
        if currentSnap.changeCount != snapshot.pasteboardChangeCount {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: .clipboard,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "clipboard_changed",
                confidence: "low",
                errorCode: "clipboard_changed",
                errorMessage: "剪贴板内容刚刚变化，请重新点击「读剪贴板」。"
            )
        }
        let clip = clipboardTracker.readTextExplicitly()
        guard let text = clip.text, !text.isEmpty else {
            return QuickReadTriggerPayload(
                requestId: snapshot.requestId,
                mode: .clipboard,
                sourceKind: .none,
                sourceBundleId: snapshot.bundleId,
                sourceAppName: snapshot.appName,
                extractorName: "clipboard",
                clipboardAgeSec: clip.ageSec,
                confidence: "low",
                errorCode: "clipboard_empty",
                errorMessage: "剪贴板里没有可朗读的文字。"
            )
        }
        return QuickReadTriggerPayload(
            requestId: snapshot.requestId,
            mode: .clipboard,
            sourceKind: .clipboard,
            sourceBundleId: snapshot.bundleId,
            sourceAppName: "剪贴板",
            extractorName: "clipboard",
            text: text,
            blocks: [ExtractedBlock(kind: .paragraph, text: text)],
            clipboardAgeSec: clip.ageSec,
            confidence: "high"
        )
    }

    // MARK: - Electron & Browser AX Wake-Up

    private func makeLiveWakeBackend(pid: pid_t, existingApp: AXUIElement? = nil) -> AXWakeBackend {
        let app = existingApp ?? AXUIElementCreateApplication(pid)
        return AXWakeBackend(
            setMessagingTimeout: { _, timeout in
                AXUIElementSetMessagingTimeout(app, timeout)
            },
            setAttribute: { _, attr, value, timeout in
                AXUIElementSetMessagingTimeout(app, timeout)
                let err = AXUIElementSetAttributeValue(app, attr as CFString, value ? kCFBooleanTrue : kCFBooleanFalse)
                switch err {
                case .success:
                    return .success
                case .attributeUnsupported, .notImplemented, .noValue:
                    return .unsupported
                default:
                    return .failed
                }
            },
            readBoolAttribute: { _, attr, timeout in
                AXUIElementSetMessagingTimeout(app, timeout)
                return self.axRawAttr(app, attr) as? Bool
            },
            hasWebAreaChildren: { _, timeout in
                let deadline = Date().addingTimeInterval(TimeInterval(timeout))
                let firstTimeout = min(timeout, Float(max(0.005, deadline.timeIntervalSinceNow)))
                AXUIElementSetMessagingTimeout(app, firstTimeout)
                guard let win = self.axElement(app, kAXFocusedWindowAttribute) else { return nil }
                guard Date() < deadline else { return nil }
                guard let web = self.findShallowWebArea(
                    win,
                    maxDepth: 10,
                    budget: 150,
                    deadline: deadline,
                    messagingTimeout: timeout
                ) else { return nil }
                let remaining = Float(deadline.timeIntervalSinceNow)
                guard remaining > 0.005 else { return nil }
                AXUIElementSetMessagingTimeout(web, min(timeout, remaining))
                defer { AXUIElementSetMessagingTimeout(web, 0) }
                return !(self.axChildren(web) ?? []).isEmpty
            },
            sleep: { Thread.sleep(forTimeInterval: $0) }
        )
    }

    @discardableResult
    private func ensureAccessibilityAwake(
        axApp: AXUIElement,
        pid: pid_t,
        bundleId: String,
        deadline: Date,
        restoreTimeout: Float
    ) -> Bool {
        let remaining = max(0, deadline.timeIntervalSinceNow)
        let deadlineUptime = ProcessInfo.processInfo.systemUptime + remaining
        let backend = makeLiveWakeBackend(pid: pid, existingApp: axApp)
        return wakeController.ensureAccessibilityAwake(
            pid: pid,
            bundleId: bundleId,
            deadlineUptime: deadlineUptime,
            restoreTimeout: restoreTimeout,
            backend: backend
        )
    }

    // MARK: - Chat App Extraction (Antigravity / Codex / DeepSeek Harness)

    private func extractChatApp(
        win: AXUIElement,
        bundleId: String,
        privacy: QuickReadSourcePrivacy,
        selectionText: String,
        preceding: String?,
        following: String?,
        deadline: Date
    ) -> AXExtractionOutput {
        // Locate main transcript container structurally (weighted by landmarks, overflow-y-auto, thread container)
        // Use generous maxDepth (64) because Electron/Chromium chat transcripts nest inline code/bold
        // `AXStaticText` leaves at depths 35–42 beneath the root window!
        var budget = 6000
        var didTruncate = false
        let rootNode = snapshotTree(win, depth: 0, maxDepth: 64, budget: &budget, deadline: deadline, didTruncate: &didTruncate)
        let container = findMainTranscriptContainer(in: rootNode, bundleId: bundleId, selectionText: selectionText)

        guard let mainContainer = container else {
            return AXExtractionOutput(
                blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil,
                partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: nil
            )
        }

        let transcriptContainer = AXExtractionRules.findMessageListContainer(in: mainContainer, bundleId: bundleId)
        let transcriptChildren = transcriptContainer.children.filter {
            $0.subrole != "AXEmptyGroup" && !AXExtractionRules.isFooterOrComposer($0)
        }
        let turns = AXExtractionRules.partitionTranscriptTurns(children: transcriptChildren, bundleId: bundleId)

        guard !turns.isEmpty else {
            return AXExtractionOutput(blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil, partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: nil)
        }

        let needle = selectionText.trimmingCharacters(in: .whitespacesAndNewlines)
        var targetTurnIdx: Int?
        var slicedBlocks: [ExtractedBlock] = []
        var ambiguous: [QuickReadCandidate]?

        if !needle.isEmpty {
            // Search ALL assistant turns (never accidentally pick user prompts or silently pick latest duplicate!)
            var assistantMatches: [(turnIdx: Int, sliced: [ExtractedBlock])] = []
            for idx in turns.indices where turns[idx].role == "assistant" {
                let res = AXExtractionRules.sliceFromAnchor(
                    blocks: turns[idx].blocks,
                    selectedText: needle,
                    precedingContext: preceding,
                    followingContext: following
                )
                if let cands = res.ambiguousCandidates, !cands.isEmpty {
                    ambiguous = cands
                    break
                }
                if !res.sliced.isEmpty {
                    assistantMatches.append((idx, res.sliced))
                }
            }
            if ambiguous != nil {
                return AXExtractionOutput(blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil, partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: ambiguous)
            }
            if assistantMatches.count == 1 {
                targetTurnIdx = assistantMatches[0].turnIdx
                slicedBlocks = assistantMatches[0].sliced
            } else if assistantMatches.count > 1 {
                // Multiple assistant replies contain this exact selection — surface candidates instead of guessing!
                let cands = assistantMatches.prefix(5).enumerated().map { i, m -> QuickReadCandidate in
                    let preview = String(turns[m.turnIdx].fullText.prefix(48)).replacingOccurrences(of: "\n", with: " ")
                    return QuickReadCandidate(id: "turn-cand-\(i)", preview: preview, blockIndex: 0, charOffsetUtf16: 0)
                }
                return AXExtractionOutput(blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil, partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: cands)
            }
        } else {
            // No selection: read latest assistant reply in full
            if let latestAssistantIdx = turns.lastIndex(where: { $0.role == "assistant" }) {
                targetTurnIdx = latestAssistantIdx
                slicedBlocks = turns[latestAssistantIdx].blocks
            }
        }

        guard let tIdx = targetTurnIdx, !slicedBlocks.isEmpty else {
            return AXExtractionOutput(blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil, partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: nil)
        }

        return finalizeTurnOutput(
            win: win,
            bundleId: bundleId,
            privacy: privacy,
            transcriptContainer: transcriptContainer,
            documentContainer: transcriptContainer,
            turns: turns,
            targetTurnIndex: tIdx,
            slicedBlocks: slicedBlocks,
            partialWarning: didTruncate || budget <= 0,
            resolvedAnchorElement: nil
        )
    }

    private func finalizeTurnOutput(
        win: AXUIElement,
        bundleId: String,
        privacy: QuickReadSourcePrivacy,
        transcriptContainer: AXNodeSnapshot,
        documentContainer: AXNodeSnapshot,
        turns: [AXCollectedTurn],
        targetTurnIndex tIdx: Int,
        slicedBlocks: [ExtractedBlock],
        partialWarning: Bool,
        resolvedAnchorElement: AXUIElement?
    ) -> AXExtractionOutput {
        let allTargets = structuredTargets(transcriptContainer, blocks: turns.flatMap(\.blocks))
        let sourceFor = { (blocks: [ExtractedBlock]) -> QuickReadHighlightSource? in
            var targets: [String: QuickReadHighlightTarget] = [:]
            for (id, range) in self.sourceRanges(blocks) {
                if let target = allTargets[id] {
                    targets[id] = QuickReadHighlightTarget(element: target.element, value: target.value,
                        range: range, clipElements: target.clipElements)
                }
            }
            return self.structuredSource(documentContainer, win: win, blocks: blocks, targets: targets)
        }
        let selectedSource = sourceFor(slicedBlocks)
        let followingSources = turns.dropFirst(tIdx + 1).filter { $0.role == "assistant" }.reduce(into: [String: QuickReadHighlightSource]()) { result, turn in
            if let captured = selectedSource {
                var targets: [String: QuickReadHighlightTarget] = [:]
                for id in sourceRanges(turn.blocks).keys { targets[id] = allTargets[id] }
                let range = turn.blocks.count == 1 && turn.blocks[0].sourceSpans.count == 1 ? turn.blocks[0].sourceSpans.first : nil
                let map = QuickReadSourceMap(pid: captured.map.pid, windowIdentity: captured.map.windowIdentity,
                    elementIdentity: captured.map.elementIdentity, contentRevision: captured.map.contentRevision,
                    originalRange: range ?? QuickReadSourceSpan(blockId: documentContainer.id, startUtf16: nil, endUtf16: nil),
                    allowFollowHighlight: !targets.isEmpty)
                result[turn.key] = QuickReadHighlightSource(
                    map: map,
                    window: win,
                    document: captured.document,
                    webArea: captured.webArea,
                    targets: targets
                )
            }
        }
        // Bind saved turns to a unique snapshot UUID so stale next-reply buttons can never cross chats!
        let snapshotId = UUID().uuidString
        lastTranscriptLock.lock()
        lastSnapshotId = snapshotId
        lastBundleId = bundleId
        lastTurns = turns
        lastSourcePrivacy = privacy
        lastFollowSources = followingSources
        lastTranscriptLock.unlock()

        let nextAssistant = turns[(tIdx + 1)...].first(where: { $0.role == "assistant" })
        let slicedText = slicedBlocks.map(\.text).joined(separator: "\n")
        return AXExtractionOutput(
            blocks: slicedBlocks,
            slicedText: slicedText,
            hasNextReply: nextAssistant != nil,
            nextReplyKey: nextAssistant.map { "\(snapshotId)|\($0.key)" },
            partialWarning: partialWarning,
            confidence: "high",
            candidates: nil,
            followSource: selectedSource,
            resolvedAnchorElement: resolvedAnchorElement
        )
    }

    private func findSnapshotNode(in root: AXNodeSnapshot, matching target: AXUIElement) -> AXNodeSnapshot? {
        if let el = root.element, CFEqual(el, target) { return root }
        for child in root.children {
            if let hit = findSnapshotNode(in: child, matching: target) { return hit }
        }
        return nil
    }

    private func findSnapshotNode(in root: AXNodeSnapshot, id: String) -> AXNodeSnapshot? {
        if root.id == id { return root }
        for child in root.children {
            if let hit = findSnapshotNode(in: child, id: id) { return hit }
        }
        return nil
    }

    private func extractGeminiMac(
        win: AXUIElement,
        anchor: AXUIElement?,
        bundleId: String,
        privacy: QuickReadSourcePrivacy,
        selectionText: String,
        capturedRange: CFRange?,
        preceding: String?,
        following: String?,
        deadline: Date
    ) -> AXExtractionOutput {
        var budget = 5000
        var didTruncate = false
        let rootNode = snapshotTree(win, depth: 0, maxDepth: 56, budget: &budget, deadline: deadline, didTruncate: &didTruncate, skipOutline: true)
        guard let chatContainer = AXExtractionRules.findGeminiChatContainer(in: rootNode, selectionText: selectionText) else {
            return AXExtractionOutput(
                blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil,
                partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: nil
            )
        }

        // Resolve anchor element into snapshot tree (including up to 4 hops up from decorative AXUnknown/AXInlineTextBox).
        var matchedAnchorNode: AXNodeSnapshot?
        var resolvedContextSource: AXUIElement?
        if let anchor {
            matchedAnchorNode = findSnapshotNode(in: chatContainer, matching: anchor)
            if matchedAnchorNode == nil {
                var cur: AXUIElement? = anchor
                for _ in 0..<4 {
                    guard let parent = cur.flatMap({ axElement($0, kAXParentAttribute) }) else { break }
                    if let hit = findSnapshotNode(in: chatContainer, matching: parent) {
                        matchedAnchorNode = hit
                        resolvedContextSource = parent
                        break
                    }
                    cur = parent
                }
            }
            if resolvedContextSource == nil {
                var cur: AXUIElement? = anchor
                for _ in 0..<4 {
                    guard let node = cur else { break }
                    let role = axString(node, kAXRoleAttribute) ?? ""
                    if !AXExtractionRules.isGeminiDecorativeAnchorRole(role) {
                        resolvedContextSource = node
                        break
                    }
                    cur = axElement(node, kAXParentAttribute)
                }
            }
        }

        let effectiveRange = capturedRange
            ?? anchor.flatMap(selectedRange)
            ?? resolvedContextSource.flatMap(selectedRange)
        let (effectivePre, effectivePost): (String?, String?) = {
            if preceding != nil || following != nil { return (preceding, following) }
            return readSelectionContext(from: resolvedContextSource ?? anchor, capturedRange: effectiveRange)
        }()

        let resolved = AXExtractionRules.resolveGeminiMacExtraction(
            in: chatContainer,
            selectionText: selectionText,
            anchorNodeId: matchedAnchorNode?.id,
            anchorSelectedRange: effectiveRange,
            precedingContext: effectivePre,
            followingContext: effectivePost
        )

        if let candidates = resolved.candidates, !candidates.isEmpty {
            return AXExtractionOutput(
                blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil,
                partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: candidates
            )
        }
        guard resolved.targetTurnIndex >= 0, !resolved.slicedBlocks.isEmpty else {
            return AXExtractionOutput(
                blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil,
                partialWarning: didTruncate || budget <= 0, confidence: "low", candidates: nil
            )
        }

        let targetNode = resolved.resolvedAnchorNodeId.flatMap { findSnapshotNode(in: chatContainer, id: $0) }
        let resolvedEl = targetNode?.element ?? resolvedContextSource ?? anchor

        let listNode = AXExtractionRules.geminiChatListNode(in: chatContainer)
        let allAssistantBlocks = resolved.turns.dropFirst(resolved.targetTurnIndex)
            .filter { $0.role == "assistant" }
            .flatMap(\.blocks)
        let emittedTargets = structuredTargets(chatContainer, blocks: resolved.slicedBlocks + allAssistantBlocks)
        let targetElements = emittedTargets.values.map(\.element)
        let documentNode: AXNodeSnapshot = {
            if let listEl = listNode.element,
               !targetElements.isEmpty,
               targetElements.allSatisfy({ isAncestor(listEl, of: $0, maxHops: 64) }) {
                return listNode
            }
            if let containerEl = chatContainer.element,
               !targetElements.isEmpty,
               targetElements.allSatisfy({ isAncestor(containerEl, of: $0, maxHops: 64) }) {
                return chatContainer
            }
            return chatContainer.element != nil ? chatContainer : listNode
        }()

        return finalizeTurnOutput(
            win: win,
            bundleId: bundleId,
            privacy: privacy,
            transcriptContainer: chatContainer,
            documentContainer: documentNode,
            turns: resolved.turns,
            targetTurnIndex: resolved.targetTurnIndex,
            slicedBlocks: resolved.slicedBlocks,
            partialWarning: didTruncate || budget <= 0,
            resolvedAnchorElement: resolvedEl
        )
    }

    private func isAncestor(_ ancestor: AXUIElement, of descendant: AXUIElement, maxHops: Int = 64) -> Bool {
        var cur: AXUIElement? = descendant
        for _ in 0..<maxHops {
            guard let node = cur else { return false }
            if CFEqual(node, ancestor) { return true }
            cur = axElement(node, kAXParentAttribute)
        }
        return false
    }

    private func findMainLayoutArea(_ win: AXUIElement, maxDepth: Int = 10, budget: Int = 150, deadline: Date) -> AXUIElement? {
        var queue: [(AXUIElement, Int)] = [(win, 0)]
        var index = 0
        while index < queue.count && Date() < deadline {
            let (el, depth) = queue[index]
            index += 1
            let role = axString(el, kAXRoleAttribute) ?? ""
            if role == "AXTabGroup" { continue }
            if role == "AXLayoutArea", let frame = axFrame(el), frame.width >= 400 {
                return el
            }
            if depth < maxDepth, queue.count < budget, let children = axChildren(el) {
                queue.append(contentsOf: children.prefix(budget - queue.count).map { ($0, depth + 1) })
            }
        }
        return nil
    }

    private func isWordHeaderOrFooterElement(_ el: AXUIElement) -> Bool {
        let desc = axString(el, kAXDescriptionAttribute) ?? ""
        let title = axString(el, kAXTitleAttribute) ?? ""
        return AXExtractionRules.isWordHeaderOrFooterDescription(desc, title: title)
    }

    private func wordTableAncestry(for el: AXUIElement, maxHops: Int = 12) -> (cell: AXUIElement, row: AXUIElement, table: AXUIElement)? {
        var cell: AXUIElement?
        var row: AXUIElement?
        var cur: AXUIElement? = axElement(el, kAXParentAttribute)
        for _ in 0..<maxHops {
            guard let node = cur else { break }
            let role = axString(node, kAXRoleAttribute) ?? ""
            if role == "AXWindow" || role == "AXLayoutArea" { break }
            if cell == nil && role == "AXCell" {
                cell = node
            } else if cell != nil && row == nil && role == "AXRow" {
                row = node
            } else if cell != nil && row != nil && role == "AXTable" {
                return (cell!, row!, node)
            }
            cur = axElement(node, kAXParentAttribute)
        }
        return nil
    }

    private func isInsideWordTable(_ el: AXUIElement, maxHops: Int = 8) -> Bool {
        var cur: AXUIElement? = axElement(el, kAXParentAttribute)
        for _ in 0..<maxHops {
            guard let node = cur else { break }
            let role = axString(node, kAXRoleAttribute) ?? ""
            if role == "AXTable" || role == "AXCell" { return true }
            if role == "AXWindow" || role == "AXLayoutArea" { break }
            cur = axElement(node, kAXParentAttribute)
        }
        return false
    }

    private func wordPageAndLayoutArea(for el: AXUIElement, maxHops: Int = 24) -> (page: AXUIElement?, layoutArea: AXUIElement?, scrollArea: AXUIElement?) {
        var cur: AXUIElement? = el
        var prevChild: AXUIElement?
        var page: AXUIElement?
        var layoutArea: AXUIElement?
        var scrollArea: AXUIElement?
        for _ in 0..<maxHops {
            guard let node = cur else { break }
            let role = axString(node, kAXRoleAttribute) ?? ""
            if role == "AXLayoutArea" && layoutArea == nil {
                layoutArea = node
                if let prev = prevChild, !CFEqual(prev, el) {
                    page = prev
                }
            }
            if role == kAXScrollAreaRole && scrollArea == nil {
                scrollArea = node
            }
            if role == "AXWindow" { break }
            prevChild = node
            cur = axElement(node, kAXParentAttribute)
        }
        return (page, layoutArea, scrollArea)
    }

    private func scanWordPageElements(
        _ page: AXUIElement,
        deadline: Date
    ) -> (tables: [AXUIElement], body: AXUIElement?, bodyShared: [AXUIElement]) {
        var tables: [AXUIElement] = []
        var body: AXUIElement?
        var bodyShared: [AXUIElement] = []
        var queue = [page]
        var idx = 0
        let nodeLimit = 500
        while idx < queue.count && idx < nodeLimit && Date() < deadline {
            let cur = queue[idx]
            idx += 1
            let role = axString(cur, kAXRoleAttribute) ?? ""
            if role == "AXColumn" { continue }
            if role == "AXTable" {
                tables.append(cur)
                continue
            }
            if role == "AXTextArea" {
                if body == nil && !isWordHeaderOrFooterElement(cur) && !isInsideWordTable(cur),
                   let shared = axRawAttr(cur, "AXSharedTextUIElements") as? [AXUIElement], shared.count >= 1 {
                    body = cur
                    bodyShared = shared
                }
                continue
            }
            if queue.count < nodeLimit, let children = axChildren(cur) {
                queue.append(contentsOf: children.prefix(nodeLimit - queue.count))
            }
        }
        return (tables, body, bodyShared)
    }

    private func matchesWordSelectionText(_ text: String, needle: String) -> Bool {
        let trimmed = needle.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return true }
        if text.contains(trimmed) { return true }
        let compactNeedle = AXExtractionRules.compactWhitespaceWithOffsets(trimmed).compact
        guard compactNeedle.count >= 4 else { return false }
        return AXExtractionRules.compactWhitespaceWithOffsets(text).compact.contains(compactNeedle)
    }

    private func sortWordTablesInReadingOrder(_ tables: [AXUIElement]) -> [AXUIElement] {
        guard tables.count > 1 else { return tables }
        let framed = tables.compactMap { el -> (el: AXUIElement, frame: CGRect)? in
            guard let f = axFrame(el), f.height > 4 else { return nil }
            return (el, f)
        }
        guard framed.count == tables.count else { return tables }
        return framed.sorted {
            if abs($0.frame.minY - $1.frame.minY) > 2 { return $0.frame.minY < $1.frame.minY }
            return $0.frame.minX < $1.frame.minX
        }.map(\.el)
    }

    private func resolveLayoutScrollArea(
        from startEl: AXUIElement,
        layoutArea: AXUIElement?,
        existingScrollEl: AXUIElement? = nil,
        maxHops: Int = 24
    ) -> (docEl: AXUIElement, scrollEl: AXUIElement?) {
        var docEl: AXUIElement = layoutArea ?? startEl
        var scrollEl = existingScrollEl
        if scrollEl != nil && layoutArea != nil {
            return (docEl, scrollEl)
        }
        var cur: AXUIElement? = layoutArea ?? startEl
        for _ in 0..<maxHops {
            guard let node = cur else { break }
            let role = axString(node, kAXRoleAttribute) ?? ""
            if layoutArea == nil && role == "AXLayoutArea" { docEl = node }
            if role == kAXScrollAreaRole && scrollEl == nil { scrollEl = node }
            if role == "AXWindow" { break }
            cur = axElement(node, kAXParentAttribute)
        }
        return (docEl, scrollEl)
    }

    private func buildSharedHighlightSource(
        win: AXUIElement,
        docEl: AXUIElement,
        scrollEl: AXUIElement?,
        items: [(blockId: String, element: AXUIElement, value: String, range: NSRange, indexOffset: Int)],
        firstSpan: QuickReadSourceSpan
    ) -> QuickReadHighlightSource? {
        let docHasWindow = axElement(docEl, kAXWindowAttribute).map { CFEqual($0, win) } ?? false
        var targets: [String: QuickReadHighlightTarget] = [:]
        for item in items {
            let elemHasWindow = axElement(item.element, kAXWindowAttribute).map { CFEqual($0, win) } ?? false
            let clips = (docHasWindow && elemHasWindow) ? (scrollEl.map { [$0] } ?? []) : []
            targets[item.blockId] = QuickReadHighlightTarget(
                element: item.element,
                value: item.value,
                range: item.range,
                clipElements: clips,
                indexOffset: item.indexOffset
            )
        }
        var pid: pid_t = 0
        AXUIElementGetPid(win, &pid)
        return QuickReadHighlightSource.capture(window: win, document: docEl, pid: pid, targets: targets, originalRange: firstSpan)
    }

    private func firstMeasurableSampleRange(in text: String) -> NSRange? {
        let ns = text as NSString
        let skip = CharacterSet.whitespacesAndNewlines.union(.controlCharacters)
        var pos = 0
        while pos < ns.length {
            let seq = ns.rangeOfComposedCharacterSequence(at: pos)
            if !ns.substring(with: seq).trimmingCharacters(in: skip).isEmpty {
                return seq
            }
            pos = NSMaxRange(seq)
        }
        return nil
    }

    private func findWordPageAnchor(
        in page: AXUIElement,
        selectionText: String,
        bundleId: String = "",
        deadline: Date = .distantFuture
    ) -> (el: AXUIElement, shared: [AXUIElement], table: AXUIElement?, kind: AXExtractionRules.WordAnchorKind, priority: Int)? {
        let isWord = bundleId == "com.microsoft.Word"
        var queue = [page]
        var idx = 0
        let nodeLimit = 800
        var best: (el: AXUIElement, shared: [AXUIElement], table: AXUIElement?, kind: AXExtractionRules.WordAnchorKind, priority: Int)?

        func evaluatePriority(for el: AXUIElement) -> Int? {
            let sel = (readSelectedText(from: el) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let val = axString(el, kAXValueAttribute) ?? ""
            let hasValidRange = selectedRange(from: el).map { $0.location >= 0 && $0.location < Int.max / 2 } ?? false
            return AXExtractionRules.wordPageCandidatePriority(
                querySelectionText: selectionText,
                elementSelectedText: sel,
                hasValidSelectedRange: hasValidRange,
                valueMatchesSelection: !selectionText.isEmpty && matchesWordSelectionText(val, needle: selectionText),
                hasNonEmptyValue: !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            )
        }

        while idx < queue.count && idx < nodeLimit && Date() < deadline {
            let cur = queue[idx]
            idx += 1
            let role = axString(cur, kAXRoleAttribute) ?? ""
            if role == "AXColumn" { continue }

            if role == "AXTextArea" {
                if isWordHeaderOrFooterElement(cur) { continue }
                if isWord, let ancestry = wordTableAncestry(for: cur) {
                    if let pri = evaluatePriority(for: cur) {
                        let shared = (axRawAttr(cur, "AXSharedTextUIElements") as? [AXUIElement]) ?? [cur]
                        if best == nil || AXExtractionRules.isPreferredWordAnchor(
                            candidateKind: .tableCell,
                            candidatePriority: pri,
                            over: best!.kind,
                            currentPriority: best!.priority
                        ) {
                            best = (cur, shared, ancestry.table, .tableCell, pri)
                            if pri == 3 { return best }
                        }
                    }
                    continue
                }
                let shared = axRawAttr(cur, "AXSharedTextUIElements") as? [AXUIElement]
                let minShared = isWord ? 1 : 2
                if let shared, shared.count >= minShared, (!isWord || !isInsideWordTable(cur)) {
                    if let pri = evaluatePriority(for: cur) {
                        if best == nil || AXExtractionRules.isPreferredWordAnchor(
                            candidateKind: .body,
                            candidatePriority: pri,
                            over: best!.kind,
                            currentPriority: best!.priority
                        ) {
                            best = (cur, shared, nil, .body, pri)
                            if pri == 3 && !isWord { return best }
                        }
                    }
                }
                continue
            }
            if queue.count < nodeLimit, let children = axChildren(cur) {
                queue.append(contentsOf: children.prefix(nodeLimit - queue.count))
            }
        }
        return best
    }

    private func extractSharedTextFlow(
        win: AXUIElement,
        anchor: AXUIElement?,
        bundleId: String = "",
        selectionText: String,
        capturedRange: CFRange?,
        deadline: Date
    ) -> AXExtractionOutput? {
        if bundleId == "com.microsoft.Word" {
            return extractWordSharedAndTableFlow(
                win: win,
                anchor: anchor,
                selectionText: selectionText,
                capturedRange: capturedRange,
                deadline: deadline
            )
        }

        var targetAnchor: AXUIElement?
        var sharedEls: [AXUIElement] = []
        var layoutArea: AXUIElement?

        if let anchor, let shared = axRawAttr(anchor, "AXSharedTextUIElements") as? [AXUIElement], shared.count > 1 {
            let val = axString(anchor, kAXValueAttribute) ?? ""
            if selectionText.isEmpty || val.contains(selectionText) || (readSelectedText(from: anchor)?.isEmpty == false) {
                targetAnchor = anchor
                sharedEls = shared
            }
        }
        if targetAnchor == nil, let layout = findMainLayoutArea(win, deadline: deadline) {
            layoutArea = layout
            let visiblePages = (axRawAttr(layout, kAXVisibleChildrenAttribute) as? [AXUIElement]) ?? []
            let allPages = axChildren(layout) ?? []
            var seenPages: [AXUIElement] = []
            for p in visiblePages + Array(allPages.prefix(25)) {
                if !seenPages.contains(where: { CFEqual($0, p) }) { seenPages.append(p) }
            }
            var best: (el: AXUIElement, shared: [AXUIElement], priority: Int)?
            for page in seenPages {
                if Date() >= deadline { break }
                if let cand = findWordPageAnchor(in: page, selectionText: selectionText, bundleId: bundleId, deadline: deadline) {
                    if cand.priority >= 2 { best = (cand.el, cand.shared, cand.priority); break }
                    if best == nil || cand.priority > best!.priority { best = (cand.el, cand.shared, cand.priority) }
                }
            }
            if best == nil && allPages.count > 25 {
                for page in allPages.dropFirst(25) {
                    if Date() >= deadline { break }
                    if let cand = findWordPageAnchor(in: page, selectionText: selectionText, bundleId: bundleId, deadline: deadline) {
                        if cand.priority >= 2 { best = (cand.el, cand.shared, cand.priority); break }
                        if best == nil || cand.priority > best!.priority { best = (cand.el, cand.shared, cand.priority) }
                    }
                }
            }
            if let best {
                targetAnchor = best.el
                sharedEls = best.shared
            }
        }
        guard let anchorEl = targetAnchor,
              let anchorIndex = sharedEls.firstIndex(where: { CFEqual($0, anchorEl) }) else {
            return nil
        }

        let effectiveRange = selectedRange(from: anchorEl) ?? capturedRange
        let effectiveSelection = selectionText.isEmpty
            ? (readSelectedText(from: anchorEl) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            : selectionText

        let maxChars = 24_000
        var segments: [AXExtractionRules.SharedTextSegment] = []
        var infoMap: [String: (el: AXUIElement, value: String, sharedLocation: Int)] = [:]
        var fromAnchorChars = 0
        var stoppedEarlyWithMore = false

        for idx in anchorIndex..<sharedEls.count {
            if Date() >= deadline && !segments.isEmpty {
                stoppedEarlyWithMore = true
                break
            }
            let el = sharedEls[idx]
            AXUIElementSetMessagingTimeout(el, 0.25)
            let val = axString(el, kAXValueAttribute) ?? ""
            let sharedLoc = sharedCharacterRange(for: el)?.location ?? 0
            let id = "shared-\(idx)"
            segments.append(AXExtractionRules.SharedTextSegment(id: id, value: val, sharedLocation: sharedLoc))
            infoMap[id] = (el, val, sharedLoc)

            if idx == anchorIndex {
                let estOffset: Int
                if let sr = effectiveRange, sr.location >= 0, sr.location < Int.max / 2 {
                    estOffset = min(max(0, sr.location - sharedLoc), val.utf16.count)
                } else {
                    estOffset = 0
                }
                fromAnchorChars += max(0, val.utf16.count - estOffset)
            } else {
                fromAnchorChars += val.utf16.count
            }

            if fromAnchorChars > maxChars && idx + 1 < sharedEls.count {
                stoppedEarlyWithMore = true
                break
            }
        }

        let res = AXExtractionRules.extractSharedTextSegments(
            segments: segments,
            anchorIndex: 0,
            selectedRange: effectiveRange,
            selectedText: effectiveSelection,
            maxUtf16Chars: maxChars
        )
        guard res.matchedAnchor else { return nil }
        if res.blocks.isEmpty {
            return AXExtractionOutput(blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil,
                                      partialWarning: false, confidence: "low", candidates: nil)
        }

        let (docEl, scrollEl) = resolveLayoutScrollArea(from: anchorEl, layoutArea: layoutArea, maxHops: 12)
        let targetItems: [(blockId: String, element: AXUIElement, value: String, range: NSRange, indexOffset: Int)] = res.blocks.compactMap { block in
            guard let start = block.startUtf16, let end = block.endUtf16, end > start,
                  let info = infoMap[block.blockId] else { return nil }
            return (block.blockId, info.el, info.value, NSRange(location: start, length: end - start), info.sharedLocation)
        }
        let firstSpan = res.blocks.first?.sourceSpans.first ?? QuickReadSourceSpan(blockId: "shared-\(anchorIndex)", startUtf16: nil, endUtf16: nil)
        let source = buildSharedHighlightSource(win: win, docEl: docEl, scrollEl: scrollEl, items: targetItems, firstSpan: firstSpan)
        return AXExtractionOutput(
            blocks: res.blocks,
            slicedText: res.blocks.map(\.text).joined(separator: "\n"),
            hasNextReply: false,
            nextReplyKey: nil,
            partialWarning: res.truncated || stoppedEarlyWithMore,
            confidence: "high",
            candidates: nil,
            followSource: source,
            resolvedAnchorElement: anchorEl
        )
    }

    private func extractWordSharedAndTableFlow(
        win: AXUIElement,
        anchor: AXUIElement?,
        selectionText: String,
        capturedRange: CFRange?,
        deadline: Date
    ) -> AXExtractionOutput? {
        var anchorEl: AXUIElement?
        var anchorKind: AXExtractionRules.WordAnchorKind = .body
        var anchorTable: AXUIElement?
        var sharedEls: [AXUIElement] = []
        var startingPage: AXUIElement?
        var layoutArea: AXUIElement?
        var scrollEl: AXUIElement?

        if let anchor, !isWordHeaderOrFooterElement(anchor), axString(anchor, kAXRoleAttribute) == "AXTextArea" {
            let val = axString(anchor, kAXValueAttribute) ?? ""
            let elemSel = (readSelectedText(from: anchor) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let selMatches = !elemSel.isEmpty && (selectionText.isEmpty || elemSel.contains(selectionText) || selectionText.contains(elemSel))
            let matchesSel = selectionText.isEmpty || matchesWordSelectionText(val, needle: selectionText) || selMatches
            if matchesSel {
                if let ancestry = wordTableAncestry(for: anchor) {
                    anchorEl = anchor
                    anchorKind = .tableCell
                    anchorTable = ancestry.table
                } else if !isInsideWordTable(anchor),
                          let shared = axRawAttr(anchor, "AXSharedTextUIElements") as? [AXUIElement],
                          shared.count >= 1 {
                    anchorEl = anchor
                    anchorKind = .body
                    sharedEls = shared
                }
                if let resolved = anchorEl {
                    let hierarchy = wordPageAndLayoutArea(for: resolved)
                    startingPage = hierarchy.page
                    layoutArea = hierarchy.layoutArea
                    scrollEl = hierarchy.scrollArea
                }
            }
        }

        if anchorEl == nil, let layout = findMainLayoutArea(win, deadline: deadline) {
            layoutArea = layout
            let visiblePages = (axRawAttr(layout, kAXVisibleChildrenAttribute) as? [AXUIElement]) ?? []
            let allPages = axChildren(layout) ?? []
            var seenPages: [AXUIElement] = []
            for p in visiblePages + Array(allPages.prefix(25)) {
                if !seenPages.contains(where: { CFEqual($0, p) }) { seenPages.append(p) }
            }
            var best: (page: AXUIElement, cand: (el: AXUIElement, shared: [AXUIElement], table: AXUIElement?, kind: AXExtractionRules.WordAnchorKind, priority: Int))?
            for page in seenPages {
                if Date() >= deadline { break }
                if let cand = findWordPageAnchor(in: page, selectionText: selectionText, bundleId: "com.microsoft.Word", deadline: deadline) {
                    if best == nil || AXExtractionRules.isPreferredWordAnchor(
                        candidateKind: cand.kind,
                        candidatePriority: cand.priority,
                        over: best!.cand.kind,
                        currentPriority: best!.cand.priority
                    ) {
                        best = (page, cand)
                        if cand.priority == 3 { break }
                    }
                }
            }
            if best == nil && allPages.count > 25 {
                for page in allPages.dropFirst(25) {
                    if Date() >= deadline { break }
                    if let cand = findWordPageAnchor(in: page, selectionText: selectionText, bundleId: "com.microsoft.Word", deadline: deadline) {
                        if best == nil || AXExtractionRules.isPreferredWordAnchor(
                            candidateKind: cand.kind,
                            candidatePriority: cand.priority,
                            over: best!.cand.kind,
                            currentPriority: best!.cand.priority
                        ) {
                            best = (page, cand)
                            if cand.priority >= 2 { break }
                        }
                    }
                }
            }
            if let best {
                startingPage = best.page
                anchorEl = best.cand.el
                anchorKind = best.cand.kind
                anchorTable = best.cand.table
                sharedEls = best.cand.shared
            }
        }

        guard let resolvedAnchor = anchorEl else { return nil }
        AXUIElementSetMessagingTimeout(resolvedAnchor, min(0.25, max(0.05, Float(deadline.timeIntervalSinceNow))))
        let effectiveRange = selectedRange(from: resolvedAnchor) ?? capturedRange
        let effectiveSelection = selectionText.isEmpty
            ? (readSelectedText(from: resolvedAnchor) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            : selectionText

        var stoppedEarlyWithMore = false
        var rawTables: [AXUIElement] = []
        var pageBodyEl: AXUIElement? = (anchorKind == .body) ? resolvedAnchor : nil
        if let startingPage {
            let scanned = scanWordPageElements(startingPage, deadline: deadline)
            rawTables = scanned.tables
            if pageBodyEl == nil {
                pageBodyEl = scanned.body
            }
            if sharedEls.isEmpty && !scanned.bodyShared.isEmpty {
                sharedEls = scanned.bodyShared
            }
        }
        if let startTable = anchorTable, !rawTables.contains(where: { CFEqual($0, startTable) }) {
            rawTables.insert(startTable, at: 0)
        }
        if let body = pageBodyEl, sharedEls.isEmpty {
            sharedEls = (axRawAttr(body, "AXSharedTextUIElements") as? [AXUIElement]) ?? [body]
        }

        let bodyValStart = pageBodyEl.flatMap { el -> String? in
            AXUIElementSetMessagingTimeout(el, min(0.25, max(0.05, Float(deadline.timeIntervalSinceNow))))
            return axString(el, kAXValueAttribute)
        } ?? ""
        let bodyLocStart = pageBodyEl.flatMap { sharedCharacterRange(for: $0)?.location } ?? 0
        let hasStartBody = !bodyValStart.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        if hasStartBody && !rawTables.isEmpty {
            let tablesToCheck: [AXUIElement] = {
                if let st = anchorTable, let idx = rawTables.firstIndex(where: { CFEqual($0, st) }) {
                    return Array(rawTables[idx...])
                }
                return rawTables
            }()
            let sampleRange = firstMeasurableSampleRange(in: bodyValStart)
            _ = AXExtractionRules.retryWordPlaceholderGeometry(delays: [0.04, 0.06], deadline: deadline) {
                let tablesReady = tablesToCheck.allSatisfy { (self.axFrame($0)?.height ?? 0) > 4 }
                let bodyReady = pageBodyEl.map { (self.axFrame($0)?.height ?? 0) > 4 } ?? true
                guard tablesReady && bodyReady else { return (false, false) }
                if let bodyEl = pageBodyEl, let sr = sampleRange,
                   !bodyLocStart.addingReportingOverflow(sr.location).overflow {
                    let cf = CFRange(location: bodyLocStart + sr.location, length: sr.length)
                    let sampleOk = (self.boundsForRange(cf, in: bodyEl)?.height ?? 0) > 4
                    return (sampleOk, sampleOk)
                }
                return (true, true)
            }
        }

        func collectLiveTable(_ tableEl: AXUIElement, id: String) -> AXExtractionRules.WordTableEntry {
            let frame = axFrame(tableEl) ?? .zero
            let cells = AXExtractionRules.collectWordTableCells(
                fromTable: tableEl,
                tableId: id,
                roleOf: { self.axString($0, kAXRoleAttribute) ?? "" },
                childrenOf: { self.axChildren($0) ?? [] },
                textAreaInfoOf: { el in
                    AXUIElementSetMessagingTimeout(el, min(0.2, max(0.05, Float(deadline.timeIntervalSinceNow))))
                    let val = self.axString(el, kAXValueAttribute) ?? ""
                    let loc = self.sharedCharacterRange(for: el)?.location ?? 0
                    let desc = self.axString(el, kAXDescriptionAttribute) ?? ""
                    let title = self.axString(el, kAXTitleAttribute) ?? ""
                    return (val, loc, desc, title)
                },
                shouldContinue: { Date() < deadline }
            )
            if Date() >= deadline { stoppedEarlyWithMore = true }
            return AXExtractionRules.WordTableEntry(id: id, frame: frame, cells: cells, element: tableEl)
        }

        func makeBodySegment(_ bodyEl: AXUIElement, id: String, preloadedValue: String? = nil, preloadedLoc: Int? = nil) -> AXExtractionRules.WordSharedBodySegment {
            AXUIElementSetMessagingTimeout(bodyEl, min(0.25, max(0.05, Float(deadline.timeIntervalSinceNow))))
            let val = preloadedValue ?? (axString(bodyEl, kAXValueAttribute) ?? "")
            let loc = preloadedLoc ?? (sharedCharacterRange(for: bodyEl)?.location ?? 0)
            let frame = axFrame(bodyEl) ?? .zero
            return AXExtractionRules.WordSharedBodySegment(
                id: id,
                value: val,
                sharedLocation: loc,
                frame: frame,
                element: bodyEl,
                boundsForGlobalRange: { cfRange in
                    if Date() >= deadline { return nil }
                    return self.boundsForRange(cfRange, in: bodyEl)
                }
            )
        }

        let orderedTables = sortWordTablesInReadingOrder(rawTables)
        var pageLayouts: [AXExtractionRules.WordPageLayout] = []
        var estimatedSubsequentChars = 0
        var seenBodyEls: [AXUIElement] = []
        let maxChars = 24_000

        let startBodySegment: AXExtractionRules.WordSharedBodySegment? = pageBodyEl.map { bodyEl in
            seenBodyEls.append(bodyEl)
            return makeBodySegment(bodyEl, id: "word-body-0", preloadedValue: bodyValStart, preloadedLoc: bodyLocStart)
        }

        let flowAnchor: AXExtractionRules.WordFlowAnchor
        if anchorKind == .tableCell, let startTable = anchorTable {
            let startIdx = orderedTables.firstIndex(where: { CFEqual($0, startTable) }) ?? 0
            let keptTableEls = Array(orderedTables[startIdx...])
            let builtTables = keptTableEls.enumerated().map { idx, tEl in
                collectLiveTable(tEl, id: "word-p0-t\(idx)")
            }
            guard !builtTables.isEmpty,
                  let cellIdx = builtTables[0].cells.firstIndex(where: { $0.element.map { CFEqual($0, resolvedAnchor) } ?? false }) else {
                return nil
            }
            let anchorCell = builtTables[0].cells[cellIdx]
            guard let cellAnchorOffset = AXExtractionRules.resolveWordAnchorOffset(
                in: anchorCell.value,
                sharedLocation: anchorCell.sharedLocation,
                selectedRange: effectiveRange,
                selectedText: effectiveSelection
            ) else {
                return nil
            }
            let preverified: AXExtractionRules.WordPreverifiedSplits? = startBodySegment.flatMap { bodySeg in
                guard hasStartBody && !builtTables.isEmpty else { return nil }
                return AXExtractionRules.preverifyWordPageSplits(tables: builtTables, body: bodySeg)
            }
            pageLayouts.append(AXExtractionRules.WordPageLayout(
                pageId: "word-p0",
                tables: builtTables,
                body: startBodySegment,
                preverifiedSplits: preverified
            ))
            let anchorTailLen = max(0, (anchorCell.value as NSString).length - cellAnchorOffset)
            var pageChars = (anchorTailLen > 0 ? anchorTailLen + 1 : 0)
                + builtTables[0].cells[(cellIdx + 1)...].reduce(0) { $0 + ($1.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0 : $1.value.utf16.count + 1) }
                + builtTables.dropFirst().reduce(0) { sum, t in
                    sum + t.cells.reduce(0) { $0 + ($1.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0 : $1.value.utf16.count + 1) }
                }
            if case .verified(let splits) = preverified, let firstSplit = splits.first, let bodySeg = startBodySegment {
                pageChars += max(0, (bodySeg.value as NSString).length - firstSplit)
            }
            estimatedSubsequentChars += pageChars
            flowAnchor = .tableCell(
                pageIndex: 0,
                tableIndex: 0,
                cellIndex: cellIdx,
                selectedRange: effectiveRange,
                selectedText: effectiveSelection
            )
        } else {
            let builtTables = orderedTables.enumerated().map { idx, tEl in
                collectLiveTable(tEl, id: "word-p0-t\(idx)")
            }
            guard let bodySeg = startBodySegment,
                  let bodyAnchorOffset = AXExtractionRules.resolveWordAnchorOffset(
                      in: bodySeg.value,
                      sharedLocation: bodySeg.sharedLocation,
                      selectedRange: effectiveRange,
                      selectedText: effectiveSelection
                  ) else {
                return nil
            }
            let preverified: AXExtractionRules.WordPreverifiedSplits? = !builtTables.isEmpty
                ? AXExtractionRules.preverifyWordPageSplits(tables: builtTables, body: bodySeg)
                : nil
            pageLayouts.append(AXExtractionRules.WordPageLayout(
                pageId: "word-p0",
                tables: builtTables,
                body: startBodySegment,
                preverifiedSplits: preverified
            ))
            var pageChars = max(0, (bodySeg.value as NSString).length - bodyAnchorOffset)
            if case .verified(let splits) = preverified {
                for (tIdx, table) in builtTables.enumerated() where bodyAnchorOffset < splits[tIdx] {
                    pageChars += table.cells.reduce(0) { $0 + ($1.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0 : $1.value.utf16.count + 1) }
                }
            }
            estimatedSubsequentChars += pageChars
            flowAnchor = .body(pageIndex: 0, selectedRange: effectiveRange, selectedText: effectiveSelection)
        }

        var remainingShared: [AXUIElement] = []
        if let bodyEl = pageBodyEl, let sIdx = sharedEls.firstIndex(where: { CFEqual($0, bodyEl) }) {
            remainingShared = Array(sharedEls.dropFirst(sIdx + 1))
        }

        if let layout = layoutArea, let startingPage,
           let allPages = axChildren(layout),
           let startPageIdx = allPages.firstIndex(where: { CFEqual($0, startingPage) }) {
            for pOffset in (startPageIdx + 1)..<allPages.count {
                if estimatedSubsequentChars > maxChars {
                    stoppedEarlyWithMore = true
                    break
                }
                if Date() >= deadline {
                    stoppedEarlyWithMore = true
                    break
                }
                let subPage = allPages[pOffset]
                let scanned = scanWordPageElements(subPage, deadline: deadline)
                if remainingShared.isEmpty && !scanned.bodyShared.isEmpty, let subBody = scanned.body {
                    if let sIdx = scanned.bodyShared.firstIndex(where: { CFEqual($0, subBody) }) {
                        remainingShared = Array(scanned.bodyShared.dropFirst(sIdx))
                    }
                }
                let subBodySeg: AXExtractionRules.WordSharedBodySegment? = scanned.body.flatMap { el in
                    if seenBodyEls.contains(where: { CFEqual($0, el) }) { return nil }
                    seenBodyEls.append(el)
                    return makeBodySegment(el, id: "word-body-\(pageLayouts.count)")
                }
                let subTables = sortWordTablesInReadingOrder(scanned.tables)
                let builtSubTables = subTables.enumerated().map { idx, tEl in
                    collectLiveTable(tEl, id: "word-p\(pageLayouts.count)-t\(idx)")
                }
                if !builtSubTables.isEmpty || subBodySeg != nil {
                    let subPreverified: AXExtractionRules.WordPreverifiedSplits? = {
                        guard !builtSubTables.isEmpty,
                              let bodySeg = subBodySeg,
                              !bodySeg.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
                        return AXExtractionRules.preverifyWordPageSplits(tables: builtSubTables, body: bodySeg)
                    }()
                    pageLayouts.append(AXExtractionRules.WordPageLayout(
                        pageId: "word-p\(pageLayouts.count)",
                        tables: builtSubTables,
                        body: subBodySeg,
                        preverifiedSplits: subPreverified
                    ))
                    estimatedSubsequentChars += (subBodySeg?.value.utf16.count ?? 0)
                        + builtSubTables.reduce(0) { sum, t in sum + t.cells.reduce(0) { $0 + $1.value.utf16.count + 1 } }
                }
            }
        }

        for (idx, sharedEl) in remainingShared.enumerated() {
            if seenBodyEls.contains(where: { CFEqual($0, sharedEl) }) { continue }
            if estimatedSubsequentChars > maxChars {
                stoppedEarlyWithMore = true
                break
            }
            if Date() >= deadline {
                stoppedEarlyWithMore = true
                break
            }
            seenBodyEls.append(sharedEl)
            let seg = makeBodySegment(sharedEl, id: "word-shared-\(idx)")
            estimatedSubsequentChars += seg.value.utf16.count
            pageLayouts.append(AXExtractionRules.WordPageLayout(pageId: "word-s\(idx)", tables: [], body: seg))
        }

        let res = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: pageLayouts,
            anchor: flowAnchor,
            maxUtf16Chars: maxChars
        )
        guard res.matchedAnchor else { return nil }
        if res.blocks.isEmpty {
            return AXExtractionOutput(
                blocks: [],
                slicedText: "",
                hasNextReply: false,
                nextReplyKey: nil,
                partialWarning: res.partialWarning || stoppedEarlyWithMore,
                confidence: "low",
                candidates: nil
            )
        }

        let (docEl, resolvedScrollEl) = resolveLayoutScrollArea(from: resolvedAnchor, layoutArea: layoutArea, existingScrollEl: scrollEl)
        let targetItems: [(blockId: String, element: AXUIElement, value: String, range: NSRange, indexOffset: Int)] = res.targetSpecs.compactMap { spec in
            guard let el = spec.element else { return nil }
            return (spec.blockId, el, spec.originalValue, spec.localRange, spec.indexOffset)
        }
        let firstSpan = res.blocks.first?.sourceSpans.first
            ?? QuickReadSourceSpan(blockId: "word-0", startUtf16: nil, endUtf16: nil)
        let source = buildSharedHighlightSource(win: win, docEl: docEl, scrollEl: resolvedScrollEl, items: targetItems, firstSpan: firstSpan)
        return AXExtractionOutput(
            blocks: res.blocks,
            slicedText: res.slicedText,
            hasNextReply: false,
            nextReplyKey: nil,
            partialWarning: res.partialWarning || stoppedEarlyWithMore,
            confidence: "high",
            candidates: nil,
            followSource: source,
            resolvedAnchorElement: resolvedAnchor
        )
    }

    private func webMarkerTailFallback(
        webArea: AXUIElement,
        container: AXUIElement?,
        startMarker: AnyObject,
        selectionText: String,
        window: AXUIElement?,
        pid: pid_t,
        deadline: Date = .distantFuture
    ) -> (blocks: [ExtractedBlock], truncated: Bool, followSource: QuickReadHighlightSource?, resolvedAnchorElement: AXUIElement?)? {
        let containerEnd = container.flatMap { cont -> AnyObject? in
            if CFEqual(cont, webArea) { return nil }
            return axParameter(webArea, "AXTextMarkerRangeForUIElement", cont)
                .flatMap { markerEdge(webArea, markers: $0, isStart: false) }
        }
        guard let endMarker = containerEnd ?? axRawAttr(webArea, "AXEndTextMarker"),
              let tailRange = axParameter(webArea, "AXTextMarkerRangeForUnorderedTextMarkers", [startMarker, endMarker] as CFArray),
              let raw = axParameter(webArea, "AXStringForTextMarkerRange", tailRange) as? String else {
            return nil
        }

        var leafProvenances: [AXExtractionRules.WebLeafProvenance] = []
        var leafInfoById: [String: (element: AXUIElement, fullValue: String)] = [:]
        if Date() < deadline,
           let rawStartEl = axParameter(webArea, "AXUIElementForTextMarker", startMarker),
           CFGetTypeID(rawStartEl) == AXUIElementGetTypeID(),
           let rawEndEl = axParameter(webArea, "AXUIElementForTextMarker", endMarker),
           CFGetTypeID(rawEndEl) == AXUIElementGetTypeID() {
            let startEl = normalizeWebTextElement(rawStartEl as! AXUIElement)
            let endEl = normalizeWebTextElement(rawEndEl as! AXUIElement)
            let leaves = collectWebLeafElements(
                from: container ?? webArea,
                startEl: startEl,
                endEl: endEl,
                maxNodes: 800,
                deadline: deadline,
                allowPartial: true
            )
            for leaf in leaves {
                if Date() >= deadline { break }
                guard let full = axString(leaf, kAXValueAttribute), !full.isEmpty else { continue }
                let fullLen = full.utf16.count
                let isFirst = CFEqual(leaf, startEl)
                let isLast = CFEqual(leaf, endEl)
                let rawStart = isFirst ? (markerOffsetInElement(leaf, marker: startMarker, host: webArea) ?? 0) : 0
                let rawEnd = isLast ? (markerOffsetInElement(leaf, marker: endMarker, host: webArea) ?? fullLen) : fullLen
                let s = min(max(0, rawStart), fullLen)
                let e = min(max(s, rawEnd), fullLen)
                guard e > s else { continue }
                let leafId = UUID().uuidString
                leafProvenances.append(AXExtractionRules.WebLeafProvenance(
                    id: leafId,
                    fullValue: full,
                    sliceStartUtf16: s,
                    sliceEndUtf16: e
                ))
                leafInfoById[leafId] = (leaf, full)
            }
        }

        guard let built = AXExtractionRules.buildWebTailFallbackBlocks(
            raw: raw,
            leaves: leafProvenances,
            selectionText: selectionText
        ) else {
            return nil
        }

        var targets: [String: QuickReadHighlightTarget] = [:]
        var firstMappedEl: AXUIElement?
        for block in built.blocks {
            for span in block.sourceSpans {
                guard let info = leafInfoById[span.blockId],
                      let range = built.usedLeafRangeById[span.blockId] else { continue }
                if firstMappedEl == nil { firstMappedEl = info.element }
                if targets[span.blockId] == nil {
                    let clips = verifiedClipElements(
                        for: info.element,
                        document: webArea,
                        window: window,
                        clips: enclosingClipElements(of: info.element, upTo: window)
                    )
                    targets[span.blockId] = QuickReadHighlightTarget(
                        element: info.element,
                        value: info.fullValue,
                        range: range,
                        clipElements: clips
                    )
                }
            }
        }

        let originalRange = built.blocks.first?.sourceSpans.first
            ?? QuickReadSourceSpan(blockId: built.blocks[0].blockId, startUtf16: nil, endUtf16: nil)
        let followSource = targets.isEmpty
            ? nil
            : QuickReadHighlightSource.capture(
                window: window,
                document: webArea,
                webArea: webArea,
                pid: pid,
                targets: targets,
                originalRange: originalRange
            )
        return (built.blocks, built.truncated, followSource, firstMappedEl)
    }

    private func extractGenericApp(
        win: AXUIElement,
        anchor: AXUIElement?,
        bundleId: String = "",
        selectionText: String,
        capturedRange: CFRange? = nil,
        capturedMarkers: AnyObject? = nil,
        preceding: String?,
        following: String?,
        deadline: Date
    ) -> AXExtractionOutput {
        // 1. Word / shared-text multi-page layout extraction
        if let sharedOutput = extractSharedTextFlow(
            win: win,
            anchor: anchor,
            bundleId: bundleId,
            selectionText: selectionText,
            capturedRange: capturedRange,
            deadline: deadline
        ) {
            return sharedOutput
        }

        // Resolve web start marker & leaf element when anchor is AXWebArea or holds marker range
        let markers = capturedMarkers ?? anchor.flatMap { axRawAttr($0, "AXSelectedTextMarkerRange") }
        let shallowWeb = (anchor.flatMap { axString($0, kAXRoleAttribute) == "AXWebArea" ? $0 : nil })
            ?? findShallowWebArea(win, maxDepth: 12, budget: 200, deadline: deadline)
        var leafAnchor = anchor
        var webStartMarker: AnyObject?
        if let m = markers, let host = shallowWeb ?? anchor {
            if let sm = markerEdge(host, markers: m, isStart: true) {
                webStartMarker = sm
                if let rawEl = axParameter(host, "AXUIElementForTextMarker", sm),
                   CFGetTypeID(rawEl) == AXUIElementGetTypeID() {
                    let resolved = normalizeWebTextElement(rawEl as! AXUIElement)
                    if axString(resolved, kAXRoleAttribute) != "AXWebArea" {
                        leafAnchor = resolved
                    }
                }
            }
        }

        // 2. Fast path for native text areas / text fields (Notes / TextEdit / single-page editors)
        if let el = leafAnchor, let role = axString(el, kAXRoleAttribute), ["AXTextArea", "AXTextField"].contains(role) {
            if let full = axString(el, kAXValueAttribute), !full.isEmpty,
               selectionText.isEmpty || full.contains(selectionText) {
                let sharedOffset = sharedCharacterRange(for: el)?.location ?? 0
                var location = 0
                var verified = false
                if let cfRange = selectedRange(from: el) ?? capturedRange, cfRange.location >= 0 {
                    let rel = (sharedOffset > 0 && cfRange.location >= sharedOffset) ? (cfRange.location - sharedOffset) : cfRange.location
                    if rel >= 0 && rel <= (full as NSString).length {
                        location = rel
                        verified = true
                    }
                } else if !selectionText.isEmpty {
                    let r = (full as NSString).range(of: selectionText)
                    if r.location != NSNotFound { location = r.location }
                }
                let sliced = AXExtractionRules.safeSubstringUtf16(full, location: location, length: (full as NSString).length - location)
                if !sliced.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let length = sliced.utf16.count
                    let range = NSRange(location: full.utf16.count - length, length: length)
                    let block = ExtractedBlock(kind: .paragraph, text: sliced,
                        startUtf16: verified ? range.location : nil, endUtf16: verified ? NSMaxRange(range) : nil)
                    var pid: pid_t = 0
                    AXUIElementGetPid(win, &pid)
                    let clips = sharedOffset > 0
                        ? verifiedClipElements(for: el, document: el, window: win, clips: enclosingClipElements(of: el, upTo: win))
                        : []
                    let targets = verified ? [block.blockId: QuickReadHighlightTarget(element: el, value: full, range: range, clipElements: clips, indexOffset: sharedOffset)] : [:]
                    let source = QuickReadHighlightSource.capture(window: win, document: el, pid: pid,
                        targets: targets, originalRange: block.sourceSpans[0])
                    return AXExtractionOutput(blocks: [block], slicedText: sliced, hasNextReply: false, nextReplyKey: nil,
                                              partialWarning: false, confidence: "medium", candidates: nil,
                                              followSource: source, resolvedAnchorElement: el)
                }
            }
        }

        // 3. Anchor-scoped web / document extraction (skips preceding sidebars and earlier paragraphs!)
        if let leaf = leafAnchor, axString(leaf, kAXRoleAttribute) != "AXWindow" {
            var chain: [(element: AXUIElement, snapshot: AXNodeSnapshot)] = []
            var cur: AXUIElement? = leaf
            for _ in 0..<48 {
                if Date() >= deadline { break }
                guard let node = cur else { break }
                let snap = readAXSnapshotNode(node, clips: [], includeChildren: false).snapshot
                chain.append((node, snap))
                if snap.role == "AXWindow" || snap.role == "AXApplication" { break }
                cur = axElement(node, kAXParentAttribute)
            }
            let webIdx = chain.firstIndex(where: { $0.snapshot.role == "AXWebArea" })
            let containerIdx: Int? = {
                if let webIdx {
                    return AXExtractionRules.selectWebContainerIndex(ancestors: Array(chain[0...webIdx].map(\.snapshot)))
                }
                if let docIdx = chain.firstIndex(where: { ["AXDocumentArticle", "AXLandmarkMain"].contains($0.snapshot.subrole) }) {
                    return docIdx
                }
                return chain.firstIndex(where: {
                    $0.snapshot.role == "AXScrollArea" && ($0.snapshot.frame == .zero || ($0.snapshot.frame.width >= 300 && $0.snapshot.frame.height >= 180))
                })
            }()
            if let cIdx = containerIdx {
                let containerEl = chain[cIdx].element
                let initialClips: [AXUIElement] = chain[cIdx...].dropFirst().reversed().compactMap { entry in
                    (entry.snapshot.role == kAXScrollAreaRole || entry.snapshot.role == "AXWebArea") ? entry.element : nil
                }
                let anchorChain = Array(chain[0...cIdx].reversed().map(\.element))
                var budget = 4500
                var didTruncate = false
                var leafSnapshotId: String?
                let target = snapshotTreeFromAnchor(
                    containerEl,
                    anchorChain: anchorChain,
                    chainIndex: 0,
                    leafAnchor: leaf,
                    leafSnapshotId: &leafSnapshotId,
                    depth: 0,
                    maxDepth: 56,
                    budget: &budget,
                    deadline: deadline,
                    didTruncate: &didTruncate,
                    clips: initialClips
                )
                var blocks: [ExtractedBlock] = []
                var cursor = 0
                AXExtractionRules.collectBlocks(from: target, into: &blocks, utf16Cursor: &cursor)
                let preferredIdx = leafSnapshotId.flatMap { aid in
                    blocks.firstIndex { $0.blockId == aid || $0.sourceSpans.contains { $0.blockId == aid } }
                }
                let res = selectionText.isEmpty
                    ? (blocks, nil as [QuickReadCandidate]?)
                    : AXExtractionRules.sliceFromAnchor(blocks: blocks, selectedText: selectionText,
                                                        precedingContext: preceding, followingContext: following,
                                                        preferredBlockIndex: preferredIdx)
                let joinedRes = res.0.map(\.text).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                let onlySelectionReturned = !selectionText.isEmpty && joinedRes == selectionText.trimmingCharacters(in: .whitespacesAndNewlines)
                if res.1 == nil && (res.0.isEmpty || onlySelectionReturned),
                   let web = webIdx.map({ chain[$0].element }) ?? shallowWeb,
                   let sm = webStartMarker ?? axParameter(web, "AXTextMarkerRangeForUIElement", leaf).flatMap({ markerEdge(web, markers: $0, isStart: true) }) {
                    var winPid: pid_t = 0
                    AXUIElementGetPid(win, &winPid)
                    if let tail = webMarkerTailFallback(webArea: web, container: containerEl, startMarker: sm,
                                                        selectionText: selectionText, window: win, pid: winPid, deadline: deadline) {
                        let tailJoined = tail.blocks.map(\.text).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                        if res.0.isEmpty || tailJoined.count > joinedRes.count + 2 {
                            return AXExtractionOutput(
                                blocks: tail.blocks,
                                slicedText: tail.blocks.map(\.text).joined(separator: "\n"),
                                hasNextReply: false,
                                nextReplyKey: nil,
                                partialWarning: tail.truncated || didTruncate || budget <= 0,
                                confidence: "medium",
                                candidates: nil,
                                followSource: tail.followSource,
                                resolvedAnchorElement: tail.resolvedAnchorElement ?? leaf
                            )
                        }
                    }
                }
                if !res.0.isEmpty || res.1 != nil {
                    return AXExtractionOutput(
                        blocks: res.0,
                        slicedText: res.0.map(\.text).joined(separator: "\n"),
                        hasNextReply: false,
                        nextReplyKey: nil,
                        partialWarning: didTruncate || budget <= 0,
                        confidence: res.0.isEmpty ? "low" : "medium",
                        candidates: res.1,
                        followSource: structuredSource(target, win: win, blocks: res.0, targets: structuredTargets(target, blocks: res.0)),
                        resolvedAnchorElement: leaf
                    )
                }
            }
        }

        // 4. Structured web / document fallback across whole web area or window
        var budget = 3500
        var didTruncate = false
        let scanRootEl = shallowWeb ?? win
        let root = snapshotTree(scanRootEl, depth: 0, maxDepth: 56, budget: &budget, deadline: deadline, didTruncate: &didTruncate)
        let article = AXExtractionRules.selectBestLandmark(in: root, subroles: ["AXLandmarkMain", "AXDocumentArticle"], selectionText: selectionText)
            ?? findMainTranscriptContainer(in: root, bundleId: "", selectionText: selectionText)
            ?? (shallowWeb != nil ? root : nil)

        if let target = article {
            var blocks: [ExtractedBlock] = []
            var cursor = 0
            AXExtractionRules.collectBlocks(from: target, into: &blocks, utf16Cursor: &cursor)
            let res = selectionText.isEmpty
                ? (blocks, nil as [QuickReadCandidate]?)
                : AXExtractionRules.sliceFromAnchor(blocks: blocks, selectedText: selectionText, precedingContext: preceding, followingContext: following)
            if !res.0.isEmpty || res.1 != nil {
                return AXExtractionOutput(
                    blocks: res.0,
                    slicedText: res.0.map(\.text).joined(separator: "\n"),
                    hasNextReply: false,
                    nextReplyKey: nil,
                    partialWarning: didTruncate || budget <= 0,
                    confidence: res.0.isEmpty ? "low" : "medium",
                    candidates: res.1,
                    followSource: structuredSource(target, win: win, blocks: res.0, targets: structuredTargets(target, blocks: res.0)),
                    resolvedAnchorElement: leafAnchor
                )
            }
        }

        if let web = shallowWeb, let sm = webStartMarker {
            var winPid: pid_t = 0
            AXUIElementGetPid(win, &winPid)
            if let tail = webMarkerTailFallback(webArea: web, container: nil, startMarker: sm,
                                                selectionText: selectionText, window: win, pid: winPid, deadline: deadline) {
                return AXExtractionOutput(
                    blocks: tail.blocks,
                    slicedText: tail.blocks.map(\.text).joined(separator: "\n"),
                    hasNextReply: false,
                    nextReplyKey: nil,
                    partialWarning: tail.truncated,
                    confidence: "medium",
                    candidates: nil,
                    followSource: tail.followSource,
                    resolvedAnchorElement: tail.resolvedAnchorElement ?? leafAnchor
                )
            }
        }

        // Last resort: single AXStaticText anchor ONLY if it contains text beyond selectionText
        if let el = leafAnchor, axString(el, kAXRoleAttribute) == "AXStaticText",
           let full = axString(el, kAXValueAttribute), !full.isEmpty,
           let single = AXExtractionRules.buildSingleStaticTextFallback(
               fullValue: full,
               selectionText: selectionText,
               precedingContext: preceding,
               followingContext: following
           ) {
            if !single.blocks.isEmpty {
                let block = single.blocks[0]
                var winPid: pid_t = 0
                AXUIElementGetPid(win, &winPid)
                var follow: QuickReadHighlightSource? = nil
                if let start = block.startUtf16, let end = block.endUtf16, end > start, end <= full.utf16.count {
                    let docEl = shallowWeb ?? el
                    let clips = verifiedClipElements(
                        for: el,
                        document: docEl,
                        window: win,
                        clips: enclosingClipElements(of: el, upTo: win)
                    )
                    let target = QuickReadHighlightTarget(
                        element: el,
                        value: full,
                        range: NSRange(location: start, length: end - start),
                        clipElements: clips
                    )
                    follow = QuickReadHighlightSource.capture(
                        window: win,
                        document: docEl,
                        webArea: shallowWeb,
                        pid: winPid,
                        targets: [block.blockId: target],
                        originalRange: block.sourceSpans[0]
                    )
                }
                return AXExtractionOutput(
                    blocks: single.blocks,
                    slicedText: single.blocks.map(\.text).joined(separator: "\n"),
                    hasNextReply: false,
                    nextReplyKey: nil,
                    partialWarning: true,
                    confidence: "low",
                    candidates: single.candidates,
                    followSource: follow,
                    resolvedAnchorElement: el
                )
            }
            if let candidates = single.candidates, !candidates.isEmpty {
                return AXExtractionOutput(
                    blocks: [],
                    slicedText: "",
                    hasNextReply: false,
                    nextReplyKey: nil,
                    partialWarning: true,
                    confidence: "low",
                    candidates: candidates,
                    resolvedAnchorElement: el
                )
            }
        }

        return AXExtractionOutput(blocks: [], slicedText: "", hasNextReply: false, nextReplyKey: nil,
                                  partialWarning: budget <= 0, confidence: "low", candidates: nil)
    }

    /// Scores candidate containers structurally (landmarks, scroll classes, text volume,
    /// contains selection, excludes navigation/sidebar/banner/composer).
    private func findMainTranscriptContainer(in root: AXNodeSnapshot, bundleId: String, selectionText: String) -> AXNodeSnapshot? {
        var best: (score: Int, node: AXNodeSnapshot)?
        let needle = selectionText.trimmingCharacters(in: .whitespacesAndNewlines)

        func visit(_ node: AXNodeSnapshot, inExcludedLandmark: Bool) {
            let excluded = inExcludedLandmark
                || node.subrole == "AXLandmarkNavigation"
                || node.subrole == "AXLandmarkComplementary"
                || node.subrole == "AXLandmarkBanner"
                || node.subrole == "AXLandmarkContentInfo"
                || node.domClasses.contains("toast-viewport")
            if excluded { return }

            let cls = node.domClasses.joined(separator: " ")
            let isScrollable = cls.contains("overflow-y-auto") || cls.contains("thread-scroll-con") || cls.contains("scrollContainer") || node.role == "AXScrollArea"
                || AXExtractionRules.isScrollableWebContainer(role: node.role, subrole: node.subrole, domClasses: node.domClasses, frame: node.frame)
            let isMainLandmark = node.subrole == "AXLandmarkMain" || node.subrole == "AXDocumentArticle"

            if isScrollable || isMainLandmark {
                let textLen = approximateTextLength(node)
                if textLen >= 10 {
                    var score = 0
                    if isScrollable { score += 50 }
                    if isMainLandmark { score += 40 }
                    if bundleId == "com.google.antigravity" && cls.contains("overscroll-y-none") { score += 40 }
                    if bundleId == "com.openai.codex" && cls.contains("thread-scroll-con") { score += 60 }
                    if node.frame.width >= 400 && node.frame.height >= 200 { score += 30 }
                    if node.frame.origin.x >= 200 { score += 15 } // right of typical sidebar
                    if !needle.isEmpty && subtreeContains(node, needle: needle) { score += 200 }
                    score += min(40, textLen / 200)
                    if best == nil || score > best!.score {
                        best = (score, node)
                    }
                }
            }
            for child in node.children {
                visit(child, inExcludedLandmark: false)
            }
        }
        visit(root, inExcludedLandmark: false)
        return best?.node
    }

    private func approximateTextLength(_ node: AXNodeSnapshot) -> Int {
        if AXExtractionRules.isHiddenNode(node) || AXExtractionRules.isExcludedRole(node) { return 0 }
        if node.children.isEmpty { return node.value.count }
        return node.children.reduce(0) { $0 + approximateTextLength($1) }
    }

    private func subtreeContains(_ node: AXNodeSnapshot, needle: String) -> Bool {
        if node.value.contains(needle) { return true }
        let combined = node.children.map(\.value).joined()
        if combined.contains(needle) { return true }
        return node.children.contains { subtreeContains($0, needle: needle) }
    }

    // MARK: - Live AXUIElement Helpers

    private func readAXSnapshotNode(
        _ el: AXUIElement,
        clips: [AXUIElement],
        includeChildren: Bool = true,
        skipOutline: Bool = false
    ) -> (snapshot: AXNodeSnapshot, rawChildren: [AXUIElement], skipRecurse: Bool) {
        let attrs: [String] = includeChildren
            ? [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
               kAXValueAttribute, "AXDOMClassList", kAXPositionAttribute, kAXSizeAttribute, "AXIdentifier", kAXChildrenAttribute]
            : [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
               kAXValueAttribute, "AXDOMClassList", kAXPositionAttribute, kAXSizeAttribute, "AXIdentifier"]
        var valuesRef: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(el, attrs as CFArray, [], &valuesRef)
        guard err == .success, let arr = valuesRef as? [Any] else {
            var snap = AXNodeSnapshot(
                role: axString(el, kAXRoleAttribute) ?? "AXGroup",
                identifier: axString(el, "AXIdentifier") ?? ""
            )
            snap.element = el
            snap.clipElements = clips
            return (snap, [], true)
        }

        let role = (arr.count > 0 ? arr[0] as? String : nil) ?? ""
        let subrole = (arr.count > 1 ? arr[1] as? String : nil) ?? ""
        let title = (arr.count > 2 ? arr[2] as? String : nil) ?? ""
        let desc = (arr.count > 3 ? arr[3] as? String : nil) ?? ""
        let value = (arr.count > 4 ? arr[4] as? String : nil) ?? ""
        let classes = (arr.count > 5 ? arr[5] as? [String] : nil) ?? []

        var pt = CGPoint.zero
        var sz = CGSize.zero
        if arr.count > 6, CFGetTypeID(arr[6] as CFTypeRef) == AXValueGetTypeID() {
            AXValueGetValue(arr[6] as! AXValue, .cgPoint, &pt)
        }
        if arr.count > 7, CFGetTypeID(arr[7] as CFTypeRef) == AXValueGetTypeID() {
            AXValueGetValue(arr[7] as! AXValue, .cgSize, &sz)
        }
        let identifier = (arr.count > 8 ? arr[8] as? String : nil) ?? ""

        let isSecure = subrole == "AXSecureTextField"
        let isEditable = role == "AXTextField" || role == "AXComboBox" || role == "AXSearchField"
            || (role == "AXTextArea" && isElementEditable(el))
        let skipRecurse = isSecure
            || role == "AXButton" || role == "AXPopUpButton" || role == "AXMenuButton"
            || role == "AXCheckBox" || role == "AXRadioButton" || role == "AXListMarker"
            || (skipOutline && role == "AXOutline")
            || subrole == "AXLandmarkNavigation" || subrole == "AXLandmarkBanner" || subrole == "AXLandmarkComplementary"

        let allChildren = (includeChildren && arr.count > 9) ? ((arr[9] as? [AXUIElement]) ?? []) : []
        let rawChildren = skipRecurse ? [] : allChildren
        var snapshot = AXNodeSnapshot(
            role: role,
            subrole: subrole,
            title: title,
            description: desc,
            value: value,
            domClasses: classes,
            frame: CGRect(origin: pt, size: sz),
            isEditable: isEditable,
            isSecure: isSecure,
            children: [],
            identifier: identifier,
            rawChildCount: allChildren.count
        )
        snapshot.element = el
        snapshot.clipElements = clips
        return (snapshot, rawChildren, skipRecurse)
    }

    private func snapshotTreeFromAnchor(
        _ el: AXUIElement,
        anchorChain: [AXUIElement],
        chainIndex: Int?,
        leafAnchor: AXUIElement,
        leafSnapshotId: inout String?,
        depth: Int,
        maxDepth: Int,
        budget: inout Int,
        deadline: Date,
        didTruncate: inout Bool,
        clips: [AXUIElement] = []
    ) -> AXNodeSnapshot {
        if budget <= 0 || depth > maxDepth || Date() >= deadline {
            didTruncate = true
            return AXNodeSnapshot(role: "AXGroup")
        }
        budget -= 1
        let parsed = readAXSnapshotNode(el, clips: clips)
        var snapshot = parsed.snapshot
        if CFEqual(el, leafAnchor) {
            leafSnapshotId = snapshot.id
        }
        guard !parsed.skipRecurse, !parsed.rawChildren.isEmpty else { return snapshot }

        let childClips = (snapshot.role == kAXScrollAreaRole || snapshot.role == "AXWebArea") ? clips + [el] : clips
        var startIdx = 0
        var activeChainIdx: Int?
        if let ci = chainIndex, ci + 1 < anchorChain.count {
            let nextTarget = anchorChain[ci + 1]
            if let found = parsed.rawChildren.firstIndex(where: { CFEqual($0, nextTarget) }) {
                startIdx = found
                activeChainIdx = ci + 1
            }
        }
        snapshot.children.reserveCapacity(max(0, parsed.rawChildren.count - startIdx))
        for idx in startIdx..<parsed.rawChildren.count {
            if budget <= 0 || Date() >= deadline {
                didTruncate = true
                break
            }
            let childChainIdx = (activeChainIdx != nil && idx == startIdx) ? activeChainIdx : nil
            snapshot.children.append(snapshotTreeFromAnchor(
                parsed.rawChildren[idx],
                anchorChain: anchorChain,
                chainIndex: childChainIdx,
                leafAnchor: leafAnchor,
                leafSnapshotId: &leafSnapshotId,
                depth: depth + 1,
                maxDepth: maxDepth,
                budget: &budget,
                deadline: deadline,
                didTruncate: &didTruncate,
                clips: childClips
            ))
        }
        return snapshot
    }

    private func snapshotTree(_ el: AXUIElement, depth: Int, maxDepth: Int, budget: inout Int, deadline: Date, didTruncate: inout Bool, clips: [AXUIElement] = [], skipOutline: Bool = false) -> AXNodeSnapshot {
        if budget <= 0 || depth > maxDepth || Date() >= deadline {
            didTruncate = true
            return AXNodeSnapshot(role: "AXGroup")
        }
        budget -= 1

        let parsed = readAXSnapshotNode(el, clips: clips, skipOutline: skipOutline)
        var snapshot = parsed.snapshot
        if !parsed.skipRecurse && !parsed.rawChildren.isEmpty {
            let childClips = snapshot.role == kAXScrollAreaRole || snapshot.role == "AXWebArea" ? clips + [el] : clips
            snapshot.children.reserveCapacity(parsed.rawChildren.count)
            for childEl in parsed.rawChildren {
                if budget <= 0 || Date() >= deadline {
                    didTruncate = true
                    break
                }
                snapshot.children.append(snapshotTree(childEl, depth: depth + 1, maxDepth: maxDepth, budget: &budget, deadline: deadline, didTruncate: &didTruncate, clips: childClips, skipOutline: skipOutline))
            }
        }
        return snapshot
    }

    private func findShallowWebArea(_ root: AXUIElement, maxDepth: Int, budget: Int,
                                    deadline: Date = .distantFuture,
                                    messagingTimeout: Float? = nil) -> AXUIElement? {
        var queue: [(AXUIElement, Int)] = [(root, 0)]
        var index = 0
        while index < queue.count && Date() < deadline {
            let (element, depth) = queue[index]
            index += 1
            if let maxStepTimeout = messagingTimeout {
                let remaining = Float(deadline.timeIntervalSinceNow)
                guard remaining > 0.005 else { return nil }
                AXUIElementSetMessagingTimeout(element, min(maxStepTimeout, remaining))
            }
            defer {
                if messagingTimeout != nil {
                    AXUIElementSetMessagingTimeout(element, 0)
                }
            }
            if axString(element, kAXRoleAttribute) == "AXWebArea" { return element }
            if depth < maxDepth, queue.count < budget {
                if let maxStepTimeout = messagingTimeout {
                    let remaining = Float(deadline.timeIntervalSinceNow)
                    guard remaining > 0.005 else { return nil }
                    AXUIElementSetMessagingTimeout(element, min(maxStepTimeout, remaining))
                }
                if let children = axChildren(element) {
                    queue.append(contentsOf: children.prefix(budget - queue.count).map { ($0, depth + 1) })
                }
            }
        }
        return nil
    }

    private func readSelectedText(from el: AXUIElement) -> String? {
        if let sel = axString(el, kAXSelectedTextAttribute), !sel.isEmpty {
            return sel
        }
        // Chromium fallback via AXSelectedTextMarkerRange + AXStringForTextMarkerRange
        var markerRange: AnyObject?
        if AXUIElementCopyAttributeValue(el, "AXSelectedTextMarkerRange" as CFString, &markerRange) == .success,
           let mr = markerRange {
            var strVal: AnyObject?
            if AXUIElementCopyParameterizedAttributeValue(el, "AXStringForTextMarkerRange" as CFString, mr, &strVal) == .success,
               let s = strVal as? String, !s.isEmpty {
                return s
            }
        }
        return nil
    }

    private func selectedRange(from element: AXUIElement) -> CFRange? {
        guard let raw = axRawAttr(element, kAXSelectedTextRangeAttribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        return AXValueGetValue(raw as! AXValue, .cfRange, &range) ? range : nil
    }

    private func readWebSelectionContext(host: AXUIElement, markers: AnyObject) -> (String?, String?) {
        guard let startM = markerEdge(host, markers: markers, isStart: true),
              let endM = markerEdge(host, markers: markers, isStart: false) else { return (nil, nil) }
        var pre: String?
        if let prevStart = axParameter(host, "AXPreviousSentenceStartTextMarkerForTextMarker", startM)
            ?? axParameter(host, "AXPreviousLineStartTextMarkerForTextMarker", startM),
           let preRange = axParameter(host, "AXTextMarkerRangeForUnorderedTextMarkers", [prevStart, startM] as CFArray),
           let s = axParameter(host, "AXStringForTextMarkerRange", preRange) as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { pre = String(trimmed.suffix(24)) }
        }
        var post: String?
        if let nextEnd = axParameter(host, "AXNextSentenceEndTextMarkerForTextMarker", endM)
            ?? axParameter(host, "AXNextLineEndTextMarkerForTextMarker", endM),
           let postRange = axParameter(host, "AXTextMarkerRangeForUnorderedTextMarkers", [endM, nextEnd] as CFArray),
           let s = axParameter(host, "AXStringForTextMarkerRange", postRange) as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { post = String(trimmed.prefix(24)) }
        }
        return (pre, post)
    }

    private func readSelectionContext(from el: AXUIElement?, capturedRange: CFRange? = nil, capturedMarkers: AnyObject? = nil) -> (String?, String?) {
        guard let el = el else { return (nil, nil) }
        guard let full = axString(el, kAXValueAttribute), !full.isEmpty else {
            if let m = capturedMarkers ?? axRawAttr(el, "AXSelectedTextMarkerRange") {
                return readWebSelectionContext(host: el, markers: m)
            }
            return (nil, nil)
        }
        guard let cfRange = capturedRange ?? selectedRange(from: el),
              cfRange.location >= 0, cfRange.length >= 0 else { return (nil, nil) }
        let sharedOffset = sharedCharacterRange(for: el)?.location ?? 0
        let localStart = (sharedOffset > 0 && cfRange.location >= sharedOffset) ? (cfRange.location - sharedOffset) : cfRange.location
        let ns = full as NSString
        guard localStart <= ns.length else { return (nil, nil) }
        let clampedLen = min(cfRange.length, ns.length - localStart)
        let preRange = ns.rangeOfComposedCharacterSequences(for: NSRange(location: max(0, localStart - 24), length: min(24, localStart)))
        let preEnd = min(localStart, preRange.location + preRange.length)
        let pre = preEnd > preRange.location ? ns.substring(with: NSRange(location: preRange.location, length: preEnd - preRange.location)) : ""
        let postStart = localStart + clampedLen
        let rawPostLen = min(24, max(0, ns.length - postStart))
        let post: String
        if rawPostLen > 0 {
            let postRange = ns.rangeOfComposedCharacterSequences(for: NSRange(location: postStart, length: rawPostLen))
            post = ns.substring(with: postRange)
        } else {
            post = ""
        }
        return (pre.isEmpty ? nil : pre, post.isEmpty ? nil : post)
    }

    private func isElementEditable(_ el: AXUIElement) -> Bool {
        var settable: DarwinBoolean = false
        let err = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
        return err == .success && settable.boolValue
    }

    private func axRawAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
        var val: AnyObject?
        return AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success ? val : nil
    }

    private func axElement(_ el: AXUIElement, _ attr: String) -> AXUIElement? {
        guard let raw = axRawAttr(el, attr) else { return nil }
        if CFGetTypeID(raw) == AXUIElementGetTypeID() {
            return (raw as! AXUIElement)
        }
        return nil
    }

    private func axString(_ el: AXUIElement, _ attr: String) -> String? {
        axRawAttr(el, attr) as? String
    }

    private func axChildren(_ el: AXUIElement) -> [AXUIElement]? {
        axRawAttr(el, kAXChildrenAttribute) as? [AXUIElement]
    }

    private func appDisplayName(for bundleId: String) -> String {
        switch bundleId {
        case "com.google.antigravity": return "Antigravity"
        case "com.google.GeminiMacOS": return "Gemini"
        case "com.openai.codex": return "Codex"
        case "com.deepseek.dsh": return "DeepSeek Harness"
        case "com.anthropic.claudefordesktop": return "Claude"
        default:
            return NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == bundleId })?.localizedName ?? bundleId
        }
    }
}
