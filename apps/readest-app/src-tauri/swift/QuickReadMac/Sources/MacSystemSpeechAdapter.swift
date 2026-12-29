import AVFoundation
import Foundation

struct SystemSpeechVoice: Codable {
    let id: String
    let name: String
    let lang: String
    let version: String
}

enum SystemSpeechFailure: String, Error {
    case unavailable = "system_voice_unavailable"
    case format = "system_voice_format"
    case cancelled = "system_voice_cancelled"
    case timeout = "system_voice_timeout"
}

struct SystemSpeechPCM {
    let sampleRate: UInt32
    let channels: UInt16
    let data: Data

    // AVFoundation owns its buffer. Only the copied valid frames cross the callback boundary.
    static func copy(_ buffer: AVAudioPCMBuffer) throws -> Self? {
        let frames = Int(buffer.frameLength)
        if frames == 0 { return nil }
        let format = buffer.format
        let rate = format.sampleRate
        let channels = Int(format.channelCount)
        guard rate.isFinite, rate >= 8_000, rate <= 192_000, rate.rounded() == rate,
              (1...8).contains(channels), frames <= 1_000_000 else { throw SystemSpeechFailure.format }
        let samples: [Int16]
        if let source = buffer.floatChannelData {
            samples = interleave(frames, channels, source, format.isInterleaved) { value in
                guard value.isFinite else { return 0 }
                return Int16((max(-1, min(1, value)) * 32_767).rounded())
            }
        } else if let source = buffer.int16ChannelData {
            samples = interleave(frames, channels, source, format.isInterleaved) { $0 }
        } else if let source = buffer.int32ChannelData {
            samples = interleave(frames, channels, source, format.isInterleaved) { Int16($0 >> 16) }
        } else {
            throw SystemSpeechFailure.format
        }
        let data = samples.withUnsafeBufferPointer { Data(buffer: $0) }
        return Self(sampleRate: UInt32(rate), channels: UInt16(channels), data: data)
    }

    private static func interleave<Sample>(
        _ frames: Int, _ channels: Int, _ source: UnsafePointer<UnsafeMutablePointer<Sample>>,
        _ interleaved: Bool, convert: (Sample) -> Int16
    ) -> [Int16] {
        var samples = [Int16]()
        samples.reserveCapacity(frames * channels)
        for frame in 0..<frames {
            for channel in 0..<channels {
                let value = interleaved ? source[0][frame * channels + channel] : source[channel][frame]
                samples.append(convert(value).littleEndian)
            }
        }
        return samples
    }

    static func wave(sampleRate: UInt32, channels: UInt16, pcm: Data) -> Data {
        let align = channels * 2
        var out = Data()
        func append<T: FixedWidthInteger>(_ value: T) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { out.append(contentsOf: $0) }
        }
        out.append(contentsOf: "RIFF".utf8)
        append(UInt32(36 + pcm.count))
        out.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(1))
        append(channels)
        append(sampleRate)
        append(sampleRate * UInt32(align))
        append(align)
        append(UInt16(16))
        out.append(contentsOf: "data".utf8)
        append(UInt32(pcm.count))
        out.append(pcm)
        return out
    }
}

struct SystemSpeechDeadlines {
    var first: TimeInterval = 8
    var between: TimeInterval = 8
    var total: TimeInterval = 45
}

/// Each write owns its own queue and one terminal result. A zero-frame callback has no terminal meaning.
final class SystemSpeechBufferDrain {
    typealias Output = Result<Data, SystemSpeechFailure>
    private let queue = DispatchQueue(label: "readest.quick-read.system-speech-pcm")
    private let ingress = NSLock()
    private let deadlines: SystemSpeechDeadlines
    private let completion: (Output) -> Void
    private var gapTimer: DispatchSourceTimer?
    private var totalTimer: DispatchSourceTimer?
    private var pcm = Data()
    private var format: (UInt32, UInt16)?
    private var done = false

    init(deadlines: SystemSpeechDeadlines, completion: @escaping (Output) -> Void) {
        self.deadlines = deadlines
        self.completion = completion
    }

    func start() {
        queue.async {
            guard !self.done else { return }
            self.gapTimer = self.timer(after: self.deadlines.first)
            self.totalTimer = self.timer(after: self.deadlines.total)
        }
    }

    func receive(_ buffer: AVAudioBuffer) {
        // Copy synchronously while CoreAudio still owns this buffer. Enqueue under the same lock
        // as delegate completion so didFinish cannot overtake an in-progress frame copy.
        ingress.lock()
        defer { ingress.unlock() }
        guard let pcm = buffer as? AVAudioPCMBuffer else {
            queue.async { self.complete(.failure(.format)) }
            return
        }
        do {
            if let chunk = try SystemSpeechPCM.copy(pcm) { enqueue(chunk) }
        } catch {
            queue.async { self.complete(.failure(.format)) }
        }
    }

    private func enqueue(_ chunk: SystemSpeechPCM) {
        queue.async {
            guard !self.done else { return }
            if let format = self.format, format != (chunk.sampleRate, chunk.channels) {
                self.complete(.failure(.format))
                return
            }
            guard self.pcm.count + chunk.data.count <= 64 * 1024 * 1024 else {
                self.complete(.failure(.format))
                return
            }
            self.format = (chunk.sampleRate, chunk.channels)
            self.pcm.append(chunk.data)
            self.gapTimer?.schedule(deadline: .now() + self.deadlines.between)
        }
    }

    func finish() {
        ingress.lock()
        defer { ingress.unlock() }
        queue.async {
            guard !self.done else { return }
            guard let (rate, channels) = self.format, !self.pcm.isEmpty else {
                self.complete(.failure(.unavailable))
                return
            }
            self.complete(.success(SystemSpeechPCM.wave(sampleRate: rate, channels: channels, pcm: self.pcm)))
        }
    }

    func cancel() {
        queue.async { self.complete(.failure(.cancelled)) }
    }

    private func timer(after delay: TimeInterval) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.setEventHandler { [weak self] in self?.complete(.failure(.timeout)) }
        timer.schedule(deadline: .now() + delay)
        timer.resume()
        return timer
    }

    private func complete(_ result: Output) {
        guard !done else { return }
        done = true
        gapTimer?.cancel()
        totalTimer?.cancel()
        gapTimer = nil
        totalTimer = nil
        pcm = Data()
        completion(result)
    }
}

private final class SystemSpeechWrite: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    let synthesizer = AVSpeechSynthesizer()
    let utterance: AVSpeechUtterance
    let drain: SystemSpeechBufferDrain
    private(set) var cancelRequested = false

    init(text: String, voice: AVSpeechSynthesisVoice, completion: @escaping (SystemSpeechBufferDrain.Output) -> Void) {
        utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        drain = SystemSpeechBufferDrain(deadlines: .init(), completion: completion)
        super.init()
        synthesizer.delegate = self
    }

    func start() {
        drain.start()
        synthesizer.write(utterance) { [weak drain] in drain?.receive($0) }
    }

    func cancel() {
        cancelRequested = true
        drain.cancel()
        synthesizer.stopSpeaking(at: .immediate)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        guard utterance === self.utterance else { return }
        drain.finish()
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        guard utterance === self.utterance else { return }
        drain.cancel()
    }
}

/// AVFoundation is driven asynchronously by the AppKit main RunLoop. PCM processing and timers
/// run on the per-write queue, so neither writing audio nor waiting for speech blocks the UI.
final class MacSystemSpeechAdapter {
    static let shared = MacSystemSpeechAdapter()
    private var writes: [String: SystemSpeechWrite] = [:]

    static func voices() -> [SystemSpeechVoice] {
        AVSpeechSynthesisVoice.speechVoices().map { voice in
            SystemSpeechVoice(id: voice.identifier, name: voice.name, lang: voice.language,
                              version: ProcessInfo.processInfo.operatingSystemVersionString + ":" + String(voice.quality.rawValue))
        }.sorted { ($0.lang, $0.name, $0.id) < ($1.lang, $1.name, $1.id) }
    }

    func synthesize(id: String, voiceId: String, text: String,
                    completion: @escaping (SystemSpeechBufferDrain.Output) -> Void) {
        DispatchQueue.main.async {
            guard self.writes[id] == nil,
                  let voice = AVSpeechSynthesisVoice.speechVoices().first(where: { $0.identifier == voiceId }),
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                completion(.failure(.unavailable))
                return
            }
            let write = SystemSpeechWrite(text: text, voice: voice) { result in
                DispatchQueue.main.async {
                    guard let write = self.writes.removeValue(forKey: id) else { return }
                    if case .failure = result { write.synthesizer.stopSpeaking(at: .immediate) }
                    let output: SystemSpeechBufferDrain.Output = write.cancelRequested ? .failure(.cancelled) : result
                    DispatchQueue.global(qos: .userInitiated).async { completion(output) }
                }
            }
            self.writes[id] = write
            write.start()
        }
    }

    func cancel(id: String) {
        DispatchQueue.main.async {
            guard let write = self.writes[id] else { return }
            write.cancel()
        }
    }
}

public typealias SystemSpeechCallback = @convention(c) (
    UnsafePointer<CChar>?, UnsafePointer<UInt8>?, Int, UnsafePointer<CChar>?
) -> Void

@_cdecl("qr_mac_system_voices")
public func qr_mac_system_voices() -> UnsafeMutablePointer<CChar>? {
    guard let data = try? JSONEncoder().encode(MacSystemSpeechAdapter.voices()),
          let json = String(data: data, encoding: .utf8) else { return nil }
    return strdup(json)
}

@_cdecl("qr_mac_system_synthesize")
public func qr_mac_system_synthesize(
    _ id: UnsafePointer<CChar>?, _ voice: UnsafePointer<CChar>?,
    _ text: UnsafePointer<CChar>?, _ callback: SystemSpeechCallback?
) {
    guard let id, let voice, let text, let callback else { return }
    let synthesisId = String(cString: id)
    MacSystemSpeechAdapter.shared.synthesize(id: synthesisId, voiceId: String(cString: voice), text: String(cString: text)) { result in
        synthesisId.withCString { id in
            switch result {
            case .success(let data):
                data.withUnsafeBytes { bytes in
                    callback(id, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count, nil)
                }
            case .failure(let error):
                error.rawValue.withCString { callback(id, nil, 0, $0) }
            }
        }
    }
}

@_cdecl("qr_mac_system_cancel")
public func qr_mac_system_cancel(_ id: UnsafePointer<CChar>?) {
    if let id { MacSystemSpeechAdapter.shared.cancel(id: String(cString: id)) }
}
