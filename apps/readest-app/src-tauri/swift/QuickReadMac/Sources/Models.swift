import AppKit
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

public struct ExtractedBlock: Codable, Equatable {
    public let kind: QuickReadBlockKind
    public let text: String
    public let isCodeBlock: Bool
    /// UTF-16 offset in the raw turn snapshot (for debugging / verification).
    public let startUtf16: Int
    public let endUtf16: Int

    public init(
        kind: QuickReadBlockKind,
        text: String,
        isCodeBlock: Bool = false,
        startUtf16: Int = 0,
        endUtf16: Int = 0
    ) {
        self.kind = kind
        self.text = text
        self.isCodeBlock = isCodeBlock
        self.startUtf16 = startUtf16
        self.endUtf16 = endUtf16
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

public struct QuickReadTriggerPayload: Codable {
    public let requestId: String
    public let mode: QuickReadMode
    public let sourceKind: QuickReadSourceKind
    public let sourceBundleId: String
    public let sourceAppName: String
    public let extractorName: String
    public let text: String
    public let blocks: [ExtractedBlock]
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
        text: String = "",
        blocks: [ExtractedBlock] = [],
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
        self.sourceBundleId = sourceBundleId
        self.sourceAppName = sourceAppName
        self.extractorName = extractorName
        self.text = text
        self.blocks = blocks
        self.charCount = charCount ?? text.count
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

public struct QuickReadVoiceOption: Codable {
    public let id: String
    public let engine: String
    public let label: String
    public let localOnly: Bool
    public let isDefault: Bool
    public let isFavorite: Bool
}

public struct QuickReadPanelState: Codable {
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
    public var orbVisible: Bool
    public var selectionBubbleMode: String // "off" | "ai_apps_only" | "manual"
    public var earconEnabled: Bool

    public static let initial = QuickReadPanelState(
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
        orbVisible: true,
        selectionBubbleMode: "off",
        earconEnabled: true
    )
}

public struct QuickReadSettings: Codable {
    public var orbVisible: Bool
    public var selectionBubbleMode: String // "off" | "ai_apps_only" | "manual"
    public var skipCodeBlocks: Bool
    public var earconEnabled: Bool
    public var cloudConfirmThreshold: Int
    public var aiBundleIds: [String]

    public static let `default` = QuickReadSettings(
        orbVisible: true,
        selectionBubbleMode: "off",
        skipCodeBlocks: true,
        earconEnabled: true,
        cloudConfirmThreshold: 2000,
        aiBundleIds: [
            "com.google.antigravity",
            "com.openai.codex",
            "com.deepseek.dsh",
            "com.anthropic.claudefordesktop",
        ]
    )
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
    public let voiceId: String?
    public let engine: String?
    public let rate: Double?
    public let nextReplyKey: String?
    public let reason: String?

    public init(
        event: String,
        action: String? = nil,
        payload: QuickReadTriggerPayload? = nil,
        settingKey: String? = nil,
        settingValue: String? = nil,
        voiceId: String? = nil,
        engine: String? = nil,
        rate: Double? = nil,
        nextReplyKey: String? = nil,
        reason: String? = nil
    ) {
        self.event = event
        self.action = action
        self.payload = payload
        self.settingKey = settingKey
        self.settingValue = settingValue
        self.voiceId = voiceId
        self.engine = engine
        self.rate = rate
        self.nextReplyKey = nextReplyKey
        self.reason = reason
    }
}
