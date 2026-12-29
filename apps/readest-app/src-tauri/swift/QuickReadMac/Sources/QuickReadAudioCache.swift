import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Security

struct QuickReadCacheStatus: Codable {
    let clearEpoch: UInt64
    let enabled: Bool
    let bytes: Int?
    let issue: String?
}

final class QuickReadAudioCache {
    static let capacity = 100_000_000
    static let ttl: Int64 = 86_400_000
    static let shared = QuickReadAudioCache(directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("com.readest.voice.local/QuickReadAudioCache", isDirectory: true), key: loginKey)

    private enum Failure: Error { case storage, protection }
    private struct File {
        let name: String
        let size: Int
        let createdAtMs: Int64
        let regular: Bool
    }

    private let directory: URL
    private let keyProvider: () throws -> SymmetricKey
    private let clock: () -> Int64
    private let excludeBackup: (URL) throws -> Void
    private let removeFile: (Int32, String) -> Bool
    private let capacity: Int
    // IO is serialized, so each cap check reserves the full temporary-file size
    // until rename/unlink. The epoch lock can invalidate IO already in progress.
    private let io = NSLock()
    private let fence = NSLock()
    private var epoch: UInt64 = 0
    private var enabled = false
    private var pendingClears = 0
    private var clearFailed = false
    private var issue: String?
    private var key: SymmetricKey?
    private var lastTime: Int64 = 0
    private static let clockFile = ".clock"
    private static let clearedFile = ".cleared"
    private static let overhead = 8 + 12 + 16 // authenticated creation time, GCM nonce and tag

    init(directory: URL, key: @escaping () throws -> SymmetricKey,
         clock: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
         excludeBackup: @escaping (URL) throws -> Void = QuickReadAudioCache.excludeFromBackup,
         capacity: Int = QuickReadAudioCache.capacity,
         removeFile: @escaping (Int32, String) -> Bool = QuickReadAudioCache.unlinkFile) {
        self.directory = directory
        self.keyProvider = key
        self.clock = clock
        self.excludeBackup = excludeBackup
        self.capacity = capacity
        self.removeFile = removeFile
    }

    static func excludeFromBackup(_ directory: URL) throws {
        var url = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        url.removeAllCachedResourceValues()
        guard try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true else {
            throw Failure.protection
        }
    }

    private static let keychainUiLock = NSLock()

    private static func loginKey() throws -> SymmetricKey {
        keychainUiLock.lock()
        defer { keychainUiLock.unlock() }
        var previousUiAllowed: DarwinBoolean = true
        guard SecKeychainGetUserInteractionAllowed(&previousUiAllowed) == errSecSuccess,
              SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else {
            throw Failure.protection
        }
        defer { _ = SecKeychainSetUserInteractionAllowed(previousUiAllowed.boolValue) }
        var keychain: SecKeychain?
        let path = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Keychains/login.keychain-db").path
        guard SecKeychainOpen(path, &keychain) == errSecSuccess, let keychain else { throw Failure.protection }
        let context = LAContext()
        context.interactionNotAllowed = true
        let identity: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.readest.voice.local.quick-read-audio-cache",
            kSecAttrAccount as String: "aes-gcm-v1",
            kSecUseAuthenticationContext as String: context,
        ]
        var query = identity
        query[kSecMatchSearchList as String] = [keychain]
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data, data.count == 32 { return SymmetricKey(data: data) }
        guard status == errSecItemNotFound else { throw Failure.protection }
        let key = SymmetricKey(size: .bits256)
        var add = identity
        add[kSecUseKeychain as String] = keychain
        add[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        let added = SecItemAdd(add as CFDictionary, nil)
        guard added == errSecSuccess || added == errSecDuplicateItem else { throw Failure.protection }
        // Always verify the saved item before using it for disk writes.
        let readBack = SecItemCopyMatching(query as CFDictionary, &item)
        guard readBack == errSecSuccess, let data = item as? Data, data.count == 32,
              added == errSecDuplicateItem || data == key.withUnsafeBytes({ Data($0) }) else { throw Failure.protection }
        return SymmetricKey(data: data)
    }

    private static func unlinkFile(_ fd: Int32, _ name: String) -> Bool {
        unlinkat(fd, name, 0) == 0 || errno == ENOENT
    }

    private func protectedDirectory(create: Bool) throws -> Int32? {
        var parent = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard parent >= 0 else { throw Failure.storage }
        let parts = directory.path.split(separator: "/").map(String.init)
        for (index, name) in parts.enumerated() {
            let last = index == parts.count - 1
            var next = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            if next < 0, errno == ENOENT {
                guard create else { close(parent); return nil }
                if index >= parts.count - 2, mkdirat(parent, name, 0o700) == 0 || errno == EEXIST {
                    next = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
                }
            }
            close(parent)
            guard next >= 0 else { throw Failure.storage }
            parent = next
            if last {
                var info = stat()
                guard fstat(next, &info) == 0, info.st_uid == geteuid(), fchmod(next, 0o700) == 0 else {
                    close(next)
                    throw Failure.storage
                }
            }
        }
        return parent
    }

    private func files(_ fd: Int32) throws -> [File] {
        let iterator = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard iterator >= 0 else { throw Failure.storage }
        guard let dir = fdopendir(iterator) else { close(iterator); throw Failure.storage }
        defer { closedir(dir) }
        var result: [File] = []
        while true {
            errno = 0
            guard let entry = readdir(dir) else {
                if errno != 0 { throw Failure.storage }
                return result
            }
            let count = Int(entry.pointee.d_namlen)
            let name = withUnsafeBytes(of: &entry.pointee.d_name) { String(bytes: $0.prefix(count), encoding: .utf8) }
            guard let name else { throw Failure.storage }
            if name == "." || name == ".." { continue }
            var info = stat()
            guard fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { throw Failure.storage }
            result.append(File(name: name, size: max(0, Int(info.st_size)),
                               createdAtMs: Int64(info.st_mtimespec.tv_sec) * 1000 + Int64(info.st_mtimespec.tv_nsec) / 1_000_000,
                               regular: info.st_mode & S_IFMT == S_IFREG && info.st_nlink == 1 &&
                                   info.st_mode & 0o777 == 0o600 && info.st_uid == geteuid()))
        }
    }

    private static func validKey(_ name: String) -> Bool {
        name.utf8.count == 64 && name.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    func isCurrent(_ expected: UInt64) -> Bool {
        fence.lock()
        defer { fence.unlock() }
        return expected == epoch && enabled && pendingClears == 0 && !clearFailed && issue != "protection_failed"
    }

    private func flag(_ value: String?) {
        fence.lock()
        if issue != "protection_failed" { issue = value }
        fence.unlock()
    }

    private func status(_ fd: Int32?) -> QuickReadCacheStatus {
        let bytes = fd.flatMap { try? files($0).reduce(0) { $0 + $1.size } }
        fence.lock()
        defer { fence.unlock() }
        return QuickReadCacheStatus(clearEpoch: epoch, enabled: enabled && pendingClears == 0 && !clearFailed && issue != "protection_failed",
                                    bytes: bytes, issue: clearFailed ? "delete_failed" : issue)
    }

    func configure(_ enable: Bool) -> QuickReadCacheStatus {
        if !enable { return clear(disable: true) }
        fence.lock()
        enabled = true
        fence.unlock()
        return sweep()
    }

    func clear(disable: Bool = false) -> QuickReadCacheStatus {
        fence.lock()
        epoch += 1
        pendingClears += 1
        if disable { enabled = false }
        fence.unlock()

        io.lock()
        defer { io.unlock() }
        var success = false
        var fd: Int32?
        do {
            fd = try protectedDirectory(create: false)
            if let fd { success = try purge(fd) } else { success = true }
        } catch {}
        fence.lock()
        clearFailed = !success
        pendingClears -= 1
        if issue != "protection_failed" { issue = nil }
        fence.unlock()
        let result = status(fd)
        if let fd { close(fd) }
        return success && fd == nil
            ? QuickReadCacheStatus(clearEpoch: result.clearEpoch, enabled: result.enabled, bytes: 0, issue: result.issue)
            : result
    }

    private func purge(_ fd: Int32) throws -> Bool {
        let entries = try files(fd)
        guard !entries.isEmpty else { return true }
        // Persist the clear intent before unlinking. A failed/interruptible purge
        // is retried on startup before any entry can be read.
        let marker = openat(fd, Self.clearedFile, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        if marker >= 0 { _ = fsync(marker); close(marker); _ = fsync(fd) }
        var complete = true
        for file in entries where file.name != Self.clearedFile {
            if !removeFile(fd, file.name) { complete = false }
        }
        if complete {
            _ = fsync(fd)
            complete = removeFile(fd, Self.clearedFile)
            _ = fsync(fd)
        }
        return complete
    }

    private func prepare(_ fd: Int32, reserve: Int = 0) throws -> (Int64, [File])? {
        var entries = try files(fd)
        if entries.contains(where: { $0.name == Self.clearedFile }) {
            guard try purge(fd) else {
                fence.lock(); clearFailed = true; fence.unlock()
                return nil
            }
            entries = []
        }
        let now = clock()
        let clock = entries.first { $0.name == Self.clockFile }
        if now < lastTime || clock.map({ !$0.regular || now < $0.createdAtMs }) == true || (clock == nil && entries.contains { Self.validKey($0.name) }) {
            guard try purge(fd) else {
                fence.lock(); clearFailed = true; fence.unlock()
                return nil
            }
            entries = []
        }
        lastTime = now
        for file in entries where file.name != Self.clockFile {
            if !file.regular || !Self.validKey(file.name) || file.size <= Self.overhead ||
                file.createdAtMs > now || now - file.createdAtMs >= Self.ttl {
                guard removeFile(fd, file.name) else { throw Failure.storage }
            }
        }
        if entries.isEmpty && reserve == 0 { return (now, []) }
        let clockFD = openat(fd, Self.clockFile, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard clockFD >= 0 else { throw Failure.storage }
        defer { close(clockFD) }
        // A zero-byte clock file keeps the disk budget exact. Its mtime records
        // the most recent observed time, including reads and periodic sweeps.
        var clockInfo = stat()
        guard fstat(clockFD, &clockInfo) == 0, clockInfo.st_mode & S_IFMT == S_IFREG,
              clockInfo.st_mode & 0o777 == 0o600, clockInfo.st_nlink == 1,
              clockInfo.st_uid == geteuid() else { throw Failure.storage }
        try setTime(clockFD, now)
        guard fsync(clockFD) == 0 else { throw Failure.storage }
        entries = try files(fd)
        var bytes = entries.reduce(0) { $0 + $1.size }
        if bytes > capacity - reserve {
            for file in entries.filter({ Self.validKey($0.name) }).sorted(by: { $0.createdAtMs < $1.createdAtMs }) {
                guard removeFile(fd, file.name) else { throw Failure.storage }
                bytes -= file.size
                if bytes <= capacity - reserve { break }
            }
            entries = try files(fd)
        }
        guard bytes <= capacity - reserve else { throw Failure.storage }
        return (now, entries)
    }

    private func setTime(_ fd: Int32, _ ms: Int64) throws {
        let time = timespec(tv_sec: Int(ms / 1000), tv_nsec: Int(ms % 1000) * 1_000_000)
        guard futimens(fd, [time, time]) == 0 else { throw Failure.storage }
    }

    private func materials(_ fd: Int32) throws -> SymmetricKey {
        do {
            var opened = stat()
            var path = stat()
            guard fstat(fd, &opened) == 0, lstat(directory.path, &path) == 0,
                  opened.st_dev == path.st_dev, opened.st_ino == path.st_ino else { throw Failure.protection }
            try excludeBackup(directory)
            guard lstat(directory.path, &path) == 0, opened.st_dev == path.st_dev,
                  opened.st_ino == path.st_ino else { throw Failure.protection }
            if let key { return key }
            let loaded = try keyProvider()
            key = loaded
            return loaded
        } catch {
            flag("protection_failed")
            throw Failure.protection
        }
    }

    func sweep() -> QuickReadCacheStatus {
        io.lock()
        defer { io.unlock() }
        fence.lock()
        let expected = epoch
        fence.unlock()
        do {
            guard let fd = try protectedDirectory(create: false) else {
                let state = status(nil)
                return QuickReadCacheStatus(clearEpoch: state.clearEpoch, enabled: state.enabled, bytes: 0, issue: state.issue)
            }
            defer { close(fd) }
            do {
                if isCurrent(expected) {
                    _ = try materials(fd)
                    _ = try prepare(fd)
                } else if status(fd).issue == "protection_failed" {
                    try deleteExpired(fd)
                }
            } catch Failure.protection {
                try? deleteExpired(fd)
            } catch { flag("storage_failed") }
            return status(fd)
        } catch {
            flag("storage_failed")
            return status(nil)
        }
    }

    private func deleteExpired(_ fd: Int32) throws {
        let now = clock()
        for file in try files(fd) where Self.validKey(file.name) || file.name.hasPrefix(".tmp-") {
            if !file.regular || file.name.hasPrefix(".tmp-") || file.createdAtMs > now || now - file.createdAtMs >= Self.ttl {
                guard removeFile(fd, file.name) else { throw Failure.storage }
            }
        }
    }

    func read(_ name: String, epoch expected: UInt64) -> (Data, Int64)? {
        guard Self.validKey(name), isCurrent(expected) else { return nil }
        io.lock()
        defer { io.unlock() }
        do {
            guard isCurrent(expected), let fd = try protectedDirectory(create: false) else { return nil }
            defer { close(fd) }
            let key = try materials(fd)
            guard let (_, entries) = try prepare(fd), let item = entries.first(where: { $0.name == name }),
                  isCurrent(expected) else { return nil }
            let file = openat(fd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
            guard file >= 0 else { return nil }
            defer { close(file) }
            var info = stat()
            guard fstat(file, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
                  info.st_mode & 0o777 == 0o600, info.st_uid == geteuid(), info.st_size == item.size else { return nil }
            do {
                let bytes = try FileHandle(fileDescriptor: file, closeOnDealloc: false).read(upToCount: item.size) ?? Data()
                guard bytes.count == item.size else { throw Failure.storage }
                let time = bytes.prefix(8)
                let timestamp = time.reduce(Int64(0)) { ($0 &<< 8) | Int64($1) }
                guard timestamp == item.createdAtMs else { throw Failure.storage }
                let box = try AES.GCM.SealedBox(combined: bytes.dropFirst(8))
                let audio = try AES.GCM.open(box, using: key, authenticating: time + Data(name.utf8))
                let now = clock()
                guard isCurrent(expected), now >= lastTime, now - timestamp < Self.ttl else { return nil }
                return (audio, timestamp + Self.ttl)
            } catch {
                if !removeFile(fd, name) { flag("storage_failed") }
                return nil
            }
        } catch Failure.protection { return nil }
        catch { flag("storage_failed"); return nil }
    }

    func discard(_ name: String, epoch expected: UInt64) {
        guard Self.validKey(name), isCurrent(expected) else { return }
        io.lock()
        defer { io.unlock() }
        guard isCurrent(expected), let fd = try? protectedDirectory(create: false) else { return }
        defer { close(fd) }
        if !removeFile(fd, name) { flag("storage_failed") }
    }

    func write(_ name: String, audio: Data, epoch expected: UInt64) {
        guard Self.validKey(name), !audio.isEmpty, audio.count <= capacity - Self.overhead, isCurrent(expected) else { return }
        io.lock()
        defer { io.unlock() }
        do {
            guard isCurrent(expected), let fd = try protectedDirectory(create: true) else { return }
            defer { close(fd) }
            let key = try materials(fd)
            guard let (now, entries) = try prepare(fd), !entries.contains(where: { $0.name == name }), isCurrent(expected) else { return }
            let time = withUnsafeBytes(of: now.bigEndian) { Data($0) }
            guard let encrypted = try AES.GCM.seal(audio, using: key, authenticating: time + Data(name.utf8)).combined,
                  isCurrent(expected), let (writeTime, _) = try prepare(fd, reserve: time.count + encrypted.count),
                  writeTime >= now, writeTime - now < Self.ttl else { return }
            let temp = ".tmp-" + UUID().uuidString
            let file = openat(fd, temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard file >= 0 else { throw Failure.storage }
            defer { close(file); _ = Self.unlinkFile(fd, temp) }
            let handle = FileHandle(fileDescriptor: file, closeOnDealloc: false)
            try handle.write(contentsOf: time)
            try handle.write(contentsOf: encrypted)
            try setTime(file, now)
            guard fsync(file) == 0 else { throw Failure.storage }
            fence.lock()
            let current = epoch == expected && enabled && pendingClears == 0 && !clearFailed
            let committed = current && renameatx_np(fd, temp, fd, name, UInt32(RENAME_EXCL)) == 0
            fence.unlock()
            if current && !committed { throw Failure.storage }
            if committed { _ = fsync(fd); flag(nil) }
        } catch Failure.protection {
            // A protection failure remains latched for this process.
        } catch { flag("storage_failed") }
    }
}

public typealias QuickReadCacheResult = @convention(c) (UnsafePointer<UInt8>?, Int) -> Void

@_cdecl("qr_mac_cache")
public func qr_mac_cache(_ operation: Int32, _ epoch: UInt64, _ key: UnsafePointer<CChar>?,
                         _ data: UnsafePointer<UInt8>?, _ length: Int, _ callback: QuickReadCacheResult) {
    let cache = QuickReadAudioCache.shared
    var result: Data?
    switch operation {
    case 0: result = try? JSONEncoder().encode(cache.configure(true))
    case 1: result = try? JSONEncoder().encode(cache.configure(false))
    case 2: result = try? JSONEncoder().encode(cache.clear())
    case 3: result = try? JSONEncoder().encode(cache.sweep())
    case 4:
        if let key, let (audio, expires) = cache.read(String(cString: key), epoch: epoch) {
            var packet = withUnsafeBytes(of: expires.bigEndian) { Data($0) }
            packet.append(audio)
            result = packet
        }
    case 5:
        if let key, let data, length > 0, length <= QuickReadAudioCache.capacity {
            cache.write(String(cString: key), audio: Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: data), count: length, deallocator: .none), epoch: epoch)
        }
        result = try? JSONEncoder().encode(cache.sweep())
    case 6:
        if let key { cache.discard(String(cString: key), epoch: epoch) }
    default: break
    }
    if let result {
        result.withUnsafeBytes { callback($0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
    } else { callback(nil, 0) }
}
