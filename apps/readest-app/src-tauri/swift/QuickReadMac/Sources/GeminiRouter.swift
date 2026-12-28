import AppKit
import ApplicationServices

/// The original clipboard stays in memory and is restored only while we own the temporary contents.
final class PasteboardTransaction {
    private let pasteboard: NSPasteboard
    private let items: [NSPasteboardItem]
    private var temporaryCount: Int?
    private let originalCount: Int

    init?(_ pasteboard: NSPasteboard = .general) {
        self.pasteboard = pasteboard
        originalCount = pasteboard.changeCount
        var copied: [NSPasteboardItem] = []
        for source in pasteboard.pasteboardItems ?? [] {
            let item = NSPasteboardItem()
            guard !source.types.isEmpty else { return nil }
            for type in source.types {
                let identifier = type.rawValue.lowercased()
                guard !identifier.contains("concealed"), !identifier.contains("transient"),
                      !identifier.contains("promised"), !identifier.contains("filepromise"),
                      let data = source.data(forType: type), item.setData(data, forType: type) else { return nil }
            }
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
    private var targetPid: pid_t?
    private var feedback: ((String) -> Void)?
    private var pendingPrompt: (text: String, target: String, submit: Bool)?
    var onRecovery: ((String, @escaping () -> Void, @escaping () -> Void) -> Void)?

    private struct Composer {
        let app: AXUIElement
        let window: AXUIElement
        let input: AXUIElement
        let webArea: AXUIElement?
        let pid: pid_t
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

    func route(action: SelectionAction, selection: SelectionActionSnapshot, settings: QuickReadSettings,
               feedback: @escaping (String) -> Void) {
        guard operation == nil else { feedback("正在填写 Gemini"); return }
        let templates = settings.geminiPromptTemplates
        let prefix: String
        switch action {
        case .explain: prefix = templates.explain
        case .translate: prefix = templates.translate
        case .summarize: prefix = templates.summarize
        default: return
        }
        start(prompt: prefix + "\n\n" + selection.text, preference: settings.geminiTarget,
              submit: settings.geminiAutoSubmit, feedback: feedback)
    }

    private func start(prompt: String, preference: String, submit: Bool, feedback: @escaping (String) -> Void) {
        guard operation == nil else { feedback("正在填写 Gemini"); return }
        let id = UUID()
        operation = id
        self.feedback = feedback
        pendingPrompt = (prompt, preference, submit)
        let workspace = NSWorkspace.shared
        let webApp = preference == "native_app" ? nil : pwaURL()
        let runningNative = NSRunningApplication.runningApplications(withBundleIdentifier: Self.nativeID).first?.bundleURL
        let nativeApp = [Self.nativePath, runningNative].compactMap { $0 }.first {
            Bundle(url: $0)?.bundleIdentifier == Self.nativeID
        }
        let target = preference == "native_app" ? nativeApp : webApp ?? (preference == "auto" ? nativeApp : nil)
        let native = target != nil && target == nativeApp
        if target == nil {
            feedback(preference == "native_app" ? "未找到 Gemini 客户端，正在打开网页版" : "未找到 Gemini 网页版 App，正在打开网页版")
        }
        let browserURL = workspace.urlForApplication(toOpen: Self.webURL)
        let allowedIDs = Set([target, browserURL].compactMap { $0.flatMap(Bundle.init(url:))?.bundleIdentifier })
        let chromiumHost = target == webApp ? webApp.flatMap { Bundle(url: $0)?.bundleIdentifier?.components(separatedBy: ".app.").first } : nil
        activation = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                               object: nil, queue: .main) { [weak self] event in
            let app = event.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            guard let self, self.operation == id, let app,
                  app.processIdentifier != self.targetPid,
                  let bundle = app.bundleIdentifier, !allowedIDs.contains(bundle), bundle != chromiumHost else { return }
            self.finish("已切换应用，取消 Gemini 填写", recoverable: true)
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let opened: (NSRunningApplication?, Error?) -> Void = { [weak self] app, error in
            DispatchQueue.main.async {
                guard let self, self.operation == id else { return }
                guard let app, error == nil else { self.finish("无法打开 Gemini", recoverable: true); return }
                self.targetPid = app.processIdentifier
                self.waitForComposer(id: id, app: app, native: native, chromiumHost: chromiumHost,
                                     deadline: Date().addingTimeInterval(10), prompt: prompt, submit: submit)
            }
        }
        if let target {
            workspace.openApplication(at: target, configuration: config, completionHandler: opened)
        } else if browserURL != nil {
            workspace.open(Self.webURL, configuration: config, completionHandler: opened)
        } else { finish("找不到可用浏览器", recoverable: true) }
    }

    private func waitForComposer(id: UUID, app: NSRunningApplication, native: Bool, chromiumHost: String?,
                                 deadline: Date, prompt: String, submit: Bool) {
        guard operation == id else { return }
        guard Date() < deadline else { finish("未找到 Gemini 输入框，请登录或点入输入框后重试", recoverable: true); return }
        let front = NSWorkspace.shared.frontmostApplication
        let pid = front.flatMap { $0.processIdentifier == app.processIdentifier ||
            (chromiumHost != nil && $0.bundleIdentifier == chromiumHost) ? $0.processIdentifier : nil }
        worker.async {
            let composer = pid.flatMap { Self.locate(pid: $0, native: native) }
            DispatchQueue.main.async {
                guard self.operation == id else { return }
                if let composer {
                    self.insert(id: id, into: composer, prompt: prompt, submit: submit)
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                        self.waitForComposer(id: id, app: app, native: native, chromiumHost: chromiumHost,
                                             deadline: deadline, prompt: prompt, submit: submit)
                    }
                }
            }
        }
    }

    private static func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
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

    private static func locate(pid: pid_t, native: Bool) -> Composer? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.06)
        guard let window = element(app, "AXFocusedWindow") else { return nil }
        let deadline = Date().addingTimeInterval(0.45)
        var nodes: [(AXUIElement, AXUIElement?)] = [(window, nil)]
        var candidates: [Composer] = []
        var index = 0
        while index < nodes.count && Date() < deadline {
            let (node, inheritedWeb) = nodes[index]
            index += 1
            guard let role = attribute(node, "AXRole") as? String else { continue }
            var web = inheritedWeb
            if role == "AXWebArea" {
                if verifiedWebArea(node) { web = node }
                else if !native { continue }
            }
            if (native || web != nil), ["AXTextArea", "AXTextField"].contains(role),
               attribute(node, "AXEnabled") as? Bool != false,
               attribute(node, "AXSubrole") as? String != "AXSecureTextField" {
                let label = ["AXDescription", "AXTitle", "AXPlaceholderValue", "AXDOMIdentifier", "AXHelp"]
                    .compactMap { attribute(node, $0) as? String }.joined(separator: " ").lowercased()
                let hints = ["ask gemini", "message gemini", "enter a prompt", "rich-textarea", "向 gemini", "问问 gemini", "输入提示", "问 gemini"]
                if hints.contains(where: label.contains) && !label.contains("search") && !label.contains("搜索") {
                    candidates.append(Composer(app: app, window: window, input: node, webArea: web, pid: pid))
                }
            }
            if nodes.count < 550, let children = attribute(node, "AXChildren") as? [AXUIElement] {
                nodes.append(contentsOf: children.prefix(550 - nodes.count).map { ($0, web) })
            }
        }
        return index == nodes.count && candidates.count == 1 ? candidates[0] : nil
    }

    private func stillTarget(_ composer: Composer, focused: Bool) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == composer.pid,
              let window = Self.element(composer.app, "AXFocusedWindow"), CFEqual(window, composer.window) else { return false }
        if let web = composer.webArea, !Self.verifiedWebArea(web) { return false }
        guard focused else { return true }
        guard let field = Self.element(composer.app, "AXFocusedUIElement") else { return false }
        return CFEqual(field, composer.input)
    }

    private func insert(id: UUID, into composer: Composer, prompt: String, submit: Bool) {
        guard stillTarget(composer, focused: false), let original = Self.attribute(composer.input, "AXValue") as? String else {
            finish("无法确认 Gemini 输入框", recoverable: true); return
        }
        guard original.isEmpty else { finish("Gemini 已有未发送内容，已保留草稿", recoverable: true); return }
        AXUIElementSetAttributeValue(composer.input, "AXFocused" as CFString, kCFBooleanTrue)
        guard stillTarget(composer, focused: true), Self.attribute(composer.input, "AXValue") as? String == "" else {
            finish("无法聚焦空白的 Gemini 输入框，请点入输入框后重试", recoverable: true); return
        }
        guard let transaction = PasteboardTransaction(), transaction.write(prompt) else {
            finish("无法完整备份剪贴板，已取消填写", recoverable: true); return
        }
        self.transaction = transaction
        guard transaction.ownsClipboard, stillTarget(composer, focused: true),
              Self.attribute(composer.input, "AXValue") as? String == "", Self.key(9, flags: .maskCommand, pid: composer.pid) else { finish("Gemini 焦点已变化，已取消填写", recoverable: true); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
            self.verify(id: id, composer: composer, prompt: prompt, submit: submit, deadline: Date().addingTimeInterval(1.1))
        }
    }

    private func verify(id: UUID, composer: Composer, prompt: String, submit: Bool, deadline: Date) {
        guard operation == id else { return }
        guard stillTarget(composer, focused: true) else { finish("Gemini 焦点已变化，已取消发送", recoverable: true); return }
        let text = (Self.attribute(composer.input, "AXValue") as? String)?.replacingOccurrences(of: "\r\n", with: "\n")
        guard text == prompt.replacingOccurrences(of: "\r\n", with: "\n") else {
            if Date() < deadline {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                    self.verify(id: id, composer: composer, prompt: prompt, submit: submit, deadline: deadline)
                }
            } else { finish("无法确认 Gemini 已填写完整提示词，请检查输入框", recoverable: true) }
            return
        }
        guard transaction?.restore() != false else { transaction = nil; finish("已填入 Gemini，剪贴板恢复失败"); return }
        transaction = nil
        guard submit else { finish("已填入 Gemini"); return }
        guard stillTarget(composer, focused: true),
              Self.attribute(composer.input, "AXValue") as? String == text,
              Self.key(36, flags: [], pid: composer.pid) else { finish("已填写，请在 Gemini 内发送"); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
            guard self.operation == id else { return }
            let cleared = self.stillTarget(composer, focused: false) && Self.attribute(composer.input, "AXValue") as? String == ""
            self.finish(cleared ? "已发送给 Gemini" : "已填写，请检查 Gemini 是否发送")
        }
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

    private func finish(_ message: String?, recoverable: Bool = false) {
        let restored = transaction?.restore() != false
        transaction = nil
        operation = nil
        targetPid = nil
        if let activation { NSWorkspace.shared.notificationCenter.removeObserver(activation) }
        activation = nil
        let callback = feedback
        let pending = pendingPrompt
        feedback = nil
        pendingPrompt = nil
        if !restored {
            callback?("剪贴板恢复失败")
        } else if let message, recoverable, let pending, let callback, let onRecovery {
            onRecovery(message, { [weak self] in
                self?.start(prompt: pending.text, preference: pending.target, submit: pending.submit, feedback: callback)
            }, {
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
