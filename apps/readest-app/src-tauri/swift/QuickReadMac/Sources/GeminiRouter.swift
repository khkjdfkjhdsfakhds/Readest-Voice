import AppKit
import ApplicationServices

protocol PasteboardAccess {
    var changeCount: Int { get }
    var pasteboardItems: [NSPasteboardItem]? { get }
    @discardableResult func clearContents() -> Int
    func setString(_ string: String, forType type: NSPasteboard.PasteboardType) -> Bool
    func writeObjects(_ objects: [any NSPasteboardWriting]) -> Bool
}

extension NSPasteboard: PasteboardAccess {}

/// The original clipboard stays in memory and is restored only while we own the temporary contents.
final class PasteboardTransaction {
    private let pasteboard: PasteboardAccess
    private let items: [NSPasteboardItem]
    private var temporaryCount: Int?
    private let originalCount: Int

    private static func shouldSkipOfficeOLE(_ identifier: String) -> Bool {
        identifier.hasPrefix("com.microsoft.ole.source.")
    }

    init?(_ pasteboard: PasteboardAccess = NSPasteboard.general) {
        self.pasteboard = pasteboard
        originalCount = pasteboard.changeCount
        var copied: [NSPasteboardItem] = []
        for source in pasteboard.pasteboardItems ?? [] {
            let item = NSPasteboardItem()
            guard !source.types.isEmpty else { return nil }
            var copiedAny = false
            for type in source.types {
                let identifier = type.rawValue.lowercased()
                if Self.shouldSkipOfficeOLE(identifier) { continue }
                guard !identifier.contains("concealed"), !identifier.contains("transient"),
                      !identifier.contains("promised"), !identifier.contains("filepromise"),
                      let data = source.data(forType: type), item.setData(data, forType: type) else { return nil }
                copiedAny = true
            }
            guard copiedAny else { return nil }
            copied.append(item)
        }
        guard pasteboard.changeCount == originalCount else { return nil }
        items = copied
    }

    func write(_ text: String) -> Bool {
        guard temporaryCount == nil, pasteboard.changeCount == originalCount else { return false }
        pasteboard.clearContents()
        let written = pasteboard.setString(text, forType: .string)
        temporaryCount = pasteboard.changeCount
        if !written { _ = restore() }
        return written
    }

    var ownsClipboard: Bool { temporaryCount == pasteboard.changeCount }

    /// The user needs the prompt for a manual paste when a draft blocks automation.
    static func keepPrompt(_ text: String, replacing transaction: PasteboardTransaction?,
                           on pasteboard: PasteboardAccess = NSPasteboard.general) -> Bool {
        if let transaction {
            guard transaction.ownsClipboard else { return false }
            transaction.temporaryCount = nil
            return true
        }
        pasteboard.clearContents()
        return pasteboard.setString(text, forType: .string)
    }

    @discardableResult func restore() -> Bool {
        guard let count = temporaryCount else { return true }
        temporaryCount = nil
        guard pasteboard.changeCount == count else { return true }
        pasteboard.clearContents()
        return items.isEmpty || pasteboard.writeObjects(items)
    }
}

final class GeminiRouter {
    private static let nativeID = "com.google.GeminiMacOS"
    private static let webURL = URL(string: "https://gemini.google.com/app")!
    private static let nativePath = URL(fileURLWithPath: "/Applications/Gemini.app")
    private static let pwaID = "com.google.Chrome.app.gdfaincndogidkdcdkhapmbffkckdkhn"
    private let worker = DispatchQueue(label: "com.readest.voice.gemini", qos: .userInitiated)
    private var operation: UUID?
    private var transaction: PasteboardTransaction?
    private var activation: NSObjectProtocol?
    private var focusObserver: AXObserver?
    private var observedComposer: Composer?
    private var targetPid: pid_t?
    private var feedback: ((String) -> Void)?
    private var pendingPrompt: (text: String, target: String, submit: Bool)?
    var onRecovery: ((String, (() -> Void)?, @escaping () -> Void) -> Void)?

    private struct Composer {
        let app: AXUIElement
        let window: AXUIElement
        let input: AXUIElement
        let webArea: AXUIElement?
        let pid: pid_t
        let isMini: Bool
    }

    private enum WindowSearch {
        case openMini(until: Date, tryShortcut: Bool)
        case waitForShortcut(until: Date, menuDeadline: Date)
        case waitForMenu(until: Date)
        case waitForMini
        case regular
    }

    static func isTargetActive(workspaceFrontPid: pid_t?, targetPid: pid_t, isMini: Bool, axFrontmost: Bool) -> Bool {
        workspaceFrontPid == targetPid || (isMini && axFrontmost)
    }

    static func menuShortcutFlags(from modifiers: Int) -> CGEventFlags? {
        guard (0...0x0F).contains(modifiers) else { return nil }
        var flags: CGEventFlags = []
        if modifiers & 0x01 != 0 { flags.insert(.maskShift) }
        if modifiers & 0x02 != 0 { flags.insert(.maskAlternate) }
        if modifiers & 0x04 != 0 { flags.insert(.maskControl) }
        if modifiers & 0x08 == 0 { flags.insert(.maskCommand) }
        return flags.intersection([.maskCommand, .maskAlternate, .maskControl]).isEmpty ? nil : flags
    }

    static func isGeminiURL(_ url: URL) -> Bool {
        url.scheme == "https" && url.host == "gemini.google.com"
    }

    private func pwaURL() -> URL? {
        let workspace = NSWorkspace.shared
        var candidates = NSRunningApplication.runningApplications(withBundleIdentifier: Self.pwaID).compactMap(\.bundleURL)
        if let registered = workspace.urlForApplication(withBundleIdentifier: Self.pwaID) { candidates.append(registered) }
        let files = FileManager.default
        for root in [files.homeDirectoryForCurrentUser.appendingPathComponent("Applications"), URL(fileURLWithPath: "/Applications")] {
            let folders = (try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)) ?? []
            for folder in folders where folder.lastPathComponent.lowercased().contains(" apps") {
                candidates += (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)) ?? []
            }
        }
        return candidates.first { candidate in
            guard candidate.pathExtension == "app", let bundle = Bundle(url: candidate),
                  let id = bundle.bundleIdentifier?.lowercased(), id.contains(".app."),
                  id.contains("chrome") || id.contains("chromium") || id.contains("edgemac"),
                  let shortcut = bundle.object(forInfoDictionaryKey: "CrAppModeShortcutURL") as? String,
                  let url = URL(string: shortcut) else { return false }
            return Self.isGeminiURL(url)
        }
    }

    func start(prompt: String, preference: String, submit: Bool, feedback: @escaping (String) -> Void) {
        guard operation == nil else { feedback("正在填写 Gemini"); return }
        let id = UUID()
        operation = id
        self.feedback = feedback
        pendingPrompt = (prompt, preference, submit)
        let workspace = NSWorkspace.shared
        let originPid = workspace.frontmostApplication?.processIdentifier
        let runningNative = NSRunningApplication.runningApplications(withBundleIdentifier: Self.nativeID).first?.bundleURL
        let nativeApp = [Self.nativePath, runningNative].compactMap { $0 }.first {
            Bundle(url: $0)?.bundleIdentifier == Self.nativeID
        }
        let preferredNative = preference == "web_app" ? nil : nativeApp
        let webApp = preferredNative == nil ? pwaURL() : nil
        let target = preferredNative ?? webApp
        let native = preferredNative != nil
        if target == nil {
            feedback(preference == "native_app" ? "未找到 Gemini 客户端，正在打开网页版" : "未找到 Gemini 网页版 App，正在打开网页版")
        }
        let browserURL = workspace.urlForApplication(toOpen: Self.webURL)
        let allowedIDs = Set([target ?? browserURL].compactMap { $0.flatMap(Bundle.init(url:))?.bundleIdentifier })
        let chromiumHost = target == webApp ? webApp.flatMap { Bundle(url: $0)?.bundleIdentifier?.components(separatedBy: ".app.").first } : nil
        activation = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                               object: nil, queue: .main) { [weak self] event in
            let app = event.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            guard let self, self.operation == id, let app else { return }
            // The app that was already frontmost can remain so while Mini Chat owns keyboard focus.
            if native, app.processIdentifier == originPid, let targetPid = self.targetPid {
                if let composer = self.observedComposer {
                    if self.stillTarget(composer, focused: true) { return }
                } else if Self.attribute(AXUIElementCreateApplication(targetPid), "AXFrontmost") as? Bool == true {
                    return
                }
            }
            if let targetPid = self.targetPid, self.transaction != nil {
                guard app.processIdentifier != targetPid else { return }
            } else {
                guard app.processIdentifier != self.targetPid,
                      !allowedIDs.contains(app.bundleIdentifier ?? ""),
                      chromiumHost == nil || app.bundleIdentifier != chromiumHost else { return }
            }
            self.finish("已切换应用，取消 Gemini 填写", recoverable: true)
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = !native
        let opened: (NSRunningApplication?, Error?) -> Void = { [weak self] app, error in
            DispatchQueue.main.async {
                guard let self, self.operation == id else { return }
                guard let app, error == nil else { self.finish("无法打开 Gemini", recoverable: true); return }
                self.targetPid = app.processIdentifier
                let now = Date()
                self.waitForComposer(id: id, app: app, native: native, chromiumHost: chromiumHost,
                                     deadline: now.addingTimeInterval(10),
                                     search: native ? .openMini(until: now.addingTimeInterval(3), tryShortcut: true) : .regular,
                                     prompt: prompt, submit: submit)
            }
        }
        if native, let running = NSRunningApplication.runningApplications(withBundleIdentifier: Self.nativeID).first {
            opened(running, nil)
        } else if let target {
            workspace.openApplication(at: target, configuration: config, completionHandler: opened)
        } else if browserURL != nil {
            workspace.open(Self.webURL, configuration: config, completionHandler: opened)
        } else { finish("找不到可用浏览器", recoverable: true) }
    }

    private func waitForComposer(id: UUID, app: NSRunningApplication, native: Bool, chromiumHost: String?,
                                 deadline: Date, search: WindowSearch, prompt: String, submit: Bool) {
        guard operation == id else { return }
        guard Date() < deadline else { finish("未找到 Gemini 输入框，请登录或点入输入框后重试", recoverable: true); return }
        worker.async {
            let front = NSWorkspace.shared.frontmostApplication
            let workspaceFrontPid = front?.processIdentifier
            var nextSearch = search
            var composer: Composer?
            var activateRegular = false
            if native {
                let pid = app.processIdentifier
                let axApp = Self.applicationElement(pid: pid)
                let operationIsCurrent = { DispatchQueue.main.sync { self.operation == id } }
                switch search {
                case .openMini(let until, let tryShortcut):
                    if let mini = Self.existingMiniWindow(app: axApp) {
                        Self.raiseMiniChat(app: axApp, window: mini, operationIsCurrent: operationIsCurrent)
                        nextSearch = .waitForMini
                    } else if Date() >= until {
                        activateRegular = true
                    } else {
                        let shortcut = tryShortcut ? Self.readMiniChatShortcut(app: axApp) : nil
                        // Recheck after reading the menu. A global shortcut toggles an already open window.
                        if let mini = Self.existingMiniWindow(app: axApp) {
                            Self.raiseMiniChat(app: axApp, window: mini, operationIsCurrent: operationIsCurrent)
                            nextSearch = .waitForMini
                        } else if let (code, flags) = shortcut, operationIsCurrent(),
                                  Self.postGlobalShortcut(code, flags: flags) {
                            nextSearch = .waitForShortcut(until: Date().addingTimeInterval(1.2), menuDeadline: until)
                        } else if Date() < until, Self.openMiniChat(app: axApp, operationIsCurrent: operationIsCurrent) {
                            nextSearch = .waitForMenu(until: until)
                        } else {
                            nextSearch = .openMini(until: until, tryShortcut: tryShortcut && shortcut == nil)
                        }
                    }
                case .waitForShortcut(let until, let menuDeadline):
                    if let mini = Self.existingMiniWindow(app: axApp) {
                        Self.raiseMiniChat(app: axApp, window: mini, operationIsCurrent: operationIsCurrent)
                        nextSearch = .waitForMini
                    } else if Date() >= until {
                        nextSearch = .openMini(until: menuDeadline, tryShortcut: false)
                    }
                case .waitForMenu(let until):
                    if let mini = Self.existingMiniWindow(app: axApp) {
                        Self.raiseMiniChat(app: axApp, window: mini, operationIsCurrent: operationIsCurrent)
                        nextSearch = .waitForMini
                    } else if Date() >= until {
                        activateRegular = true
                    }
                case .waitForMini:
                    if Self.attribute(axApp, "AXFrontmost") as? Bool == true {
                        composer = Self.locate(app: axApp, pid: pid, native: true, miniOnly: true)
                    }
                case .regular:
                    let axFrontmost = Self.attribute(axApp, "AXFrontmost") as? Bool == true
                    if workspaceFrontPid == pid || axFrontmost,
                       let candidate = Self.locate(app: axApp, pid: pid, native: true, miniOnly: false),
                       Self.isTargetActive(workspaceFrontPid: workspaceFrontPid, targetPid: pid,
                                           isMini: candidate.isMini, axFrontmost: axFrontmost) {
                        composer = candidate
                    }
                }
            } else if let front, front.processIdentifier == app.processIdentifier ||
                (chromiumHost != nil && front.bundleIdentifier == chromiumHost) {
                let pid = front.processIdentifier
                composer = Self.locate(app: Self.applicationElement(pid: pid), pid: pid, native: false, miniOnly: false)
            }
            let result = (composer: composer, search: nextSearch, activateRegular: activateRegular)
            DispatchQueue.main.async {
                guard self.operation == id else { return }
                if let composer = result.composer {
                    self.insert(id: id, into: composer, prompt: prompt, submit: submit)
                } else {
                    if result.activateRegular { app.activate(options: []) }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                        self.waitForComposer(id: id, app: app, native: native, chromiumHost: chromiumHost,
                                             deadline: deadline, search: result.activateRegular ? .regular : result.search,
                                             prompt: prompt, submit: submit)
                    }
                }
            }
        }
    }

    private static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        ComposerVerifier.attribute(element, name)
    }

    private static func applicationElement(pid: pid_t) -> AXUIElement {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        return app
    }

    private static func miniChatMenuItem(app: AXUIElement) -> AXUIElement? {
        guard let bar = element(app, "AXMenuBar"),
              let items = attribute(bar, "AXChildren") as? [AXUIElement] else { return nil }
        let fileTitles = ["File", "文件", "檔案"]
        guard let file = items.first(where: { fileTitles.contains(attribute($0, "AXTitle") as? String ?? "") }),
              let menu = (attribute(file, "AXChildren") as? [AXUIElement])?.first,
              let entries = attribute(menu, "AXChildren") as? [AXUIElement] else { return nil }
        let titles = ["Open Mini Chat", "打开迷你聊天", "開啟迷你聊天"]
        return entries.first { titles.contains(attribute($0, "AXTitle") as? String ?? "") }
    }

    private static func readMiniChatShortcut(app: AXUIElement) -> (CGKeyCode, CGEventFlags)? {
        guard let item = miniChatMenuItem(app: app),
              let modifiers = attribute(item, "AXMenuItemCmdModifiers") as? Int,
              let flags = menuShortcutFlags(from: modifiers) else { return nil }
        if let virtualKey = attribute(item, "AXMenuItemCmdVirtualKey") as? Int,
           let code = CGKeyCode(exactly: virtualKey) {
            return (code, flags)
        }
        return attribute(item, "AXMenuItemCmdChar") as? String == " " ? (49, flags) : nil
    }

    private static func openMiniChat(app: AXUIElement, operationIsCurrent: () -> Bool) -> Bool {
        guard let item = miniChatMenuItem(app: app), existingMiniWindow(app: app) == nil,
              operationIsCurrent() else { return false }
        return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
    }

    static func isMiniWindow(title: String, subrole: String) -> Bool {
        title.hasPrefix("Gemini Mini Chat") || subrole == "AXSystemDialog"
    }

    private static func isMiniWindow(_ window: AXUIElement) -> Bool {
        isMiniWindow(title: attribute(window, "AXTitle") as? String ?? "",
                     subrole: attribute(window, "AXSubrole") as? String ?? "")
    }

    private static func existingMiniWindow(app: AXUIElement) -> AXUIElement? {
        if let focused = element(app, "AXFocusedWindow"), isMiniWindow(focused) { return focused }
        return (attribute(app, "AXWindows") as? [AXUIElement])?.first(where: { isMiniWindow($0) })
    }

    private static func raiseMiniChat(app: AXUIElement, window: AXUIElement, operationIsCurrent: () -> Bool) {
        guard operationIsCurrent() else { return }
        AXUIElementSetAttributeValue(app, "AXFrontmost" as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }

    private static func element(_ parent: AXUIElement, _ name: String) -> AXUIElement? {
        guard let value = attribute(parent, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    private static func verifiedWebArea(_ node: AXUIElement) -> Bool {
        if let url = attribute(node, "AXURL") as? URL { return isGeminiURL(url) }
        if let string = attribute(node, "AXURL") as? String, let url = URL(string: string) { return isGeminiURL(url) }
        return false
    }

    private static func composerLabel(_ input: AXUIElement) -> String {
        ["AXDescription", "AXTitle", "AXPlaceholderValue", "AXDOMIdentifier", "AXHelp"]
            .compactMap { attribute(input, $0) as? String }.joined(separator: " ").lowercased()
    }

    private static func eligibleInput(_ input: AXUIElement, label: String) -> Bool {
        let subrole = attribute(input, "AXSubrole") as? String
        return attribute(input, "AXEnabled") as? Bool != false && subrole != "AXSecureTextField" &&
            subrole != "AXSearchField" && !label.contains("search") && !label.contains("搜索") &&
            !label.contains("搜尋")
    }

    private static func locate(app: AXUIElement, pid: pid_t, native: Bool, miniOnly: Bool) -> Composer? {
        guard let window = element(app, "AXFocusedWindow") else { return nil }
        let mini = native && isMiniWindow(window)
        if miniOnly && !mini { return nil }
        if mini, let focused = element(app, "AXFocusedUIElement"),
           attribute(focused, "AXRole") as? String == "AXTextArea",
           eligibleInput(focused, label: composerLabel(focused)) {
            return Composer(app: app, window: window, input: focused, webArea: nil, pid: pid, isMini: true)
        }
        let deadline = Date().addingTimeInterval(0.45)
        var nodes: [(AXUIElement, AXUIElement?)] = [(window, nil)]
        var candidates: [Composer] = []
        var index = 0
        var truncated = false
        while index < nodes.count && Date() < deadline {
            let (node, inheritedWeb) = nodes[index]
            index += 1
            guard let role = attribute(node, "AXRole") as? String else { continue }
            var web = inheritedWeb
            if role == "AXWebArea" {
                if verifiedWebArea(node) { web = node }
                else if !native { continue }
            }
            if (native || web != nil), role == "AXTextArea" || (!mini && role == "AXTextField") {
                let label = composerLabel(node)
                let hints = ["ask gemini", "message gemini", "enter a prompt", "assign a task", "enter your prompt",
                             "rich-textarea", "向 gemini",
                             "问问 gemini", "問問 gemini", "输入提示", "輸入提示", "问 gemini", "問 gemini"]
                if hints.contains(where: label.contains), eligibleInput(node, label: label) {
                    candidates.append(Composer(app: app, window: window, input: node, webArea: web, pid: pid, isMini: mini))
                }
            }
            if let children = attribute(node, "AXChildren") as? [AXUIElement] {
                truncated = truncated || children.count > 550 - nodes.count
                nodes.append(contentsOf: children.prefix(550 - nodes.count).map { ($0, web) })
            }
        }
        return !truncated && index == nodes.count && candidates.count == 1 ? candidates[0] : nil
    }

    private func stillTarget(_ composer: Composer, focused: Bool) -> Bool {
        guard Self.isTargetActive(workspaceFrontPid: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                                  targetPid: composer.pid, isMini: composer.isMini,
                                  axFrontmost: composer.isMini && Self.attribute(composer.app, "AXFrontmost") as? Bool == true),
              let window = Self.element(composer.app, "AXFocusedWindow"), CFEqual(window, composer.window) else { return false }
        if let web = composer.webArea, !Self.verifiedWebArea(web) { return false }
        guard focused else { return true }
        guard let field = Self.element(composer.app, "AXFocusedUIElement") else { return false }
        return CFEqual(field, composer.input) && Self.attribute(composer.input, "AXFocused") as? Bool != false
    }

    private func observeFocus(_ composer: Composer) {
        var observer: AXObserver?
        guard AXObserverCreate(composer.pid, { _, _, _, context in
            guard let context else { return }
            let router = Unmanaged<GeminiRouter>.fromOpaque(context).takeUnretainedValue()
            if let target = router.observedComposer, !router.stillTarget(target, focused: true) {
                router.finish("Gemini 焦点已变化，已取消发送", recoverable: true)
            }
        }, &observer) == .success, let observer else { return }
        observedComposer = composer
        focusObserver = observer
        let context = Unmanaged.passUnretained(self).toOpaque()
        AXObserverAddNotification(observer, composer.app, kAXFocusedUIElementChangedNotification as CFString, context)
        AXObserverAddNotification(observer, composer.app, kAXFocusedWindowChangedNotification as CFString, context)
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
    }

    private func insert(id: UUID, into composer: Composer, prompt: String, submit: Bool) {
        targetPid = composer.pid
        guard stillTarget(composer, focused: false) else {
            finish("Gemini 焦点已变化，已取消填写", recoverable: true); return
        }
        let draft = ComposerVerifier.read(composer.input)
        guard stillTarget(composer, focused: false) else {
            finish("Gemini 焦点已变化，已取消填写", recoverable: true); return
        }
        guard draft.safelyEmpty else { protectDraft(prompt); return }
        AXUIElementSetAttributeValue(composer.input, "AXFocused" as CFString, kCFBooleanTrue)
        guard stillTarget(composer, focused: true) else {
            finish("无法聚焦 Gemini 输入框", recoverable: true); return
        }
        guard let transaction = PasteboardTransaction(), transaction.write(prompt) else {
            finish("无法完整备份剪贴板，已取消填写", recoverable: true); return
        }
        self.transaction = transaction
        let focusedDraft = ComposerVerifier.read(composer.input)
        guard stillTarget(composer, focused: true) else {
            finish("Gemini 焦点已变化，已取消填写", recoverable: true); return
        }
        guard focusedDraft.safelyEmpty else { protectDraft(prompt); return }
        observeFocus(composer)
        guard transaction.ownsClipboard, stillTarget(composer, focused: true),
              Self.key(9, flags: .maskCommand, pid: composer.pid) else {
            finish("Gemini 焦点或剪贴板已变化，已取消填写", recoverable: true); return
        }
        let start = DispatchTime.now()
        verify(id: id, composer: composer, prompt: prompt, submit: submit, start: start, index: 0)
        DispatchQueue.main.asyncAfter(deadline: start + 2.5) { [weak self] in
            guard let self, self.operation == id else { return }
            self.finishUnverified()
        }
    }

    private func finishUnverified() {
        finish("无法确认 Gemini 已填入完整内容，未自动发送，请检查输入框", recoverable: true, offerRetry: false)
    }

    private func protectDraft(_ prompt: String) {
        if PasteboardTransaction.keepPrompt(prompt, replacing: transaction) {
            finish("Gemini 输入框里已有未发送的草稿，为防覆盖已暂停自动填写，提示词已复制到剪贴板")
            return
        }
        finish("无法确认 Gemini 输入框为空，已暂停自动填写", recoverable: true)
    }

    private func verify(id: UUID, composer: Composer, prompt: String, submit: Bool, start: DispatchTime, index: Int) {
        let offsets = ComposerVerifier.pollOffsets
        DispatchQueue.main.asyncAfter(deadline: start + offsets[index]) {
            guard self.operation == id else { return }
            guard self.stillTarget(composer, focused: true) else {
                self.finish("Gemini 焦点已变化，已取消发送", recoverable: true); return
            }
            self.worker.async {
                let evidence = ComposerVerifier.read(composer.input)
                DispatchQueue.main.async {
                    guard self.operation == id else { return }
                    let expired = index == offsets.count - 1
                    switch ComposerVerifier.decide(evidence, prompt: prompt,
                                                   stillTarget: self.stillTarget(composer, focused: true),
                                                   submit: submit, expired: expired) {
                    case .abort: self.finish("Gemini 焦点已变化，已取消发送", recoverable: true)
                    case .wait:
                        let next = offsets.indices.dropFirst(index + 1).first { start + offsets[$0] > .now() }
                        self.verify(id: id, composer: composer, prompt: prompt, submit: submit,
                                    start: start, index: next ?? offsets.count - 1)
                    case .unverified:
                        self.finishUnverified()
                    case .filled: self.finish("已填入 Gemini")
                    case .submit:
                        guard Self.key(36, flags: [], pid: composer.pid) else {
                            self.finish("已填写，请在 Gemini 内发送"); return
                        }
                        self.finish(nil)
                    }
                }
            }
        }
    }

    private static func postGlobalShortcut(_ code: CGKeyCode, flags: CGEventFlags) -> Bool {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return false }
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        return true
    }

    private static func key(_ code: CGKeyCode, flags: CGEventFlags, pid: pid_t) -> Bool {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return false }
        down.flags = flags
        up.flags = flags
        down.postToPid(pid)
        up.postToPid(pid)
        return true
    }

    private func finish(_ message: String?, recoverable: Bool = false, offerRetry: Bool = true) {
        let restored = transaction?.restore() != false
        transaction = nil
        operation = nil
        targetPid = nil
        observedComposer = nil
        if let focusObserver {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(focusObserver), .commonModes)
        }
        focusObserver = nil
        if let activation { NSWorkspace.shared.notificationCenter.removeObserver(activation) }
        activation = nil
        let callback = feedback
        let pending = pendingPrompt
        feedback = nil
        pendingPrompt = nil
        if !restored {
            callback?("剪贴板恢复失败")
        } else if let message, recoverable, let pending, let callback, let onRecovery {
            let retry: (() -> Void)? = offerRetry ? { [weak self] in
                self?.start(prompt: pending.text, preference: pending.target, submit: pending.submit, feedback: callback)
            } : nil
            onRecovery(message, retry, {
                let clipboard = NSPasteboard.general
                clipboard.clearContents()
                callback(clipboard.setString(pending.text, forType: .string) ? "已复制提示词" : "复制提示词失败")
            })
        } else if let message {
            callback?(message)
        }
    }

    func cancel() { finish(nil) }
}
