import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Gemini Mac Pure Extraction & Anchoring Rules

extension AXExtractionRules {
    private static let geminiActionButtonIds: Set<String> = [
        "thumb-up-unselected",
        "thumb-down-unselected",
        "copy-button",
        "thumb-up-selected",
        "thumb-down-selected",
    ]

    private static let geminiActionButtonDescriptions: Set<String> = [
        "good response",
        "bad response",
        "copy response",
        "regenerate",
        "more actions",
    ]

    private static let geminiExcludedControlButtonIds: Set<String> = [
        "mic_button",
        "send_button",
        "share_button",
        "collapse_button",
        "more_button",
        "omnichatoverviewbutton",
        "sidepaneltoggle",
        "canvas-open-button",
    ]

    private static let geminiExcludedControlButtonPrefixes: [String] = [
        "tab_stop_",
        "sidebar_",
        "chat.",
    ]

    private static let geminiDisclaimerPhrases: [String] = [
        "gemini is ai",
        "gemini can make mistakes",
        "gemini 可能会犯错",
        "double-check responses",
        "double-check its responses",
        "请仔细核查相关回答",
    ]

    /// Finds the Gemini Mac chat transcript container (Main Window or Mini Chat),
    /// ignoring `AXOutline` sidebars and editable `AXTextArea` composer scroll areas.
    public static func findGeminiChatContainer(in root: AXNodeSnapshot, selectionText: String) -> AXNodeSnapshot? {
        let needle = selectionText.trimmingCharacters(in: .whitespacesAndNewlines)
        var best: (score: Int, node: AXNodeSnapshot)?

        func isExcludedBranch(_ node: AXNodeSnapshot) -> Bool {
            if isHiddenNode(node) { return true }
            if ["AXOutline", "AXToolbar", "AXMenuBar", "AXMenu"].contains(node.role) { return true }
            if ["AXLandmarkNavigation", "AXLandmarkComplementary", "AXLandmarkBanner",
                "AXLandmarkContentInfo", "AXLandmarkSearch"].contains(node.subrole) {
                return true
            }
            return false
        }

        func containsOutlineOrEditableInput(_ node: AXNodeSnapshot) -> Bool {
            if node.role == "AXOutline" { return true }
            if node.role == "AXTextField" || node.role == "AXSearchField" { return true }
            if node.role == "AXTextArea" && node.isEditable { return true }
            return node.children.contains { containsOutlineOrEditableInput($0) }
        }

        func subtreeContainsNeedle(_ node: AXNodeSnapshot) -> Bool {
            guard !needle.isEmpty else { return false }
            if node.value.contains(needle) || node.title.contains(needle) || node.description.contains(needle) {
                return true
            }
            return node.children.contains { subtreeContainsNeedle($0) }
        }

        func approxTextLen(_ node: AXNodeSnapshot) -> Int {
            if isHiddenNode(node) || isGeminiActionToolbarGroup(node) { return 0 }
            if isGeminiTextBearingButton(node) { return node.value.count }
            if isExcludedRole(node) { return 0 }
            if node.role == "AXHeading" { return collectGeminiHeadingText(node).count }
            if node.children.isEmpty { return node.value.count }
            if node.role == "AXTextArea" && !node.isEditable && !hasAnyCollectableProseChild(node) {
                return node.value.count
            }
            return node.children.reduce(0) { $0 + approxTextLen($1) }
        }

        func visit(_ node: AXNodeSnapshot, insideScrollAreaWithRows: Bool) {
            if isExcludedBranch(node) { return }
            let rows = geminiChatRows(in: node)
            let isCandidateScroll = node.role == "AXScrollArea"
                && !containsOutlineOrEditableInput(node)
                && (node.frame == .zero || (node.frame.width >= 260 && node.frame.height >= 160))
                && !rows.isEmpty
            let isFallbackRowHost = !insideScrollAreaWithRows
                && node.role == "AXGroup"
                && !containsOutlineOrEditableInput(node)
                && node.children.contains(where: { $0.role == "AXRow" })

            if isCandidateScroll || isFallbackRowHost {
                var score = 0
                if node.role == "AXScrollArea" { score += 100 }
                if node.frame.width >= 260 && node.frame.height >= 160 { score += 80 }
                if node.frame.width >= 400 && node.frame.height >= 260 { score += 20 }
                if subtreeContainsNeedle(node) { score += 500 }
                score += min(100, rows.count * 5)
                score += min(50, approxTextLen(node) / 100)
                if best == nil || score > best!.score {
                    best = (score, node)
                }
            }

            let nextInsideScroll = insideScrollAreaWithRows || isCandidateScroll
            for child in node.children {
                visit(child, insideScrollAreaWithRows: nextInsideScroll)
            }
        }

        visit(root, insideScrollAreaWithRows: false)
        return best?.node
    }

    public static func geminiChatListNode(in container: AXNodeSnapshot) -> AXNodeSnapshot {
        let directRows = container.children.filter { $0.role == "AXRow" }
        if !directRows.isEmpty { return container }
        if let listGroup = container.children
            .filter({ $0.role == "AXGroup" || $0.role == "AXTable" })
            .max(by: { lhs, rhs in
                lhs.children.filter { $0.role == "AXRow" }.count < rhs.children.filter { $0.role == "AXRow" }.count
            }),
           listGroup.children.contains(where: { $0.role == "AXRow" }) {
            return listGroup
        }
        return container
    }

    public static func geminiChatRows(in container: AXNodeSnapshot) -> [AXNodeSnapshot] {
        geminiChatListNode(in: container).children.filter { $0.role == "AXRow" }
    }

    private static func geminiRawCheckText(_ node: AXNodeSnapshot) -> String {
        if isHiddenNode(node) || isGeminiActionToolbarGroup(node) { return "" }
        if node.role == "AXButton" {
            return isGeminiTextBearingButton(node) ? node.value : ""
        }
        if isExcludedRole(node) { return "" }
        if node.children.isEmpty {
            if !node.value.isEmpty { return node.value }
            if !node.title.isEmpty { return node.title }
            return node.description
        }
        return node.children.map { geminiRawCheckText($0) }.joined()
    }

    private static func isGeminiSpacerRow(_ row: AXNodeSnapshot) -> Bool {
        row.frame != .zero
            && row.frame.height <= 2
            && geminiRawCheckText(row).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private static func rowHasProseTextAreaOrHeading(_ node: AXNodeSnapshot) -> Bool {
        if node.role == "AXHeading" && !collectGeminiHeadingText(node).isEmpty { return true }
        if node.role == "AXTextArea" && !node.isEditable
            && !node.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        return node.children.contains { rowHasProseTextAreaOrHeading($0) }
    }

    private static func isGeminiDisclaimerRow(_ row: AXNodeSnapshot) -> Bool {
        if rowContainsGeminiActionToolbar(row) || rowHasProseTextAreaOrHeading(row) {
            return false
        }
        let text = geminiRawCheckText(row).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 160 else { return false }
        let lower = text.lowercased()
        return geminiDisclaimerPhrases.contains(where: { lower.contains($0) })
    }

    /// Returns true if any descendant inside `node.children` is collectable prose
    /// (so decorative `AXUnknown` wrappers don't suppress collecting a non-editable `AXTextArea`).
    public static func hasAnyCollectableProseChild(_ node: AXNodeSnapshot) -> Bool {
        for child in node.children {
            if isHiddenNode(child) || isExcludedRole(child) || isActionToolbarFieldset(child) || isFooterOrComposer(child) {
                continue
            }
            if child.role == "AXTextArea" && !child.isEditable
                && !child.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
            if child.role == "AXStaticText"
                && !child.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
            if (child.role == "AXHeading" || child.role == "AXLink")
                && !collectInlineText(child).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
            if hasAnyCollectableProseChild(child) {
                return true
            }
        }
        return false
    }

    static func collectGeminiHeadingText(_ node: AXNodeSnapshot) -> String {
        let inline = collectInlineText(node).trimmingCharacters(in: .whitespacesAndNewlines)
        if !inline.isEmpty { return inline }
        let title = node.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !title.isEmpty { return title }
        return node.description.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func isGeminiTextBearingButton(_ node: AXNodeSnapshot) -> Bool {
        guard node.role == "AXButton", !node.isSecure else { return false }
        guard node.children.isEmpty && node.rawChildCount == 0 else { return false }
        if isGeminiActionToolbarButton(node) { return false }
        let lowerId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if geminiExcludedControlButtonPrefixes.contains(where: { lowerId.hasPrefix($0) }) {
            return false
        }
        if geminiExcludedControlButtonIds.contains(lowerId) || geminiActionButtonIds.contains(lowerId) {
            return false
        }
        return !node.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    static func isGeminiActionToolbarButton(_ node: AXNodeSnapshot) -> Bool {
        guard node.role == "AXButton" else { return false }
        let lowerId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if geminiActionButtonIds.contains(lowerId) { return true }
        let lowerDesc = node.description.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return geminiActionButtonDescriptions.contains(lowerDesc)
    }

    private static func isGeminiAssistantProseLeaf(_ node: AXNodeSnapshot) -> Bool {
        if isGeminiTextBearingButton(node) { return true }
        if isExcludedRole(node) { return false }
        if node.role == "AXTextArea" && !node.isEditable
            && !node.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        if node.role == "AXStaticText"
            && !node.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        if (node.role == "AXList" || isCodeGroup(node) || (node.role == "AXGroup" && node.subrole == "AXCodeBlock"))
            && !collectInlineText(node).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        return false
    }

    private static func containsGeminiProseOrTextButton(_ node: AXNodeSnapshot) -> Bool {
        if isHiddenNode(node) { return false }
        if node.role == "AXHeading" && !collectGeminiHeadingText(node).isEmpty { return true }
        if isGeminiAssistantProseLeaf(node) { return true }
        return node.children.contains { containsGeminiProseOrTextButton($0) }
    }

    static func isGeminiActionToolbarGroup(_ node: AXNodeSnapshot) -> Bool {
        guard node.role == "AXGroup" || node.role == "AXToolbar" else { return false }
        if containsGeminiProseOrTextButton(node) { return false }
        if node.children.contains(where: { isGeminiActionToolbarButton($0) }) {
            return true
        }
        let nonEmptyChildren = node.children.filter { !isHiddenNode($0) }
        return nonEmptyChildren.count == 1 && isGeminiActionToolbarGroup(nonEmptyChildren[0])
    }

    static func rowContainsGeminiActionToolbar(_ node: AXNodeSnapshot) -> Bool {
        if isGeminiActionToolbarGroup(node) {
            return true
        }
        return node.children.contains { rowContainsGeminiActionToolbar($0) }
    }

    public struct GeminiMacNodeLocation {
        public let turnIndex: Int
        public let blockIndex: Int?
        public let rawValue: String?
        public let blockNodeId: String?
        public let blockOffsetUtf16: Int
        public let spanStartUtf16: Int?
    }

    public struct GeminiMacTurnExtractionResult {
        public let turns: [AXCollectedTurn]
        public let targetTurnIndex: Int
        public let slicedBlocks: [ExtractedBlock]
        public let candidates: [QuickReadCandidate]?
        public let resolvedAnchorNodeId: String?
    }

    public static func isGeminiDecorativeAnchorRole(_ role: String) -> Bool {
        role == "AXUnknown" || role == "AXInlineTextBox"
    }

    public static func isAllInlineGroup(_ node: AXNodeSnapshot) -> Bool {
        guard node.role == "AXGroup", !node.children.isEmpty else { return false }
        return node.children.allSatisfy { ch in
            ch.role == "AXStaticText" || ch.role == "AXLink" || ch.role == "AXListMarker"
                || ch.subrole == "AXStrongStyleGroup" || ch.subrole == "AXEmphasisStyleGroup"
                || ch.subrole == "AXCodeStyleGroup"
        }
    }

    static func collectGeminiBlocks(
        from root: AXNodeSnapshot,
        into blocks: inout [ExtractedBlock],
        utf16Cursor: inout Int
    ) {
        if isHiddenNode(root) || isActionToolbarFieldset(root) || isFooterOrComposer(root) || isGeminiActionToolbarGroup(root) {
            return
        }
        if isGeminiTextBearingButton(root) {
            let txt = root.value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty {
                appendBlock(kind: .paragraph, text: txt, node: root, isCodeBlock: false, into: &blocks, utf16Cursor: &utf16Cursor)
            }
            return
        }
        if isExcludedRole(root) {
            return
        }
        if root.role == "AXHeading" {
            let txt = collectGeminiHeadingText(root)
            if !txt.isEmpty {
                appendBlock(kind: .heading, text: txt, node: root, isCodeBlock: false, into: &blocks, utf16Cursor: &utf16Cursor)
            }
            return
        }
        if root.role == "AXList"
            || isCodeGroup(root)
            || (root.role == "AXGroup" && root.subrole == "AXCodeBlock")
            || isAllInlineGroup(root)
            || (root.role == "AXStaticText" && root.children.isEmpty)
            || (root.role == "AXTextArea" && !root.isEditable
                && !root.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && (root.children.isEmpty || !hasAnyCollectableProseChild(root))) {
            collectBlocks(from: root, into: &blocks, utf16Cursor: &utf16Cursor)
            return
        }
        for child in root.children {
            collectGeminiBlocks(from: child, into: &blocks, utf16Cursor: &utf16Cursor)
        }
    }

    private static func isGeminiUserPromptRow(_ row: AXNodeSnapshot) -> Bool {
        if rowContainsGeminiActionToolbar(row) { return false }
        var headingCount = 0
        var hasAssistantSignal = false

        func inspect(_ node: AXNodeSnapshot, insideHeading: Bool) {
            if hasAssistantSignal { return }
            if isHiddenNode(node) || isGeminiActionToolbarGroup(node) { return }
            if node.role == "AXHeading" {
                if !collectGeminiHeadingText(node).isEmpty {
                    headingCount += 1
                    if headingCount > 1 {
                        hasAssistantSignal = true
                    }
                }
                for child in node.children {
                    inspect(child, insideHeading: true)
                }
                return
            }
            if insideHeading { return }
            if isGeminiAssistantProseLeaf(node) {
                hasAssistantSignal = true
                return
            }
            if isExcludedRole(node) { return }
            for child in node.children {
                inspect(child, insideHeading: false)
            }
        }

        inspect(row, insideHeading: false)
        return headingCount == 1 && !hasAssistantSignal
    }

    public static func partitionGeminiMacRows(_ rows: [AXNodeSnapshot]) -> [AXCollectedTurn] {
        partitionGeminiMacRowsWithProvenance(rows).turns
    }

    public static func partitionGeminiMacRowsWithProvenance(
        _ rows: [AXNodeSnapshot]
    ) -> (turns: [AXCollectedTurn], nodeToLocation: [String: GeminiMacNodeLocation]) {
        var turns: [AXCollectedTurn] = []
        var nodeToLocation: [String: GeminiMacNodeLocation] = [:]
        var currentBlocks: [ExtractedBlock] = []
        var currentCursor = 0
        var turnIndex = 0
        var pendingRowProvenance: [(row: AXNodeSnapshot, blockRange: Range<Int>)] = []

        func indexSnapshotTree(
            _ node: AXNodeSnapshot,
            into map: inout [String: AXNodeSnapshot]
        ) {
            map[node.id] = node
            for child in node.children {
                indexSnapshotTree(child, into: &map)
            }
        }

        func mapDecorativeDescendants(
            from node: AXNodeSnapshot,
            depth: Int,
            location: GeminiMacNodeLocation
        ) {
            if nodeToLocation[node.id] == nil {
                nodeToLocation[node.id] = location
            }
            guard depth < 4 else { return }
            for child in node.children {
                if isGeminiDecorativeAnchorRole(child.role) || child.value.isEmpty {
                    mapDecorativeDescendants(from: child, depth: depth + 1, location: location)
                }
            }
        }

        func mapRemainingRowNodes(
            _ node: AXNodeSnapshot,
            turnIdx: Int,
            fallbackBlockIndex: Int?
        ) {
            if isGeminiActionToolbarGroup(node) { return }
            if nodeToLocation[node.id] == nil {
                nodeToLocation[node.id] = GeminiMacNodeLocation(
                    turnIndex: turnIdx,
                    blockIndex: fallbackBlockIndex,
                    rawValue: nil,
                    blockNodeId: nil,
                    blockOffsetUtf16: 0,
                    spanStartUtf16: nil
                )
            }
            for child in node.children {
                mapRemainingRowNodes(child, turnIdx: turnIdx, fallbackBlockIndex: fallbackBlockIndex)
            }
        }

        func recordTurnProvenance(turnIdx: Int, blocks: [ExtractedBlock]) {
            for entry in pendingRowProvenance {
                var nodesById: [String: AXNodeSnapshot] = [:]
                indexSnapshotTree(entry.row, into: &nodesById)

                for bIdx in entry.blockRange where bIdx < blocks.count {
                    let block = blocks[bIdx]
                    var spanMeta: [(id: String, offsetUtf16: Int, startUtf16: Int?)] = block.sourceSpans.map {
                        ($0.blockId, $0.blockOffsetUtf16 ?? 0, $0.startUtf16)
                    }
                    if !spanMeta.contains(where: { $0.id == block.blockId }) {
                        spanMeta.append((block.blockId, 0, block.startUtf16))
                    }
                    for entry in spanMeta {
                        guard let blockNode = nodesById[entry.id] else { continue }
                        let loc = GeminiMacNodeLocation(
                            turnIndex: turnIdx,
                            blockIndex: bIdx,
                            rawValue: blockNode.value,
                            blockNodeId: blockNode.id,
                            blockOffsetUtf16: entry.offsetUtf16,
                            spanStartUtf16: entry.startUtf16
                        )
                        nodeToLocation[blockNode.id] = loc
                        for child in blockNode.children where isGeminiDecorativeAnchorRole(child.role) {
                            mapDecorativeDescendants(from: child, depth: 1, location: loc)
                        }
                    }
                }
                let fallbackIdx = entry.blockRange.isEmpty ? nil : entry.blockRange.lowerBound
                mapRemainingRowNodes(entry.row, turnIdx: turnIdx, fallbackBlockIndex: fallbackIdx)
            }
            pendingRowProvenance.removeAll()
        }

        func flushAssistant() {
            guard !currentBlocks.isEmpty else {
                pendingRowProvenance.removeAll()
                return
            }
            let fullText = currentBlocks.map(\.text).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !fullText.isEmpty {
                let emittedTurnIdx = turnIndex
                turns.append(AXCollectedTurn(
                    key: "turn-\(turnIndex)",
                    role: "assistant",
                    blocks: currentBlocks,
                    fullText: fullText,
                    partialWarning: false
                ))
                recordTurnProvenance(turnIdx: emittedTurnIdx, blocks: currentBlocks)
                turnIndex += 1
            } else {
                pendingRowProvenance.removeAll()
            }
            currentBlocks.removeAll()
            currentCursor = 0
        }

        let activeRows = rows.filter { $0.role == "AXRow" && !isGeminiSpacerRow($0) && !isGeminiDisclaimerRow($0) }

        func rowHasSubsequentAssistantSignal(after index: Int) -> Bool {
            var cursor = index + 1
            while cursor < activeRows.count {
                let candidate = activeRows[cursor]
                if rowContainsGeminiActionToolbar(candidate) {
                    return true
                }
                if !isGeminiUserPromptRow(candidate) && containsGeminiProseOrTextButton(candidate) {
                    return true
                }
                if isGeminiUserPromptRow(candidate) {
                    return false
                }
                cursor += 1
            }
            return false
        }

        for (rowIdx, row) in activeRows.enumerated() {
            if isGeminiUserPromptRow(row) {
                let continuesOpenAssistant = !currentBlocks.isEmpty && rowHasSubsequentAssistantSignal(after: rowIdx)
                if !continuesOpenAssistant {
                    flushAssistant()
                    var userBlocks: [ExtractedBlock] = []
                    var userCursor = 0
                    collectGeminiBlocks(from: row, into: &userBlocks, utf16Cursor: &userCursor)
                    let userText = userBlocks.map(\.text).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !userText.isEmpty {
                        let emittedTurnIdx = turnIndex
                        turns.append(AXCollectedTurn(
                            key: "turn-\(turnIndex)",
                            role: "user",
                            blocks: userBlocks,
                            fullText: userText,
                            partialWarning: false
                        ))
                        pendingRowProvenance = [(row, 0..<userBlocks.count)]
                        recordTurnProvenance(turnIdx: emittedTurnIdx, blocks: userBlocks)
                        turnIndex += 1
                    }
                    continue
                }
            }

            let hasToolbar = rowContainsGeminiActionToolbar(row)
            let startBlockCount = currentBlocks.count
            collectGeminiBlocks(from: row, into: &currentBlocks, utf16Cursor: &currentCursor)
            if currentBlocks.count > startBlockCount {
                pendingRowProvenance.append((row, startBlockCount..<currentBlocks.count))
            }
            if hasToolbar {
                flushAssistant()
            }
        }
        flushAssistant()
        return (turns, nodeToLocation)
    }

    public static func resolveGeminiMacExtraction(
        in container: AXNodeSnapshot,
        selectionText: String,
        anchorNodeId: String?,
        anchorSelectedRange: CFRange?,
        precedingContext: String? = nil,
        followingContext: String? = nil
    ) -> GeminiMacTurnExtractionResult {
        let rows = geminiChatRows(in: container)
        let partitioned = partitionGeminiMacRowsWithProvenance(rows)
        let turns = partitioned.turns
        guard !turns.isEmpty else {
            return GeminiMacTurnExtractionResult(turns: [], targetTurnIndex: -1, slicedBlocks: [], candidates: nil, resolvedAnchorNodeId: nil)
        }

        let needle = selectionText.trimmingCharacters(in: .whitespacesAndNewlines)
        let anchorLoc: GeminiMacNodeLocation? = anchorNodeId.flatMap { id in
            guard let loc = partitioned.nodeToLocation[id],
                  loc.turnIndex >= 0, loc.turnIndex < turns.count,
                  turns[loc.turnIndex].role == "assistant" else {
                return nil
            }
            return loc
        }

        // Priority 1: Validated selectionText (preferring anchor element's assistant turn & block).
        if !needle.isEmpty {
            if let loc = anchorLoc {
                let anchoredRes = sliceFromAnchor(
                    blocks: turns[loc.turnIndex].blocks,
                    selectedText: needle,
                    precedingContext: precedingContext,
                    followingContext: followingContext,
                    preferredBlockIndex: loc.blockIndex
                )
                if let cands = anchoredRes.ambiguousCandidates, !cands.isEmpty {
                    return GeminiMacTurnExtractionResult(
                        turns: turns,
                        targetTurnIndex: -1,
                        slicedBlocks: [],
                        candidates: cands,
                        resolvedAnchorNodeId: loc.blockNodeId
                    )
                }
                if !anchoredRes.sliced.isEmpty {
                    return GeminiMacTurnExtractionResult(
                        turns: turns,
                        targetTurnIndex: loc.turnIndex,
                        slicedBlocks: anchoredRes.sliced,
                        candidates: nil,
                        resolvedAnchorNodeId: loc.blockNodeId
                    )
                }
            }

            var scoredMatches: [(turnIdx: Int, blockIdx: Int, localOffset: Int, score: Int, sliced: [ExtractedBlock])] = []
            for idx in turns.indices where turns[idx].role == "assistant" {
                let res = sliceFromAnchor(
                    blocks: turns[idx].blocks,
                    selectedText: needle,
                    precedingContext: precedingContext,
                    followingContext: followingContext
                )
                if let cands = res.ambiguousCandidates, !cands.isEmpty {
                    return GeminiMacTurnExtractionResult(
                        turns: turns,
                        targetTurnIndex: -1,
                        slicedBlocks: [],
                        candidates: cands,
                        resolvedAnchorNodeId: nil
                    )
                }
                if !res.sliced.isEmpty {
                    let blockMatches = findMatchesWithContextScores(
                        blocks: turns[idx].blocks,
                        selectedText: needle,
                        precedingContext: precedingContext,
                        followingContext: followingContext
                    )
                    let top = blockMatches.max(by: { $0.score < $1.score })
                    scoredMatches.append((
                        turnIdx: idx,
                        blockIdx: top?.blockIdx ?? 0,
                        localOffset: top?.localOffsetUtf16 ?? 0,
                        score: top?.score ?? 0,
                        sliced: res.sliced
                    ))
                }
            }
            if scoredMatches.count == 1 {
                return GeminiMacTurnExtractionResult(
                    turns: turns,
                    targetTurnIndex: scoredMatches[0].turnIdx,
                    slicedBlocks: scoredMatches[0].sliced,
                    candidates: nil,
                    resolvedAnchorNodeId: nil
                )
            }
            if scoredMatches.count > 1 {
                let byScore = scoredMatches.sorted { $0.score > $1.score }
                if byScore[0].score > byScore[1].score && byScore[0].score > 0 {
                    return GeminiMacTurnExtractionResult(
                        turns: turns,
                        targetTurnIndex: byScore[0].turnIdx,
                        slicedBlocks: byScore[0].sliced,
                        candidates: nil,
                        resolvedAnchorNodeId: nil
                    )
                }
                let cands = scoredMatches.prefix(5).enumerated().map { i, m -> QuickReadCandidate in
                    let preview = String(turns[m.turnIdx].fullText.prefix(48)).replacingOccurrences(of: "\n", with: " ")
                    return QuickReadCandidate(
                        id: "turn-cand-\(i)",
                        preview: preview,
                        blockIndex: m.blockIdx,
                        charOffsetUtf16: m.localOffset
                    )
                }
                return GeminiMacTurnExtractionResult(
                    turns: turns,
                    targetTurnIndex: -1,
                    slicedBlocks: [],
                    candidates: cands,
                    resolvedAnchorNodeId: nil
                )
            }
            return GeminiMacTurnExtractionResult(
                turns: turns,
                targetTurnIndex: -1,
                slicedBlocks: [],
                candidates: nil,
                resolvedAnchorNodeId: anchorLoc?.blockNodeId
            )
        }

        // Priority 2: Empty selection (caret-only) inside an assistant turn/block.
        if let loc = anchorLoc {
            let turn = turns[loc.turnIndex]
            if let bIdx = loc.blockIndex, bIdx >= 0, bIdx < turn.blocks.count {
                let block = turn.blocks[bIdx]
                if let sr = anchorSelectedRange, sr.location >= 0, sr.location < Int.max / 2 {
                    let trimStart: Int = {
                        if let s = loc.spanStartUtf16 ?? block.startUtf16 { return s }
                        if let raw = loc.rawValue, let r = exactTrimmedRange(raw: raw, text: block.text) {
                            return r.location
                        }
                        return 0
                    }()
                    let localOffset = loc.blockOffsetUtf16 + max(0, sr.location - trimStart)
                    let caretSliced = sliceBlocks(turn.blocks, fromBlock: bIdx, localUtf16Offset: localOffset)
                    if !caretSliced.isEmpty {
                        return GeminiMacTurnExtractionResult(
                            turns: turns,
                            targetTurnIndex: loc.turnIndex,
                            slicedBlocks: caretSliced,
                            candidates: nil,
                            resolvedAnchorNodeId: loc.blockNodeId
                        )
                    }
                }
                let blockSliced = sliceBlocks(turn.blocks, fromBlock: bIdx, localUtf16Offset: 0)
                if !blockSliced.isEmpty {
                    return GeminiMacTurnExtractionResult(
                        turns: turns,
                        targetTurnIndex: loc.turnIndex,
                        slicedBlocks: blockSliced,
                        candidates: nil,
                        resolvedAnchorNodeId: loc.blockNodeId
                    )
                }
            }
            return GeminiMacTurnExtractionResult(
                turns: turns,
                targetTurnIndex: loc.turnIndex,
                slicedBlocks: turn.blocks,
                candidates: nil,
                resolvedAnchorNodeId: loc.blockNodeId
            )
        }

        // Priority 3: Fallback to latest assistant turn only when no selection and no assistant anchor matched.
        if let latestIdx = turns.lastIndex(where: { $0.role == "assistant" }) {
            return GeminiMacTurnExtractionResult(
                turns: turns,
                targetTurnIndex: latestIdx,
                slicedBlocks: turns[latestIdx].blocks,
                candidates: nil,
                resolvedAnchorNodeId: nil
            )
        }
        return GeminiMacTurnExtractionResult(turns: turns, targetTurnIndex: -1, slicedBlocks: [], candidates: nil, resolvedAnchorNodeId: nil)
    }
}
