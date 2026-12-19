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

    enum Cue: Equatable {
        case join
        case leave
        case peerJoin
        case peerLeave
        case mute
        case unmute
        case deafen
        case undeafen
    }

    private var activeMode: Mode?
    private var loopTask: Task<Void, Never>?
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var cueEngine: AVAudioEngine?
    private var cuePlayer: AVAudioPlayerNode?
    private var cueStopTask: Task<Void, Never>?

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
            // Never overwrite WebRTC/CallKit's .playAndRecord/.voiceChat session during outgoing calls.
            if mode == .incoming {
                let session = AVAudioSession.sharedInstance()
                try? session.setCategory(.ambient, options: [.mixWithOthers])
                try? session.setActive(true)
            }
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
        // Also stop any short cue engine so AVAudioSession.setActive(false) never fails with ErrorCodeIsBusy.
        cueStopTask?.cancel()
        cueStopTask = nil
        cuePlayer?.stop()
        cueEngine?.stop()
        cuePlayer = nil
        cueEngine = nil
    }

    func playCue(_ cue: Cue) {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        cueStopTask?.cancel()
        cuePlayer?.stop()
        cueEngine?.stop()
        cuePlayer = nil
        cueEngine = nil

        let notes: [(freq: Double, duration: Double)] = {
            switch cue {
            case .join: return [(440.0, 0.08), (587.33, 0.12)]
            case .leave: return [(440.0, 0.08), (311.13, 0.12)]
            case .peerJoin: return [(523.25, 0.07), (659.25, 0.10)]
            case .peerLeave: return [(493.88, 0.07), (369.99, 0.10)]
            case .mute: return [(310.0, 0.07)]
            case .unmute: return [(520.0, 0.07)]
            case .deafen: return [(392.0, 0.06), (261.63, 0.09)]
            case .undeafen: return [(392.0, 0.06), (587.33, 0.09)]
            }
        }()
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 44_100.0, channels: 1),
              let buffer = Self.makeSequenceBuffer(format: format, notes: notes, amplitude: 0.08) else {
            return
        }
        let eng = AVAudioEngine()
        let node = AVAudioPlayerNode()
        eng.attach(node)
        eng.connect(node, to: eng.mainMixerNode, format: format)
        do {
            try eng.start()
        } catch {
            return
        }
        cueEngine = eng
        cuePlayer = node
        node.scheduleBuffer(buffer, at: nil, options: [], completionHandler: nil)
        node.play()

        let totalMs = Int(notes.reduce(0.0) { $0 + $1.duration } * 1000.0) + 80
        cueStopTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(totalMs))
            guard !Task.isCancelled, let self else { return }
            self.cuePlayer?.stop()
            self.cueEngine?.stop()
            self.cuePlayer = nil
            self.cueEngine = nil
        }
    }

    private static func makeSequenceBuffer(
        format: AVAudioFormat,
        notes: [(freq: Double, duration: Double)],
        amplitude: Float
    ) -> AVAudioPCMBuffer? {
        let sr = format.sampleRate
        let totalFrames = notes.reduce(0) { $0 + max(1, Int(sr * $1.duration)) }
        guard totalFrames > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(totalFrames)) else {
            return nil
        }
        buffer.frameLength = AVAudioFrameCount(totalFrames)
        guard let channel = buffer.floatChannelData?[0] else { return nil }
        var offset = 0
        for note in notes {
            let count = max(1, Int(sr * note.duration))
            let fade = max(1, Int(sr * 0.015))
            for i in 0..<count {
                let t = Double(i) / sr
                var env: Float = 1.0
                if i < fade { env = Float(i) / Float(fade) }
                else if i > count - fade { env = Float(count - i) / Float(fade) }
                channel[offset + i] = Float(sin(2.0 * .pi * note.freq * t)) * amplitude * env
            }
            offset += count
        }
        return buffer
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
