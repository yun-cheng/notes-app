import AVFoundation
import Foundation

/// Synthesizes gentle incoming ringtones and outgoing ringback pulses with `AVAudioEngine`
/// (zero bundled audio files; silently skipped during automated XCTest runs).
@MainActor
final class CallRingtonePlayer {
    enum Mode: Equatable {
        case incoming
        case outgoing
    }

    private var activeMode: Mode?
    private var loopTask: Task<Void, Never>?
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?

    func start(_ mode: Mode) {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        if activeMode == mode, loopTask != nil { return }
        stop()
        activeMode = mode

        let sampleRate = 44_100.0
        let duration = (mode == .incoming) ? 0.55 : 0.40
        let amplitude: Float = (mode == .incoming) ? 0.14 : 0.06
        let frequencies: [Double] = (mode == .incoming) ? [440.0, 554.37] : [425.0]
        let period: Duration = (mode == .incoming) ? .milliseconds(2200) : .milliseconds(3200)

        guard let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
              let buffer = Self.makeToneBuffer(format: format, duration: duration, frequencies: frequencies, amplitude: amplitude) else {
            return
        }

        let audioEngine = AVAudioEngine()
        let node = AVAudioPlayerNode()
        audioEngine.attach(node)
        audioEngine.connect(node, to: audioEngine.mainMixerNode, format: format)

        do {
            #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            try? session.setCategory(.ambient, options: [.mixWithOthers])
            try? session.setActive(true)
            #endif
            try audioEngine.start()
        } catch {
            return
        }

        self.engine = audioEngine
        self.player = node

        loopTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let node = self.player, let eng = self.engine, eng.isRunning else { break }
                node.stop()
                node.scheduleBuffer(buffer, at: nil, options: [], completionHandler: nil)
                node.play()
                try? await Task.sleep(for: period)
            }
        }
    }

    func stop() {
        activeMode = nil
        loopTask?.cancel()
        loopTask = nil
        player?.stop()
        engine?.stop()
        player = nil
        engine = nil
    }

    private static func makeToneBuffer(
        format: AVAudioFormat,
        duration: Double,
        frequencies: [Double],
        amplitude: Float
    ) -> AVAudioPCMBuffer? {
        let frameCount = AVAudioFrameCount(format.sampleRate * duration)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else { return nil }
        buffer.frameLength = frameCount
        guard let channel = buffer.floatChannelData?[0] else { return nil }
        let sr = format.sampleRate
        let fadeFrames = max(1, Int(sr * 0.03))
        let total = Int(frameCount)
        let scale = amplitude / Float(max(1, frequencies.count))

        for i in 0..<total {
            let t = Double(i) / sr
            var sample = 0.0
            for f in frequencies {
                sample += sin(2.0 * .pi * f * t)
            }
            var env: Float = 1.0
            if i < fadeFrames {
                env = Float(i) / Float(fadeFrames)
            } else if i > total - fadeFrames {
                env = Float(total - i) / Float(fadeFrames)
            }
            channel[i] = Float(sample) * scale * env
        }
        return buffer
    }
}
