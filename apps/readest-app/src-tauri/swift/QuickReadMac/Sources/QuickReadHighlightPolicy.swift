import ApplicationServices
import Foundation

/// Pure policy decisions for AX highlight observation, notification routing,
/// observer reuse, and frontmost event settle gating.
enum QuickReadHighlightNotificationAction: Equatable {
    case ignore
    case terminateSource
    case invalidateWindowGeometry
    case invalidateBlocks([String])
    case scheduleCoalescedRefresh
}

struct QuickReadObservedTarget {
    let element: AXUIElement
    let blockIds: [String]
    let notifications: [String]
}

struct QuickReadObserverPlan {
    let windowNotifications: [String]
    let spanTargets: [QuickReadObservedTarget]
}

enum QuickReadObserverReuseDecision: Equatable {
    case restartMonitorsAndObserver
    case reuseMonitorsSwapObserver
    case reuseAll
}

enum QuickReadHighlightPolicy {
    static let maxObservedTargets = 6

    static let windowNotifications: [String] = [
        kAXMovedNotification,
        kAXResizedNotification,
        kAXWindowMiniaturizedNotification,
        kAXUIElementDestroyedNotification,
    ]

    /// Builds an AXObserver subscription plan that never subscribes container
    /// `document` nodes and deduplicates up to 6 unique span target elements by `CFEqual`.
    static func observerPlan(
        window: AXUIElement,
        document: AXUIElement,
        spans: [QuickReadSourceSpan],
        targets: [String: QuickReadHighlightTarget]
    ) -> QuickReadObserverPlan {
        _ = document // Explicitly unused as a container subscription; self-document targets subscribe via `targets`.
        var uniqueElements: [AXUIElement] = []
        for span in spans {
            guard let target = targets[span.blockId] else { continue }
            if !uniqueElements.contains(where: { CFEqual($0, target.element) }) {
                uniqueElements.append(target.element)
                if uniqueElements.count >= maxObservedTargets { break }
            }
        }

        let spanTargets = uniqueElements.map { element -> QuickReadObservedTarget in
            let mappedBlockIds = targets.compactMap { blockId, target in
                CFEqual(target.element, element) ? blockId : nil
            }.sorted()
            let notifications: [String] = CFEqual(element, window)
                ? [kAXValueChangedNotification]
                : [kAXValueChangedNotification, kAXUIElementDestroyedNotification]
            return QuickReadObservedTarget(
                element: element,
                blockIds: mappedBlockIds,
                notifications: notifications
            )
        }
        return QuickReadObserverPlan(windowNotifications: windowNotifications, spanTargets: spanTargets)
    }

    static func classifyNotification(
        _ notification: String,
        element: AXUIElement,
        window: AXUIElement,
        observedTargets: [QuickReadObservedTarget]
    ) -> QuickReadHighlightNotificationAction {
        if CFEqual(element, window) {
            switch notification {
            case kAXUIElementDestroyedNotification:
                return .terminateSource
            case kAXMovedNotification, kAXResizedNotification, kAXWindowMiniaturizedNotification:
                return .invalidateWindowGeometry
            default:
                break
            }
        }
        if let matched = observedTargets.first(where: { CFEqual($0.element, element) }) {
            switch notification {
            case kAXUIElementDestroyedNotification:
                return .invalidateBlocks(matched.blockIds)
            case kAXValueChangedNotification:
                return .scheduleCoalescedRefresh
            default:
                return .ignore
            }
        }
        return .ignore
    }

    static func sameElementSet(_ lhs: [AXUIElement], _ rhs: [AXUIElement]) -> Bool {
        guard lhs.count == rhs.count else { return false }
        return lhs.allSatisfy { left in rhs.contains { CFEqual(left, $0) } }
            && rhs.allSatisfy { right in lhs.contains { CFEqual(right, $0) } }
    }

    static func reuseDecision(
        currentMap: QuickReadSourceMap?,
        newMap: QuickReadSourceMap,
        hasActiveMonitors: Bool,
        currentObserved: [AXUIElement],
        newObserved: [AXUIElement],
        hasObserverOrPending: Bool
    ) -> QuickReadObserverReuseDecision {
        guard hasActiveMonitors, currentMap == newMap else {
            return .restartMonitorsAndObserver
        }
        if hasObserverOrPending && sameElementSet(currentObserved, newObserved) {
            return .reuseAll
        }
        return .reuseMonitorsSwapObserver
    }

    static func shouldSettleOnEvent(active: Bool, sourcePid: pid_t?, frontmostPid: pid_t?) -> Bool {
        active && sourcePid != nil && sourcePid == frontmostPid
    }
}
