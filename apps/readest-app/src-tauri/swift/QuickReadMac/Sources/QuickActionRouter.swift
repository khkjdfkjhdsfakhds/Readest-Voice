import Foundation

struct QuickActionRouter {
    static let explain = "解释这段文本："
    static let summarize = "总结以下内容："
    static let discuss = "结合原文和译文，进一步解释："

    enum Destination: Equatable {
        case translation(QuickTranslation.Direction), geminiMiniChat(String)
    }

    static func route(_ action: SelectionAction, text: String, templates: GeminiPromptTemplates) -> Destination? {
        switch action {
        case .translate: return .translation(QuickTranslation.detect(text))
        case .explain:
            return .geminiMiniChat(templates.explain + "\n\n" + cleanSelection(text))
        case .summarize:
            return .geminiMiniChat(templates.summarize + "\n\n" + cleanSelection(text))
        default: return nil
        }
    }

    private static func cleanSelection(_ text: String) -> String {
        text.components(separatedBy: ComposerVerifier.selectionArtifacts).joined()
    }

    static func discussion(text: String, translation: String?, template: String) -> String {
        template + "\n\n原文\n" + cleanSelection(text) + (translation.map { "\n\n参考译文\n" + $0 } ?? "")
    }
}
