import Foundation

@main
struct QuickReadSettingsTest {
    static func main() throws {
        let decoder = JSONDecoder()
        let settings = try decoder.decode(QuickReadSettings.self, from: Data("{}".utf8))
        precondition(settings.selectionBubbleMode == "all_apps")
        precondition(settings.orbVisible && settings.geminiAutoSubmit)
        precondition(settings.geminiTarget == "auto")
        let older = try decoder.decode(QuickReadSettings.self, from: Data(#"{"selectionBubbleMode":"manual","orbVisible":false}"#.utf8))
        precondition(older.selectionBubbleMode == "off" && !older.orbVisible)
        var updated = settings
        updated.disabledBubbleBundleIds = ["com.example.reader"]
        updated.geminiTarget = "native_app"
        updated.geminiAutoSubmit = false
        let roundTrip = try decoder.decode(QuickReadSettings.self, from: JSONEncoder().encode(updated))
        precondition(roundTrip.disabledBubbleBundleIds == updated.disabledBubbleBundleIds)
        precondition(roundTrip.geminiTarget == "native_app" && !roundTrip.geminiAutoSubmit)
        precondition(GeminiRouter.isGeminiURL(URL(string: "https://gemini.google.com/app")!))
        precondition(!GeminiRouter.isGeminiURL(URL(string: "https://gemini.google.com.example.org/app")!))
        precondition(!GeminiRouter.isGeminiURL(URL(string: "http://gemini.google.com/app")!))
        print("PASS Swift settings migration, round trip and Gemini origin checks")
    }
}
