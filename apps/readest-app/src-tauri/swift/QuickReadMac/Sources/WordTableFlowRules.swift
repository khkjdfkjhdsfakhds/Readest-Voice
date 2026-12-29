import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Microsoft Word Table-Start & Interleaved Page Flow Rules

extension AXExtractionRules {
    public struct WordTableCellEntry: Equatable {
        public let id: String
        public let value: String
        public let sharedLocation: Int
        public let rowIndex: Int
        public let columnIndex: Int
        public var element: AXUIElement?

        public init(
            id: String = UUID().uuidString,
            value: String,
            sharedLocation: Int = 0,
            rowIndex: Int,
            columnIndex: Int,
            element: AXUIElement? = nil
        ) {
            self.id = id
            self.value = value
            self.sharedLocation = sharedLocation
            self.rowIndex = rowIndex
            self.columnIndex = columnIndex
            self.element = element
        }

        public static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.id == rhs.id
                && lhs.value == rhs.value
                && lhs.sharedLocation == rhs.sharedLocation
                && lhs.rowIndex == rhs.rowIndex
                && lhs.columnIndex == rhs.columnIndex
                && ((lhs.element == nil && rhs.element == nil)
                    || (lhs.element != nil && rhs.element != nil && CFEqual(lhs.element!, rhs.element!)))
        }
    }

    /// Excludes Word header/footer text areas case-insensitively (`页眉`, `页脚`, `header`, `footer`).
    public static func isWordHeaderOrFooterDescription(_ description: String, title: String = "") -> Bool {
        let combined = "\(description) \(title)".lowercased()
        return combined.contains("页眉")
            || combined.contains("页脚")
            || combined.contains("header")
            || combined.contains("footer")
    }

    /// Traverses a Word `AXTable` strictly via `AXRow` children (never `AXColumn`),
    /// deduplicating merged cells via `CFEqual` while keeping separate cells with identical text.
    public static func collectWordTableCells(
        fromTable table: AXUIElement,
        tableId: String = UUID().uuidString,
        roleOf: (AXUIElement) -> String,
        childrenOf: (AXUIElement) -> [AXUIElement],
        textAreaInfoOf: (AXUIElement) -> (value: String, sharedLocation: Int, description: String, title: String)?,
        shouldContinue: () -> Bool = { true }
    ) -> [WordTableCellEntry] {
        guard shouldContinue() else { return [] }
        var seenCells: [AXUIElement] = []
        var seenTextAreas: [AXUIElement] = []
        var entries: [WordTableCellEntry] = []

        func visitCellSubtree(_ node: AXUIElement, rowIndex: Int, columnIndex: Int) {
            guard shouldContinue() else { return }
            let role = roleOf(node)
            if role == "AXColumn" { return }
            if role == "AXTable" {
                for row in childrenOf(node) where roleOf(row) == "AXRow" {
                    guard shouldContinue() else { break }
                    for nestedCell in childrenOf(row) {
                        guard shouldContinue() else { break }
                        if roleOf(nestedCell) == "AXColumn" { continue }
                        if seenCells.contains(where: { CFEqual($0, nestedCell) }) { continue }
                        seenCells.append(nestedCell)
                        visitCellSubtree(nestedCell, rowIndex: rowIndex, columnIndex: columnIndex)
                    }
                }
                return
            }
            if role == "AXTextArea" {
                if seenTextAreas.contains(where: { CFEqual($0, node) }) { return }
                seenTextAreas.append(node)
                if let info = textAreaInfoOf(node),
                   !isWordHeaderOrFooterDescription(info.description, title: info.title) {
                    entries.append(WordTableCellEntry(
                        id: "\(tableId)-r\(rowIndex)-c\(columnIndex)-\(entries.count)",
                        value: info.value,
                        sharedLocation: info.sharedLocation,
                        rowIndex: rowIndex,
                        columnIndex: columnIndex,
                        element: node
                    ))
                }
                return
            }
            for child in childrenOf(node) {
                visitCellSubtree(child, rowIndex: rowIndex, columnIndex: columnIndex)
            }
        }

        let rows = childrenOf(table).filter { roleOf($0) == "AXRow" }
        for (rowIndex, row) in rows.enumerated() {
            guard shouldContinue() else { break }
            let rowChildren = childrenOf(row)
            for (columnIndex, cell) in rowChildren.enumerated() {
                guard shouldContinue() else { break }
                if roleOf(cell) == "AXColumn" { continue }
                if seenCells.contains(where: { CFEqual($0, cell) }) { continue }
                seenCells.append(cell)
                visitCellSubtree(cell, rowIndex: rowIndex, columnIndex: columnIndex)
            }
        }
        return entries
    }

    public enum WordBodySplitStatus: Equatable {
        case split(offsetUtf16: Int)
        case nonMonotonic
    }

    private static let wordMeasurableSkipSet = CharacterSet.whitespacesAndNewlines.union(.controlCharacters)

    private static func nextMeasurableComposedRange(in ns: NSString, from index: Int, limit: Int) -> NSRange? {
        guard limit > 0, index < limit else { return nil }
        var pos = max(0, index)
        pos = ns.rangeOfComposedCharacterSequence(at: pos).location
        while pos < limit {
            let seq = ns.rangeOfComposedCharacterSequence(at: pos)
            if !ns.substring(with: seq).trimmingCharacters(in: wordMeasurableSkipSet).isEmpty {
                return seq
            }
            pos = NSMaxRange(seq)
        }
        return nil
    }

    private static func prevMeasurableComposedRange(in ns: NSString, before endExclusive: Int, floor: Int = 0) -> NSRange? {
        let lower = max(0, floor)
        var pos = min(ns.length, endExclusive)
        while pos > lower {
            let seq = ns.rangeOfComposedCharacterSequence(at: pos - 1)
            if seq.location < lower { return nil }
            if !ns.substring(with: seq).trimmingCharacters(in: wordMeasurableSkipSet).isEmpty {
                return seq
            }
            pos = seq.location
        }
        return nil
    }

    private static func isMonotonicYProgression(_ prev: CGRect, _ curr: CGRect) -> Bool {
        let tol = max(4.0, min(prev.height, curr.height) * 0.6)
        return curr.midY >= prev.midY - tol && curr.minY >= prev.minY - tol
    }

    /// Verifies monotonic non-column Y progression on `bodyValue` and locates the first
    /// post-table composed character offset strictly separated at `tableFrame.maxY - 2`.
    public static func verifyMonotonicBodySplit(
        in bodyValue: String,
        sharedLocation: Int = 0,
        tableFrame: CGRect,
        boundsForGlobalRange: (CFRange) -> CGRect?
    ) -> WordBodySplitStatus {
        guard tableFrame.minX.isFinite, tableFrame.minY.isFinite,
              tableFrame.width > 4, tableFrame.height > 4,
              sharedLocation >= 0, sharedLocation < Int.max / 2 else {
            return .nonMonotonic
        }
        let ns = bodyValue as NSString
        let len = ns.length
        guard let firstRange = nextMeasurableComposedRange(in: ns, from: 0, limit: len),
              let lastRange = prevMeasurableComposedRange(in: ns, before: len, floor: 0) else {
            return .split(offsetUtf16: len)
        }

        var rectCache: [Int: CGRect] = [:]
        func queryCharRect(_ range: NSRange) -> CGRect? {
            if let hit = rectCache[range.location] { return hit }
            let (globalLoc, overflow) = sharedLocation.addingReportingOverflow(range.location)
            guard !overflow, globalLoc >= 0,
                  let rect = boundsForGlobalRange(CFRange(location: globalLoc, length: range.length)),
                  rect.minX.isFinite, rect.minY.isFinite, rect.width > 0, rect.height > 4 else {
                return nil
            }
            rectCache[range.location] = rect
            return rect
        }

        var sampleRanges: [NSRange] = [firstRange]
        if len > 2 {
            for k in 1...10 {
                let probe = (k * len) / 11
                if let r = nextMeasurableComposedRange(in: ns, from: probe, limit: len)
                    ?? prevMeasurableComposedRange(in: ns, before: probe, floor: 0) {
                    if !sampleRanges.contains(where: { $0.location == r.location }) {
                        sampleRanges.append(r)
                    }
                }
            }
        }
        if !sampleRanges.contains(where: { $0.location == lastRange.location }) {
            sampleRanges.append(lastRange)
        }
        sampleRanges.sort { $0.location < $1.location }

        var sampleRects: [(loc: Int, rect: CGRect)] = []
        sampleRects.reserveCapacity(sampleRanges.count)
        for sample in sampleRanges {
            guard let rect = queryCharRect(sample) else { return .nonMonotonic }
            if let prev = sampleRects.last?.rect, !isMonotonicYProgression(prev, rect) {
                return .nonMonotonic
            }
            sampleRects.append((sample.location, rect))
        }

        guard let firstRect = sampleRects.first?.rect, let lastRect = sampleRects.last?.rect else {
            return .nonMonotonic
        }
        let thresholdY = tableFrame.maxY - 2.0

        if firstRect.minY >= thresholdY {
            guard sampleRects.allSatisfy({ $0.rect.minY >= thresholdY }) else { return .nonMonotonic }
            return .split(offsetUtf16: 0)
        }
        if lastRect.minY < thresholdY {
            guard sampleRects.allSatisfy({ $0.rect.minY < thresholdY }) else { return .nonMonotonic }
            return .split(offsetUtf16: len)
        }

        var low = firstRange.location
        var lowRect = firstRect
        var high = lastRange.location
        var highRect = lastRect

        var steps = 0
        let maxSteps = len + 4
        while steps < maxSteps {
            steps += 1
            let lowNextStart = NSMaxRange(ns.rangeOfComposedCharacterSequence(at: low))
            guard let afterLow = nextMeasurableComposedRange(in: ns, from: lowNextStart, limit: high),
                  afterLow.location < high else {
                break
            }
            let midRaw = lowNextStart + (high - lowNextStart) / 2
            var midRange = nextMeasurableComposedRange(in: ns, from: midRaw, limit: high)
                ?? prevMeasurableComposedRange(in: ns, before: midRaw, floor: lowNextStart)
            if let mr = midRange, mr.location <= low || mr.location >= high {
                midRange = afterLow
            } else if midRange == nil {
                midRange = afterLow
            }
            guard let chosenMid = midRange,
                  chosenMid.location > low, chosenMid.location < high,
                  let midRect = queryCharRect(chosenMid),
                  isMonotonicYProgression(lowRect, midRect),
                  isMonotonicYProgression(midRect, highRect) else {
                return .nonMonotonic
            }
            if midRect.minY >= thresholdY {
                high = chosenMid.location
                highRect = midRect
            } else {
                low = chosenMid.location
                lowRect = midRect
            }
        }
        if steps >= maxSteps {
            return .nonMonotonic
        }

        guard lowRect.minY < thresholdY,
              highRect.minY >= thresholdY,
              highRect.minY > lowRect.minY,
              !QuickReadHighlightGeometry.sameLine(lowRect, highRect) else {
            return .nonMonotonic
        }
        for sample in sampleRects {
            if sample.loc <= low && sample.rect.minY >= thresholdY { return .nonMonotonic }
            if sample.loc >= high && sample.rect.minY < thresholdY { return .nonMonotonic }
        }
        return .split(offsetUtf16: high)
    }

    public static func findPostTableBodyOffset(
        in bodyValue: String,
        sharedLocation: Int = 0,
        tableFrame: CGRect,
        boundsForGlobalRange: (CFRange) -> CGRect?
    ) -> Int? {
        switch verifyMonotonicBodySplit(
            in: bodyValue,
            sharedLocation: sharedLocation,
            tableFrame: tableFrame,
            boundsForGlobalRange: boundsForGlobalRange
        ) {
        case .split(let offset):
            return offset
        case .nonMonotonic:
            return nil
        }
    }

    public struct WordTableEntry: Equatable {
        public let id: String
        public let frame: CGRect
        public let cells: [WordTableCellEntry]
        public var element: AXUIElement?

        public init(
            id: String = UUID().uuidString,
            frame: CGRect,
            cells: [WordTableCellEntry],
            element: AXUIElement? = nil
        ) {
            self.id = id
            self.frame = frame
            self.cells = cells
            self.element = element
        }

        public static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.id == rhs.id
                && lhs.frame == rhs.frame
                && lhs.cells == rhs.cells
                && ((lhs.element == nil && rhs.element == nil)
                    || (lhs.element != nil && rhs.element != nil && CFEqual(lhs.element!, rhs.element!)))
        }
    }

    public struct WordSharedBodySegment {
        public let id: String
        public let value: String
        public let sharedLocation: Int
        public let frame: CGRect
        public let element: AXUIElement?
        public let boundsForGlobalRange: ((CFRange) -> CGRect?)?

        public init(
            id: String = UUID().uuidString,
            value: String,
            sharedLocation: Int = 0,
            frame: CGRect = .zero,
            element: AXUIElement? = nil,
            boundsForGlobalRange: ((CFRange) -> CGRect?)? = nil
        ) {
            self.id = id
            self.value = value
            self.sharedLocation = sharedLocation
            self.frame = frame
            self.element = element
            self.boundsForGlobalRange = boundsForGlobalRange
        }
    }

    public enum WordPreverifiedSplits: Equatable {
        case verified([Int])
        case nonMonotonic
    }

    public struct WordPageLayout {
        public let pageId: String
        public let tables: [WordTableEntry]
        public let body: WordSharedBodySegment?
        public let preverifiedSplits: WordPreverifiedSplits?

        public init(
            pageId: String = UUID().uuidString,
            tables: [WordTableEntry],
            body: WordSharedBodySegment?,
            preverifiedSplits: WordPreverifiedSplits? = nil
        ) {
            self.pageId = pageId
            self.tables = tables
            self.body = body
            self.preverifiedSplits = preverifiedSplits
        }
    }

    public enum WordFlowAnchor {
        case tableCell(pageIndex: Int, tableIndex: Int, cellIndex: Int, selectedRange: CFRange?, selectedText: String)
        case body(pageIndex: Int, selectedRange: CFRange?, selectedText: String)
    }

    public enum WordPageComponent: Equatable {
        case tableCells(tableId: String, cells: [WordTableCellEntry], startCellIndex: Int, startCellOffsetUtf16: Int)
        case bodySlice(segmentId: String, value: String, sharedLocation: Int, localRange: NSRange)
    }

    public struct WordFlowTargetSpec: Equatable {
        public let blockId: String
        public let sourceId: String
        public let originalValue: String
        public let localRange: NSRange
        public let indexOffset: Int
        public let element: AXUIElement?

        public init(
            blockId: String,
            sourceId: String,
            originalValue: String,
            localRange: NSRange,
            indexOffset: Int,
            element: AXUIElement? = nil
        ) {
            self.blockId = blockId
            self.sourceId = sourceId
            self.originalValue = originalValue
            self.localRange = localRange
            self.indexOffset = indexOffset
            self.element = element
        }

        public static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.blockId == rhs.blockId
                && lhs.sourceId == rhs.sourceId
                && lhs.originalValue == rhs.originalValue
                && lhs.localRange == rhs.localRange
                && lhs.indexOffset == rhs.indexOffset
                && ((lhs.element == nil && rhs.element == nil)
                    || (lhs.element != nil && rhs.element != nil && CFEqual(lhs.element!, rhs.element!)))
        }
    }

    public struct WordTableFlowResult {
        public let components: [WordPageComponent]
        public let blocks: [ExtractedBlock]
        public let targetSpecs: [WordFlowTargetSpec]
        public let slicedText: String
        public let truncated: Bool
        public let partialWarning: Bool
        public let matchedAnchor: Bool
    }

    static func truncateUtf16BoundaryStrict(_ text: String, maxUtf16: Int) -> String {
        let ns = text as NSString
        guard maxUtf16 > 0 else { return "" }
        guard ns.length > maxUtf16 else { return text }
        let seq = ns.rangeOfComposedCharacterSequence(at: maxUtf16)
        let cut = seq.location > 0 ? seq.location : 0
        return cut > 0 ? ns.substring(with: NSRange(location: 0, length: cut)) : ""
    }

    public static func validatedSharedCharacterRange(_ range: CFRange) -> CFRange? {
        guard range.location >= 0, range.length >= 0,
              range.location < Int.max / 2, range.length < Int.max / 2,
              !range.location.addingReportingOverflow(range.length).overflow else {
            return nil
        }
        return range
    }

    public static func wordPageCandidatePriority(
        querySelectionText: String,
        elementSelectedText: String?,
        hasValidSelectedRange: Bool,
        valueMatchesSelection: Bool,
        hasNonEmptyValue: Bool
    ) -> Int? {
        let query = querySelectionText.trimmingCharacters(in: .whitespacesAndNewlines)
        let elemSel = (elementSelectedText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !elemSel.isEmpty && (query.isEmpty || elemSel.contains(query) || query.contains(elemSel)) {
            return 3
        }
        if !query.isEmpty {
            guard valueMatchesSelection else { return nil }
            return hasValidSelectedRange ? 2 : 1
        }
        if hasValidSelectedRange { return 2 }
        return hasNonEmptyValue ? 0 : nil
    }

    public static func resolveWordAnchorOffset(
        in value: String,
        sharedLocation: Int,
        selectedRange: CFRange?,
        selectedText: String
    ) -> Int? {
        let needle = selectedText.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return needle.isEmpty ? 0 : nil
        }
        if selectedRange == nil && needle.isEmpty {
            return 0
        }
        return findSharedAnchorOffset(
            in: value,
            sharedLocation: sharedLocation,
            selectedRange: selectedRange,
            needle: needle
        )
    }

    public static func preverifyWordPageSplits(
        tables: [WordTableEntry],
        body: WordSharedBodySegment
    ) -> WordPreverifiedSplits {
        if let splits = verifiedTableSplits(tables: tables, body: body) {
            return .verified(splits)
        }
        return .nonMonotonic
    }

    private static func resolvePageTableSplits(
        _ page: WordPageLayout,
        tables: [WordTableEntry],
        body: WordSharedBodySegment
    ) -> [Int]? {
        if let pre = page.preverifiedSplits, tables.count == page.tables.count {
            switch pre {
            case .verified(let splits) where splits.count == tables.count:
                return splits
            case .nonMonotonic:
                return nil
            default:
                break
            }
        }
        return verifiedTableSplits(tables: tables, body: body)
    }

    private static func verifiedTableSplits(
        tables: [WordTableEntry],
        body: WordSharedBodySegment
    ) -> [Int]? {
        guard !tables.isEmpty else { return [] }
        if body.frame != .zero && (body.frame.width <= 4 || body.frame.height <= 4) {
            return nil
        }
        guard let boundsFn = body.boundsForGlobalRange else { return nil }
        var splits: [Int] = []
        splits.reserveCapacity(tables.count)
        var prevFrame: CGRect?
        for table in tables {
            guard table.frame.width > 4, table.frame.height > 4 else { return nil }
            if let prev = prevFrame, table.frame.minY < prev.maxY - 4 {
                return nil
            }
            prevFrame = table.frame
            guard case .split(let offset) = verifyMonotonicBodySplit(
                in: body.value,
                sharedLocation: body.sharedLocation,
                tableFrame: table.frame,
                boundsForGlobalRange: boundsFn
            ) else {
                return nil
            }
            if let lastSplit = splits.last, offset < lastSplit {
                return nil
            }
            splits.append(offset)
        }
        return splits
    }

    /// Extracts Microsoft Word table cells and interleaved page/shared-body slices
    /// in strict reading order while enforcing UTF-16 offset invariants and a 24,000-char cap.
    public static func extractWordTableAndSharedFlow(
        pages: [WordPageLayout],
        anchor: WordFlowAnchor,
        maxUtf16Chars: Int = 24_000
    ) -> WordTableFlowResult {
        func unmatched() -> WordTableFlowResult {
            WordTableFlowResult(
                components: [],
                blocks: [],
                targetSpecs: [],
                slicedText: "",
                truncated: false,
                partialWarning: false,
                matchedAnchor: false
            )
        }

        let startPageIndex: Int
        switch anchor {
        case .tableCell(let pageIndex, _, _, _, _), .body(let pageIndex, _, _):
            startPageIndex = pageIndex
        }
        guard startPageIndex >= 0, startPageIndex < pages.count else {
            return unmatched()
        }

        var components: [WordPageComponent] = []
        var elementBySourceId: [String: AXUIElement] = [:]
        var partialWarning = false
        let startPage = pages[startPageIndex]

        func registerTableElements(_ table: WordTableEntry) {
            for cell in table.cells {
                if let el = cell.element {
                    elementBySourceId[cell.id] = el
                }
            }
        }

        func registerBodyElement(_ body: WordSharedBodySegment) {
            if let el = body.element {
                elementBySourceId[body.id] = el
            }
        }

        func appendBodySliceIfNonEmpty(_ body: WordSharedBodySegment, start: Int, end: Int) {
            guard end > start else { return }
            let ns = body.value as NSString
            let clampedStart = min(max(0, start), ns.length)
            let clampedEnd = min(max(clampedStart, end), ns.length)
            guard clampedEnd > clampedStart,
                  trimmedBounds(in: ns, range: NSRange(location: clampedStart, length: clampedEnd - clampedStart)) != nil else {
                return
            }
            components.append(.bodySlice(
                segmentId: body.id,
                value: body.value,
                sharedLocation: body.sharedLocation,
                localRange: NSRange(location: clampedStart, length: clampedEnd - clampedStart)
            ))
        }

        func appendFullPageComponents(_ page: WordPageLayout) {
            let body = page.body
            if let body { registerBodyElement(body) }
            let hasBody = body.map { !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
            if page.tables.isEmpty {
                if let body, hasBody {
                    appendBodySliceIfNonEmpty(body, start: 0, end: (body.value as NSString).length)
                }
                return
            }
            if !hasBody {
                for table in page.tables {
                    registerTableElements(table)
                    components.append(.tableCells(tableId: table.id, cells: table.cells, startCellIndex: 0, startCellOffsetUtf16: 0))
                }
                return
            }
            guard let body else { return }
            if let splits = resolvePageTableSplits(page, tables: page.tables, body: body) {
                let bodyLen = (body.value as NSString).length
                var cursor = 0
                for (idx, table) in page.tables.enumerated() {
                    let split = splits[idx]
                    appendBodySliceIfNonEmpty(body, start: cursor, end: split)
                    registerTableElements(table)
                    components.append(.tableCells(tableId: table.id, cells: table.cells, startCellIndex: 0, startCellOffsetUtf16: 0))
                    cursor = split
                }
                appendBodySliceIfNonEmpty(body, start: cursor, end: bodyLen)
            } else {
                partialWarning = true
                appendBodySliceIfNonEmpty(body, start: 0, end: (body.value as NSString).length)
            }
        }

        switch anchor {
        case .tableCell(_, let tableIndex, let cellIndex, let selectedRange, let selectedText):
            guard tableIndex >= 0, tableIndex < startPage.tables.count else { return unmatched() }
            let startTable = startPage.tables[tableIndex]
            guard cellIndex >= 0, cellIndex < startTable.cells.count else { return unmatched() }
            let anchorCell = startTable.cells[cellIndex]
            guard let anchorOffset = resolveWordAnchorOffset(
                in: anchorCell.value,
                sharedLocation: anchorCell.sharedLocation,
                selectedRange: selectedRange,
                selectedText: selectedText
            ) else {
                return unmatched()
            }

            registerTableElements(startTable)
            components.append(.tableCells(
                tableId: startTable.id,
                cells: startTable.cells,
                startCellIndex: cellIndex,
                startCellOffsetUtf16: anchorOffset
            ))

            let laterTables = Array(startPage.tables.dropFirst(tableIndex + 1))
            let startBody = startPage.body
            if let startBody { registerBodyElement(startBody) }
            let hasStartBody = startBody.map { !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false

            if !hasStartBody {
                for table in laterTables {
                    registerTableElements(table)
                    components.append(.tableCells(tableId: table.id, cells: table.cells, startCellIndex: 0, startCellOffsetUtf16: 0))
                }
            } else if let startBody {
                let tablesFromStart = [startTable] + laterTables
                let splitsFromPage: [Int]? = {
                    if let pre = startPage.preverifiedSplits {
                        switch pre {
                        case .verified(let allSplits) where allSplits.count == startPage.tables.count:
                            return Array(allSplits[tableIndex...])
                        case .nonMonotonic:
                            return nil
                        default:
                            break
                        }
                    }
                    return verifiedTableSplits(tables: tablesFromStart, body: startBody)
                }()
                if let splits = splitsFromPage {
                    let bodyLen = (startBody.value as NSString).length
                    for idx in 0..<tablesFromStart.count {
                        let sliceStart = splits[idx]
                        let sliceEnd = (idx + 1 < tablesFromStart.count) ? splits[idx + 1] : bodyLen
                        appendBodySliceIfNonEmpty(startBody, start: sliceStart, end: sliceEnd)
                        if idx + 1 < tablesFromStart.count {
                            let nextTable = tablesFromStart[idx + 1]
                            registerTableElements(nextTable)
                            components.append(.tableCells(tableId: nextTable.id, cells: nextTable.cells, startCellIndex: 0, startCellOffsetUtf16: 0))
                        }
                    }
                } else {
                    // Safe degradation: emit ONLY verified remaining cells of starting table + subsequent shared pages.
                    partialWarning = true
                }
            }

        case .body(_, let selectedRange, let selectedText):
            guard let startBody = startPage.body else { return unmatched() }
            registerBodyElement(startBody)
            guard let anchorOffset = resolveWordAnchorOffset(
                in: startBody.value,
                sharedLocation: startBody.sharedLocation,
                selectedRange: selectedRange,
                selectedText: selectedText
            ) else {
                return unmatched()
            }

            let bodyLen = (startBody.value as NSString).length
            if startPage.tables.isEmpty {
                appendBodySliceIfNonEmpty(startBody, start: anchorOffset, end: bodyLen)
            } else if let splits = resolvePageTableSplits(startPage, tables: startPage.tables, body: startBody) {
                var cursor = anchorOffset
                for (idx, table) in startPage.tables.enumerated() {
                    let split = splits[idx]
                    if split > cursor {
                        appendBodySliceIfNonEmpty(startBody, start: cursor, end: split)
                        cursor = split
                    }
                    if anchorOffset < split {
                        registerTableElements(table)
                        components.append(.tableCells(tableId: table.id, cells: table.cells, startCellIndex: 0, startCellOffsetUtf16: 0))
                    }
                }
                appendBodySliceIfNonEmpty(startBody, start: cursor, end: bodyLen)
            } else {
                partialWarning = true
                appendBodySliceIfNonEmpty(startBody, start: anchorOffset, end: bodyLen)
            }
        }

        for pageIdx in (startPageIndex + 1)..<pages.count {
            appendFullPageComponents(pages[pageIdx])
        }

        var blocks: [ExtractedBlock] = []
        var targetSpecs: [WordFlowTargetSpec] = []
        var totalUtf16 = 0
        var truncated = false
        var stop = false

        func emitSlice(sourceId: String, originalValue: String, sharedLocation: Int, start: Int, end: Int) {
            guard !stop else { return }
            let ns = originalValue as NSString
            guard start >= 0, end > start, end <= ns.length,
                  let tb = trimmedBounds(in: ns, range: NSRange(location: start, length: end - start)) else {
                return
            }
            let trimmedRange = NSRange(location: tb.start, length: tb.end - tb.start)
            let sepCost = blocks.isEmpty ? 0 : 1
            let remaining = maxUtf16Chars - totalUtf16 - sepCost
            guard remaining > 0 else {
                truncated = true
                stop = true
                return
            }

            let rawTrimmed = ns.substring(with: trimmedRange)
            let emittedText: String
            let emittedRange: NSRange
            if trimmedRange.length <= remaining {
                emittedText = rawTrimmed
                emittedRange = trimmedRange
            } else {
                truncated = true
                stop = true
                let cutPrefix = truncateUtf16BoundaryStrict(rawTrimmed, maxUtf16: remaining)
                let finalText = cutPrefix.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !finalText.isEmpty else { return }
                let len = finalText.utf16.count
                emittedText = finalText
                emittedRange = NSRange(location: trimmedRange.location, length: len)
            }

            let blockId = "wf-\(blocks.count)-\(sourceId)"
            blocks.append(ExtractedBlock(
                kind: .paragraph,
                text: emittedText,
                blockId: blockId,
                startUtf16: emittedRange.location,
                endUtf16: NSMaxRange(emittedRange)
            ))
            targetSpecs.append(WordFlowTargetSpec(
                blockId: blockId,
                sourceId: sourceId,
                originalValue: originalValue,
                localRange: emittedRange,
                indexOffset: sharedLocation,
                element: elementBySourceId[sourceId]
            ))
            totalUtf16 += sepCost + emittedText.utf16.count
        }

        for component in components {
            if stop { break }
            switch component {
            case .tableCells(_, let cells, let startCellIndex, let startCellOffsetUtf16):
                for idx in startCellIndex..<cells.count {
                    if stop { break }
                    let cell = cells[idx]
                    let cellLen = (cell.value as NSString).length
                    let startAt = (idx == startCellIndex) ? min(max(0, startCellOffsetUtf16), cellLen) : 0
                    emitSlice(
                        sourceId: cell.id,
                        originalValue: cell.value,
                        sharedLocation: cell.sharedLocation,
                        start: startAt,
                        end: cellLen
                    )
                }
            case .bodySlice(let segmentId, let value, let sharedLocation, let localRange):
                emitSlice(
                    sourceId: segmentId,
                    originalValue: value,
                    sharedLocation: sharedLocation,
                    start: localRange.location,
                    end: NSMaxRange(localRange)
                )
            }
        }

        let slicedText = blocks.map(\.text).joined(separator: "\n")
        return WordTableFlowResult(
            components: components,
            blocks: blocks,
            targetSpecs: targetSpecs,
            slicedText: slicedText,
            truncated: truncated,
            partialWarning: partialWarning || truncated,
            matchedAnchor: true
        )
    }

    public enum WordAnchorKind: Equatable {
        case tableCell
        case body
    }

    /// Active selections/carets in table cells take precedence over body matches at equal priority;
    /// passive empty fallbacks prefer main body over table cells.
    public static func isPreferredWordAnchor(
        candidateKind: WordAnchorKind,
        candidatePriority: Int,
        over currentKind: WordAnchorKind,
        currentPriority: Int
    ) -> Bool {
        if candidatePriority != currentPriority {
            return candidatePriority > currentPriority
        }
        if candidatePriority >= 1 {
            return candidateKind == .tableCell && currentKind != .tableCell
        }
        return candidateKind == .body && currentKind != .body
    }

    /// Retries transient `1x1` layout geometry up to two brief delays (`40ms` + `60ms`, clipped to `deadline`).
    public static func retryWordPlaceholderGeometry<T>(
        delays: [TimeInterval] = [0.04, 0.06],
        deadline: Date,
        now: () -> Date = { Date() },
        sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        attempt: () -> (value: T, isReady: Bool)
    ) -> T {
        var current = attempt()
        if current.isReady { return current.value }
        for delay in delays {
            let remaining = deadline.timeIntervalSince(now())
            guard remaining > 0 else { break }
            sleep(min(delay, remaining))
            current = attempt()
            if current.isReady { return current.value }
        }
        return current.value
    }
}
