import AppKit

private final class MemoryPasteboard: PasteboardAccess {
    private(set) var changeCount = 0
    private(set) var pasteboardItems: [NSPasteboardItem]? = []

    @discardableResult func clearContents() -> Int {
        changeCount += 1
        pasteboardItems = []
        return changeCount
    }

    func setString(_ string: String, forType type: NSPasteboard.PasteboardType) -> Bool {
        let item = NSPasteboardItem()
        guard item.setString(string, forType: type) else { return false }
        return writeObjects([item])
    }

    func writeObjects(_ objects: [any NSPasteboardWriting]) -> Bool {
        guard let items = objects as? [NSPasteboardItem] else { return false }
        changeCount += 1
        pasteboardItems = items
        return true
    }
}

@main
struct PasteboardTransactionTest {
    static func main() {
        run(on: MemoryPasteboard())
        print("PASS pasteboard transaction unit tests with isolated in-memory storage")
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        guard board.setString("pasteboard service probe", forType: .string),
              board.string(forType: .string) == "pasteboard service probe" else {
            print("SKIP system pasteboard integration: macOS pasteboard service is unavailable to this process")
            return
        }
        run(on: board)
        print("PASS multi-item restore, concurrent copy, draft conflict, empty restore and sensitive clipboard rejection on the system pasteboard")
    }

    private static func run(on board: PasteboardAccess) {
        func currentText() -> String? { board.pasteboardItems?.first?.string(forType: .string) }
        board.clearContents()
        let first = NSPasteboardItem()
        first.setString("第一段\n保留换行", forType: .string)
        first.setData(Data("<b>rich</b>".utf8), forType: .html)
        let second = NSPasteboardItem()
        second.setData(Data([0, 1, 2]), forType: .png)
        precondition(board.writeObjects([first, second]))
        let transaction = PasteboardTransaction(board)!
        precondition(transaction.write("prompt"))
        precondition(currentText() == "prompt")
        precondition(transaction.restore())
        let restored = board.pasteboardItems!
        precondition(restored.count == 2)
        precondition(restored[0].string(forType: .string) == "第一段\n保留换行")
        precondition(restored[0].data(forType: .html) == Data("<b>rich</b>".utf8))
        precondition(restored[1].data(forType: .png) == Data([0, 1, 2]))
        let concurrent = PasteboardTransaction(board)!
        precondition(concurrent.write("prompt"))
        board.clearContents()
        precondition(board.setString("new copy", forType: .string))
        precondition(concurrent.restore())
        precondition(currentText() == "new copy")
        board.clearContents()
        let empty = PasteboardTransaction(board)!
        precondition(empty.write("prompt"))
        precondition(empty.restore())
        precondition(board.pasteboardItems?.isEmpty != false)
        precondition(PasteboardTransaction.keepPrompt("draft conflict", replacing: nil, on: board))
        let draftConflict = PasteboardTransaction(board)!
        precondition(draftConflict.write("new prompt"))
        precondition(PasteboardTransaction.keepPrompt("new prompt", replacing: draftConflict, on: board))
        precondition(draftConflict.restore())
        precondition(currentText() == "new prompt")
        let lostOwnership = PasteboardTransaction(board)!
        precondition(lostOwnership.write("temporary"))
        board.clearContents()
        precondition(board.setString("user copy", forType: .string))
        precondition(!PasteboardTransaction.keepPrompt("temporary", replacing: lostOwnership, on: board))
        precondition(lostOwnership.restore() && currentText() == "user copy")
        board.clearContents()
        let sensitive = NSPasteboardItem()
        sensitive.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
        precondition(board.writeObjects([sensitive]))
        precondition(PasteboardTransaction(board) == nil)

        // Microsoft Office OLE types are skipped without blocking plain-text restoration
        board.clearContents()
        let officeMixed = NSPasteboardItem()
        officeMixed.setData(Data([1, 2, 3]), forType: .init("com.microsoft.ole.source.2026"))
        officeMixed.setString("Word 选中文本", forType: .string)
        precondition(board.writeObjects([officeMixed]))
        let officeTx = PasteboardTransaction(board)!
        precondition(officeTx.write("prompt"))
        precondition(currentText() == "prompt")
        precondition(officeTx.restore())
        let restoredOffice = board.pasteboardItems!
        precondition(restoredOffice.count == 1)
        precondition(restoredOffice[0].string(forType: .string) == "Word 选中文本")
        precondition(restoredOffice[0].data(forType: .init("com.microsoft.ole.source.2026")) == nil)

        // An item carrying ONLY Office OLE data fails closed instead of losing clipboard contents
        board.clearContents()
        let oleOnly = NSPasteboardItem()
        oleOnly.setData(Data([4, 5]), forType: .init("com.microsoft.ole.source.2026"))
        precondition(board.writeObjects([oleOnly]))
        precondition(PasteboardTransaction(board) == nil)
    }
}
