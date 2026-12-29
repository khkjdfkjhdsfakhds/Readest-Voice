import Foundation

@main
struct QuickReadSettingsTest {
    static func main() throws {
        let decoder = JSONDecoder()
        let settings = try decoder.decode(QuickReadSettings.self, from: Data("{}".utf8))
        precondition(settings.selectionBubbleMode == "all_apps")
        let defaultActions = ["explain", "copy", "translate", "summarize", "selection", "from_here"]
        precondition(settings.selectionBubbleActions == defaultActions)
        let subset = try decoder.decode(QuickReadSettings.self, from: Data(#"{"selectionBubbleActions":["selection","bad","explain","selection"]}"#.utf8))
        precondition(subset.selectionBubbleActions == ["explain", "selection"])
        for stored in [[], ["bad", "more"]] {
            let fallback = try decoder.decode(QuickReadSettings.self, from: JSONEncoder().encode(["selectionBubbleActions": stored]))
            precondition(fallback.selectionBubbleActions == defaultActions)
        }
        precondition(settings.geminiAutoSubmit)
        precondition(settings.geminiTarget == "auto")
        let older = try decoder.decode(QuickReadSettings.self, from: Data(#"{"selectionBubbleMode":"manual","orbVisible":false}"#.utf8))
        precondition(older.selectionBubbleMode == "off")
        for raw in ["{}", #"{"orbVisible":true}"#, #"{"orbVisible":false}"#, #"{"orbVisible":null}"#, #"{"orbVisible":{"malformed":true}}"#] {
            let migrated = try decoder.decode(QuickReadSettings.self, from: Data(raw.utf8))
            let reencoded = try JSONEncoder().encode(migrated)
            precondition(!String(decoding: reencoded, as: UTF8.self).contains("orbVisible"))
        }
        precondition(!PanelPresentationPolicy().isVisible)
        precondition(settings.cloudPrefetchMode == .smartTail)
        let modes: [(String, CloudPrefetchMode)] = [("smart_tail", .smartTail), ("zero_prefetch", .zeroPrefetch), ("eager", .eager), ("invalid", .smartTail)]
        for (stored, mode) in modes {
            let saved = try decoder.decode(QuickReadSettings.self, from: JSONEncoder().encode(["cloudPrefetchMode": stored]))
            precondition(saved.cloudPrefetchMode == mode)
        }
        let v1 = [
            "explain": "请用通俗易懂的中文解释下面这段内容：",
            "translate": "请将下面这段内容翻译成自然流畅的中文（如果原文已是中文，则翻译成自然地道的英文）：",
            "summarize": "请用简洁清晰的要点总结下面这段内容的核心意思：",
        ]
        let v2 = [
            "explain": "请直接用简体中文解释下面内容，不要寒暄或复述问题。先用一句大白话说明它是什么、解决什么问题，必要时举一个简短例子（尽量控制在 120 字内）。",
            "translate": "请基于下面的原文和参考译文，直接用简体中文进一步解释（不要寒暄）。先给直接结论，再说明关键语境或容易忽略的细节。",
            "summarize": "请直接用简体中文总结下面内容，不要寒暄或复述问题。第一句先给核心结论，下面列最多 3 条不重复的关键要点，保留重要数字、条件和否定含义；如果原文很短，只用一句话总结。",
        ]
        for stored in [[:], v1, v2] {
            let migrated = try decoder.decode(GeminiPromptTemplates.self, from: JSONEncoder().encode(stored))
            precondition(migrated.explain == "解释这段文本：")
            precondition(migrated.translate == "结合原文和译文，进一步解释：")
            precondition(migrated.summarize == "总结以下内容：")
        }
        let customText = "  \(v1["explain"]!)\n"
        let custom = try decoder.decode(GeminiPromptTemplates.self, from: JSONEncoder().encode([
            "explain": customText, "translate": "  自定义深聊\n", "summarize": "  自定义总结\n",
        ]))
        precondition(custom.explain == customText && custom.translate == "  自定义深聊\n" && custom.summarize == "  自定义总结\n")
        var updated = settings
        updated.selectionBubbleActions = ["explain", "translate", "selection"]
        updated.disabledBubbleBundleIds = ["com.example.reader"]
        updated.geminiTarget = "native_app"
        updated.geminiAutoSubmit = false
        let roundTrip = try decoder.decode(QuickReadSettings.self, from: JSONEncoder().encode(updated))
        precondition(roundTrip.selectionBubbleActions == updated.selectionBubbleActions)
        precondition(roundTrip.disabledBubbleBundleIds == updated.disabledBubbleBundleIds)
        precondition(roundTrip.geminiTarget == "native_app" && !roundTrip.geminiAutoSubmit)
        precondition(GeminiRouter.isGeminiURL(URL(string: "https://gemini.google.com/app")!))
        precondition(!GeminiRouter.isGeminiURL(URL(string: "https://gemini.google.com.example.org/app")!))
        precondition(!GeminiRouter.isGeminiURL(URL(string: "http://gemini.google.com/app")!))
        print("PASS Swift settings migration, round trip and Gemini origin checks")

        let ax = QuickReadSourcePrivacy(.axSelection)
        let restrictedOrigins: [QuickReadSourceOrigin] = [.clipboard, .macosService, .unknown]
        for origin in restrictedOrigins {
            let source = QuickReadSourcePrivacy(origin)
            let translation = QuickReadSourcePrivacy(.derivedTranslation, parent: source)
            let result = QuickReadSourcePrivacy(.quickResult, parent: translation)
            precondition(!result.allowDiskCache && result.originChain == [origin, .derivedTranslation])
        }
        let selected = QuickReadTriggerPayload(requestId: "qr-test", mode: .selection, sourceKind: .selection,
                                               sourceBundleId: "test", sourceAppName: "Test", extractorName: "test",
                                               privacy: ax, text: "🌙é")
        precondition(selected.charCount == 4 && selected.allowDiskCache && selected.sourceOrigin == .axSelection)
        let forward = QuickReadSourcePrivacy(.axMainContent, parent: QuickReadSourcePrivacy(.axSelection))
        precondition(forward.sourceOrigin == .axMainContent && forward.originChain == [.axSelection] && forward.allowDiskCache)
        let serviceForward = QuickReadSourcePrivacy(.axMainContent, parent: QuickReadSourcePrivacy(.macosService))
        precondition(serviceForward.originChain == [.macosService] && !serviceForward.allowDiskCache)
        let forwardResult = QuickReadSourcePrivacy(.quickResult, parent: QuickReadSourcePrivacy(.derivedTranslation, parent: serviceForward))
        precondition(forwardResult.originChain == [.macosService, .axMainContent, .derivedTranslation] && !forwardResult.allowDiskCache)
        let clipboard = QuickReadTriggerPayload(requestId: "qr-test", mode: .clipboard, sourceKind: .clipboard,
                                                sourceBundleId: "test", sourceAppName: "Test", extractorName: "test", privacy: ax)
        precondition(!clipboard.allowDiskCache && clipboard.sourceOrigin == .clipboard)
        print("PASS Swift source origin, restrictive derivation and UTF-16 counts")
    }
}
