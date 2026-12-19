import CoreMedia
import Foundation
@preconcurrency import WebRTC

#if os(iOS)
import ReplayKit

/// Captures the app screen via ReplayKit (`RPScreenRecorder`) and feeds frames into a WebRTC `RTCVideoSource`.
final class CallScreenCapturer: NSObject, @unchecked Sendable {
    private let videoSource: RTCVideoSource
    private let dummyCapturer = RTCVideoCapturer()
    private let lock = NSLock()
    private var running = false
    private var stopRequested = false

    init(videoSource: RTCVideoSource) {
        self.videoSource = videoSource
        super.init()
    }

    private func isRunning() -> Bool {
        lock.withLock { running && !stopRequested }
    }

    func start() async -> Bool {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return false }
        let recorder = RPScreenRecorder.shared()
        guard recorder.isAvailable else { return false }
        lock.withLock {
            running = true
            stopRequested = false
        }
        let started: Bool = await withCheckedContinuation { cont in
            recorder.startCapture { [weak self] sampleBuffer, bufferType, _ in
                guard let self, self.isRunning(), bufferType == .video else { return }
                self.push(sampleBuffer)
            } completionHandler: { [weak self] error in
                if error != nil {
                    self?.lock.withLock { self?.running = false }
                    cont.resume(returning: false)
                } else {
                    cont.resume(returning: true)
                }
            }
        }
        let cancelledDuringStart = lock.withLock { stopRequested }
        if started && cancelledDuringStart {
            await stop()
            return false
        }
        return started
    }

    func stop() async {
        let shouldStop = lock.withLock { () -> Bool in
            let was = running
            running = false
            stopRequested = true
            return was
        }
        let recorder = RPScreenRecorder.shared()
        if shouldStop || recorder.isRecording {
            if recorder.isRecording {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    recorder.stopCapture { _ in cont.resume() }
                }
            }
        }
    }

    private func push(_ sampleBuffer: CMSampleBuffer) {
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let rtcBuffer = RTCCVPixelBuffer(pixelBuffer: pixelBuffer)
        let sec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
        let ns = sec.isFinite ? Int64(sec * 1_000_000_000) : Int64(Date().timeIntervalSince1970 * 1_000_000_000)
        let frame = RTCVideoFrame(buffer: rtcBuffer, rotation: ._0, timeStampNs: ns)
        videoSource.capturer(dummyCapturer, didCapture: frame)
    }
}

#else
import ScreenCaptureKit

/// Captures the main macOS display via ScreenCaptureKit (`SCStream`) and feeds frames into a WebRTC `RTCVideoSource`.
final class CallScreenCapturer: NSObject, SCStreamOutput, @unchecked Sendable {
    private let videoSource: RTCVideoSource
    private let dummyCapturer = RTCVideoCapturer()
    private let queue = DispatchQueue(label: "dev.notesapp.screen-capture")
    private let lock = NSLock()
    private var stream: SCStream?
    private var stopRequested = false

    init(videoSource: RTCVideoSource) {
        self.videoSource = videoSource
        super.init()
    }

    func start() async -> Bool {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return false }
        lock.withLock { stopRequested = false }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard !lock.withLock({ stopRequested }), let display = content.displays.first else { return false }
            let filter = SCContentFilter(display: display, excludingWindows: [])
            let config = SCStreamConfiguration()
            config.width = min(display.width, 1920)
            config.height = min(display.height, 1080)
            config.minimumFrameInterval = CMTime(value: 1, timescale: 15)
            config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
            config.showsCursor = true

            let s = SCStream(filter: filter, configuration: config, delegate: nil)
            try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
            try await s.startCapture()
            let stoppedEarly = lock.withLock { () -> Bool in
                if stopRequested { return true }
                self.stream = s
                return false
            }
            if stoppedEarly {
                try? await s.stopCapture()
                return false
            }
            return true
        } catch {
            lock.withLock { self.stream = nil }
            return false
        }
    }

    func stop() async {
        let activeStream = lock.withLock { () -> SCStream? in
            stopRequested = true
            let s = stream
            stream = nil
            return s
        }
        guard let activeStream else { return }
        try? await activeStream.stopCapture()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let rtcBuffer = RTCCVPixelBuffer(pixelBuffer: pixelBuffer)
        let sec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
        let ns = sec.isFinite ? Int64(sec * 1_000_000_000) : Int64(Date().timeIntervalSince1970 * 1_000_000_000)
        let frame = RTCVideoFrame(buffer: rtcBuffer, rotation: ._0, timeStampNs: ns)
        videoSource.capturer(dummyCapturer, didCapture: frame)
    }
}
#endif
