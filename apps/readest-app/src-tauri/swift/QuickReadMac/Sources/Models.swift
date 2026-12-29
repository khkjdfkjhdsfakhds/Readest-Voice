import AppKit
import ApplicationServices
import Foundation

// MARK: - Block & Extraction Models (JSON-compatible with Rust & TypeScript)

public enum QuickReadBlockKind: String, Codable, Equatable {
    case heading
    case paragraph
    case listItem = "list_item"
    case inlineCode = "inline_code"
    case codeBlock = "code_block"
    case link
    case quote
}

public struct QuickReadSourceSpan: Codable, Equatable {
    public let blockId: String
    public let startUtf16: Int?
    public let endUtf16: Int?
    public var blockOffsetUtf16: Int? = nil
}

public struct QuickReadSourceMap: Codable, Equatable {
    public let pid: pid_t
    public let windowIdentity: UInt32
    public let elementIdentity: String
    public let contentRevision: String
    public let originalRange: QuickReadSourceSpan
    public let allowFollowHighlight: Bool
}

struct QuickReadHighlightUpdate: Decodable {
    let requestId: String
    let playbackGeneration: UInt64
    let highlightRevision: UInt64
    let sourceMap: QuickReadSourceMap?
    let sourceSpans: [QuickReadSourceSpan]
}

public struct ExtractedBlock: Codable, Equatable {
    public let kind: QuickReadBlockKind
    public let text: String
    public let isCodeBlock: Bool
    public let blockId: String
    /// Half-open UTF-16 offsets in the captured AX element, when verified.
    public let startUtf16: Int?
    public let endUtf16: Int?
    private let mappedSpans: [QuickReadSourceSpan]
    public var sourceSpans: [QuickReadSourceSpan] {
        if text.isEmpty { return [] }
        return mappedSpans.isEmpty ? [QuickReadSourceSpan(blockId: blockId, startUtf16: startUtf16, endUtf16: endUtf16)] : mappedSpans
    }
    enum CodingKeys: String, CodingKey { case kind, text, isCodeBlock, blockId, startUtf16, endUtf16, sourceSpans }

    public init(kind: QuickReadBlockKind, text: String, isCodeBlock: Bool = false,
                blockId: String = UUID().uuidString, startUtf16: Int? = nil, endUtf16: Int? = nil,
                sourceSpans: [QuickReadSourceSpan] = []) {
        self.kind = kind
        self.text = text
        self.isCodeBlock = isCodeBlock
        self.blockId = blockId
        self.startUtf16 = startUtf16
        self.endUtf16 = endUtf16
        self.mappedSpans = sourceSpans
    }

    public init(from decoder: Decoder) throws {
        let data = try decoder.container(keyedBy: CodingKeys.self)
        self.init(kind: try data.decode(QuickReadBlockKind.self, forKey: .kind),
                  text: try data.decode(String.self, forKey: .text),
                  isCodeBlock: try data.decodeIfPresent(Bool.self, forKey: .isCodeBlock) ?? false,
                  blockId: try data.decodeIfPresent(String.self, forKey: .blockId) ?? UUID().uuidString,
                  startUtf16: try data.decodeIfPresent(Int.self, forKey: .startUtf16),
                  endUtf16: try data.decodeIfPresent(Int.self, forKey: .endUtf16),
                  sourceSpans: try data.decodeIfPresent([QuickReadSourceSpan].self, forKey: .sourceSpans) ?? [])
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.kind == rhs.kind && lhs.text == rhs.text && lhs.isCodeBlock == rhs.isCodeBlock && lhs.blockId == rhs.blockId &&
            lhs.startUtf16 == rhs.startUtf16 && lhs.endUtf16 == rhs.endUtf16 && lhs.sourceSpans == rhs.sourceSpans
    }

    public func encode(to encoder: Encoder) throws {
        var data = encoder.container(keyedBy: CodingKeys.self)
        try data.encode(kind, forKey: .kind)
        try data.encode(text, forKey: .text)
        try data.encode(isCodeBlock, forKey: .isCodeBlock)
        try data.encode(blockId, forKey: .blockId)
        try data.encode(startUtf16, forKey: .startUtf16)
        try data.encode(endUtf16, forKey: .endUtf16)
        try data.encode(sourceSpans, forKey: .sourceSpans)
    }
}

public enum QuickReadMode: String, Codable {
    case selection
    case fromHere = "from_here"
    case clipboard
    case nextReply = "next_reply"
}

public enum QuickReadSourceKind: String, Codable {
    case selection
    case mainContent = "main_content"
    case clipboard
    case none
}

public struct QuickReadCandidate: Codable, Equatable {
    public let id: String
    public let preview: String
    public let blockIndex: Int
    public let charOffsetUtf16: Int
}

public enum QuickReadSourceOrigin: String, Codable {
    case axSelection = "ax_selection"
    case axMainContent = "ax_main_content"
    case clipboard
    case macosService = "macos_service"
    case derivedTranslation = "derived_translation"
    case quickResult = "quick_result"
    case unknown
}

public struct QuickReadSourcePrivacy: Codable {
    public let sourceOrigin: QuickReadSourceOrigin
    public let originChain: [QuickReadSourceOrigin]?
    public let allowDiskCache: Bool

    public init(_ origin: QuickReadSourceOrigin, parent: QuickReadSourcePrivacy? = nil) {
        sourceOrigin = origin
        originChain = parent.map { ($0.originChain ?? []) + [$0.sourceOrigin] }
        switch origin {
        case .axSelection, .axMainContent: allowDiskCache = parent?.allowDiskCache ?? true
        case .derivedTranslation, .quickResult: allowDiskCache = parent?.allowDiskCache ?? false
        default: allowDiskCache = false
        }
    }
}

public struct QuickReadTriggerPayload: Codable {
    public let requestId: String
    public let mode: QuickReadMode
    public let sourceKind: QuickReadSourceKind
    public let sourceOrigin: QuickReadSourceOrigin
    public let originChain: [QuickReadSourceOrigin]?
    public let allowDiskCache: Bool
    public let sourceBundleId: String
    public let sourceAppName: String
    public let extractorName: String
    public let text: String
    public var blocks: [ExtractedBlock]
    public var sourceMap: QuickReadSourceMap?
    var followSource: QuickReadHighlightSource? = nil

    enum CodingKeys: String, CodingKey {
        case requestId, mode, sourceKind, sourceOrigin, originChain, allowDiskCache, sourceBundleId, sourceAppName
        case extractorName, text, blocks, sourceMap, charCount, clipboardAgeSec, selectionTruncatedToReplyEnd
        case partialContentWarning, hasNextReply, nextReplyKey, confidence, errorCode, errorMessage, candidates
    }
    public let charCount: Int
    public let clipboardAgeSec: Double?
    public let selectionTruncatedToReplyEnd: Bool
    public let partialContentWarning: Bool
    public let hasNextReply: Bool
    public let nextReplyKey: String?
    public let confidence: String // "high" | "medium" | "low" | "selection_only"
    public let errorCode: String?
    public let errorMessage: String?
    public let candidates: [QuickReadCandidate]?

    public init(
        requestId: String,
        mode: QuickReadMode,
        sourceKind: QuickReadSourceKind,
        sourceBundleId: String,
        sourceAppName: String,
        extractorName: String,
        privacy: QuickReadSourcePrivacy = QuickReadSourcePrivacy(.unknown),
        text: String = "",
        blocks: [ExtractedBlock] = [],
        sourceMap: QuickReadSourceMap? = nil,
        charCount: Int? = nil,
        clipboardAgeSec: Double? = nil,
        selectionTruncatedToReplyEnd: Bool = false,
        partialContentWarning: Bool = false,
        hasNextReply: Bool = false,
        nextReplyKey: String? = nil,
        confidence: String = "high",
        errorCode: String? = nil,
        errorMessage: String? = nil,
        candidates: [QuickReadCandidate]? = nil
    ) {
        self.requestId = requestId
        self.mode = mode
        self.sourceKind = sourceKind
        let source = sourceKind == .clipboard || mode == .clipboard ? QuickReadSourcePrivacy(.clipboard) : privacy
        self.sourceOrigin = source.sourceOrigin
        self.originChain = source.originChain
        self.allowDiskCache = sourceKind != .none && errorCode == nil && source.allowDiskCache
        self.sourceBundleId = sourceBundleId
        self.sourceAppName = sourceAppName
        self.extractorName = extractorName
        self.text = text
        self.blocks = blocks
        self.sourceMap = sourceMap
        self.charCount = charCount ?? text.utf16.count
        self.clipboardAgeSec = clipboardAgeSec
        self.selectionTruncatedToReplyEnd = selectionTruncatedToReplyEnd
        self.partialContentWarning = partialContentWarning
        self.hasNextReply = hasNextReply
        self.nextReplyKey = nextReplyKey
        self.confidence = confidence
        self.errorCode = errorCode
        self.errorMessage = errorMessage
        self.candidates = candidates
    }
}

// MARK: - Panel State & Settings pushed from Rust/TS

struct LegacyQuickReadVoiceOption: Decodable {
    let id: String
    let label: String
}

public struct QuickReadVoiceSelection: Codable, Equatable {
    let engine: String
    let serviceId: String
    let modelId: String
    let voiceId: String
    let voiceVersion: String
    let catalogRevision: String
}

struct QuickReadVoiceOption: Decodable {
    let selection: QuickReadVoiceSelection
    let label: String
    let localOnly: Bool

    private enum CodingKeys: String, CodingKey { case label, localOnly }

    init(from decoder: Decoder) throws {
        selection = try QuickReadVoiceSelection(from: decoder)
        let container = try decoder.container(keyedBy: CodingKeys.self)
        label = try container.decode(String.self, forKey: .label)
        localOnly = try container.decode(Bool.self, forKey: .localOnly)
    }
}

struct QuickReadVoiceCatalog: Decodable {
    struct Group: Decodable {
        struct Language: Decodable {
            let label: String
            let voices: [QuickReadVoiceOption]
        }
        let id: String
        let label: String
        let voices: [QuickReadVoiceOption]
        let languages: [Language]?
        let refreshServiceId: String?
        let refreshMessage: String?

        var allVoices: [QuickReadVoiceOption] { voices + (languages ?? []).flatMap(\.voices) }
    }
    let version: Int
    let catalogRevision: String
    let groups: [Group]
    let selected: QuickReadVoiceSelection?

    func accepts(_ selection: QuickReadVoiceSelection) -> Bool {
        selection.catalogRevision == catalogRevision &&
            groups.contains { $0.allVoices.contains { $0.selection == selection } }
    }
}

struct QuickReadVoiceCatalogState {
    private(set) var current: QuickReadVoiceCatalog?
    private(set) var legacy: [LegacyQuickReadVoiceOption] = []

    mutating func update(_ json: String) -> Bool {
        let data = Data(json.utf8)
        let decoder = JSONDecoder()
        if let catalog = try? decoder.decode(QuickReadVoiceCatalog.self, from: data),
           catalog.version == 2, !catalog.catalogRevision.isEmpty {
            current = catalog
            legacy = []
            return true
        }
        if current == nil, let voices = try? decoder.decode([LegacyQuickReadVoiceOption].self, from: data) {
            legacy = voices
            return true
        }
        return false
    }
}

public enum CloudPrefetchMode: String, Codable {
    case smartTail = "smart_tail"
    case zeroPrefetch = "zero_prefetch"
    case eager

    var description: String {
        switch self {
        case .smartTail: return "临近结尾预加载 · 最多 1 句 / 300 字"
        case .zeroPrefetch: return "极省 · 读完本句再请求下一句"
        case .eager: return "始终提前预加载 · 最多 1 句 / 300 字"
        }
    }
}

public struct QuickReadModelUsage: Codable {
    let model: String
    let estimatedSpokenChars: Int
    let actualDispatchedChars: Int
    let cacheReusedChars: Int
    let pendingPrefetchChars: Int

    var summary: String {
        "\(model) · 预计 \(estimatedSpokenChars) · 已发送 \(actualDispatchedChars) · 缓存复用 \(cacheReusedChars) · 待播预取 \(pendingPrefetchChars)"
    }
}

public struct QuickReadPanelState: Codable {
    public var stateRevision: UInt64
    public var requestId: String?
    public var stateSeq: UInt64
    public var lifecycle: String
    public var cloudPrefetchMode: CloudPrefetchMode
    public var paidCloud: Bool
    public var estimatedSpokenChars: Int
    public var actualDispatchedChars: Int
    public var cacheReusedChars: Int
    public var pendingPrefetchChars: Int
    public var modelUsage: [QuickReadModelUsage]
    public var status: String // "idle" | "extracting" | "loading_model" | "playing" | "paused" | "finished_reply" | "awaiting_cloud_confirm" | "error"
    public var sourceLabel: String
    public var engineBadge: String
    public var voiceId: String
    public var localOnly: Bool
    public var currentClause: String
    public var clauseIndex: Int
    public var totalClauses: Int
    public var rate: Double
    public var skipCodeBlocks: Bool
    public var hasNextReply: Bool
    public var partialWarning: Bool
    public var pendingCloudChars: Int
    public var errorCode: String?
    public var errorMessage: String?
    public var canRetry: Bool
    public var canSkip: Bool
    public var canReadClipboard: Bool
    public var clipboardCharEstimate: Int
    public var clipboardAgeSec: Double?
    public var selectionBubbleMode: String // "off" | "ai_apps_only" | "all_apps"
    public var earconEnabled: Bool

    public static let initial = QuickReadPanelState(
        stateRevision: 0,
        requestId: nil,
        stateSeq: 0,
        lifecycle: "cancelled",
        cloudPrefetchMode: .smartTail,
        paidCloud: false,
        estimatedSpokenChars: 0,
        actualDispatchedChars: 0,
        cacheReusedChars: 0,
        pendingPrefetchChars: 0,
        modelUsage: [],
        status: "idle",
        sourceLabel: "",
        engineBadge: "默认音色",
        voiceId: "",
        localOnly: true,
        currentClause: "",
        clauseIndex: 0,
        totalClauses: 0,
        rate: 1.0,
        skipCodeBlocks: true,
        hasNextReply: false,
        partialWarning: false,
        pendingCloudChars: 0,
        errorCode: nil,
        errorMessage: nil,
        canRetry: false,
        canSkip: false,
        canReadClipboard: false,
        clipboardCharEstimate: 0,
        clipboardAgeSec: nil,
        selectionBubbleMode: "all_apps",
        earconEnabled: true
    )
}

struct SelectionFingerprint {
    let anchor: AXUIElement
    let selectedRange: CFRange?
    let markers: AnyObject?
    let contentRevision: Int
    var hasBaselineText: Bool = false

    func hasRangeDelta(from previous: Self) -> Bool {
        guard CFEqual(anchor, previous.anchor) else { return false }
        if let selectedRange, let before = previous.selectedRange {
            return selectedRange.location != before.location || selectedRange.length != before.length
        }
        if let markers, let before = previous.markers { return !CFEqual(markers, before) }
        if hasBaselineText && previous.hasBaselineText {
            return contentRevision != previous.contentRevision
        }
        return false
    }

    func differs(from previous: Self) -> Bool {
        !CFEqual(anchor, previous.anchor) || hasRangeDelta(from: previous) || contentRevision != previous.contentRevision
    }
}

struct SelectionActionSnapshot {
    let id = UUID()
    let pid: pid_t
    let bundleId: String
    let appName: String
    let text: String
    let window: AXUIElement
    let fingerprint: SelectionFingerprint
    let geometry: SelectionToolbarGeometry
    let windowFrame: CGRect?
    let cursor: CGPoint
    let capturedAt = Date()
    let gesture: SelectionGesture
    let menu: SelectionMenuState
    let sourcePrivacy: QuickReadSourcePrivacy
    var allowCursorFallback: Bool = false

    var anchor: AXUIElement { fingerprint.anchor }
    var selectedRange: CFRange? { fingerprint.selectedRange }
    var bounds: CGRect? { geometry.selection ?? geometry.lines.first }
}

enum SelectionAction: Int, CaseIterable {
    case explain, copy, translate, summarize, selection, fromHere, more, disableApp

    init?(settingKey: String) {
        switch settingKey {
        case "explain": self = .explain
        case "copy": self = .copy
        case "translate": self = .translate
        case "summarize": self = .summarize
        case "selection": self = .selection
        case "from_here": self = .fromHere
        default: return nil
        }
    }
}

struct GeminiPromptTemplates: Codable {
    var explain = QuickActionRouter.explain
    var translate = QuickActionRouter.discuss
    var summarize = QuickActionRouter.summarize

    private enum CodingKeys: String, CodingKey {
        case explain, translate, summarize
    }

    private static let legacyPrompts: [CodingKeys: Set<String>] = [
        .explain: [
            "请用通俗易懂的中文解释下面这段内容：",
            "请直接用简体中文解释下面内容，不要寒暄或复述问题。先用一句大白话说明它是什么、解决什么问题，必要时举一个简短例子（尽量控制在 120 字内）。",
        ],
        .translate: [
            "请将下面这段内容翻译成自然流畅的中文（如果原文已是中文，则翻译成自然地道的英文）：",
            "请基于下面的原文和参考译文，直接用简体中文进一步解释（不要寒暄）。先给直接结论，再说明关键语境或容易忽略的细节。",
        ],
        .summarize: [
            "请用简洁清晰的要点总结下面这段内容的核心意思：",
            "请直接用简体中文总结下面内容，不要寒暄或复述问题。第一句先给核心结论，下面列最多 3 条不重复的关键要点，保留重要数字、条件和否定含义；如果原文很短，只用一句话总结。",
        ],
    ]

    init() {}

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        func pick(_ key: CodingKeys, fallback: String) throws -> String {
            guard let value = try values.decodeIfPresent(String.self, forKey: key),
                  Self.legacyPrompts[key]?.contains(value) != true,
                  !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return fallback }
            return value
        }
        explain = try pick(.explain, fallback: explain)
        translate = try pick(.translate, fallback: translate)
        summarize = try pick(.summarize, fallback: summarize)
    }
}

struct QuickReadSettings: Codable {
    static let defaultSelectionBubbleActions = ["explain", "copy", "translate", "summarize", "selection", "from_here"]

    static func normalizeSelectionBubbleActions(_ raw: [String]?) -> [String] {
        let keys = Set(raw ?? [])
        let actions = defaultSelectionBubbleActions.filter { keys.contains($0) }
        return actions.isEmpty ? defaultSelectionBubbleActions : actions
    }

    var selectionBubbleMode: String = "all_apps"
    var selectionBubbleActions: [String] = QuickReadSettings.defaultSelectionBubbleActions
    var diskCacheEnabled: Bool = true
    var quickReadHighlightColor: QuickReadHighlightColor = .blue
    var skipCodeBlocks: Bool = true
    var earconEnabled: Bool = true
    var cloudConfirmThreshold: Int = 2000
    var cloudPrefetchMode: CloudPrefetchMode = .smartTail
    var aiBundleIds: [String] = ["com.google.antigravity", "com.openai.codex", "com.deepseek.dsh", "com.anthropic.claudefordesktop"]
    var disabledBubbleBundleIds: [String] = []
    var geminiTarget: String = "auto"
    var geminiAutoSubmit: Bool = true
    var geminiPromptTemplates: GeminiPromptTemplates = GeminiPromptTemplates()

    static let `default` = QuickReadSettings()
    init() {}

    init(from decoder: Decoder) throws {
        let data = try decoder.container(keyedBy: CodingKeys.self)
        selectionBubbleMode = try data.decodeIfPresent(String.self, forKey: .selectionBubbleMode) ?? selectionBubbleMode
        selectionBubbleActions = Self.normalizeSelectionBubbleActions(
            try? data.decodeIfPresent([String].self, forKey: .selectionBubbleActions)
        )
        diskCacheEnabled = (try? data.decode(Bool.self, forKey: .diskCacheEnabled)) ?? true
        quickReadHighlightColor = (try? data.decode(QuickReadHighlightColor.self, forKey: .quickReadHighlightColor)) ?? .blue
        skipCodeBlocks = try data.decodeIfPresent(Bool.self, forKey: .skipCodeBlocks) ?? skipCodeBlocks
        earconEnabled = try data.decodeIfPresent(Bool.self, forKey: .earconEnabled) ?? earconEnabled
        cloudConfirmThreshold = try data.decodeIfPresent(Int.self, forKey: .cloudConfirmThreshold) ?? cloudConfirmThreshold
        cloudPrefetchMode = (try? data.decode(CloudPrefetchMode.self, forKey: .cloudPrefetchMode)) ?? .smartTail
        aiBundleIds = try data.decodeIfPresent([String].self, forKey: .aiBundleIds) ?? aiBundleIds
        disabledBubbleBundleIds = try data.decodeIfPresent([String].self, forKey: .disabledBubbleBundleIds) ?? disabledBubbleBundleIds
        geminiTarget = try data.decodeIfPresent(String.self, forKey: .geminiTarget) ?? geminiTarget
        geminiAutoSubmit = try data.decodeIfPresent(Bool.self, forKey: .geminiAutoSubmit) ?? geminiAutoSubmit
        geminiPromptTemplates = try data.decodeIfPresent(GeminiPromptTemplates.self, forKey: .geminiPromptTemplates) ?? geminiPromptTemplates
        if selectionBubbleMode == "manual" { selectionBubbleMode = "off" }
    }
}

public struct HotkeyRegistrationStatus: Codable {
    public let action: String
    public let shortcut: String
    public let registered: Bool
    public let osStatus: Int32
}

// MARK: - Privacy-Safe Clipboard Change Tracker
// Tracks ONLY `changeCount` and timestamp — NEVER reads clipboard text in the background.

public final class ClipboardChangeTracker {
    private let lock = NSLock()
    private var lastChangeCount: Int
    private var lastChangedAt: Date?
    private var timer: Timer?

    public init() {
        self.lastChangeCount = NSPasteboard.general.changeCount
    }

    public func start() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.timer == nil else { return }
            self.timer = Timer.scheduledTimer(withTimeInterval: 0.75, repeats: true) { [weak self] _ in
                self?.pollChangeCountOnly()
            }
            self.timer?.tolerance = 0.25
        }
    }

    public func stop() {
        DispatchQueue.main.async { [weak self] in
            self?.timer?.invalidate()
            self?.timer = nil
        }
    }

    /// Reads ONLY the integer `changeCount`, never clipboard text or data.
    public func pollChangeCountOnly() {
        let current = NSPasteboard.general.changeCount
        lock.lock()
        if current != lastChangeCount {
            lastChangeCount = current
            lastChangedAt = Date()
        }
        lock.unlock()
    }

    public func snapshot() -> (changeCount: Int, ageSec: Double?) {
        pollChangeCountOnly()
        lock.lock()
        defer { lock.unlock() }
        let age = lastChangedAt.map { max(0, Date().timeIntervalSince($0)) }
        return (lastChangeCount, age)
    }

    /// Explicit user-triggered read ONLY. Never called passively.
    public func readTextExplicitly() -> (text: String?, ageSec: Double?, changeCount: Int) {
        let snap = snapshot()
        let str = NSPasteboard.general.string(forType: .string)
        let trimmed = str?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty == true ? nil : trimmed, snap.ageSec, snap.changeCount)
    }
}

// MARK: - Event Envelope sent to Rust

public struct QuickReadNativeEvent: Codable {
    public let event: String
    public let action: String?
    public let payload: QuickReadTriggerPayload?
    public let settingKey: String?
    public let settingValue: String?
    public let voiceSelection: QuickReadVoiceSelection?
    public let serviceId: String?
    public let rate: Double?
    public let nextReplyKey: String?
    public let reason: String?
    public let explicitText: String?
    public let requestId: String?
    public let selectionToken: String?
    public let sourcePrivacy: QuickReadSourcePrivacy?

    public init(
        event: String,
        action: String? = nil,
        payload: QuickReadTriggerPayload? = nil,
        settingKey: String? = nil,
        settingValue: String? = nil,
        voiceSelection: QuickReadVoiceSelection? = nil,
        serviceId: String? = nil,
        rate: Double? = nil,
        nextReplyKey: String? = nil,
        reason: String? = nil,
        explicitText: String? = nil,
        requestId: String? = nil,
        selectionToken: String? = nil,
        sourcePrivacy: QuickReadSourcePrivacy? = nil
    ) {
        self.event = event
        self.action = action
        self.payload = payload
        self.settingKey = settingKey
        self.settingValue = settingValue
        self.voiceSelection = voiceSelection
        self.serviceId = serviceId
        self.rate = rate
        self.nextReplyKey = nextReplyKey
        self.reason = reason
        self.explicitText = explicitText
        self.requestId = requestId
        self.selectionToken = selectionToken
        self.sourcePrivacy = sourcePrivacy
    }
}
