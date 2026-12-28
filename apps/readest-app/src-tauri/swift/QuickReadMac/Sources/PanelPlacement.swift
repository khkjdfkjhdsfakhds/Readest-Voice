import AppKit

struct PanelAnchor {
    static let orbSize = CGSize(width: 44, height: 44)
    let orb: CGRect
    let left: Bool

    init(orb: CGRect, visible: CGRect) {
        self.orb = Self.clamp(orb, to: visible)
        left = self.orb.midX < visible.midX
    }

    static func snapped(at point: CGPoint, bottom: CGFloat, visible: CGRect) -> Self {
        let x = point.x < visible.midX ? visible.minX + 12 : visible.maxX - orbSize.width - 12
        return Self(orb: CGRect(origin: CGPoint(x: x, y: bottom), size: orbSize), visible: visible)
    }

    func frame(size: CGSize, visible: CGRect) -> CGRect {
        Self.clamp(CGRect(x: left ? orb.minX : orb.maxX - size.width, y: orb.minY,
                          width: size.width, height: size.height), to: visible)
    }

    static func clamp(_ rect: CGRect, to visible: CGRect) -> CGRect {
        CGRect(x: min(max(visible.minX + 10, rect.minX), max(visible.minX + 10, visible.maxX - rect.width - 10)),
               y: min(max(visible.minY + 10, rect.minY), max(visible.minY + 10, visible.maxY - rect.height - 10)),
               width: rect.width, height: rect.height)
    }
}

struct CapsuleDismissal {
    static let delay: TimeInterval = 5
    var mode: PanelDisplayMode
    var idle: Bool
    var visible: Bool
    var hovering: Bool
    var dragging: Bool
    var menuOpen: Bool

    var acceptsOutsideClick: Bool { visible && idle && mode == .capsule && !dragging && !menuOpen }
    var startsTimer: Bool { acceptsOutsideClick && !hovering }

    func shouldCollapse(onOwnedPanel: Bool) -> Bool { acceptsOutsideClick && !onOwnedPanel }

    enum EscapeTarget { case menu, result, toolbar, capsule, none }

    static func escape(menu: Bool, result: Bool, toolbar: Bool, capsule: Bool) -> EscapeTarget {
        if menu { return .menu }
        if result { return .result }
        if toolbar { return .toolbar }
        return capsule ? .capsule : .none
    }
}

final class CapsuleIdleTimer {
    private var timer: Timer?
    private let interval: TimeInterval

    init(interval: TimeInterval = CapsuleDismissal.delay) { self.interval = interval }

    func update(enabled: Bool, onExpiry: @escaping () -> Void) {
        guard enabled else { stop(); return }
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.timer = nil
            onExpiry()
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    deinit { stop() }
}
