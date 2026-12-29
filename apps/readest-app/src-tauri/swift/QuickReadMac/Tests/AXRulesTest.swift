import Foundation
import CoreGraphics

// Standalone unit test runner for QuickReadMac pure AXExtractionRules
// Executed directly via swiftc against Models.swift + AXExtractor.swift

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
struct AXRulesTestRunner {
    static func main() {
        // 1. sr-only is hidden, BUT Chromium height=1 scrolled-above real prose is NOT hidden!
        let srOnly = AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only", "select-none"], frame: CGRect(x: 448, y: 89, width: 2, height: 1))
        assertTrue(AXExtractionRules.isHiddenNode(srOnly), "sr-only must be skipped")

        let offscreenProse = AXNodeSnapshot(role: "AXStaticText", value: "这是滚动到屏幕上方被压缩成 1px 高度的真实正文", frame: CGRect(x: 460, y: 89, width: 333, height: 1))
        assertTrue(!AXExtractionRules.isHiddenNode(offscreenProse), "height=1 off-screen real text must NOT be skipped")

        let zeroText = AXNodeSnapshot(role: "AXStaticText", value: "hidden", frame: CGRect(x: 10, y: 10, width: 0, height: 0))
        assertTrue(AXExtractionRules.isHiddenNode(zeroText), "0x0 leaf text must be skipped")

        // 2. Action toolbar AXFieldset vs prose fieldset
        let toolbar = AXNodeSnapshot(
            role: "AXGroup",
            subrole: "AXFieldset",
            children: [
                AXNodeSnapshot(role: "AXButton"),
                AXNodeSnapshot(role: "AXPopUpButton"),
                AXNodeSnapshot(role: "AXCheckBox", subrole: "AXToggleButton"),
                AXNodeSnapshot(role: "AXStaticText", value: "刚刚"),
            ]
        )
        assertTrue(AXExtractionRules.isActionToolbarFieldset(toolbar), "button-heavy fieldset must be treated as toolbar")

        let proseFieldset = AXNodeSnapshot(
            role: "AXGroup",
            subrole: "AXFieldset",
            children: [
                AXNodeSnapshot(role: "AXStaticText", value: "这是一段包含超过四十个字符的正常说明正文，不应该因为放在 fieldset 里就被整块丢弃。"),
            ]
        )
        assertTrue(!AXExtractionRules.isActionToolbarFieldset(proseFieldset), "prose fieldset must NOT be dropped")

        // 3. Inline code preserved vs multi-line code block tagged
        let inlineCode = AXNodeSnapshot(
            role: "AXGroup",
            subrole: "AXCodeStyleGroup",
            children: [AXNodeSnapshot(role: "AXStaticText", value: "pnpm install")]
        )
        assertTrue(!AXExtractionRules.isMultiLineCodeBlock(inlineCode, text: "pnpm install"), "short inline code stays inline")

        let multiCode = AXNodeSnapshot(
            role: "AXGroup",
            subrole: "AXCodeStyleGroup",
            domClasses: ["language-ts"],
            children: [AXNodeSnapshot(role: "AXStaticText", value: "const a = 1;\nconst b = 2;\nconsole.log(a + b);")]
        )
        assertTrue(AXExtractionRules.isMultiLineCodeBlock(multiCode, text: "const a = 1;\nconst b = 2;\nconsole.log(a + b);"), "multi-line code block tagged")

        // 4. Leaf-only text collection avoids duplicating parent + child values
        let dupNode = AXNodeSnapshot(
            role: "AXGroup",
            value: "重复父文本",
            children: [AXNodeSnapshot(role: "AXStaticText", value: "真实子文本")]
        )
        assertEq(AXExtractionRules.collectInlineText(dupNode), "真实子文本", "leaf-only walk must not duplicate parent value")

        // 5. Partition transcript turns stops at user bubble / action toolbar (50-turn isolation)
        let transcriptChildren: [AXNodeSnapshot] = [
            AXNodeSnapshot(role: "AXGroup", domClasses: ["agy-user-bubble"], children: [AXNodeSnapshot(role: "AXStaticText", value: "用户第一问")]),
            AXNodeSnapshot(role: "AXStaticText", value: "助手第一条回复开头。😀"),
            AXNodeSnapshot(role: "AXStaticText", value: "助手第一条回复结尾。"),
            toolbar,
            AXNodeSnapshot(role: "AXGroup", domClasses: ["agy-user-bubble"], children: [AXNodeSnapshot(role: "AXStaticText", value: "用户第二问")]),
            AXNodeSnapshot(role: "AXStaticText", value: "助手第二条回复内容。"),
        ]
        let turns = AXExtractionRules.partitionTranscriptTurns(children: transcriptChildren, bundleId: "com.google.antigravity")
        assertEq(turns.count, 4, "should partition into user1, assistant1, user2, assistant2")
        assertEq(turns[1].role, "assistant", "turn 1 is assistant")
        assertTrue(turns[1].fullText.contains("助手第一条回复结尾"), "assistant 1 ends cleanly before toolbar")
        assertTrue(!turns[1].fullText.contains("助手第二条回复"), "assistant 1 must NOT bleed into turn 2")

        // 6. Duplicate phrase disambiguation via surrounding context (2nd occurrence wins!)
        let blocks = [
            ExtractedBlock(kind: .paragraph, text: "第一部分：重点检查权限。继续执行。", startUtf16: 0, endUtf16: 17),
            ExtractedBlock(kind: .paragraph, text: "第二部分：重点检查权限。然后重启完成。😀", startUtf16: 18, endUtf16: 39),
        ]
        let disambig = AXExtractionRules.sliceFromAnchor(
            blocks: blocks,
            selectedText: "重点检查权限",
            precedingContext: "第二部分："
        )
        assertTrue(disambig.ambiguousCandidates == nil, "context should resolve ambiguity")
        assertEq(disambig.sliced.count, 1, "should start at second paragraph only")
        assertTrue(disambig.sliced[0].text.contains("然后重启完成"), "should read from 2nd occurrence forward")

        // Duplicate without context MUST return ambiguous candidates instead of guessing blindly!
        let ambiguous = AXExtractionRules.sliceFromAnchor(blocks: blocks, selectedText: "重点检查权限")
        assertTrue((ambiguous.ambiguousCandidates?.count ?? 0) == 2, "must expose 2 candidates when truly ambiguous")

        // 7. UTF-16 slicing around emoji
        let emojiStr = "前😀后"
        assertEq(AXExtractionRules.safeSubstringUtf16(emojiStr, location: 3, length: 1), "后", "UTF-16 offset after 2-unit emoji")

        // 8. Spacer / empty / footer sibling wrapper descent (Antigravity + Codex layout)
        let wrappedCodex = AXNodeSnapshot(
            role: "AXGroup",
            subrole: "AXLandmarkRegion",
            domClasses: ["thread-scroll-container"],
            children: [
                AXNodeSnapshot(role: "AXGroup", children: [
                    AXNodeSnapshot(role: "AXGroup", children: [
                        AXNodeSnapshot(role: "AXGroup", children: [
                            AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only"], children: [AXNodeSnapshot(role: "AXStaticText", value: "You said")]),
                            AXNodeSnapshot(role: "AXGroup", domClasses: ["bg-user-message", "text-user-message"], children: [AXNodeSnapshot(role: "AXStaticText", value: "用户提问")]),
                            AXNodeSnapshot(role: "AXGroup", domClasses: ["text-xs", "text-tertiary"], children: [AXNodeSnapshot(role: "AXStaticText", value: "23:27")]),
                            AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only"], children: [AXNodeSnapshot(role: "AXStaticText", value: "Assistant")]),
                            AXNodeSnapshot(role: "AXStaticText", value: "助手正文第一句。"),
                        ])
                    ])
                ]),
                AXNodeSnapshot(role: "AXGroup", subrole: "AXEmptyGroup"),
                AXNodeSnapshot(role: "AXGroup", domClasses: ["footer-abc123", "shiftWithTranscript-xyz"], children: [
                    AXNodeSnapshot(role: "AXStaticText", value: "输入框草稿"),
                ]),
            ]
        )
        let codexMsgList = AXExtractionRules.findMessageListContainer(in: wrappedCodex, bundleId: "com.openai.codex")
        let codexTurns = AXExtractionRules.partitionTranscriptTurns(children: codexMsgList.children, bundleId: "com.openai.codex")
        assertEq(codexTurns.count, 2, "Codex must split user + assistant turns and exclude footer")
        assertEq(codexTurns[0].role, "user", "Codex turn 0 is user")
        assertEq(codexTurns[1].role, "assistant", "Codex turn 1 is assistant")
        assertEq(codexTurns[1].fullText, "助手正文第一句。", "Codex assistant turn must exclude user prompt, timestamp, and footer")

        // 9. Antigravity Chinese sr-only headings ("您说" / "智能体说") + mixed inline code/bold/link preservation
        let mixedParagraph = AXNodeSnapshot(
            role: "AXGroup",
            children: [
                AXNodeSnapshot(role: "AXStaticText", value: "请先执行 "),
                AXNodeSnapshot(role: "AXGroup", subrole: "AXCodeStyleGroup", domClasses: ["whitespace-pre-wrap"], children: [AXNodeSnapshot(role: "AXStaticText", value: "pnpm build")]),
                AXNodeSnapshot(role: "AXStaticText", value: "，然后检查 "),
                AXNodeSnapshot(role: "AXGroup", subrole: "AXStrongStyleGroup", children: [
                    AXNodeSnapshot(role: "AXStaticText", value: "核心 "),
                    AXNodeSnapshot(role: "AXGroup", subrole: "AXCodeStyleGroup", children: [AXNodeSnapshot(role: "AXStaticText", value: "config.json")]),
                ]),
                AXNodeSnapshot(role: "AXStaticText", value: " 与 "),
                AXNodeSnapshot(role: "AXLink", title: "架构文档"),
                AXNodeSnapshot(role: "AXStaticText", value: "。"),
            ]
        )
        let agyContainer = AXNodeSnapshot(
            role: "AXGroup",
            children: [
                AXNodeSnapshot(role: "AXGroup", domClasses: ["relative", "h-0", "overflow-visible"], children: [AXNodeSnapshot(role: "AXButton")]),
                AXNodeSnapshot(role: "AXGroup", domClasses: ["relative", "flex", "flex-col", "gap-y-3"], children: [
                    AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only"], children: [AXNodeSnapshot(role: "AXStaticText", value: "对话日志")]),
                    AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only"], children: [AXNodeSnapshot(role: "AXStaticText", value: "您说")]),
                    AXNodeSnapshot(role: "AXStaticText", value: "2h ago"),
                    AXNodeSnapshot(role: "AXStaticText", value: "第一问"),
                    AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only"], children: [AXNodeSnapshot(role: "AXStaticText", value: "智能体说")]),
                    mixedParagraph,
                    AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only"], children: [AXNodeSnapshot(role: "AXStaticText", value: "您说")]),
                    AXNodeSnapshot(role: "AXStaticText", value: "第二问"),
                    AXNodeSnapshot(role: "AXHeading", domClasses: ["sr-only"], children: [AXNodeSnapshot(role: "AXStaticText", value: "智能体说")]),
                    AXNodeSnapshot(role: "AXStaticText", value: "第二答"),
                ]),
            ]
        )
        let agyList = AXExtractionRules.findMessageListContainer(in: agyContainer, bundleId: "com.google.antigravity")
        let agyTurns = AXExtractionRules.partitionTranscriptTurns(children: agyList.children, bundleId: "com.google.antigravity")
        assertEq(agyTurns.count, 4, "Antigravity must split into 4 turns (u1, a1, u2, a2)")
        assertEq(agyTurns[0].fullText, "第一问", "standalone '2h ago' timestamp must be skipped")
        assertEq(agyTurns[1].fullText, "请先执行 pnpm build，然后检查 核心 config.json 与 架构文档。", "mixed inline code, nested bold+code, and link title must all survive")
        assertEq(agyTurns[3].fullText, "第二答", "second assistant turn isolated cleanly")

        // 10. Standalone timestamp detection must NOT drop real sentences with numbers
        assertTrue(AXExtractionRules.isStandaloneMetadataTimestamp(AXNodeSnapshot(role: "AXStaticText", value: "2h ago")), "2h ago is timestamp")
        assertTrue(AXExtractionRules.isStandaloneMetadataTimestamp(AXNodeSnapshot(role: "AXStaticText", value: "23:27")), "23:27 is timestamp")
        assertTrue(AXExtractionRules.isStandaloneMetadataTimestamp(AXNodeSnapshot(role: "AXStaticText", value: "刚刚")), "刚刚 is timestamp")
        assertTrue(!AXExtractionRules.isStandaloneMetadataTimestamp(AXNodeSnapshot(role: "AXStaticText", value: "今天 17:00 我们会启动下一批任务。")), "real sentence mentioning time must NOT be skipped")

        // 11. Normalized whitespace match MUST map back to EXACT original UTF-16 offset (never 0!)
        let spacedBlocks = [
            ExtractedBlock(kind: .paragraph, text: "前面的私人内容不要读，目标   文字继续往下说😀。", startUtf16: 0, endUtf16: 26),
        ]
        let normRes = AXExtractionRules.sliceFromAnchor(blocks: spacedBlocks, selectedText: "目标 文字")
        assertEq(normRes.sliced.count, 1, "normalized match should succeed")
        assertEq(normRes.sliced[0].text, "目标   文字继续往下说😀。", "must start strictly at 目标, NEVER leaking 前面的私人内容")

        // 12. Browser & Electron accessibility wake attributes
        for browser in ["com.google.Chrome", "com.microsoft.edgemac", "com.brave.Browser",
                        "company.thebrowser.Browser", "org.mozilla.firefox", "app.zen-browser.zen",
                        "com.google.Chrome.app.fhbjgbiflinjbdggehcddcbncdddomop"] {
            assertEq(AXExtractionRules.accessibilityWakeAttributes(for: browser), ["AXEnhancedUserInterface"],
                     "\(browser) must wake via AXEnhancedUserInterface")
        }
        assertEq(AXExtractionRules.accessibilityWakeAttributes(for: "com.google.antigravity"),
                 ["AXEnhancedUserInterface", "AXManualAccessibility"],
                 "Electron host must wake via AXEnhancedUserInterface then AXManualAccessibility")
        for nonBrowser in ["com.apple.Safari", "com.tencent.qq", "com.apple.TextEdit"] {
            assertTrue(AXExtractionRules.accessibilityWakeAttributes(for: nonBrowser).isEmpty,
                       "\(nonBrowser) must not force browser/electron wake attribute")
        }

        // 13. Shared-text multi-page extraction (Word page 76 global offset, emoji, caret, truncation, fallback)
        let wordPages = [
            AXExtractionRules.SharedTextSegment(id: "p76", value: "前文跳过。😀这里是第76页起点，继续往后读。", sharedLocation: 46653),
            AXExtractionRules.SharedTextSegment(id: "p77", value: "   \n  ", sharedLocation: 46677),
            AXExtractionRules.SharedTextSegment(id: "p78", value: "第78页接着朗读正文内容。", sharedLocation: 46683),
            AXExtractionRules.SharedTextSegment(id: "p79", value: "第79页末尾补充。", sharedLocation: 46696),
        ]
        // Global offset inside p76: "前文跳过。😀" is 7 UTF-16 units (5 + 2), so 46653 + 7 = 46660
        let wordSelRes = AXExtractionRules.extractSharedTextSegments(
            segments: wordPages,
            anchorIndex: 0,
            selectedRange: CFRange(location: 46660, length: 4),
            selectedText: "这里是第"
        )
        assertTrue(wordSelRes.matchedAnchor && !wordSelRes.truncated, "Word shared range should match cleanly without truncation")
        assertEq(wordSelRes.blocks.count, 3, "Blank page 77 skipped, pages 76/78/79 emitted")
        assertEq(wordSelRes.blocks[0].text, "这里是第76页起点，继续往后读。", "Page 76 sliced accurately after emoji")
        assertEq(wordSelRes.blocks[0].startUtf16, 7, "Local UTF-16 offset accounts for surrogate-pair emoji")
        assertEq(wordSelRes.blocks[1].text, "第78页接着朗读正文内容。", "Page 78 chained")
        assertEq(wordSelRes.blocks[2].text, "第79页末尾补充。", "Page 79 chained")

        // Collapsed caret (empty selectedText)
        let wordCaretRes = AXExtractionRules.extractSharedTextSegments(
            segments: wordPages,
            anchorIndex: 0,
            selectedRange: CFRange(location: 46660, length: 0),
            selectedText: ""
        )
        assertTrue(wordCaretRes.matchedAnchor, "Collapsed caret matches")
        assertEq(wordCaretRes.blocks.first?.text, "这里是第76页起点，继续往后读。", "Collapsed caret starts from exact caret offset")

        // NSNotFound range fallback via selectedText search
        let wordNotFoundRes = AXExtractionRules.extractSharedTextSegments(
            segments: wordPages,
            anchorIndex: 0,
            selectedRange: CFRange(location: Int.max, length: 0),
            selectedText: "第76页起点"
        )
        assertTrue(wordNotFoundRes.matchedAnchor, "NSNotFound range falls back to text search")
        assertEq(wordNotFoundRes.blocks.first?.text, "第76页起点，继续往后读。", "Starts at searched phrase")

        // Max UTF-16 char cap truncation
        let wordCapRes = AXExtractionRules.extractSharedTextSegments(
            segments: wordPages,
            anchorIndex: 0,
            selectedRange: CFRange(location: 46660, length: 4),
            selectedText: "这里是第",
            maxUtf16Chars: 20
        )
        assertTrue(wordCapRes.truncated, "Must flag truncated when capped")
        assertTrue(wordCapRes.blocks.map(\.text).joined().utf16.count <= 20, "Must obey UTF-16 char cap")

        // 14. Web container selection & multi-tab landmark disambiguation (Chrome/FlowUs)
        let navScroll = AXNodeSnapshot(role: "AXScrollArea", subrole: "AXLandmarkNavigation", frame: CGRect(x: 0, y: 100, width: 320, height: 700))
        let webScroll = AXNodeSnapshot(role: "AXGroup", domClasses: ["tnXGgG_scroll"], frame: CGRect(x: 308, y: 236, width: 1475, height: 759))
        let mainLandmark = AXNodeSnapshot(role: "AXGroup", subrole: "AXLandmarkMain", frame: CGRect(x: 308, y: 236, width: 1475, height: 759))
        let articleLandmark = AXNodeSnapshot(role: "AXGroup", subrole: "AXDocumentArticle", frame: CGRect(x: 320, y: 260, width: 900, height: 600))
        let webArea = AXNodeSnapshot(role: "AXWebArea", frame: CGRect(x: 0, y: 152, width: 1920, height: 843))
        let leafNode = AXNodeSnapshot(role: "AXStaticText", value: "正文句子")

        assertEq(AXExtractionRules.selectWebContainerIndex(ancestors: [leafNode, articleLandmark, mainLandmark, webScroll, webArea]), 1, "Article wins over main/scroll/webArea")
        assertEq(AXExtractionRules.selectWebContainerIndex(ancestors: [leafNode, mainLandmark, webScroll, webArea]), 1, "Main wins over hashed scroll/webArea")
        assertEq(AXExtractionRules.selectWebContainerIndex(ancestors: [leafNode, webScroll, webArea]), 1, "Hashed scroll container tnXGgG_scroll wins over webArea")
        assertEq(AXExtractionRules.selectWebContainerIndex(ancestors: [leafNode, navScroll, webArea]), 2, "Navigation scroll area must NOT be picked over webArea")

        let tab1 = AXNodeSnapshot(id: "tab1", role: "AXGroup", subrole: "AXLandmarkMain", frame: CGRect(x: 0, y: 66, width: 1920, height: 931), children: [
            AXNodeSnapshot(role: "AXStaticText", value: "第一页标签内容，与当前选区无关。")
        ])
        let tab2 = AXNodeSnapshot(id: "tab2", role: "AXGroup", subrole: "AXLandmarkMain", frame: CGRect(x: 0, y: 66, width: 1920, height: 931), children: [
            AXNodeSnapshot(role: "AXStaticText", value: "目标标签页里的选中句子，后文还有很多内容。")
        ])
        let flowUsRoot = AXNodeSnapshot(role: "AXWebArea", children: [tab1, tab2])
        assertEq(AXExtractionRules.selectBestLandmark(in: flowUsRoot, subroles: ["AXLandmarkMain", "AXDocumentArticle"], selectionText: "目标标签页里的选中句子")?.id,
                 "tab2", "Multi-tab landmark selection must pick the tab containing selectionText")

        // 15. Leaf non-editable AXTextArea collected as block
        var nonEditBlocks: [ExtractedBlock] = []
        var nonEditCursor = 0
        AXExtractionRules.collectBlocks(from: AXNodeSnapshot(role: "AXTextArea", value: "单页只读文档正文", isEditable: false),
                                        into: &nonEditBlocks, utf16Cursor: &nonEditCursor)
        assertEq(nonEditBlocks.count, 1, "Non-editable leaf AXTextArea must be collected")
        assertEq(nonEditBlocks[0].text, "单页只读文档正文", "Non-editable AXTextArea text preserved")

        // 16. Menu bar Edit title & Copy shortcut detection
        assertTrue(AXExtractionRules.isEditMenuTitle("Edit"), "Edit menu recognized")
        assertTrue(AXExtractionRules.isEditMenuTitle("编辑"), "Simplified Chinese Edit menu recognized")
        assertTrue(AXExtractionRules.isEditMenuTitle("編輯"), "Traditional Chinese Edit menu recognized")
        assertTrue(!AXExtractionRules.isEditMenuTitle("File"), "File is not Edit menu")
        assertTrue(AXExtractionRules.isMenuBarCopyItem(cmdChar: "C", cmdModifiers: 0, title: "Copy"), "Cmd+C recognized")
        assertTrue(AXExtractionRules.isMenuBarCopyItem(cmdChar: "c", cmdModifiers: nil, title: "复制"), "Lowercase c recognized")
        assertTrue(!AXExtractionRules.isMenuBarCopyItem(cmdChar: "C", cmdModifiers: 1, title: "Copy Style"), "Shift+Cmd+C rejected")
        assertTrue(!AXExtractionRules.isMenuBarCopyItem(cmdChar: "V", cmdModifiers: 0, title: "Paste"), "Cmd+V rejected")

        print("ALL 16 QuickReadMac AXExtractionRules tests PASSED!")
    }
}
