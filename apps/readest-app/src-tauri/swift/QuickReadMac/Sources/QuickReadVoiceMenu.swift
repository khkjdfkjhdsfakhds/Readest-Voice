import AppKit

/// Shared menu rendering and click validation for the mini-window and the status item.
final class QuickReadVoiceMenu: NSObject {
    var catalog = QuickReadVoiceCatalogState()
    var onSelect: ((QuickReadVoiceSelection) -> Void)?
    var onRefresh: ((String) -> Void)?
    var onManage: (() -> Void)?
    var onFeedback: ((String) -> Void)?

    func makeMenu() -> NSMenu {
        let menu = NSMenu()
        if let current = catalog.current {
            for group in current.groups {
                let submenu = NSMenu()
                addVoices(group.voices, to: submenu, catalog: current)
                for language in group.languages ?? [] {
                    let languageMenu = NSMenu()
                    addVoices(language.voices, to: languageMenu, catalog: current)
                    let item = submenu.addItem(withTitle: language.label, action: nil, keyEquivalent: "")
                    item.submenu = languageMenu
                }
                if submenu.items.isEmpty {
                    submenu.addItem(withTitle: "暂无可选音色", action: nil, keyEquivalent: "")
                }
                if let serviceId = group.refreshServiceId {
                    submenu.addItem(.separator())
                    let refreshItem = addAction("刷新本地音色", #selector(refresh(_:)), to: submenu)
                    refreshItem.representedObject = serviceId
                    if let message = group.refreshMessage {
                        submenu.addItem(withTitle: message, action: nil, keyEquivalent: "")
                    }
                }
                let parent = menu.addItem(withTitle: group.label, action: nil, keyEquivalent: "")
                parent.submenu = submenu
            }
        } else if !catalog.legacy.isEmpty {
            for voice in catalog.legacy { menu.addItem(withTitle: voice.label, action: nil, keyEquivalent: "") }
        } else {
            menu.addItem(withTitle: "正在读取本机音色目录…", action: nil, keyEquivalent: "")
        }
        menu.addItem(.separator())
        addAction("添加 / 管理更多语音模型", #selector(manage), to: menu)
        return menu
    }

    private func addVoices(_ voices: [QuickReadVoiceOption], to menu: NSMenu, catalog: QuickReadVoiceCatalog) {
        for voice in voices {
            let item = addAction(voice.label, #selector(pick(_:)), to: menu)
            item.representedObject = voice.selection
            item.state = catalog.selected == voice.selection && catalog.accepts(voice.selection) ? .on : .off
        }
    }

    @discardableResult
    private func addAction(_ title: String, _ action: Selector, to menu: NSMenu) -> NSMenuItem {
        let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
        item.target = self
        return item
    }

    @objc private func pick(_ sender: NSMenuItem) {
        guard let selection = sender.representedObject as? QuickReadVoiceSelection,
              catalog.current?.accepts(selection) == true else {
            onFeedback?("音色目录已变化，请重新打开菜单并选择音色。")
            return
        }
        onSelect?(selection)
    }

    @objc private func refresh(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String { onRefresh?(id) }
    }

    @objc private func manage() { onManage?() }
}
