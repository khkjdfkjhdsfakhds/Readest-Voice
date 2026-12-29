import Foundation

@main struct PanelPresentationPolicyTest {
    static func main() {
        var policy = PanelPresentationPolicy()
        func update(_ id: String?, _ seq: UInt64, _ revision: UInt64, _ status: String,
                    cancelled: Bool = false, actionable: Bool = false) -> Bool {
            var state = QuickReadPanelState.initial
            state.requestId = id
            state.stateSeq = seq
            state.stateRevision = revision
            state.status = status
            state.lifecycle = cancelled ? "cancelled" : "active"
            state.canRetry = actionable
            return policy.apply(state)
        }
        precondition(!policy.isVisible && !policy.canRestore)
        precondition(update(nil, 0, 1, "idle"))
        precondition(update("qr-1", 1, 2, "playing"))
        precondition(!policy.isVisible && !policy.canRestore)
        policy.loadSettings()
        precondition(policy.isVisible && policy.canRestore)
        policy.hide()
        for (index, status) in ["paused", "playing", "playing", "loading_model", "playing"].enumerated() {
            precondition(update("qr-1", UInt64(index + 2), UInt64(index + 3), status))
            precondition(!policy.isVisible && policy.canRestore)
        }
        policy.restore()
        precondition(policy.isVisible)
        policy.hide()
        precondition(update("qr-7", 7, 8, "extracting") && policy.isVisible)
        policy.hide()
        precondition(update("qr-7", 7, 9, "awaiting_cloud_confirm") && policy.isVisible)
        policy.hide()
        precondition(update("qr-7", 7, 10, "awaiting_cloud_confirm") && !policy.isVisible)
        precondition(update("qr-7", 7, 11, "playing") && !policy.isVisible)
        precondition(update("qr-7", 7, 12, "awaiting_cloud_confirm") && !policy.isVisible)
        precondition(update("qr-7", 7, 13, "error") && !policy.isVisible)
        precondition(update("qr-7", 7, 14, "error", actionable: true) && policy.isVisible)
        policy.hide()
        precondition(update("qr-7", 7, 15, "error", actionable: true) && !policy.isVisible)
        precondition(update("qr-7", 7, 16, "finished_reply") && !policy.isVisible && policy.canRestore)
        policy.restore()
        precondition(update("qr-7", 7, 17, "finished_reply") && policy.isVisible)
        policy.hide()
        precondition(!update("qr-7", 7, 14, "error", actionable: true) && !policy.isVisible)
        precondition(!update("qr-1", 6, 18, "playing") && !policy.isVisible)
        precondition(!update("qr-other", 7, 18, "playing") && !policy.isVisible)
        policy.invalidate(requestId: "qr-7", stateSeq: 8)
        policy.restore()
        precondition(!policy.isVisible && !policy.canRestore)
        precondition(!update("qr-7", 7, 19, "playing"))
        precondition(update("qr-7", 8, 20, "idle", cancelled: true) && !policy.canRestore)
        precondition(!update("qr-7", 8, 21, "playing"))
        precondition(update("qr-9", 9, 22, "playing") && policy.isVisible)
        precondition(update("qr-9", 10, 23, "idle", cancelled: true) && !policy.isVisible && !policy.canRestore)
        print("PASS ordered panel presentation, manual hide/restore, and stop")
    }
}
