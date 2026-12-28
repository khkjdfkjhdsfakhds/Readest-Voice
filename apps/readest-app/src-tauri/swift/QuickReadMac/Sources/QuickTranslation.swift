import Foundation
import NaturalLanguage
#if canImport(Translation)
import Translation
#endif

struct QuickTranslation {
    struct Direction: Equatable {
        let source: String?
        var target: String
    }

    enum Outcome: Equatable {
        case translated(String), download, visibleSession, unsupported, failed
    }

    static let targets = ["zh-Hans", "en", "zh-Hant", "ja", "ko", "fr", "de", "es", "it", "pt", "ru",
                          "ar", "hi", "id", "nl", "pl", "th", "tr", "uk", "vi"]

    static func label(_ code: String) -> String {
        let names = ["zh-Hans": "简中", "zh-Hant": "繁中", "en": "英", "ja": "日", "ko": "韩",
                     "fr": "法", "de": "德", "es": "西"]
        return names[code] ?? Locale(identifier: "zh-Hans").localizedString(forIdentifier: code) ?? code
    }

    static func detect(_ text: String) -> Direction {
        let recognizer = NLLanguageRecognizer()
        recognizer.processString(text)
        let detected = recognizer.dominantLanguage
        let source = detected == .undetermined ? nil : detected?.rawValue
        return Direction(source: source, target: source?.hasPrefix("zh") == true ? "en" : "zh-Hans")
    }

    static func googleURL(text: String, target: String) -> URL? {
        let languages = ["zh-Hans": "zh-CN", "zh-Hant": "zh-TW"]
        var url = URLComponents()
        url.scheme = "https"
        url.host = "translate.google.com"
        url.path = "/"
        url.queryItems = [URLQueryItem(name: "sl", value: "auto"),
                          URLQueryItem(name: "tl", value: languages[target] ?? target),
                          URLQueryItem(name: "text", value: text)]
        // Google decodes this query as form data, where a literal plus means a space.
        url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return url.url
    }

    static func translate(_ text: String, direction: Direction) async -> Outcome {
        if direction.source == direction.target { return .translated(text) }
        #if canImport(Translation)
        if #available(macOS 15.0, *) {
            let target = Locale.Language(identifier: direction.target)
            let source = direction.source.map { Locale.Language(identifier: $0) }
            let availability = LanguageAvailability()
            do {
                // Let Translation identify the source when NaturalLanguage has no confident result.
                let status: LanguageAvailability.Status
                if let source { status = await availability.status(from: source, to: target) }
                else { status = try await availability.status(for: text, to: target) }
                switch status {
                case .installed:
                    if #available(macOS 26.0, *), let source {
                        let session = TranslationSession(installedSource: source, target: target)
                        do {
                            return .translated(try await session.translate(text).targetText)
                        } catch TranslationError.notInstalled {
                            return .download
                        }
                    }
                    return .visibleSession
                case .supported: return .download
                case .unsupported: return .unsupported
                @unknown default: return .unsupported
                }
            } catch TranslationError.unableToIdentifyLanguage {
                return .unsupported
            } catch {
                return .failed
            }
        }
        #endif
        return .unsupported
    }

    static func resultTextIsValid(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !text.utf8.contains(0) && text.utf8.count <= 200_000
    }
}
