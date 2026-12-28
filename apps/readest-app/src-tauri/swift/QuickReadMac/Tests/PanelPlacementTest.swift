import AppKit

@main struct PanelPlacementTest {
    static func main() {
        let screen = CGRect(x: -1440, y: 35, width: 1440, height: 850)
        let capsule = CGSize(width: 288, height: 52)
        for x in [screen.minX + 12, screen.maxX - 56] {
            let orb = CGRect(origin: CGPoint(x: x, y: 200), size: PanelAnchor.orbSize)
            let anchor = PanelAnchor(orb: orb, visible: screen)
            for _ in 0..<20 {
                let frame = anchor.frame(size: capsule, visible: screen)
                precondition(anchor.left ? frame.minX == orb.minX : frame.maxX == orb.maxX)
                precondition(anchor.frame(size: PanelAnchor.orbSize, visible: screen) == orb)
            }
        }
        let moved = PanelAnchor.snapped(at: CGPoint(x: -20, y: 10), bottom: 900, visible: screen)
        precondition(!moved.left && moved.orb.maxX == screen.maxX - 12 && moved.orb.maxY == screen.maxY - 10)
        let relocated = PanelAnchor(orb: moved.orb, visible: CGRect(x: 0, y: 0, width: 800, height: 600))
        precondition(relocated.orb.minX == 10 && relocated.orb.maxY == 590)
        var state = CapsuleDismissal(mode: .capsule, idle: true, visible: true, hovering: false, dragging: false, menuOpen: false)
        precondition(CapsuleDismissal.delay == 5 && state.startsTimer && state.acceptsOutsideClick)
        precondition(!state.shouldCollapse(onOwnedPanel: true) && state.shouldCollapse(onOwnedPanel: false))
        state.hovering = true
        precondition(!state.startsTimer && state.acceptsOutsideClick)
        state.hovering = false
        state.dragging = true
        precondition(!state.startsTimer && !state.acceptsOutsideClick)
        state.dragging = false
        state.menuOpen = true
        precondition(!state.startsTimer && !state.acceptsOutsideClick)
        state.menuOpen = false
        state.mode = .player
        precondition(!state.startsTimer && !state.acceptsOutsideClick)
        state.mode = .capsule
        state.idle = false
        precondition(!state.startsTimer && !state.acceptsOutsideClick)
        state.idle = true
        state.visible = false
        precondition(!state.startsTimer)
        let escape = CapsuleDismissal.escape
        precondition(escape(true, true, true, true) == .menu)
        precondition(escape(false, true, true, true) == .result)
        precondition(escape(false, false, true, true) == .toolbar)
        precondition(escape(false, false, false, true) == .capsule)
        precondition(escape(false, false, false, false) == .none)
        let timer = CapsuleIdleTimer(interval: 0.02)
        var fired = 0
        timer.update(enabled: true) { fired += 1 }
        timer.update(enabled: false) { fired += 10 }
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        precondition(fired == 0)
        timer.update(enabled: true) { fired += 1 }
        timer.update(enabled: true) { fired += 10 }
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        precondition(fired == 1)
        print("PASS left and right anchors, screen clamping, capsule dismissal and Escape priority")
    }
}
