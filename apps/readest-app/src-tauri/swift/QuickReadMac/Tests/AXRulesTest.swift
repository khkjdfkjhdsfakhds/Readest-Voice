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
                        "company.thebrowser.Browser", "org.mozilla.firefox", "app.zen-browser.zen"] {
            assertEq(AXExtractionRules.accessibilityWakeAttribute(for: browser), "AXEnhancedUserInterface",
                     "\(browser) must wake via AXEnhancedUserInterface")
        }
        assertEq(AXExtractionRules.accessibilityWakeAttribute(for: "com.google.antigravity"), "AXManualAccessibility",
                 "Electron host must wake via AXManualAccessibility")
        for nonBrowser in ["com.apple.Safari", "com.tencent.qq", "com.apple.TextEdit"] {
            assertTrue(AXExtractionRules.accessibilityWakeAttribute(for: nonBrowser) == nil,
                       "\(nonBrowser) must not force browser/electron wake attribute")
        }

        print("ALL 12 QuickReadMac AXExtractionRules tests PASSED!")
    }
}
