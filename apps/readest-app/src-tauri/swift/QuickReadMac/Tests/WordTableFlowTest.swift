import ApplicationServices
import CoreGraphics
import Foundation

func assertEq<T: Equatable>(_ actual: T, _ expected: T, _ msg: String, line: UInt = #line) {
    if actual != expected {
        fputs("FAIL [\(line)] \(msg): expected \(expected), got \(actual)\n", stderr)
        exit(1)
    }
}

func assertTrue(_ cond: Bool, _ msg: String, line: UInt = #line) {
    if !cond {
        fputs("FAIL [\(line)] \(msg)\n", stderr)
        exit(1)
    }
}

private struct MockAXNode {
    let role: String
    let children: [AXUIElement]
    let value: String?
    let sharedLocation: Int
    let description: String
    let title: String

    init(
        role: String,
        children: [AXUIElement] = [],
        value: String? = nil,
        sharedLocation: Int = 0,
        description: String = "",
        title: String = ""
    ) {
        self.role = role
        self.children = children
        self.value = value
        self.sharedLocation = sharedLocation
        self.description = description
        self.title = title
    }
}

private func axKey(_ element: AXUIElement) -> pid_t {
    var pid: pid_t = 0
    AXUIElementGetPid(element, &pid)
    return pid
}

@main
struct WordTableFlowTest {
    static func main() {
        testSlice1HeaderFooterAndRowOnlyMergedCellDedup()
        testSlice2MonotonicBodySplitAndOffsetInvariants()
        testSlice3T11InterleavedOrderSinglePageAndFallback()
        testSlice4T12OffsetsAnd24kBudget()
        testSlice5AnchorPriorityAndPlaceholderRetry()
        print("WordTableFlowTest passed")
    }

    // Slice 1: Header/footer exclusion + AXRow-only traversal + CFEqual merged-cell dedup + identical-text preservation
    private static func testSlice1HeaderFooterAndRowOnlyMergedCellDedup() {
        assertTrue(AXExtractionRules.isWordHeaderOrFooterDescription("页眉"), "Chinese header excluded")
        assertTrue(AXExtractionRules.isWordHeaderOrFooterDescription("第一页页脚"), "Chinese footer excluded")
        assertTrue(AXExtractionRules.isWordHeaderOrFooterDescription("Header"), "English Header excluded")
        assertTrue(AXExtractionRules.isWordHeaderOrFooterDescription("Odd Page FOOTER"), "Case-insensitive FOOTER excluded")
        assertTrue(AXExtractionRules.isWordHeaderOrFooterDescription("", title: "Page Header"), "Title Header excluded")
        assertTrue(!AXExtractionRules.isWordHeaderOrFooterDescription("正文"), "Main body allowed")

        let table = AXUIElementCreateApplication(3000)
        let row0 = AXUIElementCreateApplication(3001)
        let row1 = AXUIElementCreateApplication(3002)
        let col0 = AXUIElementCreateApplication(3003)
        let col1 = AXUIElementCreateApplication(3004)

        let cellMerged = AXUIElementCreateApplication(3010)
        let cellMergedAlias = AXUIElementCreateApplication(3010) // CFEqual to cellMerged
        let taMerged = AXUIElementCreateApplication(3020)

        let cell01 = AXUIElementCreateApplication(3011)
        let ta01 = AXUIElementCreateApplication(3021)

        let cell11 = AXUIElementCreateApplication(3012) // Distinct element from cell01
        let ta11 = AXUIElementCreateApplication(3022)   // Distinct element from ta01, identical text!

        let nodes: [pid_t: MockAXNode] = [
            3000: MockAXNode(role: "AXTable", children: [row0, row1, col0, col1]),
            3001: MockAXNode(role: "AXRow", children: [cellMerged, cell01]),
            3002: MockAXNode(role: "AXRow", children: [cellMergedAlias, cell11]),
            3003: MockAXNode(role: "AXColumn", children: [cellMerged, cellMergedAlias]),
            3004: MockAXNode(role: "AXColumn", children: [cell01, cell11]),
            3010: MockAXNode(role: "AXCell", children: [taMerged]),
            3011: MockAXNode(role: "AXCell", children: [ta01]),
            3012: MockAXNode(role: "AXCell", children: [ta11]),
            3020: MockAXNode(role: "AXTextArea", value: "合并首列", sharedLocation: 0),
            3021: MockAXNode(role: "AXTextArea", value: "同文", sharedLocation: 0),
            3022: MockAXNode(role: "AXTextArea", value: "同文", sharedLocation: 0),
        ]

        var columnChildrenQueried = false
        let cells = AXExtractionRules.collectWordTableCells(
            fromTable: table,
            tableId: "t0",
            roleOf: { nodes[axKey($0)]?.role ?? "" },
            childrenOf: { el in
                let node = nodes[axKey(el)]
                if node?.role == "AXColumn" {
                    columnChildrenQueried = true
                }
                return node?.children ?? []
            },
            textAreaInfoOf: { el in
                guard let node = nodes[axKey(el)], node.role == "AXTextArea", let val = node.value else { return nil }
                return (val, node.sharedLocation, node.description, node.title)
            }
        )

        assertTrue(!columnChildrenQueried, "Must NEVER traverse AXColumn children")
        assertEq(cells.map(\.value), ["合并首列", "同文", "同文"],
                 "Merged cell must be deduplicated via CFEqual while separate cells with identical text stay")
        assertEq(cells.map(\.rowIndex), [0, 0, 1], "Row indices preserved")
        assertEq(cells.map(\.columnIndex), [0, 1, 1], "Column indices preserved")
        assertTrue(cells[1].element != nil && cells[2].element != nil && !CFEqual(cells[1].element!, cells[2].element!),
                   "Distinct cell elements preserved")
    }

    // Slice 2: verifyMonotonicBodySplit / findPostTableBodyOffset with sharedLocation, emoji, whitespace/control skip, 1x1 & column fallback
    private static func testSlice2MonotonicBodySplitAndOffsetInvariants() {
        let sharedLoc = 46_653
        let above = "表前😀正文"            // 6 UTF-16 units: 表(1)前(1)😀(2)正(1)文(1)
        let gap = "\n\t\u{0007} "             // 4 UTF-16 whitespace/control units
        let after = "e\u{0301}表后第二段。"    // starts at UTF-16 offset 10 with combining char e+acute (2 UTF-16 units)
        let body = above + gap + after
        let nsBody = body as NSString
        let tableFrame = CGRect(x: 40, y: 120, width: 420, height: 80) // maxY = 200 -> threshold = 198
        let expectedSplit = (above + gap).utf16.count // 10

        let skipSet = CharacterSet.whitespacesAndNewlines.union(.controlCharacters)
        let splitStatus = AXExtractionRules.verifyMonotonicBodySplit(
            in: body,
            sharedLocation: sharedLoc,
            tableFrame: tableFrame
        ) { cfRange in
            assertTrue(cfRange.location >= sharedLoc, "Must add sharedLocation to queried CFRange")
            let localLoc = cfRange.location - sharedLoc
            assertTrue(localLoc >= 0 && localLoc + cfRange.length <= nsBody.length, "Local range in bounds")
            let seq = nsBody.rangeOfComposedCharacterSequence(at: localLoc)
            assertEq(NSRange(location: localLoc, length: cfRange.length), seq,
                     "Must query whole composed character sequences, never split emoji/combining marks")
            let ch = nsBody.substring(with: seq)
            assertTrue(!ch.trimmingCharacters(in: skipSet).isEmpty,
                       "Must skip whitespace and control chars when querying bounds")
            if localLoc < expectedSplit {
                return CGRect(x: 40 + localLoc * 10, y: 80, width: 10, height: 16)
            } else {
                // First char right at tableFrame.maxY - 2 (198)
                return CGRect(x: 40 + (localLoc - expectedSplit) * 10, y: 198, width: 10, height: 16)
            }
        }
        assertEq(splitStatus, .split(offsetUtf16: expectedSplit), "Must find exact composed-char post-table offset")
        assertEq(AXExtractionRules.findPostTableBodyOffset(in: body, sharedLocation: sharedLoc, tableFrame: tableFrame) { cfRange in
            let localLoc = cfRange.location - sharedLoc
            return localLoc < expectedSplit
                ? CGRect(x: 40, y: 80, width: 10, height: 16)
                : CGRect(x: 40, y: 205, width: 10, height: 16)
        }, expectedSplit, "findPostTableBodyOffset convenience returns offset")

        // Table at very top of page (all measurable chars >= maxY - 2)
        let topTableBody = "\n  全在表后。"
        let topOffset = AXExtractionRules.findPostTableBodyOffset(
            in: topTableBody,
            sharedLocation: 100,
            tableFrame: CGRect(x: 40, y: 40, width: 400, height: 60)
        ) { _ in CGRect(x: 40, y: 120, width: 10, height: 16) }
        assertEq(topOffset, 0, "Table at top returns 0 so leading whitespace does not precede table")

        // Table at very bottom of page (all measurable chars < maxY - 2)
        let bottomOffset = AXExtractionRules.findPostTableBodyOffset(
            in: body,
            sharedLocation: 0,
            tableFrame: CGRect(x: 40, y: 400, width: 400, height: 60)
        ) { _ in CGRect(x: 40, y: 120, width: 10, height: 16) }
        assertEq(bottomOffset, nsBody.length, "Table at bottom returns end of body")

        // 1x1 placeholder on table frame -> .nonMonotonic
        assertEq(AXExtractionRules.verifyMonotonicBodySplit(
            in: body,
            sharedLocation: 0,
            tableFrame: CGRect(x: 0, y: 0, width: 1, height: 1)
        ) { _ in CGRect(x: 40, y: 220, width: 10, height: 16) }, .nonMonotonic, "1x1 table must fail verification")

        // 1x1 placeholder on char bounds -> .nonMonotonic
        assertEq(AXExtractionRules.verifyMonotonicBodySplit(
            in: body,
            sharedLocation: 0,
            tableFrame: tableFrame
        ) { _ in CGRect(x: 0, y: 0, width: 1, height: 1) }, .nonMonotonic, "1x1 char bounds must fail verification")

        // Non-monotonic 2-column layout -> .nonMonotonic
        let colText = "第一栏顶部文字慢慢往下排直到第一栏底部，接着第二栏又回到页面顶部继续往下排。"
        let nsCol = colText as NSString
        assertEq(AXExtractionRules.verifyMonotonicBodySplit(
            in: colText,
            sharedLocation: 0,
            tableFrame: CGRect(x: 40, y: 150, width: 400, height: 50)
        ) { cfRange in
            let i = cfRange.location
            let half = nsCol.length / 2
            let y: CGFloat = i < half ? CGFloat(100 + i * 20) : CGFloat(100 + (i - half) * 20)
            return CGRect(x: i < half ? 40 : 300, y: y, width: 10, height: 16)
        }, .nonMonotonic, "2-column Y jump back upward must be rejected as nonMonotonic")

        // Same-line horizontal straddle across threshold -> .nonMonotonic
        let sameLineText = "AB"
        assertEq(AXExtractionRules.verifyMonotonicBodySplit(
            in: sameLineText,
            sharedLocation: 0,
            tableFrame: CGRect(x: 40, y: 120, width: 400, height: 80) // threshold 198
        ) { cfRange in
            // Same horizontal midY (~205), slight baseline jitter 197 vs 198.5
            cfRange.location == 0
                ? CGRect(x: 40, y: 197, width: 10, height: 16)
                : CGRect(x: 52, y: 198.5, width: 10, height: 16)
        }, .nonMonotonic, "Same-line jitter straddling maxY - 2 must not falsely split mid-line")
    }

    // Slice 3 (T11): Interleaved Table A -> Body B -> Table C -> Body D reading order, single-page body, and 1x1/column degradation
    private static func testSlice3T11InterleavedOrderSinglePageAndFallback() {
        let p0Above = "顶部前文不应重读。\n"
        let p0BodyB = "正文B第一段。\n"
        let p0BodyD = "正文D末尾。"
        let p0BodyText = p0Above + p0BodyB + p0BodyD
        let p0SharedLoc = 1200
        let splitAfterBStart = p0Above.utf16.count
        let splitAfterDStart = (p0Above + p0BodyB).utf16.count

        let tableX = AXExtractionRules.WordTableEntry(
            id: "tableX",
            frame: CGRect(x: 40, y: 40, width: 400, height: 40),
            cells: [AXExtractionRules.WordTableCellEntry(id: "tx-0", value: "表X前表不应读", rowIndex: 0, columnIndex: 0)]
        )
        let tableA = AXExtractionRules.WordTableEntry(
            id: "tableA",
            frame: CGRect(x: 40, y: 120, width: 400, height: 80), // maxY = 200 -> threshold 198
            cells: [
                AXExtractionRules.WordTableCellEntry(id: "ta-0", value: "表A首格", rowIndex: 0, columnIndex: 0),
                AXExtractionRules.WordTableCellEntry(id: "ta-1", value: "表A起读格", rowIndex: 0, columnIndex: 1),
                AXExtractionRules.WordTableCellEntry(id: "ta-2", value: "表A第三格", rowIndex: 1, columnIndex: 1),
            ]
        )
        let tableC = AXExtractionRules.WordTableEntry(
            id: "tableC",
            frame: CGRect(x: 40, y: 300, width: 400, height: 80), // maxY = 380 -> threshold 378
            cells: [
                AXExtractionRules.WordTableCellEntry(id: "tc-0", value: "表C第一格", rowIndex: 0, columnIndex: 0),
                AXExtractionRules.WordTableCellEntry(id: "tc-1", value: "表C第二格", rowIndex: 0, columnIndex: 1),
            ]
        )

        let p0Bounds: (CFRange) -> CGRect? = { cfRange in
            let loc = cfRange.location - p0SharedLoc
            if loc < splitAfterBStart {
                return CGRect(x: 40 + loc * 10, y: 90, width: 10, height: 16)
            } else if loc < splitAfterDStart {
                return CGRect(x: 40 + (loc - splitAfterBStart) * 10, y: 230, width: 10, height: 16)
            } else {
                return CGRect(x: 40 + (loc - splitAfterDStart) * 10, y: 410, width: 10, height: 16)
            }
        }

        let singlePage = AXExtractionRules.WordPageLayout(
            pageId: "p0",
            tables: [tableX, tableA, tableC],
            body: AXExtractionRules.WordSharedBodySegment(
                id: "body0",
                value: p0BodyText,
                sharedLocation: p0SharedLoc,
                frame: CGRect(x: 40, y: 40, width: 450, height: 420),
                boundsForGlobalRange: p0Bounds
            )
        )

        // Single-page document (pages.count == 1) starting inside Table A cell 1 ("表A起读格")
        let singleRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [singlePage],
            anchor: .tableCell(pageIndex: 0, tableIndex: 1, cellIndex: 1, selectedRange: CFRange(location: 0, length: 0), selectedText: "")
        )
        assertTrue(singleRes.matchedAnchor, "T11 single-page anchor must match")
        assertTrue(!singleRes.partialWarning && !singleRes.truncated, "T11 clean visible geometry has no warning")
        assertEq(singleRes.blocks.map(\.text), [
            "表A起读格",
            "表A第三格",
            "正文B第一段。",
            "表C第一格",
            "表C第二格",
            "正文D末尾。",
        ], "T11 must follow Table A remaining -> Body B -> Table C -> Body D and skip Table X & above-table prose")

        assertEq(singleRes.components, [
            .tableCells(tableId: "tableA", cells: tableA.cells, startCellIndex: 1, startCellOffsetUtf16: 0),
            .bodySlice(segmentId: "body0", value: p0BodyText, sharedLocation: p0SharedLoc,
                       localRange: NSRange(location: splitAfterBStart, length: splitAfterDStart - splitAfterBStart)),
            .tableCells(tableId: "tableC", cells: tableC.cells, startCellIndex: 0, startCellOffsetUtf16: 0),
            .bodySlice(segmentId: "body0", value: p0BodyText, sharedLocation: p0SharedLoc,
                       localRange: NSRange(location: splitAfterDStart, length: (p0BodyText as NSString).length - splitAfterDStart)),
        ], "Interleaved component list must match reading order")

        // Multi-page continuation (skipping blank page 1, continuing to page 2)
        let blankPage = AXExtractionRules.WordPageLayout(
            pageId: "p1",
            tables: [],
            body: AXExtractionRules.WordSharedBodySegment(id: "body1", value: "  \n ", sharedLocation: 1500)
        )
        let nextPage = AXExtractionRules.WordPageLayout(
            pageId: "p2",
            tables: [],
            body: AXExtractionRules.WordSharedBodySegment(id: "body2", value: "第3页续读正文。", sharedLocation: 1505)
        )
        let multiRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [singlePage, blankPage, nextPage],
            anchor: .tableCell(pageIndex: 0, tableIndex: 1, cellIndex: 1, selectedRange: CFRange(location: 0, length: 0), selectedText: "")
        )
        assertEq(multiRes.blocks.map(\.text).last, "第3页续读正文。", "Multi-page flow chains to subsequent shared pages")
        assertEq(multiRes.blocks.count, 7, "Blank page skipped cleanly")

        // 1x1 / non-monotonic fallback on starting page: must emit Table A remaining + subsequent shared pages ONLY, with partialWarning=true, never re-reading above-table prose!
        let brokenPage0 = AXExtractionRules.WordPageLayout(
            pageId: "p0-broken",
            tables: [tableX, AXExtractionRules.WordTableEntry(id: "tableA", frame: CGRect(x: 0, y: 0, width: 1, height: 1), cells: tableA.cells), tableC],
            body: AXExtractionRules.WordSharedBodySegment(
                id: "body0-broken",
                value: p0BodyText,
                sharedLocation: p0SharedLoc,
                frame: CGRect(x: 0, y: 0, width: 1, height: 1),
                boundsForGlobalRange: { _ in CGRect(x: 0, y: 0, width: 1, height: 1) }
            )
        )
        let fallbackRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [brokenPage0, nextPage],
            anchor: .tableCell(pageIndex: 0, tableIndex: 1, cellIndex: 1, selectedRange: CFRange(location: 0, length: 0), selectedText: "")
        )
        assertTrue(fallbackRes.matchedAnchor && fallbackRes.partialWarning, "1x1 fallback must set partialWarning=true")
        assertEq(fallbackRes.blocks.map(\.text), ["表A起读格", "表A第三格", "第3页续读正文。"],
                 "1x1 fallback must safely emit ONLY Table A remaining cells + subsequent shared pages without above-table prose")

        // Single-page body anchor above Table A chains Body 0 -> Table A -> Body B -> Table C -> Body D
        let bodyAnchorRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [AXExtractionRules.WordPageLayout(pageId: "p0", tables: [tableA, tableC], body: singlePage.body)],
            anchor: .body(pageIndex: 0, selectedRange: CFRange(location: p0SharedLoc, length: 2), selectedText: "顶部")
        )
        assertEq(bodyAnchorRes.blocks.map(\.text), [
            "顶部前文不应重读。",
            "表A首格",
            "表A起读格",
            "表A第三格",
            "正文B第一段。",
            "表C第一格",
            "表C第二格",
            "正文D末尾。",
        ], "Single-page body anchor interleaves tables in reading order")

        // Body anchor at offset 0 in leading whitespace below a top-of-page Table A must NOT prepend Table A!
        let leadingWhitespacePage = AXExtractionRules.WordPageLayout(
            pageId: "p-top-table",
            tables: [tableX], // frame y: 40..80 (maxY = 80 -> threshold 78)
            body: AXExtractionRules.WordSharedBodySegment(
                id: "body-leading-ws",
                value: "\n正文第一句。",
                sharedLocation: 2000,
                frame: CGRect(x: 40, y: 100, width: 400, height: 100),
                boundsForGlobalRange: { _ in CGRect(x: 40, y: 110, width: 10, height: 16) } // all measurable chars >= 78
            )
        )
        let leadingWsRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [leadingWhitespacePage],
            anchor: .body(pageIndex: 0, selectedRange: CFRange(location: 2000, length: 0), selectedText: "")
        )
        assertTrue(leadingWsRes.matchedAnchor && !leadingWsRes.partialWarning, "Body anchor in leading whitespace succeeds")
        assertEq(leadingWsRes.blocks.map(\.text), ["正文第一句。"], "Body anchor at offset 0 in leading whitespace must NOT prepend above-body tableX")

        // Single-page body-only (0 tables, shared.count == 1) continuation
        let soloBodyVal = "前句跳过。这里是单页正文起点。"
        let soloBodyRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [AXExtractionRules.WordPageLayout(
                pageId: "solo",
                tables: [],
                body: AXExtractionRules.WordSharedBodySegment(id: "solo-body", value: soloBodyVal, sharedLocation: 0)
            )],
            anchor: .body(pageIndex: 0, selectedRange: CFRange(location: 5, length: 0), selectedText: "")
        )
        assertTrue(soloBodyRes.matchedAnchor && !soloBodyRes.partialWarning, "Single-page body-only continuation succeeds cleanly")
        assertEq(soloBodyRes.blocks.map(\.text), ["这里是单页正文起点。"], "Single-page body slices from caret cleanly")
        assertEq(soloBodyRes.targetSpecs[0].originalValue, soloBodyVal, "Single-page body target preserves full originalAXValue")

        // End-to-end non-monotonic 2-column page fallback: emits Table A remaining + nextPage with partialWarning=true, never leaks above-table prose
        let twoColBodyText = "第一栏顶部文字往下到第一栏底部然后第二栏回到页面顶部继续往下。"
        let nsTwoCol = twoColBodyText as NSString
        let twoColPage0 = AXExtractionRules.WordPageLayout(
            pageId: "p0-2col",
            tables: [tableA],
            body: AXExtractionRules.WordSharedBodySegment(
                id: "body0-2col",
                value: twoColBodyText,
                sharedLocation: 0,
                frame: CGRect(x: 40, y: 40, width: 500, height: 500),
                boundsForGlobalRange: { cfRange in
                    let i = cfRange.location
                    let half = nsTwoCol.length / 2
                    let y: CGFloat = i < half ? CGFloat(80 + i * 24) : CGFloat(80 + (i - half) * 24)
                    return CGRect(x: i < half ? 40 : 300, y: y, width: 10, height: 16)
                }
            )
        )
        let twoColRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [twoColPage0, nextPage],
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 1, selectedRange: CFRange(location: 0, length: 0), selectedText: "")
        )
        assertTrue(twoColRes.matchedAnchor && twoColRes.partialWarning, "2-column non-monotonic page must degrade with partialWarning=true")
        assertEq(twoColRes.blocks.map(\.text), ["表A起读格", "表A第三格", "第3页续读正文。"],
                 "2-column non-monotonic fallback must not mis-slice or leak column text")

        // P1-04: Preverified splits preserved even if body bounds callback expires during later page scanning
        var laterPageExpired = false
        let preverifiedBody = AXExtractionRules.WordSharedBodySegment(
            id: "pre-body",
            value: p0BodyText,
            sharedLocation: p0SharedLoc,
            frame: CGRect(x: 40, y: 40, width: 450, height: 420),
            boundsForGlobalRange: { cfRange in
                laterPageExpired ? nil : p0Bounds(cfRange)
            }
        )
        let preSplits = AXExtractionRules.preverifyWordPageSplits(tables: [tableA, tableC], body: preverifiedBody)
        laterPageExpired = true
        let preverifiedPage0 = AXExtractionRules.WordPageLayout(
            pageId: "pre-p0",
            tables: [tableA, tableC],
            body: preverifiedBody,
            preverifiedSplits: preSplits
        )
        let preRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [preverifiedPage0],
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 1, selectedRange: nil, selectedText: "")
        )
        assertTrue(!preRes.partialWarning, "P1-04: Preverified page 0 splits avoid degradation even if closure expires later")
        assertEq(preRes.blocks.map(\.text), ["表A起读格", "表A第三格", "正文B第一段。", "表C第一格", "表C第二格", "正文D末尾。"],
                 "P1-04: Preverified splits preserve full interleaved reading order")
    }

    // Slice 4 (T12): Mid-cell emoji anchor, non-zero sharedLocation, 3 UTF-16 invariants, and 24_000-char UTF-16 cap including \n
    private static func testSlice4T12OffsetsAnd24kBudget() {
        let cell0Value = "  前缀😀起点继续读。\n单元格尾行  " // "  前缀"(4) + "😀"(2) = 6 -> "起点" starts at UTF-16 6
        let cell1Value = "次格内容。"
        let bodyPage1Value = "前文忽略。"
        let bodyPage1SharedLoc = 46_000
        let bodyPage2Value = "  第2页😀正文。  "
        let bodyPage2SharedLoc = 46_653

        let cell0El = AXUIElementCreateApplication(4001)
        let cell1El = AXUIElementCreateApplication(4002)
        let body2El = AXUIElementCreateApplication(4003)

        let table = AXExtractionRules.WordTableEntry(
            id: "t-mid",
            frame: CGRect(x: 40, y: 120, width: 400, height: 80),
            cells: [
                AXExtractionRules.WordTableCellEntry(id: "c0", value: cell0Value, sharedLocation: 0, rowIndex: 0, columnIndex: 0, element: cell0El),
                AXExtractionRules.WordTableCellEntry(id: "c1", value: cell1Value, sharedLocation: 0, rowIndex: 0, columnIndex: 1, element: cell1El),
            ]
        )
        let page0 = AXExtractionRules.WordPageLayout(
            pageId: "p0",
            tables: [table],
            body: AXExtractionRules.WordSharedBodySegment(
                id: "b1",
                value: bodyPage1Value,
                sharedLocation: bodyPage1SharedLoc,
                frame: CGRect(x: 40, y: 40, width: 400, height: 60),
                boundsForGlobalRange: { _ in CGRect(x: 40, y: 60, width: 10, height: 16) } // all above table
            )
        )
        let page1 = AXExtractionRules.WordPageLayout(
            pageId: "p1",
            tables: [],
            body: AXExtractionRules.WordSharedBodySegment(
                id: "b2",
                value: bodyPage2Value,
                sharedLocation: bodyPage2SharedLoc,
                frame: CGRect(x: 40, y: 40, width: 400, height: 200),
                element: body2El
            )
        )

        // Start mid-cell at UTF-16 offset 6 (right after "  前缀😀")
        let res = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [page0, page1],
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 0, selectedRange: CFRange(location: 6, length: 2), selectedText: "起点")
        )
        assertTrue(res.matchedAnchor && !res.partialWarning && !res.truncated, "Mid-cell emoji anchor succeeds cleanly")
        assertEq(res.blocks.map(\.text), ["起点继续读。\n单元格尾行", "次格内容。", "第2页😀正文。"], "Expected mid-cell + next cell + shared page")

        // Verify ALL 3 UTF-16 offset invariants on every emitted block & targetSpec
        let expectedOriginals = [cell0Value, cell1Value, bodyPage2Value]
        let expectedOffsets = [0, 0, bodyPage2SharedLoc]
        assertEq(res.blocks.count, expectedOriginals.count, "Block count matches")
        assertEq(res.targetSpecs.count, expectedOriginals.count, "TargetSpec count matches")

        for i in 0..<res.blocks.count {
            let block = res.blocks[i]
            let spec = res.targetSpecs[i]
            let orig = expectedOriginals[i]
            let nsOrig = orig as NSString

            // Invariant 1: target.value == originalAXValue (untruncated, unsliced)
            assertEq(spec.originalValue, orig, "Invariant 1: originalValue must equal full originalAXValue")
            assertEq(spec.blockId, block.blockId, "TargetSpec maps to matching blockId")

            // Invariant 2: 0 <= span.startUtf16 < span.endUtf16 <= originalAXValue.utf16.count
            assertEq(block.sourceSpans.count, 1, "Single local span per block")
            let span = block.sourceSpans[0]
            let start = span.startUtf16!
            let end = span.endUtf16!
            assertTrue(0 <= start && start < end && end <= nsOrig.length, "Invariant 2: local UTF-16 bounds valid")
            assertEq(spec.localRange, NSRange(location: start, length: end - start), "TargetSpec localRange matches span")
            assertEq(nsOrig.substring(with: spec.localRange), block.text, "Local range slices exact emitted text")

            // Invariant 3: indexOffset == segment's sharedLocation only
            assertEq(spec.indexOffset, expectedOffsets[i], "Invariant 3: indexOffset equals segment sharedLocation")
        }

        // Exact separator budget check: "abcd" (4) + "\n" (1) + "efgh" (4) with cap=5 must drop second block and keep <= 5
        let sepPages = [
            AXExtractionRules.WordPageLayout(
                pageId: "sp0",
                tables: [AXExtractionRules.WordTableEntry(id: "st", frame: CGRect(x: 0, y: 0, width: 100, height: 100), cells: [
                    AXExtractionRules.WordTableCellEntry(id: "sc0", value: "abcd", rowIndex: 0, columnIndex: 0),
                    AXExtractionRules.WordTableCellEntry(id: "sc1", value: "efgh", rowIndex: 0, columnIndex: 1),
                ])],
                body: nil
            )
        ]
        let sepCapRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: sepPages,
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 0, selectedRange: nil, selectedText: ""),
            maxUtf16Chars: 5
        )
        assertTrue(sepCapRes.truncated && sepCapRes.partialWarning, "Must flag truncated & partialWarning when separator leaves 0 chars")
        assertEq(sepCapRes.slicedText, "abcd", "Must not emit empty trailing newline or exceed budget")
        assertTrue(sepCapRes.slicedText.utf16.count <= 5, "Must obey cap including separators")

        // Surrogate-pair emoji right at budget boundary (remaining == 1 before 2-unit emoji)
        let emojiCapPages = [
            AXExtractionRules.WordPageLayout(
                pageId: "ep0",
                tables: [AXExtractionRules.WordTableEntry(id: "et", frame: CGRect(x: 0, y: 0, width: 100, height: 100), cells: [
                    AXExtractionRules.WordTableCellEntry(id: "ec0", value: "abcd", rowIndex: 0, columnIndex: 0),
                    AXExtractionRules.WordTableCellEntry(id: "ec1", value: "😀xyz", rowIndex: 0, columnIndex: 1),
                ])],
                body: nil
            )
        ]
        let emojiCapRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: emojiCapPages,
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 0, selectedRange: nil, selectedText: ""),
            maxUtf16Chars: 6
        )
        assertTrue(emojiCapRes.truncated && emojiCapRes.partialWarning, "Emoji straddling budget boundary truncates cleanly")
        assertEq(emojiCapRes.slicedText, "abcd", "2-unit emoji must not be split when only 1 unit remains")

        // Default 24_000-char UTF-16 truncation across cells + body preserving full originalValue in TargetSpec
        let prefixCell = String(repeating: "字", count: 23_995)
        let tailBody = "123😀456"
        let fullCapPages = [
            AXExtractionRules.WordPageLayout(
                pageId: "fp0",
                tables: [AXExtractionRules.WordTableEntry(id: "ft", frame: CGRect(x: 0, y: 0, width: 100, height: 100), cells: [
                    AXExtractionRules.WordTableCellEntry(id: "fc0", value: prefixCell, rowIndex: 0, columnIndex: 0),
                ])],
                body: AXExtractionRules.WordSharedBodySegment(
                    id: "fb0",
                    value: tailBody,
                    sharedLocation: 77_000,
                    frame: CGRect(x: 0, y: 120, width: 100, height: 100),
                    boundsForGlobalRange: { _ in CGRect(x: 10, y: 130, width: 10, height: 16) }
                )
            )
        ]
        // Total if untruncated: 23995 + 1 (\n) + 8 = 24004 > 24000. Remaining for tailBody = 24000 - 23995 - 1 = 4.
        // At UTF-16 offset 4 inside "123😀456", offset 4 lands inside "😀" (indices 3..<5), so safe cut is 3 ("123")!
        let fullCapRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: fullCapPages,
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 0, selectedRange: nil, selectedText: "")
        )
        assertTrue(fullCapRes.truncated && fullCapRes.partialWarning, "24_000 cap must flag truncated & partialWarning")
        assertEq(fullCapRes.blocks.map(\.text), [prefixCell, "123"], "Must cut cleanly before surrogate-pair emoji")
        assertEq(fullCapRes.slicedText.utf16.count, 23_999, "Total UTF-16 including \\n separator <= 24_000")
        assertEq(fullCapRes.targetSpecs[1].originalValue, tailBody, "Invariant 1: truncated block TargetSpec keeps full originalAXValue")
        assertEq(fullCapRes.targetSpecs[1].localRange, NSRange(location: 0, length: 3), "Invariant 2: localRange matches truncated slice")
        assertEq(fullCapRes.targetSpecs[1].indexOffset, 77_000, "Invariant 3: body TargetSpec keeps sharedLocation 77_000")

        // P0-01: Binary search left boundary with multi-UTF-16 surrogate pair, combining mark, and ZWJ family emoji must terminate!
        for prefixGlyph in ["👍", "e\u{0301}", "👨‍👩‍👧‍👦"] {
            let p0Text = "\(prefixGlyph)甲乙"
            let p0Ns = p0Text as NSString
            let jiaLoc = p0Ns.range(of: "甲").location
            var queries = 0
            let status = AXExtractionRules.verifyMonotonicBodySplit(
                in: p0Text,
                sharedLocation: 500,
                tableFrame: CGRect(x: 40, y: 120, width: 400, height: 80) // threshold = 198
            ) { cfRange in
                queries += 1
                assertTrue(queries < 64, "P0-01: Binary search must never spin on \(prefixGlyph)")
                let local = cfRange.location - 500
                return local < jiaLoc
                    ? CGRect(x: 40, y: 90, width: 14, height: 16)
                    : CGRect(x: 40 + (local - jiaLoc) * 12, y: 210 + (local - jiaLoc) * 20, width: 12, height: 16)
            }
            assertEq(status, .split(offsetUtf16: jiaLoc), "P0-01: Split must land exactly on 甲 after \(prefixGlyph)")
        }

        // P1-02 + P1-03: Candidate priority rejects stale (0,0) table cell when non-empty selection matches body,
        // and duplicate text inside same cell picks nearest to selectedRange instead of first occurrence!
        assertEq(
            AXExtractionRules.wordPageCandidatePriority(
                querySelectionText: "目标正文",
                elementSelectedText: nil,
                hasValidSelectedRange: true,
                valueMatchesSelection: false,
                hasNonEmptyValue: true
            ),
            nil,
            "P1-02: Unrelated table cell with stale (0,0) caret must NOT match non-empty selection"
        )
        assertEq(
            AXExtractionRules.wordPageCandidatePriority(
                querySelectionText: "目标正文",
                elementSelectedText: nil,
                hasValidSelectedRange: false,
                valueMatchesSelection: true,
                hasNonEmptyValue: true
            ),
            1,
            "P1-02: Body containing selectionText wins over unrelated cell"
        )

        let dupRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [AXExtractionRules.WordPageLayout(
                pageId: "dup-p0",
                tables: [AXExtractionRules.WordTableEntry(id: "dt", frame: CGRect(x: 0, y: 0, width: 100, height: 80), cells: [
                    AXExtractionRules.WordTableCellEntry(id: "dc0", value: "确认确认完成", sharedLocation: 200, rowIndex: 0, columnIndex: 0),
                ])],
                body: nil
            )],
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 0, selectedRange: CFRange(location: 202, length: 2), selectedText: "确认")
        )
        assertEq(dupRes.blocks.map(\.text), ["确认完成"], "P1-03: Second 确认 at sharedLocation 200+2 must NOT fall back to index 0")

        // Unmatching selectionText must NOT silently fall back to caret position
        let mismatchRes = AXExtractionRules.extractWordTableAndSharedFlow(
            pages: [AXExtractionRules.WordPageLayout(
                pageId: "mis-p0",
                tables: [AXExtractionRules.WordTableEntry(id: "mt", frame: CGRect(x: 0, y: 0, width: 100, height: 80), cells: [
                    AXExtractionRules.WordTableCellEntry(id: "mc0", value: "表格无关文字", sharedLocation: 0, rowIndex: 0, columnIndex: 0),
                ])],
                body: nil
            )],
            anchor: .tableCell(pageIndex: 0, tableIndex: 0, cellIndex: 0, selectedRange: CFRange(location: 0, length: 0), selectedText: "正文目标")
        )
        assertTrue(!mismatchRes.matchedAnchor, "P1-02: Unmatching selectionText must never fall back to caret 0")

        // P1-07: validatedSharedCharacterRange rejects Int.max, Int.max-1, and negative length;
        // verifyMonotonicBodySplit rejects overflowing sharedLocation safely without crashing.
        assertTrue(AXExtractionRules.validatedSharedCharacterRange(CFRange(location: Int.max, length: 0)) == nil, "Int.max rejected")
        assertTrue(AXExtractionRules.validatedSharedCharacterRange(CFRange(location: Int.max - 1, length: 2)) == nil, "Int.max - 1 rejected")
        assertTrue(AXExtractionRules.validatedSharedCharacterRange(CFRange(location: 10, length: -1)) == nil, "Negative length rejected")
        assertTrue(AXExtractionRules.validatedSharedCharacterRange(CFRange(location: 46_653, length: 120)) != nil, "Valid shared range accepted")
        assertEq(
            AXExtractionRules.verifyMonotonicBodySplit(
                in: "甲乙",
                sharedLocation: Int.max - 1,
                tableFrame: CGRect(x: 40, y: 120, width: 400, height: 80)
            ) { _ in CGRect(x: 40, y: 210, width: 10, height: 16) },
            .nonMonotonic,
            "P1-07: Overflowing sharedLocation safely degrades to .nonMonotonic without crash"
        )
    }

    // Slice 5: Table-cell vs body anchor priority and bounded 40ms + 60ms 1x1 retry helper
    private static func testSlice5AnchorPriorityAndPlaceholderRetry() {
        assertTrue(
            AXExtractionRules.isPreferredWordAnchor(candidateKind: .tableCell, candidatePriority: 2, over: .body, currentPriority: 2),
            "Active table-cell caret must beat body caret"
        )
        assertTrue(
            !AXExtractionRules.isPreferredWordAnchor(candidateKind: .body, candidatePriority: 2, over: .tableCell, currentPriority: 2),
            "Body caret must not overwrite table-cell caret"
        )
        assertTrue(
            AXExtractionRules.isPreferredWordAnchor(candidateKind: .body, candidatePriority: 3, over: .tableCell, currentPriority: 2),
            "Active selection beats caret"
        )
        assertTrue(
            AXExtractionRules.isPreferredWordAnchor(candidateKind: .body, candidatePriority: 0, over: .tableCell, currentPriority: 0),
            "Empty fallback prefers body over table cell when no selection or caret exists"
        )

        var slept: [TimeInterval] = []
        var fakeNow = Date(timeIntervalSince1970: 1000)
        let deadline = fakeNow.addingTimeInterval(0.20)
        var calls = 0
        let recovered = AXExtractionRules.retryWordPlaceholderGeometry(
            deadline: deadline,
            now: { fakeNow },
            sleep: { dt in
                slept.append(dt)
                fakeNow = fakeNow.addingTimeInterval(dt)
            }
        ) {
            calls += 1
            return (calls, calls == 3)
        }
        assertEq(recovered, 3, "Recovers on 2nd retry after 40ms + 60ms")
        assertEq(slept.count, 2, "Sleeps at most twice")
        assertTrue(abs(slept[0] - 0.04) < 0.0001 && abs(slept[1] - 0.06) < 0.0001, "Uses 40ms then 60ms retry delays")

        // Deadline clips second retry
        var clippedSleeps: [TimeInterval] = []
        var clipNow = Date(timeIntervalSince1970: 2000)
        let tightDeadline = clipNow.addingTimeInterval(0.055)
        let unrecovered = AXExtractionRules.retryWordPlaceholderGeometry(
            deadline: tightDeadline,
            now: { clipNow },
            sleep: { dt in
                clippedSleeps.append(dt)
                clipNow = clipNow.addingTimeInterval(dt)
            }
        ) { ("still-1x1", false) }
        assertEq(unrecovered, "still-1x1", "Returns last attempt on timeout")
        assertEq(clippedSleeps.count, 2, "Second sleep clipped to remaining 15ms")
        assertTrue(abs(clippedSleeps[0] - 0.04) < 0.0001 && abs(clippedSleeps[1] - 0.015) < 0.0001, "Clips retry delay to remaining deadline")
    }
}
