import AppKit
import ApplicationServices

@main struct SelectionBubbleLayoutTest {
    static func main() throws {
        _ = NSApplication.shared
        let controller = QuickReadFloatingPanelController()
        let panel = controller.bubblePanel
        defer { controller.hideSelectionBubble() }
        precondition(!panel.hasShadow)
        let backdrop = panel.contentView as! SelectionBubbleBackdropView
        let shadow = backdrop.shadowView!
        let bubble = shadow.subviews.first as! SelectionBubbleContainerView
        backdrop.appearance = NSAppearance(named: .aqua)

        if let visibleFrame = NSScreen.main?.visibleFrame {
            let cursor = NSPoint(x: visibleFrame.midX, y: visibleFrame.midY)
            let pid = ProcessInfo.processInfo.processIdentifier
            let app = AXUIElementCreateApplication(pid)
            controller.showSelectionBubble(snapshot: SelectionActionSnapshot(
                pid: pid, bundleId: "test", appName: "Test", text: "測試",
                window: app, fingerprint: SelectionFingerprint(anchor: app, selectedRange: nil, markers: nil, contentRevision: 0),
                geometry: SelectionToolbarGeometry(lineHeight: 16, multiline: false), windowFrame: nil, cursor: cursor,
                gesture: .keyboard, menu: .closed, sourcePrivacy: QuickReadSourcePrivacy(.axSelection)
            ))
            precondition(panel.isVisible)
            let card = controller.bubbleCardScreenFrame
            precondition(abs(card.midX - cursor.x) <= 1 && abs(card.minY - cursor.y - 9) <= 1)
            precondition(!controller.containsOwnPanelPoint(NSPoint(x: card.minX - 7, y: card.midY)))
            precondition(controller.containsOwnPanelPoint(NSPoint(x: card.midX, y: card.midY)))
        } else {
            print("SKIP on-screen selection bubble placement: macOS screen is unavailable to this process")
        }
        let normal = bubble.bounds.width
        precondition(bubble.bounds.height == 38 && normal < 485, "Unexpected layout: \(bubble.bounds)")
        precondition(bubble.layer?.cornerRadius == 10 && bubble.layer?.borderWidth == 0.5)
        let normalCard = controller.bubbleCardScreenFrame
        precondition(shadow.frame == backdrop.bounds.insetBy(dx: 14, dy: 14))
        precondition(shadow.frame.size == normalCard.size)
        precondition(backdrop.hitTest(backdrop.convert(NSPoint(x: 7, y: 33), to: backdrop.superview)) == nil)
        let first = bubble.items[0]
        let itemPoint = first.convert(NSPoint(x: first.bounds.midX, y: first.bounds.midY), to: backdrop.superview)
        precondition(backdrop.hitTest(itemPoint) === first)
        precondition(shadow.layer?.shadowOpacity == 0.08 && shadow.layer?.shadowRadius == 7)
        precondition(shadow.layer?.shadowOffset == CGSize(width: 0, height: -2))
        precondition(shadow.layer?.shadowPath?.boundingBoxOfPath == bubble.bounds)
        validateItems(in: bubble)
        let normalFrames = bubble.items.map(\.frame)
        let lightSurface = bubble.surface
        let lightInk = bubble.primaryInk
        let lightBorder = bubble.layer?.borderColor
        precondition(lightSurface.redComponent == 1 && lightInk.redComponent < 0.12)

        backdrop.appearance = NSAppearance(named: .darkAqua)
        precondition(shadow.layer?.shadowOpacity == 0.34 && shadow.layer?.shadowRadius == 8)
        precondition(bubble.surface != lightSurface && bubble.primaryInk != lightInk)
        precondition(bubble.surface.redComponent < 0.16 && bubble.primaryInk.redComponent > 0.94)
        precondition(bubble.layer?.borderColor != lightBorder)
        validateItems(in: bubble)
        precondition(bubble.items.map(\.frame) == normalFrames)

        bubble.setCopied(true)
        controller.layoutBubbleItems(resizeVisiblePanel: true)
        let copied = bubble.bounds.width
        precondition(shadow.layer?.shadowPath?.boundingBoxOfPath.width == copied)
        precondition(abs(controller.bubbleCardScreenFrame.midX - normalCard.midX) <= 1)
        precondition(controller.bubbleCardScreenFrame.minY == normalCard.minY)
        if panel.isVisible { precondition(controller.bubbleCardScreenFrame.width == copied) }
        let copy = bubble.items[SelectionAction.copy.rawValue]
        precondition(copy.label.stringValue == "已复制" && copied > normal)
        precondition(copy.label.textColor == bubble.primaryInk)
        precondition(copy.imageView.contentTintColor == .systemGreen)
        validateItems(in: bubble)
        precondition(bubble.items[0].frame == normalFrames[0])
        precondition(copy.frame.width - normalFrames[1].width == copied - normal)
        precondition(bubble.items[2].frame.minX - normalFrames[2].minX == copied - normal)
        bubble.setCopied(false)
        controller.layoutBubbleItems(resizeVisiblePanel: true)
        precondition(bubble.bounds.width == normal && bubble.items.map(\.frame) == normalFrames)
        precondition(shadow.layer?.shadowPath?.boundingBoxOfPath.width == normal)
        precondition(copy.label.stringValue == "复制" && copy.imageView.contentTintColor == bubble.primaryInk)
        let config = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .medium)
        let expectedCopy = NSImage(systemSymbolName: "square.on.square", accessibilityDescription: nil)!.withSymbolConfiguration(config)!
        precondition(copy.imageView.image?.size == expectedCopy.size)
        precondition(copy.imageView.image?.tiffRepresentation == expectedCopy.tiffRepresentation)
        let translate = bubble.items[SelectionAction.translate.rawValue].imageView.image
        precondition(translate?.isTemplate == true && translate?.size == NSSize(width: 16, height: 16))
        print("PASS selection bubble layout, symbols, appearances and copy feedback (\(normal)×38 pt normal, \(copied)×38 pt copied)")

        let subsetActions = ["explain", "copy", "translate", "selection"]
        let subsetTags = [0, 1, 2, 4, 6]
        controller.setSelectionBubbleActions(subsetActions)
        let subsetWidth = bubble.bounds.width
        precondition(bubble.items[SelectionAction.summarize.rawValue].isHidden)
        precondition(bubble.items[SelectionAction.fromHere.rawValue].isHidden)
        precondition(!bubble.items[SelectionAction.more.rawValue].isHidden)
        precondition(subsetWidth < normal)
        precondition(shadow.layer?.shadowPath?.boundingBoxOfPath == bubble.bounds)
        if panel.isVisible {
            precondition(controller.bubbleCardScreenFrame.width == subsetWidth)
            precondition(panel.frame.width == subsetWidth + 28)
            precondition(abs(controller.bubbleCardScreenFrame.midX - normalCard.midX) <= 1)
            precondition(controller.bubbleCardScreenFrame.minY == normalCard.minY)
        }
        validateItems(in: bubble, visibleTags: subsetTags)
        bubble.setCopied(true)
        controller.layoutBubbleItems(resizeVisiblePanel: true)
        precondition(bubble.bounds.width - subsetWidth == copied - normal)
        precondition(shadow.layer?.shadowPath?.boundingBoxOfPath == bubble.bounds)
        validateItems(in: bubble, visibleTags: subsetTags)
        bubble.setCopied(false)
        controller.layoutBubbleItems(resizeVisiblePanel: true)
        precondition(bubble.bounds.width == subsetWidth)

        bubble.setCopied(true)
        controller.setSelectionBubbleActions(["selection"])
        precondition(!bubble.copied && copy.isHidden && copy.label.stringValue == "复制")
        validateItems(in: bubble, visibleTags: [4, 6])
        controller.setSelectionBubbleActions([])
        precondition(bubble.bounds.width == normal && bubble.items.map(\.frame) == normalFrames)
        precondition(shadow.layer?.shadowPath?.boundingBoxOfPath == bubble.bounds)
        validateItems(in: bubble)
        print("PASS selection bubble action visibility, live resizing and default restoration (\(subsetWidth)×38 pt subset)")

        guard let path = ProcessInfo.processInfo.environment["QUICK_READ_BUBBLE_PREVIEW_DIR"], !path.isEmpty else { return }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let previews: [(String, NSAppearance.Name, Bool, [String]?)] = [
            ("light", .aqua, false, nil), ("dark", .darkAqua, false, nil), ("copied", .aqua, true, nil),
            ("subset", .aqua, false, subsetActions),
        ]
        for (name, appearance, isCopied, enabledActions) in previews {
            let image = bubble.renderPreview(appearanceName: appearance, copiedState: isCopied,
                                             enabledActions: enabledActions)!
            if enabledActions != nil {
                precondition(image.size.width == ceil(subsetWidth + 32))
            }
            let bitmap = image.representations.first as! NSBitmapImageRep
            precondition(bitmap.pixelsWide == Int(image.size.width * 2))
            precondition(bitmap.pixelsHigh == Int(image.size.height * 2))
            let file = "bubble-preview-\(name).png"
            try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent(file), options: .atomic)
            print("Wrote \(file) (\(bitmap.pixelsWide)×\(bitmap.pixelsHigh) px at 2×)")
        }
        precondition(bubble.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua)
        precondition(!bubble.copied && bubble.bounds.width == normal)
        precondition(bubble.enabledActionKeys == QuickReadSettings.defaultSelectionBubbleActions)
        validateItems(in: bubble)
    }

    private static func validateItems(in bubble: SelectionBubbleContainerView, visibleTags: [Int] = Array(0...6)) {
        precondition(bubble.items.map(\.actionTag) == Array(0...6))
        let visibleItems = bubble.items.filter { !$0.isHidden }
        precondition(visibleItems.map(\.actionTag) == visibleTags)
        precondition(visibleItems.first?.frame.minX == 5 && visibleItems.last?.frame.maxX == bubble.bounds.maxX - 5)
        for (index, item) in visibleItems.enumerated() {
            let isMore = item.actionTag == SelectionAction.more.rawValue
            precondition(bubble.bounds.contains(item.frame))
            precondition(item.frame.height == 30 && item.frame.minY == 4)
            precondition(item.imageView.image != nil && item.imageView.frame.size == item.iconSize)
            precondition(item.iconSize.width >= 16 && item.iconSize.height >= 16)
            precondition(item.imageView.imageScaling == .scaleNone)
            if index > 0 {
                precondition(item.frame.minX - visibleItems[index - 1].frame.maxX == (isMore ? 11 : 2))
            }
            if item.label.isHidden {
                precondition(isMore && item.frame.width == 30 && item.imageView.frame.midX == 15)
                precondition(item.accessibilityLabel() == "更多操作")
            } else {
                precondition(item.label.font?.pointSize == 13.5)
                precondition(item.bounds.contains(item.label.frame) && item.label.frame.width == ceil(item.label.fittingSize.width))
                precondition(item.label.frame.width == item.labelWidth)
                precondition(item.label.frame.minX - item.imageView.frame.maxX == 4.5)
                precondition(item.frame.width == 8 + item.imageView.frame.width + 4.5 + ceil(item.label.fittingSize.width) + 8)
            }
            precondition(item.label.textColor == bubble.primaryInk)
            if !bubble.copied || item.actionTag != SelectionAction.copy.rawValue {
                precondition(item.imageView.contentTintColor == bubble.primaryInk)
            }
        }
        precondition(bubble.divider.frame == NSRect(x: bubble.items[6].frame.minX - 5, y: 12, width: 1, height: 14))
    }
}
