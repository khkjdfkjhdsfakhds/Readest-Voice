import Foundation

@main struct QuickActionRouterTest {
    static func main() {
        let templates = GeminiPromptTemplates()
        for (text, target) in [("ephemeral", "zh-Hans"), ("good morning", "zh-Hans"),
                               ("This is a public test sentence.", "zh-Hans"),
                               ("这是一段简体中文测试文字。", "en"), ("這是一段繁體中文測試文字。", "en"),
                               ("日本語で書かれた短い文章です。", "zh-Hans"), ("Bonjour, comment allez-vous ?", "zh-Hans")] {
            guard case .translation(let direction) = QuickActionRouter.route(.translate, text: text, templates: templates) else {
                preconditionFailure("Translation must use the Apple card")
            }
            precondition(direction.target == target, "Unexpected target for \(text)")
        }
        for text in ["ephemeral", "虚拟内存", "这句话强调了上下文的重要性。", "let answer = 42"] {
            precondition(QuickActionRouter.route(.explain, text: text, templates: templates) == .geminiMiniChat("解释这段文本：\n\n" + text))
        }
        let dirtySelection = "\u{FEFF}甲\u{FFFC}乙\u{200B}\n  👨‍👩‍👧‍👦\u{2060}"
        let cleanSelection = "甲乙\n  👨‍👩‍👧‍👦"
        precondition(QuickActionRouter.route(.explain, text: dirtySelection, templates: templates) == .geminiMiniChat("解释这段文本：\n\n" + cleanSelection))
        precondition(QuickActionRouter.route(.summarize, text: dirtySelection, templates: templates) == .geminiMiniChat("总结以下内容：\n\n" + cleanSelection))
        precondition(GeminiRouter.isMiniWindow(title: "Gemini Mini Chat – 1", subrole: "AXStandardWindow"))
        precondition(GeminiRouter.isMiniWindow(title: "Gemini", subrole: "AXSystemDialog"))
        precondition(!GeminiRouter.isMiniWindow(title: "Gemini", subrole: "AXStandardWindow"))
        let url = QuickTranslation.googleURL(text: "A+B & 文\nC", target: "zh-Hans")!
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        precondition(items?.first { $0.name == "text" }?.value == "A+B & 文\nC")
        precondition(items?.first { $0.name == "tl" }?.value == "zh-CN" && url.absoluteString.contains("%2B"))
        precondition(QuickTranslation.resultTextIsValid("译文") && !QuickTranslation.resultTextIsValid(" \n"))
        precondition(!QuickTranslation.resultTextIsValid("a\0b"))
        var custom = templates
        custom.explain = "  custom prompt\n"
        precondition(QuickActionRouter.route(.explain, text: "let answer = 42", templates: custom) == .geminiMiniChat("  custom prompt\n\n\nlet answer = 42"))
        precondition(QuickActionRouter.discussion(text: dirtySelection, translation: "译文", template: templates.translate) ==
                     "结合原文和译文，进一步解释：\n\n原文\n" + cleanSelection + "\n\n参考译文\n译文")
        print("PASS translation routing, language direction, Google URL and Gemini prompt selection")
    }
}
