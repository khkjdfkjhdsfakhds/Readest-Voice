import AVFoundation
import CryptoKit
import Darwin
import Foundation
import SQLite3

@main
struct QuickReadAudioCacheTest {
    private static let first = String(repeating: "a", count: 64)
    private static let second = String(repeating: "b", count: 64)
    private static let oversized = String(repeating: "c", count: 64)
    private static let key = SymmetricKey(data: Data(repeating: 42, count: 32))
    private static let audio = Data((0..<8192).map { UInt8(truncatingIfNeeded: $0) })
    private enum FixtureFailure: Error { case unavailable }
    private static var backupServiceAvailable = false

    private static func excludeBackup(_ url: URL) throws {
        if backupServiceAvailable { try QuickReadAudioCache.excludeFromBackup(url) }
    }

    static func main() throws {
        let root = URL(fileURLWithPath: "/private/tmp", isDirectory: true).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        try verifyBackupReadBack(root)
        try roundTrip(root)
        try exactCapAndIsolation(root)
        try protectionAndPaths(root)
        try racesAndDeleteFailure(root)
        print("QuickReadAudioCacheTest passed")
    }

    private static func verifyBackupReadBack(_ root: URL) throws {
        let directory = root.appendingPathComponent("backup-probe", isDirectory: true)
        let cache = QuickReadAudioCache(directory: directory, key: { key })
        _ = cache.configure(true)
        cache.write(first, audio: audio, epoch: 0)
        let status = cache.sweep()
        let backupFlag = try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
        if backupFlag == true {
            backupServiceAvailable = true
            precondition(status.bytes == audio.count + 36 && status.issue == nil)
        } else {
            precondition(status.bytes == 0 && status.issue == "protection_failed")
            print("SKIP OS backup flag positive read-back in this execution context; verified fail-closed and using an injected check for disk tests")
        }
    }

    private static func roundTrip(_ root: URL) throws {
        let directory = root.appendingPathComponent("roundtrip")
        var now: Int64 = 1_800_000_000_000
        let cache = QuickReadAudioCache(directory: directory, key: { key }, clock: { now }, excludeBackup: excludeBackup)
        let state = cache.configure(true)
        cache.write(first, audio: audio, epoch: state.clearEpoch)
        let written = cache.sweep()
        precondition(written.bytes == audio.count + 36, "first write: \(written)")
        let url = directory.appendingPathComponent(first)
        let encrypted = try Data(contentsOf: url)
        precondition(encrypted.count == audio.count + 36 && encrypted.range(of: audio.prefix(256)) == nil)
        let backedUp = try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
        if backupServiceAvailable { precondition(backedUp == true) }
        let metadata = try FileManager.default.attributesOfItem(atPath: directory.path)
        let fileMetadata = try FileManager.default.attributesOfItem(atPath: url.path)
        precondition(metadata[.posixPermissions] as? Int == 0o700 && fileMetadata[.posixPermissions] as? Int == 0o600)
        let expires = now + QuickReadAudioCache.ttl
        now = expires - 1
        precondition(cache.read(first, epoch: state.clearEpoch)?.0 == audio)
        cache.write(first, audio: Data([3, 4]), epoch: state.clearEpoch)
        precondition(cache.read(first, epoch: state.clearEpoch)?.1 == expires)
        now = expires
        precondition(cache.read(first, epoch: state.clearEpoch) == nil)
        precondition(cache.sweep().bytes == 0)
        // A crash during write may leave a temporary file, which startup removes.
        let temp = directory.appendingPathComponent(".tmp-abandoned")
        try Data([1, 2, 3]).write(to: temp)
        let restarted = QuickReadAudioCache(directory: directory, key: { key }, clock: { now }, excludeBackup: excludeBackup)
        precondition(restarted.configure(true).bytes == 0 && !FileManager.default.fileExists(atPath: temp.path))
        restarted.write(second, audio: audio, epoch: 0)
        now += 1_000
        precondition(restarted.read(second, epoch: 0) != nil)
        now -= 100
        let rolledBack = QuickReadAudioCache(directory: directory, key: { key }, clock: { now }, excludeBackup: excludeBackup)
        precondition(rolledBack.configure(true).bytes == 0 && rolledBack.read(second, epoch: 0) == nil)
        rolledBack.write(first, audio: audio, epoch: 0)
        let corrupt = try FileHandle(forUpdating: url)
        try corrupt.seek(toOffset: 48)
        try corrupt.write(contentsOf: Data([encrypted[48] ^ 0xFF]))
        try corrupt.close()
        // A changed mtime also invalidates the authenticated creation metadata.
        precondition(rolledBack.read(first, epoch: 0) == nil)
        precondition(!FileManager.default.fileExists(atPath: url.path))
    }

    private static func makeBookCacheFixture(_ root: URL) throws -> () throws -> Void {
        let book = root.appendingPathComponent("tts-cache/test-book")
        try FileManager.default.createDirectory(at: book, withIntermediateDirectories: true)
        let index = book.appendingPathComponent("cache.db")
        let entry = book.appendingPathComponent("entry.wav")
        var db: OpaquePointer?
        precondition(sqlite3_open(index.path, &db) == SQLITE_OK)
        precondition(sqlite3_exec(db, "CREATE TABLE audio_index (key TEXT PRIMARY KEY, path TEXT); INSERT INTO audio_index VALUES ('entry', 'entry.wav');", nil, nil, nil) == SQLITE_OK)
        precondition(sqlite3_close(db) == SQLITE_OK)
        let audioFormat = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
        let frames = AVAudioPCMBuffer(pcmFormat: audioFormat, frameCapacity: 64)!
        frames.frameLength = 64
        for index in 0..<64 { frames.floatChannelData![0][index] = 0.125 }
        do {
            let file = try AVAudioFile(forWriting: entry, settings: audioFormat.settings)
            try file.write(from: frames)
        }
        let indexBytes = try Data(contentsOf: index)
        let audioBytes = try Data(contentsOf: entry)
        return {
            let currentIndex = try Data(contentsOf: index)
            let currentAudio = try Data(contentsOf: entry)
            precondition(currentIndex == indexBytes && currentAudio == audioBytes)
            var db: OpaquePointer?
            precondition(sqlite3_open_v2(index.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK)
            defer { sqlite3_close(db) }
            var query: OpaquePointer?
            precondition(sqlite3_prepare_v2(db, "SELECT path FROM audio_index WHERE key = 'entry'", -1, &query, nil) == SQLITE_OK)
            defer { sqlite3_finalize(query) }
            precondition(sqlite3_step(query) == SQLITE_ROW)
            let path = String(cString: sqlite3_column_text(query, 0))
            let file = try AVAudioFile(forReading: book.appendingPathComponent(path))
            let decoded = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 64)!
            try file.read(into: decoded)
            precondition(decoded.frameLength == 64 && abs(decoded.floatChannelData![0][0] - 0.125) < 0.001)
        }
    }

    private static func exactCapAndIsolation(_ root: URL) throws {
        let directory = root.appendingPathComponent("QuickReadAudioCache")
        let assertBook = try makeBookCacheFixture(root)
        let start = Int64(Date().timeIntervalSince1970 * 1000)
        let cache = QuickReadAudioCache(directory: directory, key: { key }, clock: { start }, excludeBackup: excludeBackup)
        let state = cache.configure(true)
        let clip = Data(repeating: 9, count: QuickReadAudioCache.capacity - 36)
        DispatchQueue.concurrentPerform(iterations: 2) { index in
            cache.write(index == 0 ? first : second, audio: clip, epoch: state.clearEpoch)
        }
        precondition(cache.sweep().bytes == 100_000_000)
        let files = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        precondition(files.filter { $0 == first || $0 == second }.count == 1)
        precondition(!files.contains { $0.hasPrefix(".tmp-") })
        try assertBook()
        cache.write(oversized, audio: Data(count: 100_000_001), epoch: state.clearEpoch)
        precondition(cache.sweep().bytes == 100_000_000)
        let expired = QuickReadAudioCache(directory: directory, key: { key }, clock: { start + QuickReadAudioCache.ttl }, excludeBackup: excludeBackup)
        precondition(expired.configure(true).bytes == 0)
        try assertBook()
        expired.write(first, audio: audio, epoch: 0)
        precondition(expired.configure(false).bytes == 0)
        try assertBook()
        _ = expired.configure(true)
        expired.write(first, audio: audio, epoch: 1)
        precondition(expired.clear().bytes == 0)
        try assertBook()
    }

    private static func protectionAndPaths(_ root: URL) throws {
        let directory = root.appendingPathComponent("protection")
        let unavailable = QuickReadAudioCache(directory: directory, key: { throw FixtureFailure.unavailable }, excludeBackup: excludeBackup)
        _ = unavailable.configure(true)
        unavailable.write(first, audio: audio, epoch: 0)
        precondition(unavailable.sweep().issue == "protection_failed" && unavailable.sweep().bytes == 0)
        let excluded = QuickReadAudioCache(directory: directory, key: { key }, excludeBackup: { _ in throw FixtureFailure.unavailable })
        precondition(excluded.configure(true).issue == "protection_failed")
        excluded.write(second, audio: audio, epoch: 0)
        precondition(excluded.sweep().bytes == 0)
        let linkedDirectory = root.appendingPathComponent("linked")
        try FileManager.default.createSymbolicLink(at: linkedDirectory, withDestinationURL: directory)
        let linked = QuickReadAudioCache(directory: linkedDirectory, key: { key }, excludeBackup: excludeBackup)
        precondition(linked.configure(true).issue == "storage_failed")
        linked.write(first, audio: audio, epoch: 0)
        precondition(linked.clear().issue == "delete_failed" && linked.clear().bytes == nil)
        let outside = root.appendingPathComponent("outside")
        try audio.write(to: outside)
        let symlink = directory.appendingPathComponent(first)
        try FileManager.default.createSymbolicLink(at: symlink, withDestinationURL: outside)
        let safe = QuickReadAudioCache(directory: directory, key: { key }, excludeBackup: excludeBackup)
        _ = safe.configure(true)
        safe.write("../outside", audio: Data([1]), epoch: 0)
        precondition(safe.read(first, epoch: 0) == nil)
        let unchanged = try Data(contentsOf: outside)
        precondition(unchanged == audio)
        // Recreate and verify the actual backing resource flag is reapplied.
        try FileManager.default.removeItem(at: directory)
        safe.write(first, audio: audio, epoch: 0)
        let flag = try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
        if backupServiceAvailable { precondition(flag == true) }
    }

    private static func racesAndDeleteFailure(_ root: URL) throws {
        let directory = root.appendingPathComponent("races")
        let entered = DispatchSemaphore(value: 0)
        let finish = DispatchSemaphore(value: 0)
        let done = DispatchGroup()
        var blockIO = false
        let cache = QuickReadAudioCache(directory: directory, key: { key }, excludeBackup: { url in
            if blockIO { entered.signal(); precondition(finish.wait(timeout: .now() + 5) == .success) }
            try excludeBackup(url)
        })
        _ = cache.configure(true)
        cache.write(first, audio: audio, epoch: 0)
        blockIO = true
        DispatchQueue.global().async(group: done) { precondition(cache.read(first, epoch: 0) == nil) }
        precondition(entered.wait(timeout: .now() + 5) == .success)
        DispatchQueue.global().async(group: done) { precondition(cache.clear().bytes == 0) }
        let deadline = Date().addingTimeInterval(2)
        while cache.isCurrent(0) && Date() < deadline { Thread.sleep(forTimeInterval: 0.001) }
        precondition(!cache.isCurrent(0))
        finish.signal()
        precondition(done.wait(timeout: .now() + 5) == .success)
        blockIO = false
        cache.write(second, audio: audio, epoch: 0) // late synthesis after clear
        let restarted = QuickReadAudioCache(directory: directory, key: { key }, excludeBackup: excludeBackup)
        precondition(restarted.configure(true).bytes == 0)
        let old = restarted.configure(false).clearEpoch - 1
        let enabled = restarted.configure(true)
        restarted.write(second, audio: audio, epoch: old)
        precondition(restarted.sweep().bytes == 0)
        restarted.write(first, audio: audio, epoch: enabled.clearEpoch)
        let failing = QuickReadAudioCache(directory: directory, key: { key }, excludeBackup: excludeBackup, removeFile: { fd, path in
            path != first && (unlinkat(fd, path, 0) == 0 || errno == ENOENT)
        })
        _ = failing.configure(true)
        let failure = failing.clear()
        precondition(failure.issue == "delete_failed" && !failure.enabled && (failure.bytes ?? 0) > 0)
        let reopened = QuickReadAudioCache(directory: directory, key: { key }, excludeBackup: excludeBackup)
        precondition(reopened.configure(true).bytes == 0 && reopened.read(first, epoch: 0) == nil)
    }
}
