import CoreGraphics

@main struct PanelPlacementTest {
    static func main() {
        let primary = CGRect(x: 0, y: 0, width: 800, height: 600)
        let left = CGRect(x: -1440, y: 35, width: 1440, height: 850)
        let size = CGSize(width: 372, height: 184)
        let rightLegacy = MiniWindowPlacement.frame(size: size, savedOrigin: CGPoint(x: -56, y: 200), legacy: true,
                                                  screens: [primary, left], primary: primary)
        precondition(left.contains(rightLegacy) && rightLegacy.maxX == -12)
        let disconnected = MiniWindowPlacement.frame(size: size, savedOrigin: CGPoint(x: -1490, y: 900), legacy: true,
                                                     screens: [primary], primary: primary)
        precondition(primary.contains(disconnected) && disconnected.minX == 10 && disconnected.maxY == 590)
        precondition(QuickReadPanelCopy.showMiniWindow == "显示朗读迷你窗")
        precondition(QuickReadPanelCopy.selectionToolbar == "划词工具条")
        precondition(QuickReadPanelCopy.hideMiniWindow == "隐藏到菜单栏")

        // Speed slider policy: range 0.05..2.0, step 0.05, formatting, and screen-edge popover placement
        precondition(QuickReadSpeedSliderPolicy.snap(0.00) == 0.05)
        precondition(QuickReadSpeedSliderPolicy.snap(-1.0) == 0.05)
        precondition(QuickReadSpeedSliderPolicy.snap(0.05) == 0.05)
        precondition(QuickReadSpeedSliderPolicy.snap(0.074) == 0.05)
        precondition(QuickReadSpeedSliderPolicy.snap(0.076) == 0.10)
        precondition(QuickReadSpeedSliderPolicy.snap(1.0) == 1.0)
        precondition(QuickReadSpeedSliderPolicy.snap(1.124) == 1.10)
        precondition(QuickReadSpeedSliderPolicy.snap(1.126) == 1.15)
        precondition(QuickReadSpeedSliderPolicy.snap(2.0) == 2.0)
        precondition(QuickReadSpeedSliderPolicy.snap(2.5) == 2.0)
        precondition(QuickReadSpeedSliderPolicy.snap(.nan) == 1.0)
        precondition(QuickReadSpeedSliderPolicy.snap(.infinity) == 1.0)

        precondition(QuickReadSpeedSliderPolicy.stepped(from: 0.05, deltaSteps: -1) == 0.05)
        precondition(QuickReadSpeedSliderPolicy.stepped(from: 0.05, deltaSteps: 1) == 0.10)
        precondition(QuickReadSpeedSliderPolicy.stepped(from: 1.0, deltaSteps: -1) == 0.95)
        precondition(QuickReadSpeedSliderPolicy.stepped(from: 1.0, deltaSteps: 1) == 1.05)
        precondition(QuickReadSpeedSliderPolicy.stepped(from: 2.0, deltaSteps: 1) == 2.0)
        precondition(QuickReadSpeedSliderPolicy.stepped(from: 2.5, deltaSteps: -1) == 1.95)

        precondition(QuickReadSpeedSliderPolicy.formatRate(0.05) == "0.05×")
        precondition(QuickReadSpeedSliderPolicy.formatRate(0.5) == "0.5×")
        precondition(QuickReadSpeedSliderPolicy.formatRate(1.0) == "1.0×")
        precondition(QuickReadSpeedSliderPolicy.formatRate(1.05) == "1.05×")
        precondition(QuickReadSpeedSliderPolicy.formatRate(1.5) == "1.5×")
        precondition(QuickReadSpeedSliderPolicy.formatRate(2.0) == "2.0×")
        precondition(QuickReadSpeedSliderPolicy.formatRate(.nan) == "1.0×")

        let belowAnchor = CGRect(x: 300, y: 400, width: 48, height: 24)
        let belowFrame = QuickReadSpeedSliderPolicy.popoverFrame(anchorScreenRect: belowAnchor,
                                                                 screens: [primary, left], primary: primary)
        precondition(primary.contains(belowFrame))
        precondition(belowFrame.maxY == belowAnchor.minY - QuickReadSpeedSliderPolicy.anchorGap)

        let bottomAnchor = CGRect(x: 300, y: 40, width: 48, height: 24)
        let flippedAbove = QuickReadSpeedSliderPolicy.popoverFrame(anchorScreenRect: bottomAnchor,
                                                                   screens: [primary, left], primary: primary)
        precondition(primary.contains(flippedAbove))
        precondition(flippedAbove.minY == bottomAnchor.maxY + QuickReadSpeedSliderPolicy.anchorGap)

        let leftEdgeAnchor = CGRect(x: 4, y: 300, width: 48, height: 24)
        let leftClamped = QuickReadSpeedSliderPolicy.popoverFrame(anchorScreenRect: leftEdgeAnchor,
                                                                  screens: [primary, left], primary: primary)
        precondition(leftClamped.minX == 10)

        let rightEdgeAnchor = CGRect(x: 740, y: 300, width: 48, height: 24)
        let rightClamped = QuickReadSpeedSliderPolicy.popoverFrame(anchorScreenRect: rightEdgeAnchor,
                                                                   screens: [primary, left], primary: primary)
        precondition(rightClamped.maxX == 790)

        let secondaryAnchor = CGRect(x: -500, y: 400, width: 48, height: 24)
        let secondaryFrame = QuickReadSpeedSliderPolicy.popoverFrame(anchorScreenRect: secondaryAnchor,
                                                                     screens: [primary, left], primary: primary)
        precondition(left.contains(secondaryFrame))

        print("PASS legacy positioning, disconnected displays, speed slider policy, and unified copy")
    }
}
