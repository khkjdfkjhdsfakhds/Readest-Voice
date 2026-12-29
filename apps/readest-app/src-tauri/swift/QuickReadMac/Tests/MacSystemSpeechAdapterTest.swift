import AppKit
import AVFoundation
import Foundation

@main
struct MacSystemSpeechAdapterTest {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        DispatchQueue.main.async {
            Task {
                await testBufferDrain()
                await probeSystemVoices()
                exit(0)
            }
        }
        app.run()
    }

    static func uint<T: FixedWidthInteger>(_ type: T.Type, _ data: Data, _ offset: Int) -> T {
        data[offset..<offset + MemoryLayout<T>.size].enumerated().reduce(T(0)) { result, item in
            result | (T(item.element) << (item.offset * 8))
        }
    }

    static func checkWave(_ wav: Data, expectedRate: UInt32? = nil, channels: UInt16? = nil) {
        precondition(wav.count > 44 && String(decoding: wav[0..<4], as: UTF8.self) == "RIFF")
        let rate = uint(UInt32.self, wav, 24)
        let actualChannels = uint(UInt16.self, wav, 22)
        if let expectedRate { precondition(rate == expectedRate, "Expected \(expectedRate), got \(rate)") }
        if let channels { precondition(actualChannels == channels) }
        precondition(uint(UInt16.self, wav, 20) == 1)
        precondition(uint(UInt32.self, wav, 28) == rate * UInt32(actualChannels) * 2)
        precondition(uint(UInt32.self, wav, 40) == wav.count - 44)
    }

    static func buffer(rate: Double, channels: UInt32) -> AVAudioPCMBuffer {
        let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32)!
        buffer.frameLength = 3
        for i in 0..<Int(channels) {
            for frame in 0..<3 { buffer.floatChannelData![i][frame] = i == 0 ? 0.25 : -0.25 }
        }
        return buffer
    }

    static func drained(_ deadlines: SystemSpeechDeadlines = .init(),
                        run: @escaping (SystemSpeechBufferDrain) -> Void) async -> SystemSpeechBufferDrain.Output {
        await withCheckedContinuation { continuation in
            var drain: SystemSpeechBufferDrain?
            drain = SystemSpeechBufferDrain(deadlines: deadlines) { result in
                drain = nil
                continuation.resume(returning: result)
            }
            drain!.start()
            run(drain!)
        }
    }

    static func testBufferDrain() async {
        for rate: UInt32 in [22_050, 48_000] {
            let original = buffer(rate: Double(rate), channels: 2)
            let result = await drained { drain in
                drain.receive(original)
                // Simulate AVFoundation reusing the buffer immediately after returning from callback.
                original.floatChannelData![0][0] = 0
                drain.finish()
                drain.finish()
                drain.receive(original)
            }
            guard case .success(let wav) = result else { fatalError("WAV failed: \(result)") }
            checkWave(wav, expectedRate: rate, channels: 2)
            precondition(wav.count == 44 + 3 * 2 * 2)
            precondition(uint(UInt16.self, wav, 44) == 8192)
            precondition(uint(UInt16.self, wav, 46) == UInt16(bitPattern: -8192))
        }
        let empty = await drained { $0.finish() }
        guard case .failure(.unavailable) = empty else { fatalError("Empty result succeeded") }
        let cancelled = await drained { drain in
            drain.receive(buffer(rate: 22_050, channels: 1))
            drain.cancel()
            drain.receive(buffer(rate: 22_050, channels: 1))
            drain.finish()
        }
        guard case .failure(.cancelled) = cancelled else { fatalError("Returned partial WAV") }
        let formatChange = await drained { drain in
            drain.receive(buffer(rate: 22_050, channels: 1))
            drain.receive(buffer(rate: 48_000, channels: 1))
            drain.finish()
        }
        guard case .failure(.format) = formatChange else { fatalError("Accepted mismatched buffers") }
        let first = await drained(.init(first: 0.03, between: 1, total: 1)) { _ in }
        guard case .failure(.timeout) = first else { fatalError("First buffer timer") }
        let between = await drained(.init(first: 1, between: 0.03, total: 1)) {
            $0.receive(buffer(rate: 22_050, channels: 1))
        }
        guard case .failure(.timeout) = between else { fatalError("Inter-buffer timer") }
        let total = await drained(.init(first: 1, between: 1, total: 0.03)) {
            $0.receive(buffer(rate: 22_050, channels: 1))
        }
        guard case .failure(.timeout) = total else { fatalError("Total timer") }
        print("PASS native PCM copy, cancellation fence, missing audio, three timeouts and 22050/48000Hz WAV headers")
    }

    static func synthesize(_ id: String, voice: String, text: String) async -> SystemSpeechBufferDrain.Output {
        await withCheckedContinuation { continuation in
            MacSystemSpeechAdapter.shared.synthesize(id: id, voiceId: voice, text: text) { continuation.resume(returning: $0) }
        }
    }

    static func probeSystemVoices() async {
        let voices = MacSystemSpeechAdapter.voices()
        let tingting = voices.first { $0.id.lowercased().contains("tingting") && $0.id.contains(".compact.") }
        let linfei = voices.first { $0.id.lowercased().contains("linfei") && ($0.id.contains(".premium.") || $0.id.contains(".natural.")) }
        let english = voices.first { $0.name == "Samantha" } ?? voices.first { $0.lang == "en-US" && $0.id.contains(".compact.") }
        for (label, voice, expectedRate, text) in [
            ("Tingting Compact", tingting, UInt32?(22_050), "这里是系统语音离线测试。"),
            ("Linfei Natural", linfei, UInt32?(48_000), "这里是系统语音离线测试。"),
            ("English", english, nil, "This is an offline system speech test.")
        ] {
            guard let voice else { print("UNAVAILABLE installed voice: \(label)"); continue }
            let result = await synthesize(UUID().uuidString, voice: voice.id, text: text)
            switch result {
            case .success(let wav):
                checkWave(wav, expectedRate: expectedRate)
                print("PASS AVSpeechSynthesizer \(label) (\(voice.id)): \(uint(UInt32.self, wav, 24)) Hz, \(uint(UInt16.self, wav, 22)) channel(s), \(wav.count - 44) PCM bytes")
            case .failure(let failure):
                // The OS catalog can retain an entry whose audio assets aren't available.
                print("UNAVAILABLE AVSpeechSynthesizer \(label) (\(voice.id)): \(failure.rawValue)")
            }
        }
        let missing = await synthesize(UUID().uuidString, voice: "com.readest.tests.missing-voice", text: "Should not speak.")
        guard case .failure(.unavailable) = missing else { fatalError("Voice substitution") }
        print("PASS exact-identifier unavailable voice, no substitution")
        if let first = tingting ?? english, let next = english ?? linfei {
            let id = UUID().uuidString
            let result: SystemSpeechBufferDrain.Output = await withCheckedContinuation { continuation in
                MacSystemSpeechAdapter.shared.synthesize(id: id, voiceId: first.id, text: String(repeating: "Read this sentence. ", count: 20)) {
                    continuation.resume(returning: $0)
                }
                MacSystemSpeechAdapter.shared.cancel(id: id)
            }
            guard case .failure(.cancelled) = result else { fatalError("Native cancellation produced \(result)") }
            let nextResult = await synthesize(UUID().uuidString, voice: next.id, text: "New voice after cancellation.")
            switch nextResult {
            case .success(let wav):
                checkWave(wav)
                print("PASS AVSpeechSynthesizer cancel then replay with \(next.id)")
            case .failure(let failure):
                print("UNAVAILABLE AVSpeechSynthesizer replay (\(next.id)): \(failure.rawValue)")
            }
        }
    }
}
