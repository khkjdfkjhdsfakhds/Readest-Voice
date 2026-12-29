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
        print("PASS legacy positioning, disconnected displays, and unified copy")
    }
}
