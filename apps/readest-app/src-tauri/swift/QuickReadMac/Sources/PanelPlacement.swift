import AppKit

struct PanelPresentationPolicy {
    private var settingsLoaded = false
    private var requestedVisible = false
    private var resumeTarget: String?
    private var requestId: String?
    private var stateSeq: UInt64 = 0
    private var stateRevision: UInt64 = 0
    private var cancelled = false
    private var showedError = false

    var canRestore: Bool { settingsLoaded && resumeTarget != nil }
    var isVisible: Bool { canRestore && requestedVisible }

    mutating func loadSettings() { settingsLoaded = true }
    mutating func hide() { requestedVisible = false }
    mutating func restore() { if canRestore { requestedVisible = true } }

    mutating func invalidate(requestId: String, stateSeq: UInt64) {
        guard stateSeq >= self.stateSeq else { return }
        begin(requestId, stateSeq: stateSeq)
        clear()
    }

    @discardableResult
    mutating func apply(_ state: QuickReadPanelState) -> Bool {
        guard state.stateSeq >= stateSeq, state.stateRevision > stateRevision,
              state.stateSeq > stateSeq || state.requestId == requestId,
              !cancelled || state.requestId != requestId || state.lifecycle == "cancelled" else { return false }
        let isNew = state.requestId != requestId
        if isNew { begin(state.requestId, stateSeq: state.stateSeq) }
        stateSeq = state.stateSeq
        stateRevision = state.stateRevision
        guard let id = state.requestId, state.lifecycle != "cancelled", state.status != "idle" else {
            clear()
            return true
        }
        resumeTarget = id
        if isNew && state.status != "finished_reply" { requestedVisible = true }
        if state.status == "error" && !showedError && (state.canRetry || state.canSkip || state.canReadClipboard ||
            state.errorCode == "ax_permission_denied" || state.errorMessage?.isEmpty == false) {
            showedError = true
            requestedVisible = true
        }
        return true
    }

    private mutating func begin(_ id: String?, stateSeq: UInt64) {
        requestId = id
        self.stateSeq = stateSeq
        cancelled = false
        requestedVisible = false
        showedError = false
    }

    private mutating func clear() {
        resumeTarget = nil
        requestedVisible = false
        cancelled = requestId != nil
    }
}

struct MiniWindowPlacement {
    static func frame(size: CGSize, savedOrigin: CGPoint?, legacy: Bool,
                      screens: [CGRect], primary: CGRect) -> CGRect {
        let origin = savedOrigin.flatMap { $0.x.isFinite && $0.y.isFinite ? $0 : nil }
        let screen = origin.flatMap { p in screens.first { $0.insetBy(dx: -1, dy: -1).contains(p) } } ?? primary
        let safe = screen.insetBy(dx: 10, dy: 10)
        let preferred = origin ?? CGPoint(x: safe.maxX - size.width - 6, y: safe.midY - size.height / 2)
        let x = legacy && preferred.x > screen.midX ? preferred.x + 44 - size.width : preferred.x
        return clampPanelFrame(CGRect(origin: CGPoint(x: x, y: preferred.y), size: size), to: screen)
    }
}

enum QuickReadPanelCopy {
    static let miniWindow = "朗读迷你窗"
    static let showMiniWindow = "显示" + miniWindow
    static let hideMiniWindow = "隐藏到菜单栏"
    static let selectionToolbar = "划词工具条"
}

func clampPanelFrame(_ frame: CGRect, to visible: CGRect) -> CGRect {
    let safe = visible.insetBy(dx: 10, dy: 10)
    return CGRect(x: min(max(frame.minX, safe.minX), max(safe.minX, safe.maxX - frame.width)),
                  y: min(max(frame.minY, safe.minY), max(safe.minY, safe.maxY - frame.height)),
                  width: frame.width, height: frame.height)
}

enum QuickReadSpeedSliderPolicy {
    static let minRate: Double = 0.05
    static let maxRate: Double = 2.0
    static let step: Double = 0.05
    static let defaultRate: Double = 1.0
    static let popoverSize = CGSize(width: 248, height: 92)
    static let anchorGap: CGFloat = 6

    static func snap(_ rate: Double) -> Double {
        guard rate.isFinite else { return defaultRate }
        let clamped = min(maxRate, max(minRate, rate))
        let snapped = (((clamped / step).rounded() * step) * 100).rounded() / 100
        return min(maxRate, max(minRate, snapped))
    }

    static func stepped(from currentRate: Double, deltaSteps: Int) -> Double {
        let base = snap(currentRate)
        return snap(base + Double(deltaSteps) * step)
    }

    static func formatRate(_ rate: Double) -> String {
        guard rate.isFinite else { return "1.0×" }
        let rounded = (rate * 100).rounded() / 100
        if rounded.truncatingRemainder(dividingBy: 1) == 0 {
            return String(format: "%.1f×", rounded)
        }
        var s = String(format: "%.2f", rounded)
        while s.hasSuffix("0") { s.removeLast() }
        return s + "×"
    }

    static func popoverFrame(anchorScreenRect: CGRect,
                             popoverSize: CGSize = Self.popoverSize,
                             screens: [CGRect],
                             primary: CGRect) -> CGRect {
        let center = CGPoint(x: anchorScreenRect.midX, y: anchorScreenRect.midY)
        let screen = screens.first { $0.insetBy(dx: -1, dy: -1).contains(center) } ?? primary
        let safe = screen.insetBy(dx: 10, dy: 10)
        let preferredX = anchorScreenRect.midX - popoverSize.width / 2
        let belowY = anchorScreenRect.minY - anchorGap - popoverSize.height
        let aboveY = anchorScreenRect.maxY + anchorGap
        let preferredY: CGFloat
        if belowY >= safe.minY {
            preferredY = belowY
        } else if aboveY + popoverSize.height <= safe.maxY {
            preferredY = aboveY
        } else {
            preferredY = belowY
        }
        return clampPanelFrame(CGRect(origin: CGPoint(x: preferredX, y: preferredY), size: popoverSize), to: screen)
    }
}
