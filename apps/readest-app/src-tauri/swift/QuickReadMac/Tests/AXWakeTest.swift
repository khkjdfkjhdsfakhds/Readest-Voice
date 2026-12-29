import ApplicationServices
import CoreGraphics
import Foundation

func assertWakeEq<T: Equatable>(_ actual: T, _ expected: T, _ msg: String, line: UInt = #line) {
    if actual != expected {
        fputs("FAIL [\(line)] \(msg): expected \(expected), got \(actual)\n", stderr)
        exit(1)
    }
}

func assertWakeTrue(_ cond: Bool, _ msg: String, line: UInt = #line) {
    if !cond {
        fputs("FAIL [\(line)] \(msg)\n", stderr)
        exit(1)
    }
}

@main
struct AXWakeTestRunner {
    static func main() {
        testWakeAttributesAndPWABundles()
        testWakeStateTrackerCooldownsAndStaleRace()
        testVisibleBoundsDropTracker()
        testT01CodexUnsupportedManualStillWakesEnhanced()
        testElectronDoesNotShortCircuitWhileEnhancedFalse()
        testBrowserReversionAndDeadlineTimeoutRestoration()
        testT02CrossQueueStalePrewarmRace()
        testAXExtractorConcurrentInitAccess()
        testT03ToolbarRetryExhaustionPreservesCursorFallback()
        testToolbarRetryDoesNotDuplicateInFlightWakeAndDeadlineClipped()
        testCoordinatorVisibleBoundsMissingHook()
        print("ALL QuickReadMac AXWake tests PASSED!")
    }

    private static func testWakeAttributesAndPWABundles() {
        // Electron hosts: AXEnhancedUserInterface MUST come first before AXManualAccessibility
        for electron in ["com.openai.codex", "com.google.antigravity", "com.deepseek.dsh", "com.anthropic.claudefordesktop"] {
            assertWakeEq(
                AXExtractionRules.accessibilityWakeAttributes(for: electron),
                ["AXEnhancedUserInterface", "AXManualAccessibility"],
                "\(electron) must prioritize AXEnhancedUserInterface then AXManualAccessibility"
            )
            assertWakeEq(
                AXExtractionRules.accessibilityWakeAttributes(for: electron).first,
                "AXEnhancedUserInterface",
                "\(electron) first wake attribute must be AXEnhancedUserInterface"
            )
        }

        // Standard browsers
        for browser in [
            "com.google.Chrome", "com.google.Chrome.canary", "com.google.Chrome.beta", "com.google.Chrome.dev",
            "com.microsoft.edgemac", "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev", "com.microsoft.edgemac.Canary",
            "com.brave.Browser", "com.brave.Browser.beta", "com.brave.Browser.nightly",
            "company.thebrowser.Browser", "company.thebrowser.dia",
            "org.chromium.Chromium", "com.vivaldi.Vivaldi",
            "com.operasoftware.Opera", "com.operasoftware.OperaGX", "com.operasoftware.OperaAir",
            "ai.perplexity.comet", "com.openai.atlas",
            "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition", "org.mozilla.nightly", "app.zen-browser.zen",
        ] {
            assertWakeEq(
                AXExtractionRules.accessibilityWakeAttributes(for: browser),
                ["AXEnhancedUserInterface"],
                "\(browser) must wake via AXEnhancedUserInterface"
            )
        }

        // All 16 allowed Chromium PWA bases with non-empty suffix
        let pwaBases = [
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
        for base in pwaBases {
            let pwa = "\(base).app.kjgfgldnnfoeklkmfkjfagphfepbbdan"
            assertWakeEq(
                AXExtractionRules.accessibilityWakeAttributes(for: pwa),
                ["AXEnhancedUserInterface"],
                "PWA \(pwa) must derive AXEnhancedUserInterface"
            )
            // Malformed / invalid PWA suffixes must be rejected
            assertWakeEq(AXExtractionRules.accessibilityWakeAttributes(for: "\(base).app."), [], "\(base).app. empty suffix must fail")
            assertWakeEq(AXExtractionRules.accessibilityWakeAttributes(for: "\(base).app"), [], "\(base).app missing dot+suffix must fail")
            assertWakeEq(AXExtractionRules.accessibilityWakeAttributes(for: "\(base).app.   "), [], "\(base).app. whitespace suffix must fail")
            assertWakeEq(AXExtractionRules.accessibilityWakeAttributes(for: "\(base).helper"), [], "\(base).helper must fail")
        }

        // Non-Chromium browsers & native apps must NOT match .app.<suffix> or force wake
        for nonWake in [
            "org.mozilla.firefox.app.abc123",
            "app.zen-browser.zen.app.abc123",
            "company.thebrowser.Browser.app.abc123",
            "com.apple.Safari",
            "com.tencent.qq",
            "com.apple.TextEdit",
            "com.google.GeminiMacOS",
            "com.microsoft.Word",
            "",
        ] {
            assertWakeEq(AXExtractionRules.accessibilityWakeAttributes(for: nonWake), [], "\(nonWake) must return []")
        }
    }

    private static func testWakeStateTrackerCooldownsAndStaleRace() {
        var now: TimeInterval = 100.0
        let tracker = AXWakeStateTracker(now: { now })
        let pid: pid_t = 4242

        // 1. Prewarm starts at t=100, single-flight blocks duplicate prewarm
        let d1 = tracker.beginAttempt(pid: pid, priority: .prewarm)
        guard case .start(let gen1) = d1 else {
            assertWakeTrue(false, "Expected initial prewarm to start, got \(d1)")
            return
        }
        assertWakeTrue(tracker.isInFlight(pid: pid), "PID must be in-flight")
        assertWakeEq(tracker.beginAttempt(pid: pid, priority: .prewarm), .skip(verified: false),
                     "Concurrent prewarm must skip while in flight")

        // Finish gen1 as unverified -> 1.5s unverified cooldown
        assertWakeTrue(tracker.finishAttempt(pid: pid, generation: gen1, verified: false), "gen1 completion accepted")
        now = 101.0 // +1.0s < 1.5s
        assertWakeEq(tracker.beginAttempt(pid: pid, priority: .prewarm), .skip(verified: false),
                     "Unverified prewarm must honor 1.5s cooldown")
        now = 101.6 // +1.6s >= 1.5s
        guard case .start(let gen2) = tracker.beginAttempt(pid: pid, priority: .prewarm) else {
            assertWakeTrue(false, "Prewarm should retry after 1.5s cooldown")
            return
        }
        assertWakeTrue(tracker.finishAttempt(pid: pid, generation: gen2, verified: true), "gen2 verified")
        assertWakeTrue(tracker.isVerified(pid: pid), "PID must now be verified")

        // Verified prewarm honors 8.0s keep-alive cooldown
        now = 109.0 // +7.4s < 8.0s
        assertWakeEq(tracker.beginAttempt(pid: pid, priority: .prewarm), .skip(verified: true),
                     "Verified prewarm must honor 8.0s keep-alive cooldown")
        now = 110.0 // +8.4s >= 8.0s
        guard case .start(let gen3) = tracker.beginAttempt(pid: pid, priority: .prewarm) else {
            assertWakeTrue(false, "Verified prewarm should allow keep-alive after 8.0s")
            return
        }

        // T02 state machine core: stale gen3 finishing AFTER newer activeExtraction gen4 must NOT overwrite verified=true
        assertWakeEq(tracker.beginAttempt(pid: pid, priority: .activeExtraction), .waitInFlight(generation: gen3),
                     "Active extraction should observe in-flight prewarm")
        guard case .start(let gen4) = tracker.supersedeAndStartAttempt(pid: pid, waitedGeneration: gen3, priority: .activeExtraction) else {
            assertWakeTrue(false, "Active extraction must supersede hung prewarm")
            return
        }
        now = 110.2
        assertWakeTrue(tracker.finishAttempt(pid: pid, generation: gen4, verified: true), "gen4 active extraction completes verified")
        assertWakeTrue(tracker.isVerified(pid: pid), "PID must be verified after gen4")

        // Slow stale gen3 finally completes with verified=false!
        now = 112.0
        assertWakeTrue(!tracker.finishAttempt(pid: pid, generation: gen3, verified: false),
                       "Stale gen3 completion MUST be rejected")
        assertWakeTrue(tracker.isVerified(pid: pid), "Stale gen3 must NOT overwrite verified == true")

        // Runtime re-wake cooldown >= 10s
        guard case .start(let gen5) = tracker.beginAttempt(pid: pid, priority: .runtimeRewake) else {
            assertWakeTrue(false, "First runtime rewake should start")
            return
        }
        assertWakeTrue(tracker.finishAttempt(pid: pid, generation: gen5, verified: true), "gen5 completed")
        now = 121.0 // +9.0s < 10.0s
        assertWakeEq(tracker.beginAttempt(pid: pid, priority: .runtimeRewake), .skip(verified: true),
                     "Runtime rewake must honor >= 10.0s cooldown")
        now = 122.1 // +10.1s >= 10.0s
        guard case .start(let gen6) = tracker.beginAttempt(pid: pid, priority: .runtimeRewake) else {
            assertWakeTrue(false, "Runtime rewake should allow after 10.0s")
            return
        }
        _ = tracker.finishAttempt(pid: pid, generation: gen6, verified: true)
    }

    private static func testVisibleBoundsDropTracker() {
        var dropTracker = AXVisibleBoundsDropTracker(thresholdTicks: 5, cooldownSeconds: 10.0)
        let pid: pid_t = 777
        var t: TimeInterval = 50.0

        // Non-follow-highlight sources never trigger
        for _ in 0..<6 {
            assertWakeTrue(!dropTracker.recordTick(pid: pid, allowFollowHighlight: false, visibleBoundsMissing: true, now: t),
                           "Disabled follow highlight must never emit")
            t += 0.04
        }

        // 4 missing ticks -> false; 1 good tick resets counter; then 5 consecutive missing ticks -> true once
        for _ in 0..<4 {
            assertWakeTrue(!dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: true, now: t),
                           "Fewer than 5 ticks must not trigger")
            t += 0.04
        }
        assertWakeTrue(!dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: false, now: t),
                       "Visible bounds present resets counter")
        t += 0.04
        assertWakeEq(dropTracker.consecutiveMissingTicks, 0, "Counter must reset to 0")

        for i in 0..<4 {
            assertWakeTrue(!dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: true, now: t),
                           "Tick \(i + 1) after reset must not trigger yet")
            t += 0.04
        }
        assertWakeTrue(dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: true, now: t),
                       "5th consecutive missing tick must trigger once")

        // Next 5 ticks within 10s cooldown -> suppressed
        t += 2.0
        for _ in 0..<5 {
            assertWakeTrue(!dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: true, now: t),
                           "Within 10s cooldown must not trigger")
            t += 0.04
        }

        // After >= 10s cooldown while continuously missing, triggers on next tick; after recovery, requires 5 fresh ticks
        t += 9.0
        assertWakeTrue(dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: true, now: t),
                       "Should trigger once >= 10s cooldown passes while continuously missing")
        assertWakeTrue(!dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: false, now: t + 0.04),
                       "Recovery resets counter")
        t += 11.0
        for _ in 0..<4 {
            assertWakeTrue(!dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: true, now: t),
                           "Need 5 consecutive ticks after recovery")
            t += 0.04
        }
        assertWakeTrue(dropTracker.recordTick(pid: pid, allowFollowHighlight: true, visibleBoundsMissing: true, now: t),
                       "Triggers on 5th consecutive tick after recovery and cooldown")
    }

    // T01: Codex AXManualAccessibility unsupported/timeout still wakes & verifies AXEnhancedUserInterface
    private static func testT01CodexUnsupportedManualStillWakesEnhanced() {
        let lock = NSLock()
        var now: TimeInterval = 200.0
        var enhancedValue: Bool? = false
        var setOrder: [String] = []
        var timeoutHistory: [Float] = []

        let controller = AXWakeController(now: {
            lock.lock(); defer { lock.unlock() }
            return now
        }) { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, timeout in
                    lock.lock(); timeoutHistory.append(timeout); lock.unlock()
                },
                setAttribute: { _, attr, value, _ in
                    lock.lock(); defer { lock.unlock() }
                    setOrder.append(attr)
                    if attr == "AXEnhancedUserInterface" {
                        enhancedValue = value
                        return .success
                    }
                    if attr == "AXManualAccessibility" {
                        now += 0.08 // simulate slow unsupported/timeout response
                        return .unsupported
                    }
                    return .failed
                },
                readBoolAttribute: { _, attr, _ in
                    lock.lock(); defer { lock.unlock() }
                    return attr == "AXEnhancedUserInterface" ? enhancedValue : nil
                },
                hasWebAreaChildren: { _, _ in nil },
                sleep: { dt in
                    lock.lock(); now += dt; lock.unlock()
                }
            )
        }

        let pid: pid_t = 1001
        let ok = controller.ensureAccessibilityAwake(
            pid: pid,
            bundleId: "com.openai.codex",
            deadlineUptime: 201.5,
            restoreTimeout: 0.8
        )
        assertWakeTrue(ok, "T01: Codex must wake and verify via AXEnhancedUserInterface even when AXManualAccessibility is unsupported")
        assertWakeTrue(controller.tracker.isVerified(pid: pid), "T01: Codex PID must be recorded as verified")
        assertWakeEq(setOrder.first, "AXEnhancedUserInterface", "T01: AXEnhancedUserInterface must be written before AXManualAccessibility")
        assertWakeEq(timeoutHistory.last, Float(0.8), "T01: Messaging timeout must be restored cleanly")
    }

    // Electron must NEVER short-circuit on AXWebArea children alone while AXEnhancedUserInterface == false
    private static func testElectronDoesNotShortCircuitWhileEnhancedFalse() {
        let lock = NSLock()
        var now: TimeInterval = 300.0
        var enhancedReadCount = 0
        var sleeps: [TimeInterval] = []

        let controller = AXWakeController(now: {
            lock.lock(); defer { lock.unlock() }
            return now
        }) { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, _ in },
                setAttribute: { _, _, _, _ in .success },
                readBoolAttribute: { _, attr, _ in
                    lock.lock(); defer { lock.unlock() }
                    guard attr == "AXEnhancedUserInterface" else { return nil }
                    enhancedReadCount += 1
                    // Flips to true only after pulsing (on 3rd readback)
                    return enhancedReadCount >= 3
                },
                hasWebAreaChildren: { _, _ in true },
                sleep: { dt in
                    lock.lock(); sleeps.append(dt); now += dt; lock.unlock()
                }
            )
        }

        let ok = controller.ensureAccessibilityAwake(
            pid: 1002,
            bundleId: "com.google.antigravity",
            deadlineUptime: 301.5,
            restoreTimeout: 0.8
        )
        assertWakeTrue(ok, "Antigravity must wait until AXEnhancedUserInterface becomes true")
        assertWakeTrue(!sleeps.isEmpty, "Must not short-circuit on AXWebArea children while AXEnhancedUserInterface == false")

        // If AXEnhancedUserInterface stays false forever, verification MUST fail
        let controllerNeverFlips = AXWakeController(now: {
            lock.lock(); defer { lock.unlock() }
            return now
        }) { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, _ in },
                setAttribute: { _, _, _, _ in .success },
                readBoolAttribute: { _, attr, _ in attr == "AXEnhancedUserInterface" ? false : nil },
                hasWebAreaChildren: { _, _ in true },
                sleep: { dt in
                    lock.lock(); now += dt; lock.unlock()
                }
            )
        }
        let failOk = controllerNeverFlips.ensureAccessibilityAwake(
            pid: 1003,
            bundleId: "com.google.antigravity",
            deadlineUptime: now + 1.5,
            restoreTimeout: 0.8
        )
        assertWakeTrue(!failOk, "Electron wake must fail if AXEnhancedUserInterface remains false")
        assertWakeTrue(!controllerNeverFlips.tracker.isVerified(pid: 1003), "Failed wake must not mark PID verified")
    }

    // Browser reversion detection + single shared deadline clipping + timeout restoration
    private static func testBrowserReversionAndDeadlineTimeoutRestoration() {
        let lock = NSLock()
        var now: TimeInterval = 400.0
        var enhanced = false
        var setCalls = 0
        var restoredTimeouts: [Float] = []

        let controller = AXWakeController(now: {
            lock.lock(); defer { lock.unlock() }
            return now
        }) { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, t in
                    lock.lock(); restoredTimeouts.append(t); lock.unlock()
                },
                setAttribute: { _, attr, val, _ in
                    lock.lock(); defer { lock.unlock() }
                    if attr == "AXEnhancedUserInterface" {
                        setCalls += 1
                        enhanced = val
                        return .success
                    }
                    return .failed
                },
                readBoolAttribute: { _, attr, _ in
                    lock.lock(); defer { lock.unlock() }
                    return attr == "AXEnhancedUserInterface" ? enhanced : nil
                },
                hasWebAreaChildren: { _, _ in true },
                sleep: { dt in
                    lock.lock(); now += dt; lock.unlock()
                }
            )
        }

        let pid: pid_t = 1004
        assertWakeTrue(controller.ensureAccessibilityAwake(pid: pid, bundleId: "com.google.Chrome.app.pwa1", deadlineUptime: 401.5, restoreTimeout: 0.8),
                       "Initial Chrome PWA wake succeeds")
        assertWakeEq(setCalls, 1, "Initial wake sets attribute once")
        assertWakeEq(restoredTimeouts.last, Float(0.8), "Timeout restored after initial wake")

        // Subsequent check while still true -> no redundant setAttribute
        assertWakeTrue(controller.ensureAccessibilityAwake(pid: pid, bundleId: "com.google.Chrome.app.pwa1", deadlineUptime: 402.5, restoreTimeout: 0.8),
                       "Already-awake Chrome PWA passes quickly")
        assertWakeEq(setCalls, 1, "Already-awake Chrome PWA must not write redundantly")

        // Chrome tab switch reverts AXEnhancedUserInterface back to false!
        lock.lock(); enhanced = false; lock.unlock()
        assertWakeTrue(controller.ensureAccessibilityAwake(pid: pid, bundleId: "com.google.Chrome.app.pwa1", deadlineUptime: 403.5, restoreTimeout: 0.8),
                       "Reverted Chrome PWA must re-wake and verify")
        assertWakeEq(setCalls, 2, "Reverted Chrome PWA must re-write AXEnhancedUserInterface")
    }

    // T02: Slow stale wake attempt finishing after a newer successful extraction cannot overwrite verified == true
    private static func testT02CrossQueueStalePrewarmRace() {
        let prewarmEntered = DispatchSemaphore(value: 0)
        let releaseStalePrewarm = DispatchSemaphore(value: 0)
        let prewarmFinished = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var prewarmCall = true
        var enhanced = false

        let controller = AXWakeController { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, _ in },
                setAttribute: { _, attr, val, _ in
                    lock.lock()
                    let isPrewarm = prewarmCall
                    if isPrewarm { prewarmCall = false }
                    lock.unlock()

                    if isPrewarm {
                        prewarmEntered.signal()
                        _ = releaseStalePrewarm.wait(timeout: .now() + 5.0)
                        return .failed
                    }
                    if attr == "AXEnhancedUserInterface" {
                        lock.lock(); enhanced = val; lock.unlock()
                        return .success
                    }
                    return .failed
                },
                readBoolAttribute: { _, attr, _ in
                    lock.lock(); defer { lock.unlock() }
                    return attr == "AXEnhancedUserInterface" ? enhanced : nil
                },
                hasWebAreaChildren: { _, _ in true },
                sleep: { Thread.sleep(forTimeInterval: $0) }
            )
        }

        let pid: pid_t = 2001
        controller.prewarmSelection(pid: pid, bundleId: "com.google.Chrome")
        assertWakeEq(prewarmEntered.wait(timeout: .now() + 2.0), .success, "T02: Prewarm must enter wakeQueue IPC")

        // Extraction runs concurrently on extraction queue, waits <= 0.25s, supersedes stale prewarm, and succeeds
        let extractDone = DispatchSemaphore(value: 0)
        var extractOk = false
        DispatchQueue.global(qos: .userInitiated).async {
            extractOk = controller.ensureAccessibilityAwake(
                pid: pid,
                bundleId: "com.google.Chrome",
                deadlineUptime: ProcessInfo.processInfo.systemUptime + 1.5,
                restoreTimeout: 0.8
            )
            extractDone.signal()
        }
        assertWakeEq(extractDone.wait(timeout: .now() + 2.0), .success, "T02: Extraction must not deadlock on hung prewarm")
        assertWakeTrue(extractOk, "T02: Extraction must succeed after superseding hung prewarm")
        assertWakeTrue(controller.tracker.isVerified(pid: pid), "T02: PID must be verified after extraction")

        // Now unblock the slow stale prewarm so it finishes with failure!
        releaseStalePrewarm.signal()
        controller.wakeQueue.async { prewarmFinished.signal() }
        assertWakeEq(prewarmFinished.wait(timeout: .now() + 2.0), .success, "T02: Stale prewarm should finish cleanly")
        assertWakeTrue(controller.tracker.isVerified(pid: pid), "T02: Stale prewarm failure MUST NOT overwrite verified == true")
    }

    private static func testAXExtractorConcurrentInitAccess() {
        let extractor = AXExtractor()
        let group = DispatchGroup()
        let q1 = DispatchQueue(label: "test.wake.concurrent.1", attributes: .concurrent)
        for i in 0..<8 {
            group.enter()
            q1.async {
                extractor.prewarmSelection(pid: pid_t(90_000 + i), bundleId: "com.apple.Safari")
                extractor.rewakeIfNeeded(pid: pid_t(90_000 + i), bundleId: "com.apple.TextEdit")
                group.leave()
            }
        }
        assertWakeEq(group.wait(timeout: .now() + 2.0), .success, "P1-01: Concurrent first access to AXExtractor.wakeController must not race or deadlock")
    }

    // T03: Toolbar failed initial wakeup + 150ms / 300ms retries preserve retry budget and allow cursor fallback on final attempt
    private static func testT03ToolbarRetryExhaustionPreservesCursorFallback() {
        let lock = NSLock()
        var now: TimeInterval = 500.0
        var maxObservedTimeout: Float = 0

        let controller = AXWakeController(now: {
            lock.lock(); defer { lock.unlock() }
            return now
        }) { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, t in
                    lock.lock(); maxObservedTimeout = max(maxObservedTimeout, t); lock.unlock()
                },
                setAttribute: { _, _, _, t in
                    lock.lock(); maxObservedTimeout = max(maxObservedTimeout, t); lock.unlock()
                    return .failed
                },
                readBoolAttribute: { _, _, t in
                    lock.lock(); maxObservedTimeout = max(maxObservedTimeout, t); lock.unlock()
                    return false
                },
                hasWebAreaChildren: { _, _ in false },
                sleep: { dt in
                    lock.lock(); now += dt; lock.unlock()
                }
            )
        }

        let pid: pid_t = 3001
        let bundleId = "com.microsoft.edgemac"
        var warmupRetries = 2

        // Initial check (warmupRetries == 2 -> allowWarmupRetry: true): requests warmup retry, blocks premature fallback
        let retry0 = controller.evaluateWebBoundsWarmupRetry(pid: pid, bundleId: bundleId, allowWarmupRetry: warmupRetries > 0)
        assertWakeTrue(retry0, "T03: Initial failed wake must request warmup retry 1")
        assertWakeTrue(!SelectionGesture.drag(.down).verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true && !retry0, menuBarCopyEnabled: true, cursorInsideWindow: true
        ), "T03: While warmup retry is pending, cursor fallback defers")

        // Drain wakeQueue so async wake completes with verified=false, advance 150ms
        let drain1 = DispatchSemaphore(value: 0)
        controller.wakeQueue.async { drain1.signal() }
        _ = drain1.wait(timeout: .now() + 1.0)
        lock.lock(); now += 0.15; lock.unlock()
        warmupRetries -= 1 // now 1

        // Retry 1 at +150ms (warmupRetries == 1 -> allowWarmupRetry: true): preserves retry budget
        let retry1 = controller.evaluateWebBoundsWarmupRetry(pid: pid, bundleId: bundleId, allowWarmupRetry: warmupRetries > 0)
        assertWakeTrue(retry1, "T03: Retry 1 at 150ms must preserve retry budget when still unverified")

        let drain2 = DispatchSemaphore(value: 0)
        controller.wakeQueue.async { drain2.signal() }
        _ = drain2.wait(timeout: .now() + 1.0)
        lock.lock(); now += 0.15; lock.unlock()
        warmupRetries -= 1 // now 0 (300ms elapsed)

        // Final attempt at +300ms (warmupRetries == 0 -> allowWarmupRetry: false): MUST allow cursor fallback!
        let retry2 = controller.evaluateWebBoundsWarmupRetry(pid: pid, bundleId: bundleId, allowWarmupRetry: warmupRetries > 0)
        assertWakeTrue(!retry2, "T03: Exhausted warmupRetries == 0 MUST set needsWarmupRetry = false")
        let fallbackAllowed = SelectionGesture.drag(.down).verifies(
            hasText: true, hasMouseBounds: false, hasRangeDelta: true, hasPriorSelection: false,
            mouseInsideWebFallback: true, hasNoBounds: true && !retry2, menuBarCopyEnabled: true, cursorInsideWindow: true
        )
        assertWakeTrue(fallbackAllowed, "T03: Final attempt with exhausted retries MUST allow cursor fallback")
        assertWakeTrue(maxObservedTimeout <= 0.16, "Toolbar retry path must stay bounded (got \(maxObservedTimeout))")
    }

    private static func testToolbarRetryDoesNotDuplicateInFlightWakeAndDeadlineClipped() {
        // 1. In-flight prewarm should not be duplicated by toolbar retries, yet warmup retry budget stays preserved
        let inFlightEntered = DispatchSemaphore(value: 0)
        let releaseInFlight = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var setAttributeCount = 0

        let asyncController = AXWakeController { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, _ in },
                setAttribute: { _, _, _, _ in
                    lock.lock(); setAttributeCount += 1; lock.unlock()
                    inFlightEntered.signal()
                    _ = releaseInFlight.wait(timeout: .now() + 2.0)
                    return .failed
                },
                readBoolAttribute: { _, _, _ in false },
                hasWebAreaChildren: { _, _ in false }
            )
        }

        let pid: pid_t = 3501
        asyncController.prewarmSelection(pid: pid, bundleId: "com.google.Chrome")
        assertWakeEq(inFlightEntered.wait(timeout: .now() + 2.0), .success, "Prewarm entered IPC")
        let retryWhileInFlight = asyncController.evaluateWebBoundsWarmupRetry(
            pid: pid,
            bundleId: "com.google.Chrome",
            allowWarmupRetry: true
        )
        assertWakeTrue(retryWhileInFlight, "Toolbar must return needsWarmupRetry=true while wake is in flight")
        releaseInFlight.signal()
        let drain = DispatchSemaphore(value: 0)
        asyncController.wakeQueue.async { drain.signal() }
        _ = drain.wait(timeout: .now() + 2.0)
        assertWakeEq(setAttributeCount, 1, "Toolbar retry must not spawn a duplicate wake while prewarm is already in flight")

        // 2. Single absolute deadline clips sleeps & restores timeout on early expiration
        var now: TimeInterval = 700.0
        let deadline: TimeInterval = 700.08
        var slept: TimeInterval = 0
        var restored: [Float] = []
        let clipController = AXWakeController(now: {
            lock.lock(); defer { lock.unlock() }
            return now
        }) { _ in
            AXWakeBackend(
                setMessagingTimeout: { _, t in lock.lock(); restored.append(t); lock.unlock() },
                setAttribute: { _, _, _, _ in .success },
                readBoolAttribute: { _, _, _ in false },
                hasWebAreaChildren: { _, _ in true },
                sleep: { dt in
                    lock.lock(); slept += dt; now += dt; lock.unlock()
                }
            )
        }
        let clippedOk = clipController.ensureAccessibilityAwake(
            pid: 3502,
            bundleId: "com.google.antigravity",
            deadlineUptime: deadline,
            restoreTimeout: 0.8
        )
        assertWakeTrue(!clippedOk, "Clipped deadline with false readback returns false")
        assertWakeTrue(slept <= 0.085, "Pulses must clip strictly to remaining deadline (slept \(slept)s)")
        assertWakeEq(restored.last, Float(0.8), "Timeout must be restored even on deadline expiry")
    }

    private static func testCoordinatorVisibleBoundsMissingHook() {
        let coordinator = QuickReadHighlightCoordinator()
        var events: [(pid_t, String)] = []
        coordinator.onVisibleBoundsMissing = { pid, bundleId in
            events.append((pid, bundleId))
        }

        let pid: pid_t = 4567
        let appEl = AXUIElementCreateApplication(pid)
        let map = QuickReadSourceMap(
            pid: pid,
            windowIdentity: 1,
            elementIdentity: "el-1",
            contentRevision: "rev-1",
            originalRange: QuickReadSourceSpan(blockId: "b1", startUtf16: 0, endUtf16: 5),
            allowFollowHighlight: true
        )
        let source = QuickReadHighlightSource(map: map, window: appEl, document: appEl, targets: [:])

        coordinator.setRequest("req-1", active: true)
        coordinator.install(source, for: "req-1", bundleId: "com.google.Chrome")

        var t: TimeInterval = 1000.0
        for _ in 0..<4 {
            coordinator.noteVisibleBoundsOutcome(uniformMissing: true, now: t)
            t += 0.04
        }
        assertWakeEq(events.count, 0, "Fewer than 5 uniform-bounds ticks must not trigger re-wake")

        // Visible outcome resets consecutive counter
        coordinator.noteVisibleBoundsOutcome(uniformMissing: false, now: t)
        t += 0.04

        for _ in 0..<4 {
            coordinator.noteVisibleBoundsOutcome(uniformMissing: true, now: t)
            t += 0.04
        }
        assertWakeEq(events.count, 0, "Counter reset means 4 ticks after reset must not trigger")

        coordinator.noteVisibleBoundsOutcome(uniformMissing: true, now: t)
        assertWakeEq(events.count, 1, "5th consecutive visible uniform-bounds tick must emit hook once")
        assertWakeEq(events[0].0, pid, "Hook must report source pid")
        assertWakeEq(events[0].1, "com.google.Chrome", "Hook must report installed bundleId")

        // Within 10s cooldown -> suppressed
        t += 2.0
        for _ in 0..<5 {
            coordinator.noteVisibleBoundsOutcome(uniformMissing: true, now: t)
            t += 0.04
        }
        assertWakeEq(events.count, 1, "Hook must throttle re-wake within 10s cooldown")

        // After >= 10s -> triggers again
        t += 9.0
        coordinator.noteVisibleBoundsOutcome(uniformMissing: true, now: t)
        assertWakeEq(events.count, 2, "Hook must re-emit after >= 10s cooldown")

        // Stopped request must not emit
        coordinator.stop()
        t += 15.0
        for _ in 0..<5 {
            coordinator.noteVisibleBoundsOutcome(uniformMissing: true, now: t)
            t += 0.04
        }
        assertWakeEq(events.count, 2, "Stopped coordinator must not emit hook")
    }
}
