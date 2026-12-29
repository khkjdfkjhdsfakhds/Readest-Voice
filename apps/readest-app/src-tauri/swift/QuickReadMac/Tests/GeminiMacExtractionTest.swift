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

@main
struct GeminiMacExtractionTest {
    static func main() {
        testNonEditableTextAreaWithDecorativeUnknownVsProseChild()
        testNestedNonEditableTextAreaInListHeadingAndCodeBlock()
        testT08AssistantMarkdownHeadingAndStandaloneToolbar()
        testT09MainAndMiniChatContainersDisclaimersAndButtons()
        testT10CaretAnchorPriorityAndNextReply()
        testDeepParentWalkViewportWhenWindowAttrNil()
        print("GeminiMacExtractionTest passed")
    }

    private static func testNonEditableTextAreaWithDecorativeUnknownVsProseChild() {
        // Decorative AXUnknown child (valLen == 0) must NOT prevent non-editable AXTextArea collection,
        // and must preserve exact trimmed UTF-16 offsets when element is attached.
        var geminiTextArea = AXNodeSnapshot(
            role: "AXTextArea",
            value: "  😀这是正文内容。\n",
            isEditable: false,
            children: [
                AXNodeSnapshot(role: "AXUnknown", subrole: "AXTextAttachment"),
            ],
            identifier: "gemini-prose",
            rawChildCount: 1
        )
        geminiTextArea.element = AXUIElementCreateApplication(1001)
        assertEq(geminiTextArea.identifier, "gemini-prose", "AXNodeSnapshot must store identifier")
        assertEq(geminiTextArea.rawChildCount, 1, "AXNodeSnapshot must store rawChildCount")
        assertTrue(
            !AXExtractionRules.hasAnyCollectableProseChild(geminiTextArea),
            "Decorative AXUnknown child must not count as collectable prose child"
        )

        var blocks: [ExtractedBlock] = []
        var cursor = 0
        AXExtractionRules.collectBlocks(from: geminiTextArea, into: &blocks, utf16Cursor: &cursor)
        assertEq(blocks.count, 1, "Non-editable AXTextArea with decorative AXUnknown must be collected")
        assertEq(blocks[0].text, "😀这是正文内容。", "Trimmed text must match")
        assertEq(blocks[0].startUtf16, 2, "Start UTF-16 offset must reflect trimmed leading spaces")
        assertEq(blocks[0].endUtf16, 11, "End UTF-16 offset must account for surrogate-pair emoji")

        // Parent non-editable AXTextArea with real AXStaticText children must keep child granularity.
        let parentTextArea = AXNodeSnapshot(
            role: "AXTextArea",
            value: "第一段\n第二段",
            isEditable: false,
            children: [
                AXNodeSnapshot(role: "AXStaticText", value: "第一段"),
                AXNodeSnapshot(role: "AXStaticText", value: "第二段"),
            ]
        )
        assertTrue(
            AXExtractionRules.hasAnyCollectableProseChild(parentTextArea),
            "Real AXStaticText children must count as collectable prose"
        )
        var childBlocks: [ExtractedBlock] = []
        var childCursor = 0
        AXExtractionRules.collectBlocks(from: parentTextArea, into: &childBlocks, utf16Cursor: &childCursor)
        assertEq(childBlocks.count, 2, "Parent AXTextArea with AXStaticText children must preserve child granularity")
        assertEq(childBlocks.map(\.text), ["第一段", "第二段"], "Child paragraphs must remain separate blocks")
    }

    private static func testNestedNonEditableTextAreaInListHeadingAndCodeBlock() {
        var hTextArea = AXNodeSnapshot(
            id: "ta-head",
            role: "AXTextArea",
            value: "标题文本",
            isEditable: false,
            children: [AXNodeSnapshot(role: "AXUnknown", subrole: "AXTextAttachment")]
        )
        hTextArea.element = AXUIElementCreateApplication(1101)

        var listPrefix = AXNodeSnapshot(id: "st-prefix", role: "AXStaticText", value: "前导 ")
        listPrefix.element = AXUIElementCreateApplication(1102)
        var listTextArea = AXNodeSnapshot(
            id: "ta-list",
            role: "AXTextArea",
            value: "列表核心句",
            isEditable: false,
            children: [AXNodeSnapshot(role: "AXUnknown", subrole: "AXTextAttachment")]
        )
        listTextArea.element = AXUIElementCreateApplication(1103)

        var directListTextArea = AXNodeSnapshot(
            id: "ta-direct-list",
            role: "AXTextArea",
            value: "直接列表项",
            isEditable: false,
            children: [AXNodeSnapshot(role: "AXUnknown", subrole: "AXTextAttachment")]
        )
        directListTextArea.element = AXUIElementCreateApplication(1104)

        var codeTextArea = AXNodeSnapshot(
            id: "ta-code",
            role: "AXTextArea",
            value: "let a = 1;\nlet b = 2;\nreturn a + b;",
            isEditable: false,
            children: [AXNodeSnapshot(role: "AXUnknown", subrole: "AXTextAttachment")]
        )
        codeTextArea.element = AXUIElementCreateApplication(1105)

        let rows: [AXNodeSnapshot] = [
            makeRow([
                AXNodeSnapshot(role: "AXHeading", children: [hTextArea]),
                AXNodeSnapshot(role: "AXList", children: [
                    AXNodeSnapshot(role: "AXGroup", children: [listPrefix, listTextArea]),
                    directListTextArea,
                ]),
                AXNodeSnapshot(role: "AXGroup", subrole: "AXCodeBlock", children: [codeTextArea]),
                makeToolbarGroup(),
            ]),
        ]

        let turns = AXExtractionRules.partitionGeminiMacRows(rows)
        assertEq(turns.count, 1, "Nested AXTextArea(AXUnknown) row produces 1 assistant turn")
        assertEq(turns[0].role, "assistant", "Turn role is assistant")
        assertEq(
            turns[0].blocks.map(\.text),
            ["标题文本", "前导 列表核心句", "直接列表项", "let a = 1;\nlet b = 2;\nreturn a + b;"],
            "Heading, multi-node list item, direct list item, and code block extract nested non-editable AXTextArea(AXUnknown)"
        )
        assertEq(turns[0].blocks[0].sourceSpans.map(\.blockId), ["ta-head"], "Heading AXTextArea emits sourceSpan")
        assertEq(turns[0].blocks[1].sourceSpans.map(\.blockId), ["st-prefix", "ta-list"], "Multi-node list item preserves both static and AXTextArea sourceSpans")
        assertEq(turns[0].blocks[1].sourceSpans[1].startUtf16, 0, "Nested AXTextArea span start is 0")
        assertEq(turns[0].blocks[1].sourceSpans[1].endUtf16, 5, "Nested AXTextArea span end matches UTF-16 length")
        assertEq(turns[0].blocks[2].sourceSpans.map(\.blockId), ["ta-direct-list"], "Direct AXList AXTextArea emits sourceSpan")
        assertEq(turns[0].blocks[3].sourceSpans.map(\.blockId), ["ta-code"], "Code block AXTextArea emits sourceSpan")
    }

    private static func makeRow(_ children: [AXNodeSnapshot], frame: CGRect = CGRect(x: 0, y: 0, width: 970, height: 100)) -> AXNodeSnapshot {
        AXNodeSnapshot(
            role: "AXRow",
            subrole: "AXTableRow",
            frame: frame,
            children: [
                AXNodeSnapshot(role: "AXCell", frame: frame, children: [
                    AXNodeSnapshot(role: "AXGroup", subrole: "AXHostingView", frame: frame, children: children),
                ]),
            ]
        )
    }

    private static func makeToolbarGroup() -> AXNodeSnapshot {
        AXNodeSnapshot(role: "AXGroup", children: [
            AXNodeSnapshot(role: "AXButton", description: "Good response", identifier: "thumb-up-unselected"),
            AXNodeSnapshot(role: "AXButton", description: "Bad response", identifier: "thumb-down-unselected"),
            AXNodeSnapshot(role: "AXButton", description: "Copy response", identifier: "copy-button"),
            AXNodeSnapshot(role: "AXButton", description: "More actions"),
        ])
    }

    private static func testT08AssistantMarkdownHeadingAndStandaloneToolbar() {
        let rows: [AXNodeSnapshot] = [
            // User turn 0: AXHeading only (text in AXDescription as Gemini Mac emits)
            makeRow([
                AXNodeSnapshot(role: "AXHeading", description: "请总结这个方案"),
            ]),
            // Assistant turn 1 part 1: prose paragraph without toolbar yet
            makeRow([
                AXNodeSnapshot(
                    role: "AXTextArea",
                    value: "首先概述核心思路。",
                    isEditable: false,
                    children: [AXNodeSnapshot(role: "AXUnknown", subrole: "AXTextAttachment")]
                ),
            ]),
            // Assistant turn 1 part 2: contains Markdown AXHeading + static text body (must stay in same assistant turn!)
            makeRow([
                AXNodeSnapshot(role: "AXGroup", children: [
                    AXNodeSnapshot(role: "AXHeading", description: "关键细节"),
                    AXNodeSnapshot(role: "AXStaticText", value: "细节一：保留原有结构。"),
                ]),
            ]),
            // Standalone action toolbar row closes assistant turn 1
            makeRow([makeToolbarGroup()]),
            // User turn 2: AXHeading with title
            makeRow([
                AXNodeSnapshot(role: "AXHeading", title: "第二个问题"),
            ]),
            // Assistant turn 3: streaming reply without toolbar yet
            makeRow([
                AXNodeSnapshot(role: "AXStaticText", value: "第二轮回复正文。"),
            ]),
        ]

        let turns = AXExtractionRules.partitionGeminiMacRows(rows)
        assertEq(turns.count, 4, "T08 must partition into user1, assistant1, user2, assistant2")
        assertEq(turns[0].role, "user", "Turn 0 must be user")
        assertEq(turns[0].fullText, "请总结这个方案", "User heading description preserved")
        assertEq(turns[1].role, "assistant", "Turn 1 must be assistant")
        assertEq(
            turns[1].blocks.map(\.text),
            ["首先概述核心思路。", "关键细节", "细节一：保留原有结构。"],
            "T08 assistant reply with Markdown AXHeading and standalone toolbar must stay a single assistant turn"
        )
        assertTrue(!turns[1].fullText.contains("Good response"), "Toolbar buttons must be excluded")
        assertEq(turns[2].role, "user", "Turn 2 must be user")
        assertEq(turns[2].fullText, "第二个问题", "User turn 2 preserved")
        assertEq(turns[3].role, "assistant", "Turn 3 streaming tail must be assistant")
        assertEq(turns[3].fullText, "第二轮回复正文。", "Turn 3 isolated from Turn 1")

        // P1-06: Standalone Markdown AXHeading row inside open assistant reply (before toolbar) must NOT split reply!
        let splitHeadingRows: [AXNodeSnapshot] = [
            makeRow([AXNodeSnapshot(role: "AXHeading", description: "用户问题")]),
            makeRow([AXNodeSnapshot(role: "AXTextArea", value: "助手正文第一段。", isEditable: false)]),
            makeRow([AXNodeSnapshot(role: "AXHeading", description: "Markdown 小节标题")]),
            makeRow([AXNodeSnapshot(role: "AXTextArea", value: "助手正文第二段。", isEditable: false)]),
            makeRow([makeToolbarGroup()]),
            makeRow([AXNodeSnapshot(role: "AXHeading", description: "第二个用户问题")]),
            makeRow([AXNodeSnapshot(role: "AXTextArea", value: "第二轮尚未结束的回复。", isEditable: false)]),
            makeRow([AXNodeSnapshot(role: "AXHeading", description: "尾部新增用户追问")]),
        ]
        let splitTurns = AXExtractionRules.partitionGeminiMacRows(splitHeadingRows)
        assertEq(splitTurns.count, 5, "Standalone Markdown AXHeading inside open assistant reply keeps 5 turns instead of false user turn")
        assertEq(splitTurns[0].role, "user", "Turn 0 must be user")
        assertEq(splitTurns[1].role, "assistant", "Turn 1 must be assistant")
        assertEq(
            splitTurns[1].blocks.map(\.text),
            ["助手正文第一段。", "Markdown 小节标题", "助手正文第二段。"],
            "P1-06: Standalone Markdown AXHeading row sandwiched in unclosed assistant reply stays in same assistant turn"
        )
        assertEq(splitTurns[2].role, "user", "Turn 2 must be user")
        assertEq(splitTurns[2].fullText, "第二个用户问题", "Turn 2 fullText matches")
        assertEq(splitTurns[3].role, "assistant", "Turn 3 must be assistant")
        assertEq(splitTurns[4].role, "user", "Turn 4 must be user")
        assertEq(splitTurns[4].fullText, "尾部新增用户追问", "Trailing standalone heading with no subsequent prose starts user turn")
    }

    private static func testT09MainAndMiniChatContainersDisclaimersAndButtons() {
        // 1. Main Window with sidebar AXOutline, composer AXScrollArea, attachment AXScrollArea,
        //    empty/UI-control/canvas-card buttons, text-bearing AXButton(AXValue), disclaimers, and 1px spacer.
        let sidebarScroll = AXNodeSnapshot(
            id: "sidebar-scroll",
            role: "AXScrollArea",
            frame: CGRect(x: 353, y: 280, width: 230, height: 483),
            children: [
                AXNodeSnapshot(role: "AXOutline", rawChildCount: 85),
            ]
        )
        let attachmentScroll = AXNodeSnapshot(
            id: "attachment-scroll",
            role: "AXScrollArea",
            frame: CGRect(x: 696, y: 638, width: 744, height: 80),
            children: [
                AXNodeSnapshot(role: "AXButton", description: "Attachment preview"),
            ]
        )
        let composerScroll = AXNodeSnapshot(
            id: "composer-scroll",
            role: "AXScrollArea",
            frame: CGRect(x: 708, y: 730, width: 720, height: 31),
            children: [
                AXNodeSnapshot(role: "AXTextArea", value: "草稿内容不要读", isEditable: true),
            ]
        )
        let mainChatRows: [AXNodeSnapshot] = [
            makeRow([AXNodeSnapshot(role: "AXHeading", description: "帮我生成文档")]),
            makeRow([
                AXNodeSnapshot(role: "AXGroup", children: [
                    AXNodeSnapshot(
                        role: "AXTextArea",
                        value: "已为你起草方案。",
                        isEditable: false,
                        children: [AXNodeSnapshot(role: "AXUnknown", subrole: "AXTextAttachment")]
                    ),
                    // Card button with children & empty value -> must be skipped (never title/description)
                    AXNodeSnapshot(
                        role: "AXButton",
                        title: "Open Canvas Card",
                        description: "打开画布卡片",
                        value: "",
                        identifier: "canvas-entry-chip",
                        rawChildCount: 3
                    ),
                    // UI control button with tab_stop_ prefix even if value non-empty -> must be skipped
                    AXNodeSnapshot(
                        role: "AXButton",
                        description: "修改方案",
                        value: "修改方案",
                        identifier: "tab_stop_修改方案"
                    ),
                    // Action button with empty value and description -> must be skipped
                    AXNodeSnapshot(
                        role: "AXButton",
                        title: "Retry",
                        description: "Regenerate"
                    ),
                    // P2-03: Description-only action button WITHOUT identifier that happens to carry AXValue -> must be skipped
                    AXNodeSnapshot(
                        role: "AXButton",
                        description: "Copy response",
                        value: "复制按钮误带正文",
                        identifier: "",
                        rawChildCount: 0
                    ),
                    // Text-bearing Canvas leaf AXButton -> MUST read strictly from value (NEVER description!)
                    AXNodeSnapshot(
                        role: "AXButton",
                        description: "Canvas 长文档正文内容。（额外 UI 描述不要读）",
                        value: "Canvas 长文档正文内容。",
                        identifier: "canvas-entry-chip",
                        rawChildCount: 0
                    ),
                ]),
                makeToolbarGroup(),
            ]),
            // English disclaimer row (no toolbar) -> must be skipped
            makeRow([
                AXNodeSnapshot(role: "AXGroup", description: "Gemini is AI and can make mistakes.", value: "Gemini is AI and can make mistakes."),
            ]),
            // Chinese disclaimer row (AXStaticText, no toolbar) -> must be skipped
            makeRow([
                AXNodeSnapshot(role: "AXStaticText", value: "Gemini 可能会犯错，因此请仔细核查相关回答。"),
            ]),
            // 1px spacer row -> must be skipped
            AXNodeSnapshot(
                role: "AXRow",
                subrole: "AXTableRow",
                frame: CGRect(x: 583, y: 1329, width: 970, height: 1),
                children: [AXNodeSnapshot(role: "AXCell", frame: CGRect(x: 583, y: 1329, width: 970, height: 1))]
            ),
            AXNodeSnapshot(role: "AXColumn", identifier: "content"),
        ]
        let mainTranscriptScroll = AXNodeSnapshot(
            id: "main-chat-scroll",
            role: "AXScrollArea",
            frame: CGRect(x: 583, y: 180, width: 970, height: 450),
            children: [
                AXNodeSnapshot(id: "main-chat-list", role: "AXGroup", children: mainChatRows),
            ]
        )
        let mainRoot = AXNodeSnapshot(
            role: "AXWindow",
            children: [
                AXNodeSnapshot(role: "AXSplitGroup", children: [
                    AXNodeSnapshot(role: "AXGroup", children: [sidebarScroll]),
                    AXNodeSnapshot(role: "AXGroup", children: [
                        attachmentScroll,
                        composerScroll,
                        AXNodeSnapshot(role: "AXButton", value: "mic", identifier: "mic_button"),
                        AXNodeSnapshot(role: "AXButton", value: "send", identifier: "send_button"),
                        mainTranscriptScroll,
                    ]),
                ]),
            ]
        )

        let pickedMain = AXExtractionRules.findGeminiChatContainer(in: mainRoot, selectionText: "")
        assertEq(pickedMain?.id, "main-chat-scroll", "T09a must pick Main Window transcript AXScrollArea")
        let pickedMainRows = AXExtractionRules.geminiChatRows(in: pickedMain!)
        let mainTurns = AXExtractionRules.partitionGeminiMacRows(pickedMainRows)
        assertEq(mainTurns.count, 2, "T09a disclaimers and spacer must not create extra turns")
        assertEq(
            mainTurns[1].blocks.map(\.text),
            ["已为你起草方案。", "Canvas 长文档正文内容。"],
            "T09a must keep AXTextArea(AXUnknown) + text-bearing AXButton(value) and skip empty/UI/card buttons"
        )
        assertTrue(!mainTurns[1].fullText.contains("额外 UI 描述不要读"), "AXButton must never read description")
        assertTrue(!mainTurns[1].fullText.contains("修改方案"), "tab_stop_ button must be excluded")
        assertTrue(!mainTurns[1].fullText.contains("Gemini is AI"), "English disclaimer must be skipped")
        assertTrue(!mainTurns[1].fullText.contains("Gemini 可能会犯错"), "Chinese disclaimer must be skipped")

        // 2. Mini Chat window (compact dimensions >= 260x160, no sidebar)
        let miniTranscriptScroll = AXNodeSnapshot(
            id: "mini-chat-scroll",
            role: "AXScrollArea",
            frame: CGRect(x: 100, y: 120, width: 420, height: 340),
            children: [
                AXNodeSnapshot(id: "mini-chat-list", role: "AXGroup", children: [
                    makeRow([AXNodeSnapshot(role: "AXHeading", description: "迷你窗口提问")], frame: CGRect(x: 100, y: 120, width: 420, height: 48)),
                    makeRow([
                        AXNodeSnapshot(
                            role: "AXTextArea",
                            value: "迷你窗口里的完整回复。",
                            isEditable: false,
                            children: [AXNodeSnapshot(role: "AXUnknown")]
                        ),
                        makeToolbarGroup(),
                    ], frame: CGRect(x: 100, y: 168, width: 420, height: 120)),
                ]),
            ]
        )
        let miniComposerScroll = AXNodeSnapshot(
            id: "mini-composer-scroll",
            role: "AXScrollArea",
            frame: CGRect(x: 100, y: 470, width: 420, height: 48),
            children: [
                AXNodeSnapshot(role: "AXTextArea", value: "Mini draft", isEditable: true),
            ]
        )
        let miniRoot = AXNodeSnapshot(
            role: "AXWindow",
            subrole: "AXSystemDialog",
            title: "Gemini Mini Chat",
            children: [miniTranscriptScroll, miniComposerScroll]
        )
        let pickedMini = AXExtractionRules.findGeminiChatContainer(in: miniRoot, selectionText: "")
        assertEq(pickedMini?.id, "mini-chat-scroll", "T09b must pick Mini Chat transcript AXScrollArea")
        let miniTurns = AXExtractionRules.partitionGeminiMacRows(AXExtractionRules.geminiChatRows(in: pickedMini!))
        assertEq(miniTurns.count, 2, "T09b Mini Chat must partition user + assistant")
        assertEq(miniTurns[1].fullText, "迷你窗口里的完整回复。", "T09b Mini Chat assistant text extracted")
    }

    private static func testT10CaretAnchorPriorityAndNextReply() {
        let ta1El = AXUIElementCreateApplication(2001)
        let ta2El = AXUIElementCreateApplication(2002)
        let ta3El = AXUIElementCreateApplication(2003)
        let ta4El = AXUIElementCreateApplication(2004)
        let unknownEl = AXUIElementCreateApplication(2005)
        let composerEl = AXUIElementCreateApplication(2006)

        var ta1 = AXNodeSnapshot(id: "ta1", role: "AXTextArea", value: "重复短语。前文第一段。", isEditable: false)
        ta1.element = ta1El

        var unknownChild = AXNodeSnapshot(id: "u2", role: "AXUnknown", subrole: "AXTextAttachment")
        unknownChild.element = unknownEl

        var ta2 = AXNodeSnapshot(
            id: "ta2",
            role: "AXTextArea",
            value: "  第二段前句。第二段起点继续。",
            isEditable: false,
            children: [unknownChild]
        )
        ta2.element = ta2El

        var ta3 = AXNodeSnapshot(id: "ta3", role: "AXTextArea", value: "第三段结尾。", isEditable: false)
        ta3.element = ta3El

        var ta4 = AXNodeSnapshot(id: "ta4", role: "AXTextArea", value: "  重复短语。最新回复内容。", isEditable: false)
        ta4.element = ta4El

        let container = AXNodeSnapshot(
            id: "chat-scroll",
            role: "AXScrollArea",
            frame: CGRect(x: 100, y: 100, width: 900, height: 600),
            children: [
                AXNodeSnapshot(id: "chat-list", role: "AXGroup", children: [
                    makeRow([AXNodeSnapshot(id: "uh1", role: "AXHeading", description: "问题一")]),
                    makeRow([
                        AXNodeSnapshot(role: "AXGroup", children: [ta1, ta2, ta3]),
                        makeToolbarGroup(),
                    ]),
                    makeRow([AXNodeSnapshot(id: "uh2", role: "AXHeading", description: "问题二")]),
                    makeRow([
                        AXNodeSnapshot(role: "AXGroup", children: [ta4]),
                        makeToolbarGroup(),
                    ]),
                ]),
            ]
        )

        // 1. Caret-only inside decorative AXUnknown child of earlier reply (Turn 1, Block 1):
        //    "  第二段前句。" is 8 UTF-16 units (2 spaces + 6 chars). Must NOT jump to Turn 3!
        let caretUnknown = AXExtractionRules.resolveGeminiMacExtraction(
            in: container,
            selectionText: "",
            anchorNodeId: "u2",
            anchorSelectedRange: CFRange(location: 8, length: 0)
        )
        assertTrue(caretUnknown.candidates == nil, "Caret inside earlier reply must not be ambiguous")
        assertEq(caretUnknown.targetTurnIndex, 1, "T10a must stay on earlier assistant turn 1")
        assertEq(caretUnknown.resolvedAnchorNodeId, "ta2", "T10a decorative AXUnknown must resolve up to owning AXTextArea")
        assertEq(
            caretUnknown.slicedBlocks.map(\.text),
            ["第二段起点继续。", "第三段结尾。"],
            "T10a must slice from caret offset through end of Turn 1"
        )
        assertEq(caretUnknown.slicedBlocks[0].startUtf16, 8, "T10a caret-sliced block must keep exact target UTF-16 start")
        assertEq(caretUnknown.slicedBlocks[0].endUtf16, 16, "T10a caret-sliced block must keep exact target UTF-16 end")

        // Verify Next Reply turn exists and retains valid highlight sourceSpans!
        let nextAssistantIdx = caretUnknown.turns[(caretUnknown.targetTurnIndex + 1)...].firstIndex(where: { $0.role == "assistant" })
        assertEq(nextAssistantIdx, 3, "T10a must have next assistant turn 3")
        let nextTurn = caretUnknown.turns[nextAssistantIdx!]
        assertEq(nextTurn.blocks.count, 1, "Next reply turn 3 has 1 block")
        assertEq(nextTurn.blocks[0].startUtf16, 2, "Next reply retains trimmed startUtf16 for follow-highlighting")
        assertEq(nextTurn.blocks[0].endUtf16, 14, "Next reply retains trimmed endUtf16 for follow-highlighting")

        // 2. Caret-only with nil selectedRange inside ta2 starts at beginning of ta2 through end of Turn 1.
        let caretNoRange = AXExtractionRules.resolveGeminiMacExtraction(
            in: container,
            selectionText: "",
            anchorNodeId: "ta2",
            anchorSelectedRange: nil
        )
        assertEq(caretNoRange.targetTurnIndex, 1, "T10b must stay on Turn 1 when range is nil")
        assertEq(
            caretNoRange.slicedBlocks.map(\.text),
            ["第二段前句。第二段起点继续。", "第三段结尾。"],
            "T10b without range starts from beginning of anchored block"
        )

        // 3. Caret outside assistant turns (composer / user row / nil) falls back to latest assistant turn.
        _ = composerEl
        let composerFallback = AXExtractionRules.resolveGeminiMacExtraction(
            in: container,
            selectionText: "",
            anchorNodeId: "uh1",
            anchorSelectedRange: nil
        )
        assertEq(composerFallback.targetTurnIndex, 3, "T10c non-assistant anchor falls back to latest assistant turn")
        assertEq(composerFallback.slicedBlocks.map(\.text), ["重复短语。最新回复内容。"], "Latest assistant turn returned")

        // 4. Selection matching duplicate phrase across turns uses anchorNodeId to disambiguate to Turn 1.
        let anchoredSelection = AXExtractionRules.resolveGeminiMacExtraction(
            in: container,
            selectionText: "重复短语",
            anchorNodeId: "ta1",
            anchorSelectedRange: nil
        )
        assertTrue(anchoredSelection.candidates == nil, "Element anchor must disambiguate duplicate phrase across turns")
        assertEq(anchoredSelection.targetTurnIndex, 1, "Anchored selection picks Turn 1 instead of Turn 3")
        assertEq(anchoredSelection.slicedBlocks.map(\.text), ["重复短语。前文第一段。", "第二段前句。第二段起点继续。", "第三段结尾。"], "Anchored selection reads Turn 1 forward")

        // 5. Duplicate selection WITHOUT anchorNodeId uses preceding/following context across turns when unique;
        //    only returns candidates with actual blockIndex/charOffsetUtf16 when still ambiguous.
        let ctxDisambiguated = AXExtractionRules.resolveGeminiMacExtraction(
            in: container,
            selectionText: "重复短语",
            anchorNodeId: nil,
            anchorSelectedRange: nil,
            precedingContext: nil,
            followingContext: "。最新回复内容。"
        )
        assertTrue(ctxDisambiguated.candidates == nil, "P2-02: Unique followingContext disambiguates duplicate phrase across turns")
        assertEq(ctxDisambiguated.targetTurnIndex, 3, "P2-02: Context picks Turn 3 matching followingContext")
        assertEq(ctxDisambiguated.slicedBlocks.map(\.text), ["重复短语。最新回复内容。"], "P2-02: Slices from matched turn cleanly")

        let unanchoredSelection = AXExtractionRules.resolveGeminiMacExtraction(
            in: container,
            selectionText: "重复短语",
            anchorNodeId: nil,
            anchorSelectedRange: nil
        )
        assertEq(unanchoredSelection.candidates?.count, 2, "Unanchored duplicate selection across turns must return candidates")
        assertTrue(unanchoredSelection.candidates?.allSatisfy { $0.blockIndex >= 0 && $0.charOffsetUtf16 >= 0 } == true, "Candidates carry valid blockIndex and charOffsetUtf16")
    }

    private final class DeepChainHighlightQuery: HighlightAXQuerying {
        let withinBudget = true
        let window: AXUIElement
        let target: AXUIElement
        let scrollArea: AXUIElement
        let parents: [UInt: AXUIElement]
        let windowFrame: CGRect
        let scrollFrame: CGRect
        let targetText: String

        init(window: AXUIElement, target: AXUIElement, scrollArea: AXUIElement, parents: [UInt: AXUIElement],
             windowFrame: CGRect, scrollFrame: CGRect, targetText: String) {
            self.window = window
            self.target = target
            self.scrollArea = scrollArea
            self.parents = parents
            self.windowFrame = windowFrame
            self.scrollFrame = scrollFrame
            self.targetText = targetText
        }

        private func key(_ el: AXUIElement) -> UInt {
            UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())
        }

        func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
            if CFEqual(element, window), attribute == kAXMinimizedAttribute { return kCFBooleanFalse }
            if attribute == kAXFocusedWindowAttribute { return window }
            if CFEqual(element, target) {
                if attribute == kAXWindowAttribute { return nil } // Gemini Mac leaves omit kAXWindowAttribute
                if attribute == kAXValueAttribute { return targetText as CFString }
            }
            if attribute == kAXParentAttribute { return parents[key(element)] }
            if attribute == kAXRoleAttribute, CFEqual(element, scrollArea) { return kAXScrollAreaRole as CFString }
            return nil
        }

        func multiple(_ element: AXUIElement, _ attributes: CFArray) -> [Any]? {
            let parentVal: Any = parents[key(element)] as Any
            let roleVal: Any = CFEqual(element, scrollArea) ? (kAXScrollAreaRole as String) : "AXGroup"
            return [parentVal, roleVal]
        }

        func parameter(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef? { nil }

        func rawBounds(_ element: AXUIElement) -> CGRect? {
            if CFEqual(element, target) { return CGRect(x: 120, y: 200, width: 400, height: 24) }
            return frame(element)
        }

        func frame(_ element: AXUIElement) -> CGRect? {
            if CFEqual(element, window) { return windowFrame }
            if CFEqual(element, scrollArea) { return scrollFrame }
            if CFEqual(element, target) { return CGRect(x: 120, y: 200, width: 400, height: 24) }
            return nil
        }

        func bounds(_ element: AXUIElement, _ range: NSRange) -> CGRect? {
            guard CFEqual(element, target), range.length > 0 else { return nil }
            let x = 120.0 + Double(range.location) * 10.0
            return CGRect(x: x, y: 200, width: Double(range.length) * 10.0, height: 20)
        }

        func line(_ element: AXUIElement, _ index: Int) -> NSRange? {
            NSRange(location: 0, length: targetText.utf16.count)
        }

        func elementPid(_ element: AXUIElement) -> pid_t? { 42 }
        func isSameElement(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool { CFEqual(lhs, rhs) }
        func markerEdge(_ element: AXUIElement, markers: AnyObject, isStart: Bool) -> AnyObject? { nil }
    }

    private static func testDeepParentWalkViewportWhenWindowAttrNil() {
        let winFrame = CGRect(x: 100, y: 100, width: 900, height: 700)
        let scrollFrame = CGRect(x: 100, y: 160, width: 900, height: 500)
        let text = "Hello Gemini"
        let win = AXUIElementCreateApplication(3000)
        let scroll = AXUIElementCreateApplication(3001)
        let target = AXUIElementCreateApplication(3002)

        // Build a 60-hop ancestor chain: target -> node(3010..3067) -> scroll(58th hop) -> win(60th hop)
        var parents: [UInt: AXUIElement] = [:]
        var prev = target
        for idx in 0..<57 {
            let hop = AXUIElementCreateApplication(pid_t(3010 + idx))
            parents[UInt(bitPattern: Unmanaged.passUnretained(prev).toOpaque())] = hop
            prev = hop
        }
        parents[UInt(bitPattern: Unmanaged.passUnretained(prev).toOpaque())] = scroll
        let aboveScroll = AXUIElementCreateApplication(3099)
        parents[UInt(bitPattern: Unmanaged.passUnretained(scroll).toOpaque())] = aboveScroll
        parents[UInt(bitPattern: Unmanaged.passUnretained(aboveScroll).toOpaque())] = win

        let query = DeepChainHighlightQuery(
            window: win,
            target: target,
            scrollArea: scroll,
            parents: parents,
            windowFrame: winFrame,
            scrollFrame: scrollFrame,
            targetText: text
        )
        let span = QuickReadSourceSpan(blockId: "b0", startUtf16: 0, endUtf16: text.utf16.count)
        let map = QuickReadSourceMap(
            pid: 42,
            windowIdentity: 1,
            elementIdentity: "el",
            contentRevision: "rev",
            originalRange: span,
            allowFollowHighlight: true
        )
        let source = QuickReadHighlightSource(
            map: map,
            window: win,
            document: scroll,
            targets: ["b0": QuickReadHighlightTarget(element: target, value: text, range: NSRange(location: 0, length: text.utf16.count))]
        )
        let res = QuickReadHighlightCoordinator.resolve(source, spans: [span], frame: winFrame, invalidatedBlockIds: [], query: query, appElement: win)
        switch res {
        case .visible(let rects):
            assertEq(rects.count, 1, "60-hop parent walk with nil kAXWindowAttribute must highlight when viewportFor supports 64 hops")
        default:
            assertTrue(false, "Expected .visible for 60-hop parent chain, got \(res)")
        }
    }
}
