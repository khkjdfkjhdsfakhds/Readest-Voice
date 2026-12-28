import AppKit
#if canImport(Translation) && canImport(_Translation_SwiftUI)
import SwiftUI
import Translation
import _Translation_SwiftUI

@available(macOS 15.0, *)
private struct TranslationSetupView: View {
    let text: String
    let direction: QuickTranslation.Direction
    let prepare: Bool
    let completion: @MainActor (Result<String, Error>) -> Void

    var body: some View {
        Text(prepare ? "请按系统提示下载苹果离线语言包。" : "正在使用苹果离线翻译…")
            .padding(16)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .translationTask(.init(source: direction.source.map { Locale.Language(identifier: $0) },
                                   target: Locale.Language(identifier: direction.target))) { session in
                do {
                    if prepare { try await session.prepareTranslation() }
                    let result = prepare ? "" : try await session.translate(text).targetText
                    completion(.success(result))
                } catch {
                    completion(.failure(error))
                }
            }
    }
}

@available(macOS 15.0, *)
func translationTaskView(text: String, direction: QuickTranslation.Direction, prepare: Bool,
                                    completion: @escaping @MainActor (Result<String, Error>) -> Void) -> NSView {
    MainActor.assumeIsolated {
        NSHostingView(rootView: TranslationSetupView(text: text, direction: direction, prepare: prepare, completion: completion))
    }
}
#endif

final class TranslationSetupWindow {
    private var window: NSWindow?
    private var observer: NSObjectProtocol?

    var isShowing: Bool { window?.isVisible == true }

    func contains(_ point: CGPoint) -> Bool {
        guard let window, window.isVisible else { return false }
        return window.frame.contains(point) || window.sheets.contains { $0.frame.contains(point) }
    }

    func show(view: NSView, cancelled: @escaping () -> Void) {
        close()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 95),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "下载苹果离线语言包"
        window.isReleasedWhenClosed = false
        window.contentView = view
        self.window = window
        observer = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification,
                                                           object: window, queue: .main) { [weak self] _ in
            self?.window = nil
            self?.close()
            cancelled()
        }
        window.center()
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func close() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        window?.close()
        window = nil
    }
}
