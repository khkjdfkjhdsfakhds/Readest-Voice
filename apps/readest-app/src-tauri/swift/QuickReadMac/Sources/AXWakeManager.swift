import ApplicationServices
import Foundation

// MARK: - Accessibility Wake Routing, State Tracking & Controller

public extension AXExtractionRules {
    static let chromiumPWABases: [String] = [
        "com.google.Chrome",
        "com.google.Chrome.canary",
        "com.google.Chrome.beta",
        "com.google.Chrome.dev",
        "com.microsoft.edgemac",
        "com.microsoft.edgemac.Beta",
        "com.microsoft.edgemac.Dev",
        "com.microsoft.edgemac.Canary",
        "com.brave.Browser",
        "com.brave.Browser.beta",
        "com.brave.Browser.nightly",
        "org.chromium.Chromium",
        "com.vivaldi.Vivaldi",
        "com.operasoftware.Opera",
        "com.operasoftware.OperaGX",
        "com.operasoftware.OperaAir",
    ]

    private static let chromiumPWAPrefixes: [String] = chromiumPWABases.map { "\($0).app." }

    static func isChromiumPWABundle(_ bundleId: String) -> Bool {
        for prefix in chromiumPWAPrefixes where bundleId.hasPrefix(prefix) {
            let suffix = bundleId.dropFirst(prefix.count)
            return !suffix.isEmpty && !suffix.contains(where: { $0.isWhitespace })
        }
        return false
    }

    static func accessibilityWakeAttributes(for bundleId: String) -> [String] {
        if knownElectronBundles.contains(bundleId) {
            return ["AXEnhancedUserInterface", "AXManualAccessibility"]
        }
        if knownBrowserBundles.contains(bundleId) || isChromiumPWABundle(bundleId) {
            return ["AXEnhancedUserInterface"]
        }
        return []
    }

    static func accessibilityWakeAttribute(for bundleId: String) -> String? {
        accessibilityWakeAttributes(for: bundleId).first
    }
}

public enum AXWakeAttemptPriority: Int, Comparable, Equatable {
    case prewarm = 0
    case runtimeRewake = 1
    case toolbarRetry = 2
    case activeExtraction = 3

    public static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.rawValue < rhs.rawValue
    }
}

public enum AXWakeBeginDecision: Equatable {
    case start(generation: UInt64)
    case waitInFlight(generation: UInt64)
    case skip(verified: Bool)
}

/// Monotonic-clock single-flight per-PID wake tracker.
/// The internal lock ONLY guards in-memory state transitions and NEVER wraps AX IPC or sleeps.
public final class AXWakeStateTracker {
    private final class Waiter {
        let semaphore = DispatchSemaphore(value: 0)
    }

    private struct Entry {
        var generation: UInt64 = 0
        var inFlight = false
        var inFlightGeneration: UInt64 = 0
        var inFlightPriority: AXWakeAttemptPriority = .prewarm
        var inFlightWaiters: [Waiter] = []
        var lastAttemptUptime: TimeInterval?
        var lastVerifiedUptime: TimeInterval?
        var lastRuntimeRewakeUptime: TimeInterval?
        var verified = false
    }

    private let lock = NSLock()
    private var entries: [pid_t: Entry] = [:]
    private let now: () -> TimeInterval

    public init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.now = now
    }

    public func isVerified(pid: pid_t) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return entries[pid]?.verified ?? false
    }

    public func isInFlight(pid: pid_t) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return entries[pid]?.inFlight ?? false
    }

    public func invalidateVerification(pid: pid_t) {
        lock.lock()
        defer { lock.unlock() }
        guard var entry = entries[pid] else { return }
        entry.verified = false
        entry.lastVerifiedUptime = nil
        entries[pid] = entry
    }

    public func beginAttempt(pid: pid_t, priority: AXWakeAttemptPriority) -> AXWakeBeginDecision {
        lock.lock()
        defer { lock.unlock() }

        let currentUptime = now()
        pruneStaleEntriesLocked(currentUptime: currentUptime)

        var entry = entries[pid] ?? Entry()
        if entry.inFlight {
            if priority == .activeExtraction {
                return .waitInFlight(generation: entry.inFlightGeneration)
            }
            return .skip(verified: entry.verified)
        }

        switch priority {
        case .prewarm:
            if entry.verified {
                if let verifiedAt = entry.lastVerifiedUptime, currentUptime - verifiedAt < 8.0 {
                    return .skip(verified: true)
                }
            } else if let attemptedAt = entry.lastAttemptUptime, currentUptime - attemptedAt < 1.5 {
                return .skip(verified: false)
            }
        case .runtimeRewake:
            if let rewokeAt = entry.lastRuntimeRewakeUptime, currentUptime - rewokeAt < 10.0 {
                return .skip(verified: entry.verified)
            }
        case .toolbarRetry:
            if entry.verified {
                return .skip(verified: true)
            }
            if let attemptedAt = entry.lastAttemptUptime, currentUptime - attemptedAt < 0.12 {
                return .skip(verified: false)
            }
        case .activeExtraction:
            break
        }

        return startLocked(&entry, pid: pid, priority: priority, currentUptime: currentUptime)
    }

    public func waitForGeneration(pid: pid_t, generation: UInt64, timeout: TimeInterval) -> Bool {
        lock.lock()
        guard var entry = entries[pid], entry.inFlight, entry.inFlightGeneration == generation else {
            lock.unlock()
            return true
        }
        let waiter = Waiter()
        entry.inFlightWaiters.append(waiter)
        entries[pid] = entry
        lock.unlock()

        let result = waiter.semaphore.wait(timeout: .now() + max(0, timeout))
        if result == .timedOut {
            lock.lock()
            if var current = entries[pid] {
                current.inFlightWaiters.removeAll { $0 === waiter }
                entries[pid] = current
            }
            lock.unlock()
            return false
        }
        return true
    }

    public func supersedeAndStartAttempt(
        pid: pid_t,
        waitedGeneration: UInt64,
        priority: AXWakeAttemptPriority
    ) -> AXWakeBeginDecision {
        var waitersToSignal: [Waiter] = []
        let decision: AXWakeBeginDecision = {
            lock.lock()
            defer { lock.unlock() }

            let currentUptime = now()
            var entry = entries[pid] ?? Entry()

            if entry.inFlight, entry.inFlightGeneration != waitedGeneration, entry.inFlightPriority >= priority {
                return .waitInFlight(generation: entry.inFlightGeneration)
            }
            if !entry.inFlight && entry.verified {
                return .skip(verified: true)
            }

            waitersToSignal = entry.inFlightWaiters
            entry.inFlightWaiters.removeAll()
            return startLocked(&entry, pid: pid, priority: priority, currentUptime: currentUptime)
        }()

        waitersToSignal.forEach { $0.semaphore.signal() }
        return decision
    }

    @discardableResult
    public func finishAttempt(pid: pid_t, generation: UInt64, verified: Bool) -> Bool {
        let waitersToSignal: [Waiter]
        do {
            lock.lock()
            defer { lock.unlock() }
            guard var entry = entries[pid], entry.inFlight, entry.inFlightGeneration == generation else {
                return false
            }
            entry.inFlight = false
            entry.verified = verified
            if verified {
                entry.lastVerifiedUptime = now()
            }
            waitersToSignal = entry.inFlightWaiters
            entry.inFlightWaiters.removeAll()
            entries[pid] = entry
        }
        waitersToSignal.forEach { $0.semaphore.signal() }
        return true
    }

    private func startLocked(
        _ entry: inout Entry,
        pid: pid_t,
        priority: AXWakeAttemptPriority,
        currentUptime: TimeInterval
    ) -> AXWakeBeginDecision {
        entry.generation &+= 1
        entry.inFlight = true
        entry.inFlightGeneration = entry.generation
        entry.inFlightPriority = priority
        entry.lastAttemptUptime = currentUptime
        if priority == .runtimeRewake {
            entry.lastRuntimeRewakeUptime = currentUptime
        }
        entries[pid] = entry
        return .start(generation: entry.generation)
    }

    private func pruneStaleEntriesLocked(currentUptime: TimeInterval) {
        guard entries.count > 64 else { return }
        entries = entries.filter {
            $0.value.inFlight || (currentUptime - ($0.value.lastAttemptUptime ?? 0)) < 3600
        }
    }
}

public struct AXVisibleBoundsDropTracker {
    public private(set) var consecutiveMissingTicks = 0
    private var lastEmissionByPid: [pid_t: TimeInterval] = [:]
    public let thresholdTicks: Int
    public let cooldownSeconds: TimeInterval

    public init(thresholdTicks: Int = 5, cooldownSeconds: TimeInterval = 10.0) {
        self.thresholdTicks = thresholdTicks
        self.cooldownSeconds = cooldownSeconds
    }

    public mutating func resetCounter() {
        consecutiveMissingTicks = 0
    }

    public mutating func recordTick(
        pid: pid_t,
        allowFollowHighlight: Bool,
        visibleBoundsMissing: Bool,
        now: TimeInterval
    ) -> Bool {
        guard allowFollowHighlight, visibleBoundsMissing else {
            consecutiveMissingTicks = 0
            return false
        }
        consecutiveMissingTicks += 1
        guard consecutiveMissingTicks >= thresholdTicks else { return false }
        if let last = lastEmissionByPid[pid], now - last < cooldownSeconds {
            return false
        }
        lastEmissionByPid[pid] = now
        consecutiveMissingTicks = 0
        return true
    }
}

public enum AXWakeSetResult: Equatable {
    case success
    case unsupported
    case failed
}

public struct AXWakeBackend {
    public var setMessagingTimeout: (_ pid: pid_t, _ timeout: Float) -> Void
    public var setAttribute: (_ pid: pid_t, _ attribute: String, _ value: Bool, _ timeout: Float) -> AXWakeSetResult
    public var readBoolAttribute: (_ pid: pid_t, _ attribute: String, _ timeout: Float) -> Bool?
    public var hasWebAreaChildren: (_ pid: pid_t, _ timeout: Float) -> Bool?
    public var sleep: (_ seconds: TimeInterval) -> Void

    public init(
        setMessagingTimeout: @escaping (_ pid: pid_t, _ timeout: Float) -> Void,
        setAttribute: @escaping (_ pid: pid_t, _ attribute: String, _ value: Bool, _ timeout: Float) -> AXWakeSetResult,
        readBoolAttribute: @escaping (_ pid: pid_t, _ attribute: String, _ timeout: Float) -> Bool?,
        hasWebAreaChildren: @escaping (_ pid: pid_t, _ timeout: Float) -> Bool?,
        sleep: @escaping (_ seconds: TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }
    ) {
        self.setMessagingTimeout = setMessagingTimeout
        self.setAttribute = setAttribute
        self.readBoolAttribute = readBoolAttribute
        self.hasWebAreaChildren = hasWebAreaChildren
        self.sleep = sleep
    }

    public static let noop = AXWakeBackend(
        setMessagingTimeout: { _, _ in },
        setAttribute: { _, _, _, _ in .failed },
        readBoolAttribute: { _, _, _ in nil },
        hasWebAreaChildren: { _, _ in nil },
        sleep: { _ in }
    )
}

public final class AXWakeController {
    public let wakeQueue = DispatchQueue(label: "com.readest.voice.quickread.axwake", qos: .userInitiated)
    public let tracker: AXWakeStateTracker
    private let now: () -> TimeInterval
    private let backendProvider: (pid_t) -> AXWakeBackend

    public init(
        now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        backendProvider: @escaping (pid_t) -> AXWakeBackend
    ) {
        self.now = now
        self.tracker = AXWakeStateTracker(now: now)
        self.backendProvider = backendProvider
    }

    public func prewarmSelection(pid: pid_t, bundleId: String) {
        scheduleBackgroundWake(pid: pid, bundleId: bundleId, priority: .prewarm, budget: 0.45)
    }

    public func toolbarOnAccess(pid: pid_t, bundleId: String) {
        scheduleBackgroundWake(pid: pid, bundleId: bundleId, priority: .prewarm, budget: 0.45)
    }

    public func scheduleRuntimeRewake(pid: pid_t, bundleId: String) {
        scheduleBackgroundWake(pid: pid, bundleId: bundleId, priority: .runtimeRewake, budget: 0.60)
    }

    public func evaluateWebBoundsWarmupRetry(
        pid: pid_t,
        bundleId: String,
        allowWarmupRetry: Bool,
        backend: AXWakeBackend? = nil
    ) -> Bool {
        guard allowWarmupRetry else { return false }
        let attrs = AXExtractionRules.accessibilityWakeAttributes(for: bundleId)
        guard !attrs.isEmpty else { return false }

        let activeBackend = backend ?? backendProvider(pid)
        let enhanced = activeBackend.readBoolAttribute(pid, "AXEnhancedUserInterface", 0.035)
        if enhanced == false {
            tracker.invalidateVerification(pid: pid)
        } else if enhanced == true && tracker.isVerified(pid: pid) {
            return false
        }

        // Schedule async retry on wakeQueue without burning cooldown if already in flight.
        scheduleBackgroundWake(pid: pid, bundleId: bundleId, priority: .toolbarRetry, budget: 0.35)
        return true
    }

    @discardableResult
    public func ensureAccessibilityAwake(
        pid: pid_t,
        bundleId: String,
        deadlineUptime: TimeInterval,
        restoreTimeout: Float = 0,
        backend: AXWakeBackend? = nil
    ) -> Bool {
        let attrs = AXExtractionRules.accessibilityWakeAttributes(for: bundleId)
        guard !attrs.isEmpty else { return true }

        let activeBackend = backend ?? backendProvider(pid)
        defer { activeBackend.setMessagingTimeout(pid, restoreTimeout) }

        if tracker.isVerified(pid: pid) {
            if quickReadbackVerified(pid: pid, attributes: attrs, deadlineUptime: deadlineUptime, backend: activeBackend) {
                return true
            }
            tracker.invalidateVerification(pid: pid)
        }

        var decision = tracker.beginAttempt(pid: pid, priority: .activeExtraction)
        while case .waitInFlight(let waitedGen) = decision {
            let remaining = deadlineUptime - now()
            guard remaining > 0 else { return false }
            _ = tracker.waitForGeneration(pid: pid, generation: waitedGen, timeout: min(remaining, 0.25))

            if tracker.isVerified(pid: pid) {
                if quickReadbackVerified(pid: pid, attributes: attrs, deadlineUptime: deadlineUptime, backend: activeBackend) {
                    return true
                }
                tracker.invalidateVerification(pid: pid)
            }

            decision = tracker.supersedeAndStartAttempt(pid: pid, waitedGeneration: waitedGen, priority: .activeExtraction)
            if case .skip(let verified) = decision {
                return verified
            }
        }

        guard case .start(let generation) = decision else {
            return tracker.isVerified(pid: pid)
        }

        let ok = performWakeCycle(
            pid: pid,
            attributes: attrs,
            deadlineUptime: deadlineUptime,
            allowPulses: true,
            backend: activeBackend,
            restoreTimeout: restoreTimeout
        )
        _ = tracker.finishAttempt(pid: pid, generation: generation, verified: ok)
        return ok
    }

    private func scheduleBackgroundWake(
        pid: pid_t,
        bundleId: String,
        priority: AXWakeAttemptPriority,
        budget: TimeInterval
    ) {
        let attrs = AXExtractionRules.accessibilityWakeAttributes(for: bundleId)
        guard !attrs.isEmpty else { return }
        guard case .start(let generation) = tracker.beginAttempt(pid: pid, priority: priority) else { return }

        wakeQueue.async { [weak self] in
            guard let self else { return }
            let backend = self.backendProvider(pid)
            let deadline = self.now() + budget
            let ok = self.performWakeCycle(
                pid: pid,
                attributes: attrs,
                deadlineUptime: deadline,
                allowPulses: priority == .runtimeRewake,
                backend: backend,
                restoreTimeout: 0
            )
            _ = self.tracker.finishAttempt(pid: pid, generation: generation, verified: ok)
        }
    }

    private func quickReadbackVerified(
        pid: pid_t,
        attributes: [String],
        deadlineUptime: TimeInterval,
        backend: AXWakeBackend
    ) -> Bool {
        let rem = deadlineUptime - now()
        guard rem > 0 else { return false }
        let timeout = Float(min(0.12, max(0.015, rem)))
        guard backend.readBoolAttribute(pid, "AXEnhancedUserInterface", timeout) == true else {
            return false
        }
        if attributes.contains("AXManualAccessibility") {
            let webRem = deadlineUptime - now()
            guard webRem > 0 else { return false }
            if backend.hasWebAreaChildren(pid, Float(min(0.12, max(0.015, webRem)))) == false {
                return false
            }
        }
        return true
    }

    private func performWakeCycle(
        pid: pid_t,
        attributes: [String],
        deadlineUptime: TimeInterval,
        allowPulses: Bool,
        backend: AXWakeBackend,
        restoreTimeout: Float
    ) -> Bool {
        defer { backend.setMessagingTimeout(pid, restoreTimeout) }
        guard now() < deadlineUptime else { return false }

        func callTimeout(cap: TimeInterval) -> Float {
            Float(min(cap, max(0.015, deadlineUptime - now())))
        }

        let isElectron = attributes.contains("AXManualAccessibility")
        if !isElectron {
            if backend.readBoolAttribute(pid, "AXEnhancedUserInterface", callTimeout(cap: 0.12)) == true {
                return true
            }
            guard now() < deadlineUptime else { return false }
            let setRes = backend.setAttribute(pid, "AXEnhancedUserInterface", true, callTimeout(cap: 0.15))
            if now() < deadlineUptime,
               backend.readBoolAttribute(pid, "AXEnhancedUserInterface", callTimeout(cap: 0.12)) == true {
                return true
            }
            guard allowPulses, setRes != .unsupported else { return false }
            for pulse in [0.05, 0.10] {
                let rem = deadlineUptime - now()
                guard rem > 0.005 else { break }
                backend.sleep(min(pulse, rem))
                guard now() < deadlineUptime else { break }
                if backend.readBoolAttribute(pid, "AXEnhancedUserInterface", callTimeout(cap: 0.12)) == true {
                    return true
                }
            }
            return false
        }

        // Electron apps: write AXEnhancedUserInterface FIRST, verify readback, and write AXManualAccessibility
        // without treating unsupported AXManualAccessibility errors as failure.
        var enhanced = backend.readBoolAttribute(pid, "AXEnhancedUserInterface", callTimeout(cap: 0.12))
        var enhancedSupported = (enhanced != nil)
        if enhanced != true, now() < deadlineUptime {
            let enhancedRes = backend.setAttribute(pid, "AXEnhancedUserInterface", true, callTimeout(cap: 0.15))
            if enhancedRes != .unsupported {
                enhancedSupported = true
            }
            if now() < deadlineUptime,
               let readBack = backend.readBoolAttribute(pid, "AXEnhancedUserInterface", callTimeout(cap: 0.12)) {
                enhanced = readBack
                enhancedSupported = true
            }
        }

        var manualSucceeded = false
        if now() < deadlineUptime {
            let manualRes = backend.setAttribute(pid, "AXManualAccessibility", true, callTimeout(cap: 0.15))
            manualSucceeded = (manualRes == .success)
        }

        func checkElectronReady(refreshEnhanced: Bool) -> Bool {
            if refreshEnhanced, enhanced != true, now() < deadlineUptime {
                if enhancedSupported {
                    let res = backend.setAttribute(pid, "AXEnhancedUserInterface", true, callTimeout(cap: 0.15))
                    if res != .unsupported { enhancedSupported = true }
                }
                if now() < deadlineUptime,
                   let readBack = backend.readBoolAttribute(pid, "AXEnhancedUserInterface", callTimeout(cap: 0.12)) {
                    enhanced = readBack
                    enhancedSupported = true
                }
            }

            let webChildren = now() < deadlineUptime ? backend.hasWebAreaChildren(pid, callTimeout(cap: 0.15)) : nil
            let webReady = (webChildren == nil || webChildren == true)

            if enhanced == true {
                return webReady
            }
            if enhanced == false {
                // Never short-circuit on AXWebArea children alone while AXEnhancedUserInterface == false.
                return false
            }
            // enhanced == nil: only fall back to manualSucceeded when AXEnhancedUserInterface is truly unsupported.
            if !enhancedSupported && manualSucceeded && webChildren == true {
                return true
            }
            return false
        }

        if checkElectronReady(refreshEnhanced: false) {
            return true
        }
        guard allowPulses else { return false }

        for pulse in [0.05, 0.10, 0.15] {
            let rem = deadlineUptime - now()
            guard rem > 0.005 else { break }
            backend.sleep(min(pulse, rem))
            guard now() < deadlineUptime else { break }
            if checkElectronReady(refreshEnhanced: true) {
                return true
            }
        }
        return false
    }
}
