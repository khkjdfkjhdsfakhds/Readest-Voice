import AppKit
import Foundation

@main
struct QuickReadVoiceCatalogTest {
    static func main() throws {
        let option: [String: Any] = [
            "engine": "custom-tts", "serviceId": "local-qwen3", "modelId": "qwen3",
            "voiceId": "same", "voiceVersion": "revision-of-voice", "catalogRevision": "first",
            "label": "同名音色", "localOnly": true
        ]
        var other = option
        other["serviceId"] = "local-voxcpm2"
        other["modelId"] = "voxcpm2"
        func json(revision: String, includeLocal: Bool = true) throws -> String {
            let groups: [[String: Any]] = [
                ["id": "qwen", "label": "本地 Qwen3", "voices": includeLocal ? [option] : []],
                ["id": "edge", "label": "Edge", "voices": [],
                 "languages": [["label": "中文", "voices": [other]]]]
            ]
            let data = try JSONSerialization.data(withJSONObject: [
                "version": 2, "catalogRevision": revision, "groups": groups, "selected": option
            ])
            return String(decoding: data, as: UTF8.self)
        }
        let menu = QuickReadVoiceMenu()
        let legacy = """
        [{"id":"obsolete","label":"旧目录"}]
        """
        precondition(menu.catalog.update(legacy))
        precondition(menu.catalog.legacy.first?.id == "obsolete")
        let first = try json(revision: "first")
        precondition(menu.catalog.update(first))
        precondition(!menu.catalog.update(legacy))
        precondition(menu.catalog.legacy.isEmpty)
        let catalog = menu.catalog.current!
        let active = catalog.groups[0].voices[0].selection
        let differentService = catalog.groups[1].languages![0].voices[0].selection
        precondition(catalog.accepts(active))
        precondition(catalog.accepts(differentService))
        precondition(catalog.selected == active && catalog.selected != differentService)
        let rendered = menu.makeMenu()
        let menuItem = rendered.items[0].submenu!.items[0]
        precondition(menuItem.state == .on)
        precondition(rendered.items[1].submenu!.items[0].submenu!.items[0].state == .off)
        precondition(rendered.items.last?.title == "添加 / 管理更多语音模型")
        var clicks: [QuickReadVoiceSelection] = []
        var message: String?
        menu.onSelect = { clicks.append($0) }
        menu.onFeedback = { message = $0 }
        _ = menu.perform(menuItem.action!, with: menuItem)
        precondition(clicks == [active])
        let removed = try json(revision: "first", includeLocal: false)
        precondition(menu.catalog.update(removed))
        precondition(!menu.catalog.current!.accepts(active))
        _ = menu.perform(menuItem.action!, with: menuItem)
        precondition(clicks == [active] && message?.contains("目录已变化") == true)
        let changed = try json(revision: "later")
        precondition(menu.catalog.update(changed))
        precondition(!menu.catalog.current!.accepts(active))
        print("PASS Quick Read v2 grouped voices, composite checkmarks, removed services and stale menus")
    }
}
