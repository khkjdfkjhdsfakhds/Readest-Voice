import AppKit

@main
struct PasteboardTransactionTest {
    static func main() {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let first = NSPasteboardItem()
        first.setString("第一段\n保留换行", forType: .string)
        first.setData(Data("<b>rich</b>".utf8), forType: .html)
        let second = NSPasteboardItem()
        second.setData(Data([0, 1, 2]), forType: .png)
        precondition(board.writeObjects([first, second]))
        let transaction = PasteboardTransaction(board)!
        precondition(transaction.write("prompt"))
        precondition(board.string(forType: .string) == "prompt")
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
        precondition(board.string(forType: .string) == "new copy")
        board.clearContents()
        let empty = PasteboardTransaction(board)!
        precondition(empty.write("prompt"))
        precondition(empty.restore())
        precondition(board.pasteboardItems?.isEmpty != false)
        board.clearContents()
        let sensitive = NSPasteboardItem()
        sensitive.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
        precondition(board.writeObjects([sensitive]))
        precondition(PasteboardTransaction(board) == nil)
        print("PASS multi-item restore, concurrent copy, empty restore and sensitive clipboard rejection")
    }
}
