import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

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
struct QuickReadHighlightResilienceTest {
    static func main() {
        testPolicyNotificationMatrixAndDedup()
        testT04CoalescedRefreshAndNoStarvation()
        testT05PerBlockInvalidationAndRequestIsolation()
        testVisibleBoundsMissingThrottleAndInputSpanCap()
        testObserverReuseAcrossSameMapUpdates()
        testObserverHotSwapInFlightAndFailureFallback()
        testT06WebTextMarkerFallback()
        testT07StyledMergeSingleCharAndOffscreen()
        testSingleGlyphSlotOrderAndClipCache()
        testSentinelLineRejectedBeforeRangeForLine()
        testWebFallbackProvenancePreservation()
        print("QuickReadHighlightResilienceTest passed")
    }

    private static func makeSourceMap(pid: pid_t = 42, elementIdentity: String = "el-1", contentRevision: String = "rev-1") -> QuickReadSourceMap {
        QuickReadSourceMap(
            pid: pid,
            windowIdentity: 100,
            elementIdentity: elementIdentity,
            contentRevision: contentRevision,
            originalRange: QuickReadSourceSpan(blockId: "b0", startUtf16: 0, endUtf16: 5),
            allowFollowHighlight: true
        )
    }

    private static func testPolicyNotificationMatrixAndDedup() {
        let win = AXUIElementCreateApplication(1000)
        let doc = AXUIElementCreateApplication(1001)
        let el1 = AXUIElementCreateApplication(1002)
        let el1Alias = AXUIElementCreateApplication(1002) // CFEqual to el1
        let el2 = AXUIElementCreateApplication(1003)
        let el3 = AXUIElementCreateApplication(1004)
        let el4 = AXUIElementCreateApplication(1005)
        let el5 = AXUIElementCreateApplication(1006)
        let el6 = AXUIElementCreateApplication(1007)
        let el7 = AXUIElementCreateApplication(1008)
        let unrelated = AXUIElementCreateApplication(1999)

        let targets: [String: QuickReadHighlightTarget] = [
            "b1": QuickReadHighlightTarget(element: el1, value: "one", range: NSRange(location: 0, length: 3)),
            "b1b": QuickReadHighlightTarget(element: el1Alias, value: "one", range: NSRange(location: 0, length: 3)),
            "b2": QuickReadHighlightTarget(element: el2, value: "two", range: NSRange(location: 0, length: 3)),
            "b3": QuickReadHighlightTarget(element: el3, value: "three", range: NSRange(location: 0, length: 5)),
            "b4": QuickReadHighlightTarget(element: el4, value: "four", range: NSRange(location: 0, length: 4)),
            "b5": QuickReadHighlightTarget(element: el5, value: "five", range: NSRange(location: 0, length: 4)),
            "b6": QuickReadHighlightTarget(element: el6, value: "six", range: NSRange(location: 0, length: 3)),
            "b7": QuickReadHighlightTarget(element: el7, value: "seven", range: NSRange(location: 0, length: 5)),
        ]
        let spans = ["b1", "b1b", "b2", "b3", "b4", "b5", "b6", "b7"].map {
            QuickReadSourceSpan(blockId: $0, startUtf16: 0, endUtf16: 1)
        }

        let plan = QuickReadHighlightPolicy.observerPlan(window: win, document: doc, spans: spans, targets: targets)
        assertEq(plan.windowNotifications, [
            kAXMovedNotification,
            kAXResizedNotification,
            kAXWindowMiniaturizedNotification,
            kAXUIElementDestroyedNotification,
        ], "Window must subscribe only geometry + destroyed notifications")
        assertEq(plan.spanTargets.count, 6, "Must deduplicate CFEqual elements and cap observed span targets at 6")
        assertTrue(CFEqual(plan.spanTargets[0].element, el1), "First observed target is el1")
        assertEq(Set(plan.spanTargets[0].blockIds), Set(["b1", "b1b"]), "CFEqual alias blockIds must both map to observed el1")
        assertEq(plan.spanTargets[0].notifications, [kAXValueChangedNotification, kAXUIElementDestroyedNotification],
                 "Span target subscribes only valueChanged + destroyed")
        assertTrue(!plan.spanTargets.contains(where: { CFEqual($0.element, doc) }),
                   "Pure container source.document must NOT be subscribed")
        assertTrue(!plan.spanTargets.contains(where: { CFEqual($0.element, el7) }),
                   "7th unique target exceeds cap of 6 observed elements")

        // Self-document target case: target.element == source.document
        let selfDocTargets = ["self": QuickReadHighlightTarget(element: doc, value: "doc", range: NSRange(location: 0, length: 3))]
        let selfDocPlan = QuickReadHighlightPolicy.observerPlan(
            window: win,
            document: doc,
            spans: [QuickReadSourceSpan(blockId: "self", startUtf16: 0, endUtf16: 3)],
            targets: selfDocTargets
        )
        assertEq(selfDocPlan.spanTargets.count, 1, "Self-document target is subscribed as span target")
        assertEq(selfDocPlan.spanTargets[0].notifications, [kAXValueChangedNotification, kAXUIElementDestroyedNotification],
                 "Self-document target must never add AXLayoutChangedNotification")

        // Notification classification table checks
        assertEq(QuickReadHighlightPolicy.classifyNotification(kAXUIElementDestroyedNotification, element: win, window: win, observedTargets: plan.spanTargets),
                 .terminateSource, "Window destroyed terminates session")
        assertEq(QuickReadHighlightPolicy.classifyNotification(kAXMovedNotification, element: win, window: win, observedTargets: plan.spanTargets),
                 .invalidateWindowGeometry, "Window moved invalidates with settle")
        assertEq(QuickReadHighlightPolicy.classifyNotification(kAXResizedNotification, element: win, window: win, observedTargets: plan.spanTargets),
                 .invalidateWindowGeometry, "Window resized invalidates with settle")
        assertEq(QuickReadHighlightPolicy.classifyNotification(kAXWindowMiniaturizedNotification, element: win, window: win, observedTargets: plan.spanTargets),
                 .invalidateWindowGeometry, "Window miniaturized invalidates with settle")

        // Document container notifications are ignored (never subscribed, and even if delivered, ignored)
        assertEq(QuickReadHighlightPolicy.classifyNotification(kAXLayoutChangedNotification, element: doc, window: win, observedTargets: plan.spanTargets),
                 .ignore, "Container AXLayoutChanged must be ignored")
        assertEq(QuickReadHighlightPolicy.classifyNotification(kAXValueChangedNotification, element: doc, window: win, observedTargets: plan.spanTargets),
                 .ignore, "Pure container AXValueChanged must be ignored")
        assertEq(QuickReadHighlightPolicy.classifyNotification(kAXUIElementDestroyedNotification, element: doc, window: win, observedTargets: plan.spanTargets),
                 .ignore, "Pure container AXUIElementDestroyed must be ignored")

        // Target element notifications
        if case .invalidateBlocks(let ids) = QuickReadHighlightPolicy.classifyNotification(
            kAXUIElementDestroyedNotification, element: el1Alias, window: win, observedTargets: plan.spanTargets
        ) {
            assertEq(Set(ids), Set(["b1", "b1b"]), "Target destroyed invalidates only blockIds mapped to that element")
        } else {
            assertTrue(false, "Target destroyed must return .invalidateBlocks")
        }

        assertEq(QuickReadHighlightPolicy.classifyNotification(
            kAXValueChangedNotification, element: el2, window: win, observedTargets: plan.spanTargets
        ), .scheduleCoalescedRefresh, "Target AXValueChanged schedules coalesced refresh")

        // Self-document layoutChanged still ignored
        assertEq(QuickReadHighlightPolicy.classifyNotification(
            kAXLayoutChangedNotification, element: doc, window: win, observedTargets: selfDocPlan.spanTargets
        ), .ignore, "AXLayoutChanged on self-document target must be ignored")

        // Unrelated element ignored
        assertEq(QuickReadHighlightPolicy.classifyNotification(
            kAXUIElementDestroyedNotification, element: unrelated, window: win, observedTargets: plan.spanTargets
        ), .ignore, "Unrelated element ignored")

        // Observer reuse decision checks
        let mapA = makeSourceMap(pid: 42, elementIdentity: "a")
        let mapB = makeSourceMap(pid: 42, elementIdentity: "b")
        assertEq(QuickReadHighlightPolicy.reuseDecision(
            currentMap: nil, newMap: mapA, hasActiveMonitors: false,
            currentObserved: [], newObserved: [el1], hasObserverOrPending: false
        ), .restartMonitorsAndObserver, "Initial install starts monitors and observer")
        assertEq(QuickReadHighlightPolicy.reuseDecision(
            currentMap: mapA, newMap: mapA, hasActiveMonitors: true,
            currentObserved: [el1, el2], newObserved: [el2, el1Alias], hasObserverOrPending: true
        ), .reuseAll, "Same map + CFEqual element set reuses monitors, timer, and observer")
        assertEq(QuickReadHighlightPolicy.reuseDecision(
            currentMap: mapA, newMap: mapA, hasActiveMonitors: true,
            currentObserved: [el1], newObserved: [el1, el2], hasObserverOrPending: true
        ), .reuseMonitorsSwapObserver, "Same map + changed element set reuses monitors/timer and swaps observer")
        assertEq(QuickReadHighlightPolicy.reuseDecision(
            currentMap: mapA, newMap: mapB, hasActiveMonitors: true,
            currentObserved: [el1], newObserved: [el1], hasObserverOrPending: true
        ), .restartMonitorsAndObserver, "Different map restarts monitors and observer")

        // Frontmost-scoped event gating
        assertTrue(QuickReadHighlightPolicy.shouldSettleOnEvent(active: true, sourcePid: 42, frontmostPid: 42), "Frontmost matching PID settles")
        assertTrue(!QuickReadHighlightPolicy.shouldSettleOnEvent(active: true, sourcePid: 42, frontmostPid: 99), "Other frontmost app must NOT settle")
        assertTrue(!QuickReadHighlightPolicy.shouldSettleOnEvent(active: false, sourcePid: 42, frontmostPid: 42), "Inactive coordinator must NOT settle")
    }

    private static func pumpMain(timeout: TimeInterval = 0.25, until condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() && Date() < deadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.005))
        }
    }

    private static func makeTestSource(
        pid: pid_t = 42,
        elementIdentity: String = "el-1",
        win: AXUIElement = AXUIElementCreateApplication(2000),
        doc: AXUIElement = AXUIElementCreateApplication(2001),
        webArea: AXUIElement? = nil,
        targets: [String: QuickReadHighlightTarget]
    ) -> QuickReadHighlightSource {
        let map = makeSourceMap(pid: pid, elementIdentity: elementIdentity)
        return QuickReadHighlightSource(map: map, window: win, document: doc, webArea: webArea, targets: targets)
    }

    private static func testT04CoalescedRefreshAndNoStarvation() {
        let win = AXUIElementCreateApplication(2000)
        let doc = AXUIElementCreateApplication(2001)
        let el1 = AXUIElementCreateApplication(2002)
        let target = QuickReadHighlightTarget(element: el1, value: "hello world", range: NSRange(location: 0, length: 11))
        let source = makeTestSource(win: win, doc: doc, targets: ["b1": target])
        let rect1 = CGRect(x: 20, y: 30, width: 100, height: 18)
        let rect2 = CGRect(x: 20, y: 30, width: 110, height: 18)

        var frontmostPid: pid_t = 42
        let now: TimeInterval = 100.0
        var resolveCount = 0
        let enteredFirst = DispatchSemaphore(value: 0)
        let releaseFirst = DispatchSemaphore(value: 0)

        let coordinator = QuickReadHighlightCoordinator(
            windowFrameProvider: { _, _ in CGRect(x: 0, y: 0, width: 800, height: 600) },
            frontmostPidProvider: { frontmostPid },
            uptimeProvider: { now },
            resolver: { _, _, _, _ in
                resolveCount += 1
                if resolveCount == 1 {
                    enteredFirst.signal()
                    _ = releaseFirst.wait(timeout: .now() + 1.0)
                    return .visible([rect1])
                }
                return .visible([rect2])
            }
        )
        defer { coordinator.stop() }

        coordinator.setRequest("qr-t04", active: true)
        coordinator.install(source, for: "qr-t04")
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-t04",
            playbackGeneration: 1,
            highlightRevision: 1,
            sourceMap: source.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "b1", startUtf16: 0, endUtf16: 5)]
        ))

        assertTrue(enteredFirst.wait(timeout: .now() + 1.0) == .success, "First resolve should start")

        let gen = coordinator.observerGeneration
        // Dynamic non-window notifications and foreign-app NSEvents during flight must NOT starve or invalidate!
        coordinator.handleAXNotification(kAXLayoutChangedNotification, element: doc, generation: gen, sourceMap: source.map)
        coordinator.handleAXNotification(kAXValueChangedNotification, element: el1, generation: gen, sourceMap: source.map)
        frontmostPid = 999
        coordinator.handleObservedEvent()
        frontmostPid = 42

        assertEq(coordinator.settleUntil, 0.0, "Non-window notifications and foreign NSEvents must not set settleUntil")
        assertTrue(coordinator.pendingRefresh, "AXValueChanged during flight should queue coalesced pendingRefresh")

        releaseFirst.signal()
        pumpMain(timeout: 0.5) { resolveCount >= 2 && coordinator.displayed == [rect2] }

        assertEq(resolveCount, 2, "In-flight query completes and triggers one coalesced follow-up refresh")
        assertEq(coordinator.displayed, [rect2], "Coalesced follow-up updates displayed rects cleanly")
        assertEq(coordinator.settleUntil, 0.0, "Still no settle starvation")

        // Frontmost NSEvent DOES settle
        coordinator.handleObservedEvent()
        assertTrue(coordinator.settleUntil >= now + 0.119, "Frontmost source event should trigger 120ms settle")
        assertEq(coordinator.displayed, [CGRect](), "Settle hides displayed highlight")
    }

    private static func testT05PerBlockInvalidationAndRequestIsolation() {
        let win = AXUIElementCreateApplication(2100)
        let doc = AXUIElementCreateApplication(2101)
        let elA = AXUIElementCreateApplication(2102)
        let elB = AXUIElementCreateApplication(2103)
        let targets = [
            "A": QuickReadHighlightTarget(element: elA, value: "alpha", range: NSRange(location: 0, length: 5)),
            "B": QuickReadHighlightTarget(element: elB, value: "beta", range: NSRange(location: 0, length: 4)),
        ]
        let source1 = makeTestSource(elementIdentity: "src-1", win: win, doc: doc, targets: targets)
        let source2 = makeTestSource(elementIdentity: "src-2", win: win, doc: doc, targets: targets)
        let rectA = CGRect(x: 10, y: 10, width: 40, height: 14)
        let rectB = CGRect(x: 10, y: 30, width: 40, height: 14)

        let now: TimeInterval = 500.0
        var resolvedBlockIds: [String] = []
        var forceBlockAChanged = true

        let coordinator = QuickReadHighlightCoordinator(
            windowFrameProvider: { _, _ in CGRect(x: 0, y: 0, width: 800, height: 600) },
            frontmostPidProvider: { 42 },
            uptimeProvider: { now },
            resolver: { _, spans, _, invalidated in
                for span in spans {
                    if invalidated.contains(span.blockId) {
                        return .unavailable(visibleUniformBounds: false)
                    }
                }
                let id = spans[0].blockId
                resolvedBlockIds.append(id)
                if id == "A" && forceBlockAChanged {
                    return .blockChanged("A")
                }
                return .visible([id == "A" ? rectA : rectB])
            }
        )
        defer { coordinator.stop() }

        coordinator.setRequest("qr-1", active: true)
        coordinator.install(source1, for: "qr-1")
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-1", playbackGeneration: 1, highlightRevision: 1, sourceMap: source1.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "A", startUtf16: 0, endUtf16: 5)]
        ))
        pumpMain { coordinator.invalidatedBlockIds.contains("A") }

        assertTrue(coordinator.invalidatedBlockIds.contains("A"), "Changed block A added to invalidatedBlockIds")
        assertTrue(!coordinator.sourceTerminated, "Per-block invalidation must NOT terminate monitoring")
        assertTrue(coordinator.isMonitoringActive, "Monitoring remains active after block A change")
        assertEq(coordinator.settleUntil, 0.0, "Per-block invalidation uses settle: false")

        // Next clause on block B still resolves and highlights cleanly!
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-1", playbackGeneration: 1, highlightRevision: 2, sourceMap: source1.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "B", startUtf16: 0, endUtf16: 4)]
        ))
        pumpMain { coordinator.displayed == [rectB] }
        assertEq(coordinator.displayed, [rectB], "Block B highlights despite block A invalidation")

        // Target B destroyed via AXObserver invalidates B only, not session
        let gen = coordinator.observerGeneration
        coordinator.handleAXNotification(kAXUIElementDestroyedNotification, element: elB, generation: gen, sourceMap: source1.map)
        assertTrue(coordinator.invalidatedBlockIds.contains("B"), "Destroyed target B invalidates B")
        assertTrue(coordinator.isMonitoringActive && !coordinator.sourceTerminated, "Target destruction does not kill session")

        // Stale observer callback from old generation is ignored
        coordinator.handleAXNotification(kAXUIElementDestroyedNotification, element: win, generation: gen - 1, sourceMap: source1.map)
        assertTrue(!coordinator.sourceTerminated, "Stale generation window destroy must be ignored")

        // Installing a new source for same request clears invalidatedBlockIds
        forceBlockAChanged = false
        coordinator.install(source2, for: "qr-1")
        assertEq(coordinator.invalidatedBlockIds, Set<String>(), "install() clears invalidatedBlockIds for new source")
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-1", playbackGeneration: 1, highlightRevision: 3, sourceMap: source2.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "A", startUtf16: 0, endUtf16: 5)]
        ))
        pumpMain { coordinator.displayed == [rectA] }
        assertEq(coordinator.displayed, [rectA], "Block A highlights again on new source")

        // Switching requestId clears invalidatedBlockIds
        forceBlockAChanged = true
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-1", playbackGeneration: 1, highlightRevision: 4, sourceMap: source2.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "A", startUtf16: 0, endUtf16: 5)]
        ))
        pumpMain { coordinator.invalidatedBlockIds.contains("A") }
        assertTrue(coordinator.invalidatedBlockIds.contains("A"), "Block A invalidated again")

        forceBlockAChanged = false
        coordinator.setRequest("qr-2", active: true)
        assertEq(coordinator.invalidatedBlockIds, Set<String>(), "New requestId clears invalidatedBlockIds")
        coordinator.install(source1, for: "qr-2")
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-2", playbackGeneration: 1, highlightRevision: 1, sourceMap: source1.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "A", startUtf16: 0, endUtf16: 5)]
        ))
        pumpMain { coordinator.displayed == [rectA] }
        assertEq(coordinator.displayed, [rectA], "Block A highlights cleanly in new request qr-2")

        // Window destroyed terminates monitoring
        coordinator.handleAXNotification(kAXUIElementDestroyedNotification, element: win,
                                         generation: coordinator.observerGeneration, sourceMap: source1.map)
        assertTrue(coordinator.sourceTerminated, "Window destroyed sets sourceTerminated")
        assertTrue(!coordinator.isMonitoringActive, "Window destroyed stops monitoring")
    }

    private static func testVisibleBoundsMissingThrottleAndInputSpanCap() {
        let win = AXUIElementCreateApplication(2200)
        let doc = AXUIElementCreateApplication(2201)
        let el = AXUIElementCreateApplication(2202)
        var targets: [String: QuickReadHighlightTarget] = [:]
        for i in 0..<49 {
            targets["b\(i)"] = QuickReadHighlightTarget(element: el, value: "text", range: NSRange(location: 0, length: 4))
        }
        let source = makeTestSource(pid: 77, win: win, doc: doc, targets: targets)
        var now: TimeInterval = 10.0
        var tickResult: QuickReadHighlightCoordinator.Resolution = .unavailable(visibleUniformBounds: true)
        var wakeTriggers: [pid_t] = []
        var resolveCount = 0

        let coordinator = QuickReadHighlightCoordinator(
            windowFrameProvider: { _, _ in CGRect(x: 0, y: 0, width: 800, height: 600) },
            frontmostPidProvider: { 77 },
            uptimeProvider: { now },
            resolver: { _, _, _, _ in
                resolveCount += 1
                return tickResult
            }
        )
        coordinator.onVisibleBoundsMissing = { pid, _ in wakeTriggers.append(pid) }
        defer { coordinator.stop() }

        coordinator.setRequest("qr-wake", active: true)
        coordinator.install(source, for: "qr-wake")

        // 48 input spans accepted!
        let spans48 = (0..<48).map { QuickReadSourceSpan(blockId: "b\($0)", startUtf16: 0, endUtf16: 1) }
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-wake", playbackGeneration: 1, highlightRevision: 1, sourceMap: source.map, sourceSpans: spans48
        ))
        assertTrue(coordinator.isMonitoringActive, "48 spans must be accepted under maxInputSpans = 48")
        pumpMain { resolveCount >= 1 }

        // 4 more uniform ticks -> total 5 -> triggers callback once!
        for expected in 2...5 {
            coordinator.triggerRefreshForTesting()
            pumpMain { resolveCount >= expected }
        }
        assertEq(wakeTriggers, [77], "5 consecutive visible uniform-bounds ticks should invoke onVisibleBoundsMissing once")

        // Within 10s cooldown -> suppressed even after 5 more ticks
        now = 15.0
        for _ in 0..<5 {
            let before = resolveCount
            coordinator.triggerRefreshForTesting()
            pumpMain { resolveCount > before }
        }
        assertEq(wakeTriggers, [77], "Re-wake callback must be throttled for 10s per PID")

        // Non-uniform unavailable resets counter, then after 10s cooldown, 5 uniform ticks fires again
        now = 21.0
        tickResult = .unavailable(visibleUniformBounds: false)
        do {
            let before = resolveCount
            coordinator.triggerRefreshForTesting()
            pumpMain { resolveCount > before }
        }
        tickResult = .unavailable(visibleUniformBounds: true)
        for _ in 0..<4 {
            let before = resolveCount
            coordinator.triggerRefreshForTesting()
            pumpMain { resolveCount > before }
        }
        assertEq(wakeTriggers, [77], "4 ticks after reset must not fire yet")
        do {
            let before = resolveCount
            coordinator.triggerRefreshForTesting()
            pumpMain { resolveCount > before }
        }
        assertEq(wakeTriggers, [77, 77], "5th tick after 10s cooldown fires re-wake again")

        // 49 spans exceeds maxInputSpans = 48 and stops monitoring for that clause
        let spans49 = (0..<49).map { QuickReadSourceSpan(blockId: "b\($0)", startUtf16: 0, endUtf16: 1) }
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-wake", playbackGeneration: 1, highlightRevision: 2, sourceMap: source.map, sourceSpans: spans49
        ))
        assertTrue(!coordinator.isMonitoringActive, "49 spans exceeds maxInputSpans = 48")
    }

    private static func testObserverReuseAcrossSameMapUpdates() {
        let win = AXUIElementCreateApplication(2300)
        let doc = AXUIElementCreateApplication(2301)
        let el1 = AXUIElementCreateApplication(2302)
        let el1Alias = AXUIElementCreateApplication(2302)
        let el2 = AXUIElementCreateApplication(2303)
        let source = makeTestSource(win: win, doc: doc, targets: [
            "b1": QuickReadHighlightTarget(element: el1, value: "one", range: NSRange(location: 0, length: 3)),
            "b1b": QuickReadHighlightTarget(element: el1Alias, value: "one", range: NSRange(location: 0, length: 3)),
            "b2": QuickReadHighlightTarget(element: el2, value: "two", range: NSRange(location: 0, length: 3)),
        ])

        let coordinator = QuickReadHighlightCoordinator(
            windowFrameProvider: { _, _ in nil },
            frontmostPidProvider: { 42 },
            uptimeProvider: { 1.0 },
            resolver: { _, _, _, _ in .unavailable(visibleUniformBounds: false) }
        )
        defer { coordinator.stop() }

        coordinator.setRequest("qr-reuse", active: true)
        coordinator.install(source, for: "qr-reuse")
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-reuse", playbackGeneration: 1, highlightRevision: 1, sourceMap: source.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "b1", startUtf16: 0, endUtf16: 3)]
        ))
        let gen1 = coordinator.observerGeneration
        assertTrue(gen1 >= 1 && coordinator.isMonitoringActive, "First receive starts monitoring and observer generation")

        // Second receive with CFEqual element on same map MUST reuse observer & timer!
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-reuse", playbackGeneration: 1, highlightRevision: 2, sourceMap: source.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "b1b", startUtf16: 0, endUtf16: 3)]
        ))
        assertEq(coordinator.observerGeneration, gen1, "Same map + CFEqual target must reuse AXObserver without bumping generation")
        assertTrue(coordinator.isMonitoringActive, "Timer/monitors stay active")

        // Third receive with different element on same map swaps observer cleanly!
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-reuse", playbackGeneration: 1, highlightRevision: 3, sourceMap: source.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "b2", startUtf16: 0, endUtf16: 3)]
        ))
        assertEq(coordinator.observerGeneration, gen1 + 1, "Changed target element swaps observer and increments generation")
        assertTrue(coordinator.isMonitoringActive, "Timer/monitors stay active during observer swap")
    }

    private static func testObserverHotSwapInFlightAndFailureFallback() {
        let win = AXUIElementCreateApplication(2350)
        let doc = AXUIElementCreateApplication(2351)
        let el1 = AXUIElementCreateApplication(2352)
        let el2 = AXUIElementCreateApplication(2353)
        let source = makeTestSource(win: win, doc: doc, targets: [
            "b1": QuickReadHighlightTarget(element: el1, value: "one", range: NSRange(location: 0, length: 3)),
            "b2": QuickReadHighlightTarget(element: el2, value: "two", range: NSRange(location: 0, length: 3)),
        ])

        var resolveCount = 0
        var activateCounts: [UInt64: Int] = [:]
        var deactivateCounts: [UInt64: Int] = [:]
        var delivers: [UInt64: (String, AXUIElement) -> Void] = [:]
        let lock = NSLock()
        let swapStarted = DispatchSemaphore(value: 0)
        let allowSwapFinish = DispatchSemaphore(value: 0)
        var failGen2 = true

        let coordinator = QuickReadHighlightCoordinator(
            windowFrameProvider: { _, _ in CGRect(x: 0, y: 0, width: 800, height: 600) },
            frontmostPidProvider: { 42 },
            uptimeProvider: { 10.0 },
            observerFactory: { _, _, generation, deliver in
                lock.lock()
                delivers[generation] = deliver
                lock.unlock()
                if generation == 2 {
                    swapStarted.signal()
                    _ = allowSwapFinish.wait(timeout: .now() + 1.0)
                    if failGen2 { return nil }
                }
                return QuickReadHighlightCoordinator.ObserverInstallation(
                    activate: {
                        lock.lock()
                        activateCounts[generation, default: 0] += 1
                        lock.unlock()
                    },
                    deactivate: {
                        lock.lock()
                        deactivateCounts[generation, default: 0] += 1
                        lock.unlock()
                    }
                )
            },
            resolver: { _, _, _, _ in
                resolveCount += 1
                return .visible([CGRect(x: 10, y: 10, width: 50, height: 18)])
            }
        )
        defer { coordinator.stop() }

        coordinator.setRequest("qr-swap", active: true)
        coordinator.install(source, for: "qr-swap")
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-swap", playbackGeneration: 1, highlightRevision: 1, sourceMap: source.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "b1", startUtf16: 0, endUtf16: 3)]
        ))
        pumpMain(timeout: 0.5) {
            lock.lock()
            let ready = activateCounts[1] == 1
            lock.unlock()
            return ready && resolveCount >= 1
        }
        assertEq(activateCounts[1], 1, "Initial observer generation 1 must activate")

        // Trigger swap to el2 (gen 2 blocks in-flight)
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-swap", playbackGeneration: 1, highlightRevision: 2, sourceMap: source.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "b2", startUtf16: 0, endUtf16: 3)]
        ))
        assertTrue(swapStarted.wait(timeout: .now() + 1.0) == .success, "Gen 2 observer swap should enter factory")
        assertEq(coordinator.observerGeneration, 2, "observerGeneration increments to 2 during swap")

        // While gen 2 is in-flight, old observer gen 1 STILL delivers notifications against gen 1 targets!
        let beforeInFlightResolve = resolveCount
        lock.lock()
        let deliver1 = delivers[1]
        lock.unlock()
        deliver1?(kAXValueChangedNotification, el1)
        assertTrue(coordinator.pendingRefresh, "In-flight swap must accept AXValueChanged from active observer 1 into pendingRefresh")

        // Release gen 2 as failure (nil): coalesced refresh runs, observer 1 stays active, and el1 destroy still works!
        allowSwapFinish.signal()
        pumpMain(timeout: 0.5) { resolveCount >= beforeInFlightResolve + 2 }
        assertTrue(resolveCount >= beforeInFlightResolve + 2, "Coalesced refresh queued by active observer 1 during in-flight swap must execute")
        assertEq(deactivateCounts[1] ?? 0, 0, "Failed swap must NOT deactivate live observer 1")

        deliver1?(kAXUIElementDestroyedNotification, el1)
        assertTrue(coordinator.invalidatedBlockIds.contains("b1"), "Live observer 1 still handles target destruction after failed swap")

        failGen2 = false
        coordinator.receive(QuickReadHighlightUpdate(
            requestId: "qr-swap", playbackGeneration: 1, highlightRevision: 3, sourceMap: source.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "b2", startUtf16: 0, endUtf16: 3)]
        ))
        assertEq(coordinator.observerGeneration, 3, "Failed swap must roll back monitoredObservedElements so next receive retries swap")
        pumpMain(timeout: 0.5) {
            lock.lock()
            let done = activateCounts[3] == 1 && deactivateCounts[1] == 1
            lock.unlock()
            return done
        }
        assertEq(activateCounts[3], 1, "Retry swap gen 3 activates")
        assertEq(deactivateCounts[1], 1, "Previous observer 1 deactivated after replacement installs")

        // Stale gen 1 window destroy is ignored, while active gen 3 window destroy terminates session
        deliver1?(kAXUIElementDestroyedNotification, win)
        assertTrue(!coordinator.sourceTerminated, "Detached observer 1 callback must be ignored after replacement installs")

        lock.lock()
        let deliver3 = delivers[3]
        lock.unlock()
        deliver3?(kAXUIElementDestroyedNotification, win)
        assertTrue(coordinator.sourceTerminated, "Replacement observer 3 window destroy terminates session")
        assertEq(deactivateCounts[3], 1, "Terminated session deactivates observer 3")
    }

    // MARK: - Mock AX Boundary for T06 / T07 / Sentinel Line

    private final class MockMarker: NSObject {
        let index: Int64
        init(_ index: Int64) { self.index = index }
        override func isEqual(_ object: Any?) -> Bool {
            (object as? MockMarker)?.index == index
        }
    }

    private final class MockMarkerRange: NSObject {
        let start: Int64
        let end: Int64
        init(start: Int64, end: Int64) {
            self.start = start
            self.end = end
        }
    }

    private final class MockHighlightAXQuery: HighlightAXQuerying {
        var queriesUsed = 0
        var maxQueries = QuickReadHighlightGeometry.maxQueries
        var budgetExhaustedFlag = false
        var withinBudget: Bool { queriesUsed < maxQueries }
        var budgetExhausted: Bool { budgetExhaustedFlag }

        var pidMap: [UInt: pid_t] = [:]
        var values: [String: [String: CFTypeRef]] = [:]
        var boundsHandler: ((AXUIElement, NSRange) -> CGRect?)?
        var lineNumberHandler: ((AXUIElement, Int) -> Int64?)?
        var rangeForLineHandler: ((AXUIElement, Int64) -> NSRange?)?
        var onFrameQuery: ((AXUIElement) -> Void)?
        var rangeForLineCalls = 0
        var textMarkerQueryCalls = 0

        // WebArea marker mapping
        var elementMarkerRanges: [String: (startIdx: Int64, endIdx: Int64, text: String)] = [:]
        var markerTextForSubrange: ((Int, Int) -> String?)?
        var markerBoundsForSubrange: ((Int, Int) -> CGRect?)?
        var webAreaKey: String = ""

        private func key(_ el: AXUIElement) -> String {
            "\(Unmanaged.passUnretained(el).toOpaque())"
        }

        func register(_ el: AXUIElement, keyLabel: String? = nil, pid: pid_t = 42, role: String? = nil,
                      value: String? = nil, frame: CGRect? = nil, rawSize: CGSize? = nil, rawPos: CGPoint? = nil,
                      focusedWindow: AXUIElement? = nil, window: AXUIElement? = nil, parent: AXUIElement? = nil,
                      minimized: Bool? = nil) {
            let k = key(el)
            pidMap[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] = pid
            var map = values[k] ?? [:]
            if let role { map[kAXRoleAttribute] = role as CFString }
            if let value { map[kAXValueAttribute] = value as CFString }
            if let focusedWindow { map[kAXFocusedWindowAttribute] = focusedWindow }
            if let window { map[kAXWindowAttribute] = window }
            if let parent { map[kAXParentAttribute] = parent }
            if let minimized { map[kAXMinimizedAttribute] = (minimized ? kCFBooleanTrue : kCFBooleanFalse)! }
            if let frame {
                var pt = frame.origin
                var sz = frame.size
                if let pVal = AXValueCreate(.cgPoint, &pt) { map[kAXPositionAttribute] = pVal }
                if let sVal = AXValueCreate(.cgSize, &sz) { map[kAXSizeAttribute] = sVal }
            } else {
                if var pt = rawPos, let pVal = AXValueCreate(.cgPoint, &pt) { map[kAXPositionAttribute] = pVal }
                if var sz = rawSize, let sVal = AXValueCreate(.cgSize, &sz) { map[kAXSizeAttribute] = sVal }
            }
            values[k] = map
            if let keyLabel { _ = keyLabel }
        }

        func setElementMarkerBase(_ el: AXUIElement, startIdx: Int, endIdx: Int? = nil, text: String) {
            let s64 = Int64(startIdx)
            let e64 = endIdx.map { Int64($0) } ?? (s64.addingReportingOverflow(Int64(text.utf16.count)).overflow ? Int64.max : s64 + Int64(text.utf16.count))
            elementMarkerRanges[key(el)] = (s64, e64, text)
        }

        func elementPid(_ element: AXUIElement) -> pid_t? {
            pidMap[UInt(bitPattern: Unmanaged.passUnretained(element).toOpaque())]
        }

        func isSameElement(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool {
            CFEqual(lhs, rhs)
        }

        func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
            guard withinBudget else { budgetExhaustedFlag = true; return nil }
            queriesUsed += 1
            return values[key(element)]?[attribute]
        }

        func multiple(_ element: AXUIElement, _ attributes: CFArray) -> [Any]? {
            guard withinBudget else { budgetExhaustedFlag = true; return nil }
            queriesUsed += 1
            let attrs = (attributes as? [String]) ?? []
            return attrs.compactMap { values[key(element)]?[$0] }
        }

        func parameter(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef? {
            guard withinBudget else { budgetExhaustedFlag = true; return nil }
            queriesUsed += 1
            if attribute.contains("TextMarker") { textMarkerQueryCalls += 1 }
            switch attribute {
            case "AXTextMarkerRangeForUIElement":
                guard CFGetTypeID(parameter) == AXUIElementGetTypeID() else { return nil }
                let target = (parameter as! AXUIElement)
                guard let info = elementMarkerRanges[key(target)] else { return nil }
                return MockMarkerRange(start: info.startIdx, end: info.endIdx)
            case "AXStartTextMarkerForTextMarkerRange":
                guard let r = parameter as? MockMarkerRange else { return nil }
                return MockMarker(r.start)
            case "AXEndTextMarkerForTextMarkerRange":
                guard let r = parameter as? MockMarkerRange else { return nil }
                return MockMarker(r.end)
            case "AXIndexForTextMarker":
                guard let m = parameter as? MockMarker else { return nil }
                return NSNumber(value: m.index)
            case "AXTextMarkerForIndex":
                guard let n = parameter as? NSNumber else { return nil }
                return MockMarker(n.int64Value)
            case "AXTextMarkerRangeForUnorderedTextMarkers":
                guard let arr = parameter as? [Any], arr.count == 2,
                      let m1 = arr[0] as? MockMarker, let m2 = arr[1] as? MockMarker else { return nil }
                return MockMarkerRange(start: min(m1.index, m2.index), end: max(m1.index, m2.index))
            case "AXStringForTextMarkerRange":
                guard let r = parameter as? MockMarkerRange else { return nil }
                if let custom = markerTextForSubrange?(Int(clamping: r.start), Int(clamping: r.end)) { return custom as CFString }
                for (_, info) in elementMarkerRanges {
                    if r.start >= info.startIdx && r.end <= info.endIdx,
                       info.endIdx - info.startIdx == Int64(info.text.utf16.count) {
                        let ns = info.text as NSString
                        return ns.substring(with: NSRange(location: Int(r.start - info.startIdx), length: Int(r.end - r.start))) as CFString
                    }
                }
                return nil
            case "AXBoundsForTextMarkerRange":
                guard let r = parameter as? MockMarkerRange,
                      var rect = markerBoundsForSubrange?(Int(clamping: r.start), Int(clamping: r.end)) else { return nil }
                return AXValueCreate(.cgRect, &rect)
            default:
                return nil
            }
        }

        func rawBounds(_ element: AXUIElement) -> CGRect? {
            guard let pair = multiple(element, [kAXPositionAttribute, kAXSizeAttribute] as CFArray),
                  pair.count >= 2 else { return nil }
            var pt = CGPoint.zero
            var sz = CGSize.zero
            guard CFGetTypeID(pair[0] as CFTypeRef) == AXValueGetTypeID(), AXValueGetValue(pair[0] as! AXValue, .cgPoint, &pt),
                  CFGetTypeID(pair[1] as CFTypeRef) == AXValueGetTypeID(), AXValueGetValue(pair[1] as! AXValue, .cgSize, &sz) else { return nil }
            return CGRect(origin: pt, size: sz)
        }

        func frame(_ element: AXUIElement) -> CGRect? {
            onFrameQuery?(element)
            guard let rect = rawBounds(element), QuickReadHighlightGeometry.usable(rect) else { return nil }
            return rect
        }

        func targetAttributes(_ element: AXUIElement) -> (value: String?, window: AXUIElement?, rawBounds: CGRect?) {
            guard withinBudget else { budgetExhaustedFlag = true; return (nil, nil, nil) }
            queriesUsed += 1
            let map = values[key(element)]
            let val = map?[kAXValueAttribute] as? String
            let win: AXUIElement? = (map?[kAXWindowAttribute]).flatMap {
                CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil
            }
            var rect: CGRect?
            if let p = map?[kAXPositionAttribute], let s = map?[kAXSizeAttribute] {
                var pt = CGPoint.zero
                var sz = CGSize.zero
                if CFGetTypeID(p) == AXValueGetTypeID(), AXValueGetValue(p as! AXValue, .cgPoint, &pt),
                   CFGetTypeID(s) == AXValueGetTypeID(), AXValueGetValue(s as! AXValue, .cgSize, &sz) {
                    rect = CGRect(origin: pt, size: sz)
                }
            }
            return (val, win, rect)
        }

        func bounds(_ element: AXUIElement, _ range: NSRange) -> CGRect? {
            guard withinBudget else { budgetExhaustedFlag = true; return nil }
            queriesUsed += 1
            return boundsHandler?(element, range)
        }

        func line(_ element: AXUIElement, _ index: Int) -> NSRange? {
            guard withinBudget else { budgetExhaustedFlag = true; return nil }
            queriesUsed += 1
            guard let lineNum = lineNumberHandler?(element, index),
                  QuickReadHighlightGeometry.isValidLineNumber(lineNum) else { return nil }
            guard withinBudget else { budgetExhaustedFlag = true; return nil }
            queriesUsed += 1
            rangeForLineCalls += 1
            return rangeForLineHandler?(element, lineNum)
        }

        func markerEdge(_ element: AXUIElement, markers: AnyObject, isStart: Bool) -> AnyObject? {
            parameter(element, isStart ? "AXStartTextMarkerForTextMarkerRange" : "AXEndTextMarkerForTextMarkerRange", markers)
        }
    }

    private static func testT06WebTextMarkerFallback() {
        let pid: pid_t = 42
        let app = AXUIElementCreateApplication(pid)
        // Use distinct elements via different PIDs in AXUIElementCreateApplication for CFEqual uniqueness!
        let win = AXUIElementCreateApplication(3001)
        let webArea = AXUIElementCreateApplication(3002)
        let leaf1 = AXUIElementCreateApplication(3003)
        let leaf2 = AXUIElementCreateApplication(3004)
        let leaf3 = AXUIElementCreateApplication(3005)
        let winFrame = CGRect(x: 0, y: 0, width: 1000, height: 800)

        let text1 = "Hi 😀 e\u{0301} go now, go later" // UTF-16: "Hi "(3) + "😀"(2) + " "(1) + "e\u{0301}"(2) + " go now, "(9) + "go"(2) + " later"(6)
        let text2 = "styled"
        let text3 = "leaf"

        let setupMock = { () -> MockHighlightAXQuery in
            let q = MockHighlightAXQuery()
            q.register(app, pid: pid, focusedWindow: win)
            q.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
            q.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
            q.register(leaf1, pid: pid, role: "AXStaticText", value: text1, frame: CGRect(x: 20, y: 100, width: 400, height: 24), window: win, parent: webArea)
            q.register(leaf2, pid: pid, role: "AXStaticText", value: text2, frame: CGRect(x: 20, y: 130, width: 48, height: 24), window: win, parent: webArea)
            q.register(leaf3, pid: pid, role: "AXStaticText", value: text3, frame: CGRect(x: 68, y: 130, width: 32, height: 24), window: win, parent: webArea)
            // AXBoundsForRange returns nil (or uniform box) forcing AXWebArea TextMarker fallback!
            q.boundsHandler = { _, _ in nil }
            q.setElementMarkerBase(leaf1, startIdx: 100, text: text1)
            q.setElementMarkerBase(leaf2, startIdx: 200, text: text2)
            q.setElementMarkerBase(leaf3, startIdx: 206, text: text3)
            q.markerBoundsForSubrange = { s, e in
                if s >= 100 && e <= 100 + text1.utf16.count {
                    let localS = s - 100
                    let localE = e - 100
                    return CGRect(x: 20 + CGFloat(localS) * 8, y: 100, width: CGFloat(max(1, localE - localS)) * 8, height: 20)
                }
                if s >= 200 && e <= 206 {
                    return CGRect(x: 20 + CGFloat(s - 200) * 8, y: 130, width: CGFloat(max(1, e - s)) * 8, height: 20)
                }
                if s >= 206 && e <= 210 {
                    return CGRect(x: 68 + CGFloat(s - 206) * 8, y: 130, width: CGFloat(max(1, e - s)) * 8, height: 20)
                }
                return nil
            }
            return q
        }

        let source = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid),
            window: win,
            document: webArea,
            webArea: webArea,
            targets: [
                "l1": QuickReadHighlightTarget(element: leaf1, value: text1, range: NSRange(location: 0, length: text1.utf16.count), clipElements: [webArea]),
                "l2": QuickReadHighlightTarget(element: leaf2, value: text2, range: NSRange(location: 0, length: text2.utf16.count), clipElements: [webArea]),
                "l3": QuickReadHighlightTarget(element: leaf3, value: text3, range: NSRange(location: 0, length: text3.utf16.count), clipElements: [webArea]),
            ]
        )

        // 1. Emoji + combining char + duplicate 2nd "go" + multi-style leaves succeed via round-trip TextMarker fallback
        let q1 = setupMock()
        let secondGoStart = (text1 as NSString).range(of: "go", options: .backwards).location
        let spans1 = [
            QuickReadSourceSpan(blockId: "l1", startUtf16: secondGoStart, endUtf16: secondGoStart + 2),
        ]
        let res1 = QuickReadHighlightCoordinator.resolve(source, spans: spans1, frame: winFrame, invalidatedBlockIds: [], query: q1, appElement: app)
        assertEq(res1, .visible([CGRect(x: 20 + CGFloat(secondGoStart) * 8, y: 100, width: 16, height: 20)]),
                 "Duplicate 2nd 'go' after emoji + combining char resolves via TextMarker fallback")

        // Multi-style leaves merge seamlessly on same line
        let qMulti = setupMock()
        let spansMulti = [
            QuickReadSourceSpan(blockId: "l2", startUtf16: 0, endUtf16: text2.utf16.count),
            QuickReadSourceSpan(blockId: "l3", startUtf16: 0, endUtf16: text3.utf16.count),
        ]
        let resMulti = QuickReadHighlightCoordinator.resolve(source, spans: spansMulti, frame: winFrame, invalidatedBlockIds: [], query: qMulti, appElement: app)
        if case .visible(let rects) = resMulti {
            assertEq(rects.count, 1, "Adjacent multi-style leaves merge on same line")
        } else {
            assertTrue(false, "Multi-style leaves should resolve to visible rect")
        }

        // 2. Round-trip string mismatch MUST return .unavailable (never draw on wrong text!)
        let qMismatch = setupMock()
        qMismatch.markerTextForSubrange = { s, e in
            // Element-level check returns text1, subrange returns wrong occurrence text
            if s == 100 && e == 100 + text1.utf16.count { return text1 }
            return "WRONG_TEXT"
        }
        let resMismatch = QuickReadHighlightCoordinator.resolve(source, spans: spans1, frame: winFrame, invalidatedBlockIds: [], query: qMismatch, appElement: app)
        assertTrue(resMismatch != .visible([CGRect(x: 20 + CGFloat(secondGoStart) * 8, y: 100, width: 16, height: 20)]),
                   "Mismatching AXStringForTextMarkerRange must be rejected")
        if case .unavailable = resMismatch {} else {
            assertTrue(false, "Round-trip mismatch must return .unavailable")
        }

        // 3. Overflow on elStartIdx + offset returns .unavailable cleanly (also test direct overflow guard)
        let qOverflow = setupMock()
        qOverflow.setElementMarkerBase(leaf1, startIdx: Int.max - 2, endIdx: Int.max, text: text1)
        let resOverflow = QuickReadHighlightCoordinator.resolve(source, spans: spans1, frame: winFrame, invalidatedBlockIds: [], query: qOverflow, appElement: app)
        if case .unavailable = resOverflow {} else {
            assertTrue(false, "Integer overflow in TextMarker index must return .unavailable")
        }
        assertTrue(QuickReadHighlightCoordinator.checkedMarkerOffsetRange(baseStart: Int.max - 2, baseEnd: Int.max, localRange: NSRange(location: 5, length: 2)) == nil,
                   "Overflow helper must reject Int.max - 2 + 5")
    }

    private static func testT07StyledMergeSingleCharAndOffscreen() {
        let pid: pid_t = 42
        let app = AXUIElementCreateApplication(pid)
        let win = AXUIElementCreateApplication(3101)
        let webArea = AXUIElementCreateApplication(3102)
        let winFrame = CGRect(x: 0, y: 0, width: 1200, height: 800)

        // 1. 15 same-line styled spans merge under maxRects = 14
        var targets15: [String: QuickReadHighlightTarget] = [:]
        var spans15: [QuickReadSourceSpan] = []
        let q15 = MockHighlightAXQuery()
        q15.register(app, pid: pid, focusedWindow: win)
        q15.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        q15.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        var elemBounds15: [UInt: CGRect] = [:]
        var curX: CGFloat = 20
        for i in 0..<15 {
            let el = AXUIElementCreateApplication(3200 + Int32(i))
            let val = "s\(i)"
            let w = CGFloat(val.utf16.count) * 8
            let f = CGRect(x: curX, y: 100, width: w, height: 18)
            curX += w
            q15.register(el, pid: pid, role: "AXStaticText", value: val, frame: f, window: win, parent: webArea)
            elemBounds15[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] = f
            targets15["s\(i)"] = QuickReadHighlightTarget(element: el, value: val, range: NSRange(location: 0, length: val.utf16.count), clipElements: [webArea])
            spans15.append(QuickReadSourceSpan(blockId: "s\(i)", startUtf16: 0, endUtf16: val.utf16.count))
        }
        q15.boundsHandler = { el, r in
            guard let base = elemBounds15[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] else { return nil }
            return CGRect(x: base.minX + CGFloat(r.location) * 8, y: base.minY, width: CGFloat(r.length) * 8, height: base.height)
        }
        let src15 = QuickReadHighlightSource(map: makeSourceMap(pid: pid), window: win, document: webArea, webArea: webArea, targets: targets15)
        let res15 = QuickReadHighlightCoordinator.resolve(src15, spans: spans15, frame: winFrame, invalidatedBlockIds: [], query: q15, appElement: app)
        if case .visible(let rects) = res15 {
            assertEq(rects.count, 1, "15 contiguous same-line spans merge into 1 rect under maxRects = 14")
        } else {
            assertTrue(false, "15 same-line styled spans must resolve cleanly after merge, got \(res15)")
        }

        // 1b. 15 styled multi-char leaves WITH valid AXLineForIndex + AXRangeForLine within 120 budget
        let q15WithLines = MockHighlightAXQuery()
        q15WithLines.register(app, pid: pid, focusedWindow: win)
        q15WithLines.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        q15WithLines.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        for i in 0..<15 {
            let el = targets15["s\(i)"]!.element
            let val = "s\(i)"
            let f = elemBounds15[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())]!
            q15WithLines.register(el, pid: pid, role: "AXStaticText", value: val, frame: f, window: win, parent: webArea)
        }
        q15WithLines.boundsHandler = { el, r in
            guard let base = elemBounds15[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] else { return nil }
            return CGRect(x: base.minX + CGFloat(r.location) * 8, y: base.minY, width: CGFloat(r.length) * 8, height: base.height)
        }
        q15WithLines.lineNumberHandler = { _, _ in 0 }
        q15WithLines.rangeForLineHandler = { el, _ in
            guard let val = q15WithLines.values["\(Unmanaged.passUnretained(el).toOpaque())"]?[kAXValueAttribute] as? String else { return nil }
            return NSRange(location: 0, length: val.utf16.count)
        }
        let res15WithLines = QuickReadHighlightCoordinator.resolve(src15, spans: spans15, frame: winFrame, invalidatedBlockIds: [], query: q15WithLines, appElement: app)
        if case .visible(let rects) = res15WithLines {
            assertEq(rects.count, 1, "15 multi-char styled leaves with valid line queries must resolve within 120 budget")
            assertEq(q15WithLines.rangeForLineCalls, 15, "All 15 leaves executed real 2-query line path")
            assertTrue(q15WithLines.queriesUsed <= QuickReadHighlightGeometry.maxQueries, "Total queries stayed within 120")
        } else {
            assertTrue(false, "15 styled leaves with valid line queries must pass within 120 budget, got \(res15WithLines)")
        }

        // 1c. 48 distinct single-char styled leaves on same line fit within 120 queries and merge under maxRects = 14
        let q48Single = MockHighlightAXQuery()
        q48Single.register(app, pid: pid, focusedWindow: win)
        q48Single.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        q48Single.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        var targets48: [String: QuickReadHighlightTarget] = [:]
        var spans48: [QuickReadSourceSpan] = []
        var bounds48: [UInt: CGRect] = [:]
        for i in 0..<48 {
            let el = AXUIElementCreateApplication(3600 + Int32(i))
            let f = CGRect(x: 20 + CGFloat(i) * 10, y: 120, width: 10, height: 18)
            q48Single.register(el, pid: pid, role: "AXStaticText", value: "x", frame: f, window: win, parent: webArea)
            bounds48[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] = f
            targets48["c\(i)"] = QuickReadHighlightTarget(element: el, value: "x", range: NSRange(location: 0, length: 1), clipElements: [webArea])
            spans48.append(QuickReadSourceSpan(blockId: "c\(i)", startUtf16: 0, endUtf16: 1))
        }
        q48Single.boundsHandler = { el, _ in bounds48[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] }
        let src48 = QuickReadHighlightSource(map: makeSourceMap(pid: pid), window: win, document: webArea, webArea: webArea, targets: targets48)
        let res48 = QuickReadHighlightCoordinator.resolve(src48, spans: spans48, frame: winFrame, invalidatedBlockIds: [], query: q48Single, appElement: app)
        assertEq(res48, .visible([CGRect(x: 20, y: 120, width: 480, height: 18)]),
                 "48 distinct single-char styled leaves must resolve within 120 budget and merge into 1 rect")

        // 1d. Exact budget boundary: finishing right on query N == maxQueries must NOT discard result!
        let qExact = MockHighlightAXQuery()
        qExact.register(app, pid: pid, focusedWindow: win)
        qExact.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        qExact.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        let exactEl = AXUIElementCreateApplication(3699)
        qExact.register(exactEl, pid: pid, role: "AXStaticText", value: "hello", frame: CGRect(x: 20, y: 140, width: 50, height: 18), window: win, parent: webArea)
        qExact.boundsHandler = { _, r in CGRect(x: 20 + CGFloat(r.location) * 10, y: 140, width: CGFloat(r.length) * 10, height: 18) }
        let exactSrc = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid), window: win, document: webArea, webArea: webArea,
            targets: ["ex": QuickReadHighlightTarget(element: exactEl, value: "hello", range: NSRange(location: 0, length: 5), clipElements: [webArea])]
        )
        let exactSpan = [QuickReadSourceSpan(blockId: "ex", startUtf16: 0, endUtf16: 5)]
        let warmRes = QuickReadHighlightCoordinator.resolve(exactSrc, spans: exactSpan, frame: winFrame, invalidatedBlockIds: [], query: qExact, appElement: app)
        assertTrue({ if case .visible = warmRes { return true }; return false }(), "Warm resolve succeeds")
        let exactLimit = qExact.queriesUsed
        let qBoundary = MockHighlightAXQuery()
        qBoundary.maxQueries = exactLimit
        qBoundary.register(app, pid: pid, focusedWindow: win)
        qBoundary.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        qBoundary.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        qBoundary.register(exactEl, pid: pid, role: "AXStaticText", value: "hello", frame: CGRect(x: 20, y: 140, width: 50, height: 18), window: win, parent: webArea)
        qBoundary.boundsHandler = { _, r in CGRect(x: 20 + CGFloat(r.location) * 10, y: 140, width: CGFloat(r.length) * 10, height: 18) }
        let boundaryRes = QuickReadHighlightCoordinator.resolve(exactSrc, spans: exactSpan, frame: winFrame, invalidatedBlockIds: [], query: qBoundary, appElement: app)
        assertEq(boundaryRes, warmRes, "Exact budget exhaustion boundary (queriesUsed == maxQueries) must NOT drop completed result")

        // 2. 15 spans on 15 separate lines (> maxRects = 14 post-merge) -> .unavailable
        let q15Lines = MockHighlightAXQuery()
        q15Lines.register(app, pid: pid, focusedWindow: win)
        q15Lines.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        q15Lines.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        var elemBounds15Lines: [UInt: CGRect] = [:]
        for i in 0..<15 {
            let el = targets15["s\(i)"]!.element
            let f = CGRect(x: 20, y: 50 + CGFloat(i) * 30, width: 40, height: 18)
            q15Lines.register(el, pid: pid, role: "AXStaticText", value: "s\(i)", frame: f, window: win, parent: webArea)
            elemBounds15Lines[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] = f
        }
        q15Lines.boundsHandler = { el, r in
            guard let base = elemBounds15Lines[UInt(bitPattern: Unmanaged.passUnretained(el).toOpaque())] else { return nil }
            return CGRect(x: base.minX + CGFloat(r.location) * 8, y: base.minY, width: CGFloat(r.length) * 8, height: base.height)
        }
        let res15Lines = QuickReadHighlightCoordinator.resolve(src15, spans: spans15, frame: winFrame, invalidatedBlockIds: [], query: q15Lines, appElement: app)
        assertEq(res15Lines, .unavailable(visibleUniformBounds: false), "15 unmerged lines exceed maxRects = 14 -> .unavailable")
        assertTrue(!q15Lines.budgetExhausted, "15 unmerged lines resolved inside budget and rejected specifically by maxRects")

        // 3. Single-character styled leaf with sibling span -> valid
        let singleEl = AXUIElementCreateApplication(3301)
        let siblingEl = AXUIElementCreateApplication(3302)
        let qSingle = MockHighlightAXQuery()
        qSingle.register(app, pid: pid, focusedWindow: win)
        qSingle.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        qSingle.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        qSingle.register(singleEl, pid: pid, role: "AXStaticText", value: "A", frame: CGRect(x: 20, y: 100, width: 12, height: 18), window: win, parent: webArea)
        qSingle.register(siblingEl, pid: pid, role: "AXStaticText", value: "bc", frame: CGRect(x: 32, y: 100, width: 24, height: 18), window: win, parent: webArea)
        qSingle.boundsHandler = { el, r in
            if CFEqual(el, singleEl) { return CGRect(x: 20, y: 100, width: 12, height: 18) }
            if CFEqual(el, siblingEl) { return CGRect(x: 32 + CGFloat(r.location) * 12, y: 100, width: CGFloat(r.length) * 12, height: 18) }
            return nil
        }
        let singleSrcNoWeb = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid), window: win, document: webArea, webArea: nil,
            targets: [
                "a": QuickReadHighlightTarget(element: singleEl, value: "A", range: NSRange(location: 0, length: 1), clipElements: [webArea]),
                "bc": QuickReadHighlightTarget(element: siblingEl, value: "bc", range: NSRange(location: 0, length: 2), clipElements: [webArea]),
            ]
        )
        let resSingleWithSibling = QuickReadHighlightCoordinator.resolve(
            singleSrcNoWeb,
            spans: [QuickReadSourceSpan(blockId: "a", startUtf16: 0, endUtf16: 1), QuickReadSourceSpan(blockId: "bc", startUtf16: 0, endUtf16: 2)],
            frame: winFrame, invalidatedBlockIds: [], query: qSingle, appElement: app
        )
        assertEq(resSingleWithSibling, .visible([CGRect(x: 20, y: 100, width: 36, height: 18)]),
                 "Single-character styled leaf with sibling span validates and merges cleanly")

        // Single-character leaf standalone with webArea round-trip -> valid
        let emojiEl = AXUIElementCreateApplication(3303)
        qSingle.register(emojiEl, pid: pid, role: "AXStaticText", value: "🙂", frame: CGRect(x: 20, y: 200, width: 20, height: 20), window: win, parent: webArea)
        qSingle.setElementMarkerBase(emojiEl, startIdx: 50, text: "🙂")
        qSingle.markerBoundsForSubrange = { s, e in
            (s == 50 && e == 52) ? CGRect(x: 20, y: 200, width: 20, height: 20) : nil
        }
        let emojiSrc = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid), window: win, document: webArea, webArea: webArea,
            targets: ["e": QuickReadHighlightTarget(element: emojiEl, value: "🙂", range: NSRange(location: 0, length: 2), clipElements: [webArea])]
        )
        let resEmoji = QuickReadHighlightCoordinator.resolve(
            emojiSrc, spans: [QuickReadSourceSpan(blockId: "e", startUtf16: 0, endUtf16: 2)],
            frame: winFrame, invalidatedBlockIds: [], query: qSingle, appElement: app
        )
        assertEq(resEmoji, .visible([CGRect(x: 20, y: 200, width: 20, height: 20)]),
                 "Standalone single-grapheme emoji leaf validates via round-trip TextMarker bounds")

        // Single-character leaf returning whole-container box -> rejected (.unavailable)
        qSingle.markerBoundsForSubrange = { _, _ in CGRect(x: 0, y: 0, width: 400, height: 40) }
        let resGiantEmoji = QuickReadHighlightCoordinator.resolve(
            emojiSrc, spans: [QuickReadSourceSpan(blockId: "e", startUtf16: 0, endUtf16: 2)],
            frame: winFrame, invalidatedBlockIds: [], query: qSingle, appElement: app
        )
        if case .unavailable = resGiantEmoji {} else {
            assertTrue(false, "Single-grapheme leaf returning giant box must be rejected, got \(resGiantEmoji)")
        }

        // 4. Offscreen placeholder (height <= 2 or outside viewport) exits early BEFORE TextMarker queries
        let offscreenEl = AXUIElementCreateApplication(3304)
        let qOff = MockHighlightAXQuery()
        qOff.register(app, pid: pid, focusedWindow: win)
        qOff.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        qOff.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        qOff.register(offscreenEl, pid: pid, role: "AXStaticText", value: "offscreen prose",
                      rawSize: CGSize(width: 200, height: 1), rawPos: CGPoint(x: 20, y: 50), window: win, parent: webArea)
        let offSrc = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid), window: win, document: webArea, webArea: webArea,
            targets: ["off": QuickReadHighlightTarget(element: offscreenEl, value: "offscreen prose", range: NSRange(location: 0, length: 15), clipElements: [webArea])]
        )
        let resOff = QuickReadHighlightCoordinator.resolve(
            offSrc, spans: [QuickReadSourceSpan(blockId: "off", startUtf16: 0, endUtf16: 15)],
            frame: winFrame, invalidatedBlockIds: [], query: qOff, appElement: app
        )
        assertEq(resOff, .unavailable(visibleUniformBounds: false), "Offscreen 1px placeholder returns .unavailable (not visibleUniformBounds)")
        assertEq(qOff.textMarkerQueryCalls, 0, "Offscreen early exit must NOT spend TextMarker queries")

        // 5. Visible element with uniform bounds returns .unavailable(visibleUniformBounds: true), NEVER .sourceChanged
        let uniformEl = AXUIElementCreateApplication(3305)
        let qUni = MockHighlightAXQuery()
        qUni.register(app, pid: pid, focusedWindow: win)
        qUni.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        qUni.register(webArea, pid: pid, role: "AXWebArea", frame: winFrame, window: win, parent: win)
        qUni.register(uniformEl, pid: pid, role: "AXStaticText", value: "uniform prose", frame: CGRect(x: 20, y: 100, width: 300, height: 24), window: win, parent: webArea)
        qUni.boundsHandler = { _, _ in CGRect(x: 20, y: 100, width: 300, height: 24) }
        let uniSrc = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid), window: win, document: webArea, webArea: nil,
            targets: ["u": QuickReadHighlightTarget(element: uniformEl, value: "uniform prose", range: NSRange(location: 0, length: 13), clipElements: [webArea])]
        )
        let resUni = QuickReadHighlightCoordinator.resolve(
            uniSrc, spans: [QuickReadSourceSpan(blockId: "u", startUtf16: 0, endUtf16: 13)],
            frame: winFrame, invalidatedBlockIds: [], query: qUni, appElement: app
        )
        assertEq(resUni, .unavailable(visibleUniformBounds: true), "hasVariance == false on visible target returns .unavailable(visibleUniformBounds: true)")

        // 6. Clipped-empty rects return .unavailable (never .visible([]))
        let qClip = MockHighlightAXQuery()
        qClip.register(app, pid: pid, focusedWindow: win)
        qClip.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        qClip.register(webArea, pid: pid, role: "AXWebArea", frame: CGRect(x: 0, y: 0, width: 100, height: 100), window: win, parent: win)
        qClip.register(uniformEl, pid: pid, role: "AXStaticText", value: "uniform prose", frame: CGRect(x: 20, y: 20, width: 60, height: 20), window: win, parent: webArea)
        qClip.boundsHandler = { _, r in
            // Bounds lie outside webArea clip!
            CGRect(x: 500 + CGFloat(r.location) * 8, y: 500, width: CGFloat(r.length) * 8, height: 20)
        }
        let resClip = QuickReadHighlightCoordinator.resolve(
            uniSrc, spans: [QuickReadSourceSpan(blockId: "u", startUtf16: 0, endUtf16: 7)],
            frame: winFrame, invalidatedBlockIds: [], query: qClip, appElement: app
        )
        assertEq(resClip, .unavailable(visibleUniformBounds: false), "Clipped-empty rects must return .unavailable, never .visible([])")

        // 7. AXValue mismatch returns .blockChanged(blockId)
        qClip.register(uniformEl, pid: pid, role: "AXStaticText", value: "edited prose", frame: CGRect(x: 20, y: 20, width: 60, height: 20), window: win, parent: webArea)
        let resChanged = QuickReadHighlightCoordinator.resolve(
            uniSrc, spans: [QuickReadSourceSpan(blockId: "u", startUtf16: 0, endUtf16: 7)],
            frame: winFrame, invalidatedBlockIds: [], query: qClip, appElement: app
        )
        assertEq(resChanged, .blockChanged("u"), "Changed AXValue returns .blockChanged for that block")
    }

    private static func testSingleGlyphSlotOrderAndClipCache() {
        let pid: pid_t = 42
        let app = AXUIElementCreateApplication(pid)
        let win = AXUIElementCreateApplication(3500)
        let clipA = AXUIElementCreateApplication(3501)
        let clipB = AXUIElementCreateApplication(3501) // CFEqual alias to clipA
        let multiAEl = AXUIElementCreateApplication(3502)
        let singleEl = AXUIElementCreateApplication(3503)
        let multiBEl = AXUIElementCreateApplication(3504)
        let winFrame = CGRect(x: 0, y: 0, width: 1000, height: 800)
        let clipFrame = CGRect(x: 0, y: 0, width: 900, height: 700)

        var frameQueryCount = 0
        let q = MockHighlightAXQuery()
        q.onFrameQuery = { element in
            if CFEqual(element, clipA) { frameQueryCount += 1 }
        }
        q.register(app, pid: pid, focusedWindow: win)
        q.register(win, pid: pid, role: "AXWindow", frame: winFrame, minimized: false)
        q.register(clipA, pid: pid, role: "AXWebArea", frame: clipFrame, window: win, parent: win)
        q.register(multiAEl, pid: pid, role: "AXStaticText", value: "ab", frame: CGRect(x: 20, y: 100, width: 20, height: 18), window: win, parent: clipA)
        q.register(singleEl, pid: pid, role: "AXStaticText", value: "x", frame: CGRect(x: 40, y: 100, width: 10, height: 18), window: win, parent: clipA)
        q.register(multiBEl, pid: pid, role: "AXStaticText", value: "cd", frame: CGRect(x: 50, y: 100, width: 20, height: 18), window: win, parent: clipB)
        q.boundsHandler = { el, r in
            if CFEqual(el, multiAEl) { return CGRect(x: 20 + CGFloat(r.location) * 10, y: 100, width: CGFloat(r.length) * 10, height: 18) }
            if CFEqual(el, singleEl) { return CGRect(x: 40, y: 100, width: 10, height: 18) }
            if CFEqual(el, multiBEl) { return CGRect(x: 50 + CGFloat(r.location) * 10, y: 100, width: CGFloat(r.length) * 10, height: 18) }
            return nil
        }

        let source = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid),
            window: win,
            document: clipA,
            webArea: nil,
            targets: [
                "mA": QuickReadHighlightTarget(element: multiAEl, value: "ab", range: NSRange(location: 0, length: 2), clipElements: [clipA]),
                "s1": QuickReadHighlightTarget(element: singleEl, value: "x", range: NSRange(location: 0, length: 1), clipElements: [clipB]),
                "mB": QuickReadHighlightTarget(element: multiBEl, value: "cd", range: NSRange(location: 0, length: 2), clipElements: [clipB]),
            ]
        )
        let spans = [
            QuickReadSourceSpan(blockId: "mA", startUtf16: 0, endUtf16: 2),
            QuickReadSourceSpan(blockId: "s1", startUtf16: 0, endUtf16: 1),
            QuickReadSourceSpan(blockId: "mB", startUtf16: 0, endUtf16: 2),
        ]
        let res = QuickReadHighlightCoordinator.resolve(source, spans: spans, frame: winFrame, invalidatedBlockIds: [], query: q, appElement: app)
        assertEq(res, .visible([CGRect(x: 20, y: 100, width: 50, height: 18)]),
                 "[multiA, singleChar, multiB] must preserve original slot order so merge() produces 1 contiguous rect")
        assertEq(frameQueryCount, 1, "CFEqual clip elements clipA/clipB must hit retained HashableAXElement cache once")

        // Overflow indexOffset must safely degrade to .unavailable without arithmetic crash, and first-install failure must retry!
        let overflowTarget = QuickReadHighlightTarget(
            element: multiAEl, value: "ab", range: NSRange(location: 0, length: 2), clipElements: [clipA], indexOffset: Int.max - 1
        )
        let overflowSrc = QuickReadHighlightSource(
            map: makeSourceMap(pid: pid), window: win, document: clipA, webArea: nil, targets: ["ov": overflowTarget]
        )
        let overflowRes = QuickReadHighlightCoordinator.resolve(
            overflowSrc,
            spans: [QuickReadSourceSpan(blockId: "ov", startUtf16: 0, endUtf16: 2)],
            frame: winFrame,
            invalidatedBlockIds: [],
            query: q,
            appElement: app
        )
        assertEq(overflowRes, .unavailable(visibleUniformBounds: false), "Overflowing target.indexOffset must return .unavailable safely")

        var attempt = 0
        var activatedRetry = false
        let retryCoord = QuickReadHighlightCoordinator(
            windowFrameProvider: { _, _ in nil },
            frontmostPidProvider: { 42 },
            uptimeProvider: { 1.0 },
            observerFactory: { _, _, gen, _ in
                attempt += 1
                if attempt == 1 { return nil }
                return QuickReadHighlightCoordinator.ObserverInstallation(
                    activate: { if gen >= 2 { activatedRetry = true } },
                    deactivate: {}
                )
            },
            resolver: { _, _, _, _ in .unavailable(visibleUniformBounds: false) }
        )
        defer { retryCoord.stop() }
        let retrySrc = makeTestSource(win: win, doc: clipA, targets: [
            "r1": QuickReadHighlightTarget(element: multiAEl, value: "ab", range: NSRange(location: 0, length: 2)),
        ])
        retryCoord.setRequest("qr-first-fail", active: true)
        retryCoord.install(retrySrc, for: "qr-first-fail")
        retryCoord.receive(QuickReadHighlightUpdate(
            requestId: "qr-first-fail", playbackGeneration: 1, highlightRevision: 1, sourceMap: retrySrc.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "r1", startUtf16: 0, endUtf16: 2)]
        ))
        pumpMain(timeout: 0.25) { !retryCoord.hasPendingObserverInstall }
        assertEq(attempt, 1, "Initial failed AXObserver install must have run once before clearing pending state")
        retryCoord.receive(QuickReadHighlightUpdate(
            requestId: "qr-first-fail", playbackGeneration: 1, highlightRevision: 2, sourceMap: retrySrc.map,
            sourceSpans: [QuickReadSourceSpan(blockId: "r1", startUtf16: 0, endUtf16: 2)]
        ))
        pumpMain(timeout: 0.25) { activatedRetry }
        assertTrue(activatedRetry, "Failed initial AXObserver install must clear pending state so subsequent same-element update retries and activates")
    }

    private final class ParameterStubAXQuery: HighlightAXQuery {
        private let handler: (AXUIElement, String, CFTypeRef) -> CFTypeRef?
        init(handler: @escaping (AXUIElement, String, CFTypeRef) -> CFTypeRef?) {
            self.handler = handler
            super.init()
        }
        override func parameter(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef? {
            handler(element, attribute, parameter)
        }
    }

    private static func testSentinelLineRejectedBeforeRangeForLine() {
        let el = AXUIElementCreateApplication(3400)
        var rangeForLineCalls = 0
        let liveQuerySentinel = ParameterStubAXQuery { _, attr, _ in
            if attr == kAXLineForIndexParameterizedAttribute {
                return NSNumber(value: Int64(9_223_372_036_854_775_807))
            }
            if attr == kAXRangeForLineParameterizedAttribute {
                rangeForLineCalls += 1
                var r = CFRange(location: 0, length: 5)
                return AXValueCreate(.cfRange, &r)
            }
            return nil
        }
        assertTrue(liveQuerySentinel.line(el, 0) == nil, "Real HighlightAXQuery.line must reject 9223372036854775807")
        assertEq(rangeForLineCalls, 0, "AXRangeForLine must never be called on sentinel 9223372036854775807")

        let liveQueryNegative = ParameterStubAXQuery { _, attr, _ in
            if attr == kAXLineForIndexParameterizedAttribute {
                return NSNumber(value: Int64(-1))
            }
            if attr == kAXRangeForLineParameterizedAttribute {
                rangeForLineCalls += 1
            }
            return nil
        }
        assertTrue(liveQueryNegative.line(el, 0) == nil, "Real HighlightAXQuery.line must reject negative line")
        assertEq(rangeForLineCalls, 0, "AXRangeForLine must never be called on negative line")

        let liveQueryValid = ParameterStubAXQuery { _, attr, _ in
            if attr == kAXLineForIndexParameterizedAttribute {
                return NSNumber(value: 2)
            }
            if attr == kAXRangeForLineParameterizedAttribute {
                rangeForLineCalls += 1
                var r = CFRange(location: 0, length: 5)
                return AXValueCreate(.cfRange, &r)
            }
            return nil
        }
        assertEq(liveQueryValid.line(el, 0), NSRange(location: 0, length: 5), "Valid line returns range")
        assertEq(rangeForLineCalls, 1, "Valid line calls AXRangeForLine")
    }

    private static func testWebFallbackProvenancePreservation() {
        // 1. Multi-leaf raw marker walk: whitespace trimming, needle skip, newline split, emoji + combining char
        let leaf1Full = "SKIP_PREFIX  😀 Hello "
        let leaf2Full = "e\u{0301} world!\nSecond "
        let leaf3Full = "line here  "
        let raw = "  SKIP_PREFIX  😀 Hello e\u{0301} world!\nSecond line here  "
        let leaves = [
            AXExtractionRules.WebLeafProvenance(id: "leaf-1", fullValue: leaf1Full, sliceStartUtf16: 0, sliceEndUtf16: leaf1Full.utf16.count),
            AXExtractionRules.WebLeafProvenance(id: "leaf-2", fullValue: leaf2Full, sliceStartUtf16: 0, sliceEndUtf16: leaf2Full.utf16.count),
            AXExtractionRules.WebLeafProvenance(id: "leaf-3", fullValue: leaf3Full, sliceStartUtf16: 0, sliceEndUtf16: leaf3Full.utf16.count),
        ]
        guard let res = AXExtractionRules.buildWebTailFallbackBlocks(
            raw: raw,
            leaves: leaves,
            selectionText: "😀 Hello"
        ) else {
            assertTrue(false, "buildWebTailFallbackBlocks should succeed")
            return
        }
        assertTrue(!res.truncated, "Short web fallback must not flag truncated")
        assertEq(res.blocks.count, 2, "Splits cleanly into 2 newline-delimited blocks")
        assertEq(res.blocks[0].text, "😀 Hello e\u{0301} world!", "Block 0 trimmed and needle-aligned")
        assertEq(res.blocks[1].text, "Second line here", "Block 1 trimmed cleanly")

        // Verify exact UTF-16 provenance in block 0:
        // "😀 Hello " (9 UTF-16 units) comes from leaf1Full starting at offset 13 ("SKIP_PREFIX  " = 13)
        // "e\u{0301} world!" (9 UTF-16 units) comes from leaf2Full starting at offset 0
        assertEq(res.blocks[0].sourceSpans, [
            QuickReadSourceSpan(blockId: "leaf-1", startUtf16: 13, endUtf16: 22, blockOffsetUtf16: 0),
            QuickReadSourceSpan(blockId: "leaf-2", startUtf16: 0, endUtf16: 9, blockOffsetUtf16: 9),
        ], "Block 0 preserves exact leaf UTF-16 offsets across needle skip and emoji")
        // Verify exact UTF-16 provenance in block 1:
        // "Second " (7 UTF-16 units) comes from leaf2Full offset 10..<17 (after "\n")
        // "line here" (9 UTF-16 units) comes from leaf3Full offset 0..<9 (trailing spaces trimmed)
        assertEq(res.blocks[1].sourceSpans, [
            QuickReadSourceSpan(blockId: "leaf-2", startUtf16: 10, endUtf16: 17, blockOffsetUtf16: 0),
            QuickReadSourceSpan(blockId: "leaf-3", startUtf16: 0, endUtf16: 9, blockOffsetUtf16: 7),
        ], "Block 1 preserves exact leaf UTF-16 offsets across newline split and trimming")

        // Verify usedLeafRangeById covers full span range for each leaf
        assertEq(res.usedLeafRangeById["leaf-1"], NSRange(location: 13, length: 9), "leaf-1 range")
        assertEq(res.usedLeafRangeById["leaf-2"], NSRange(location: 0, length: 17), "leaf-2 range")
        assertEq(res.usedLeafRangeById["leaf-3"], NSRange(location: 0, length: 9), "leaf-3 range")

        // 2. 24,000-char UTF-16 boundary truncation (ending right on a surrogate pair emoji!)
        let prefix23999 = String(repeating: "a", count: 23_999)
        let truncLeaf1 = prefix23999 + "😀tail"
        let truncLeaf2 = "more text"
        guard let truncRes = AXExtractionRules.buildWebTailFallbackBlocks(
            raw: truncLeaf1 + "\n" + truncLeaf2,
            leaves: [
                AXExtractionRules.WebLeafProvenance(id: "t1", fullValue: truncLeaf1, sliceStartUtf16: 0, sliceEndUtf16: truncLeaf1.utf16.count),
                AXExtractionRules.WebLeafProvenance(id: "t2", fullValue: truncLeaf2, sliceStartUtf16: 0, sliceEndUtf16: truncLeaf2.utf16.count),
            ],
            selectionText: ""
        ) else {
            assertTrue(false, "Truncated web fallback should succeed")
            return
        }
        assertTrue(truncRes.truncated, "Must flag truncated when exceeding 24,000 UTF-16 chars")
        assertEq(truncRes.blocks.count, 1, "Second line past cap is omitted")
        assertEq(truncRes.blocks[0].text.utf16.count, 23_999, "Surrogate pair at boundary 23,999 is not split")
        assertEq(truncRes.blocks[0].sourceSpans, [
            QuickReadSourceSpan(blockId: "t1", startUtf16: 0, endUtf16: 23_999, blockOffsetUtf16: 0),
        ], "Truncated block preserves exact truncated span")
        assertTrue(truncRes.usedLeafRangeById["t2"] == nil, "Omitted leaf past 24k cap has no target")

        // 3. Unaligned / broken leaf sequence must NOT fabricate fake spans for later duplicate text
        let gapRaw = "First part [UNMAPPED_WIDGET] duplicate target"
        let gapLeaves = [
            AXExtractionRules.WebLeafProvenance(id: "g1", fullValue: "First part", sliceStartUtf16: 0, sliceEndUtf16: 10),
            AXExtractionRules.WebLeafProvenance(id: "g2", fullValue: "duplicate target", sliceStartUtf16: 0, sliceEndUtf16: 16),
        ]
        guard let gapRes = AXExtractionRules.buildWebTailFallbackBlocks(
            raw: gapRaw,
            leaves: gapLeaves,
            selectionText: ""
        ) else {
            assertTrue(false, "Unaligned segment still returns readable text")
            return
        }
        assertEq(gapRes.blocks[0].text, gapRaw, "Readable text preserved even when gap breaks alignment")
        assertEq(gapRes.blocks[0].sourceSpans, [
            QuickReadSourceSpan(blockId: "g1", startUtf16: 0, endUtf16: 10, blockOffsetUtf16: 0),
        ], "Only proved prefix leaf g1 has span; g2 after unprovable gap stays unmapped")
        assertTrue(gapRes.usedLeafRangeById["g2"] == nil, "Unaligned g2 must not emit target")

        // 3b. Uncollected prefix skipped by needle still aligns leaf0 cleanly at bodyStart
        guard let needlePrefixRes = AXExtractionRules.buildWebTailFallbackBlocks(
            raw: "[Copy] 😀 Hello",
            leaves: [AXExtractionRules.WebLeafProvenance(id: "np0", fullValue: "😀 Hello", sliceStartUtf16: 0, sliceEndUtf16: 8)],
            selectionText: "😀 Hello"
        ) else {
            assertTrue(false, "Needle prefix fallback should succeed")
            return
        }
        assertEq(needlePrefixRes.blocks[0].sourceSpans, [
            QuickReadSourceSpan(blockId: "np0", startUtf16: 0, endUtf16: 8, blockOffsetUtf16: 0),
        ], "Leaf starting at bodyStart after skipped widget aligns cleanly")

        // 4. Single-AXStaticText fallback preserves exact startUtf16/endUtf16 through trimming, slicing, and 24k truncation
        let singleFull = "  前文 😀 目标起点 后面内容  "
        guard let singleRes = AXExtractionRules.buildSingleStaticTextFallback(
            fullValue: singleFull,
            selectionText: "目标起点",
            precedingContext: nil,
            followingContext: nil
        ) else {
            assertTrue(false, "Single AXStaticText fallback should succeed")
            return
        }
        assertEq(singleRes.blocks.count, 1, "Single fallback emits 1 block")
        assertEq(singleRes.blocks[0].text, "目标起点 后面内容", "Sliced cleanly")
        let expectedStart = (singleFull as NSString).range(of: "目标起点").location
        assertEq(singleRes.blocks[0].startUtf16, expectedStart, "Single fallback preserves exact UTF-16 start after emoji")
        assertEq(singleRes.blocks[0].endUtf16, expectedStart + "目标起点 后面内容".utf16.count, "Single fallback preserves exact UTF-16 end")
        assertTrue(!singleRes.truncated, "Short single fallback is not truncated")

        let hugeSingle = "  " + String(repeating: "x", count: 23_999) + "😀extra"
        guard let hugeRes = AXExtractionRules.buildSingleStaticTextFallback(
            fullValue: hugeSingle,
            selectionText: "",
            precedingContext: nil,
            followingContext: nil
        ) else {
            assertTrue(false, "Truncated single AXStaticText fallback should succeed")
            return
        }
        assertTrue(hugeRes.truncated, "Huge single AXStaticText flags truncated")
        assertEq(hugeRes.blocks[0].text.utf16.count, 23_999, "Respects 24k boundary safely around emoji")
        assertEq(hugeRes.blocks[0].startUtf16, 2, "Preserves startUtf16 after leading whitespace")
        assertEq(hugeRes.blocks[0].endUtf16, 24_001, "Preserves endUtf16 after truncation")
    }
}
