import CoreMedia
import Foundation
@preconcurrency import WebRTC

#if os(iOS)
import ReplayKit

/// Captures the app screen via ReplayKit (`RPScreenRecorder`) and feeds frames into a WebRTC `RTCVideoSource`.
final class CallScreenCapturer: NSObject, @unchecked Sendable {
    private let videoSource: RTCVideoSource
    private let dummyCapturer = RTCVideoCapturer()
    private var running = false

    init(videoSource: RTCVideoSource) {
        self.videoSource = videoSource
        super.init()
    }

    func start() async -> Bool {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return false }
        let recorder = RPScreenRecorder.shared()
        guard recorder.isAvailable else { return false }
        running = true
        return await withCheckedContinuation { cont in
            recorder.startCapture { [weak self] sampleBuffer, bufferType, _ in
                guard let self, self.running, bufferType == .video else { return }
                self.push(sampleBuffer)
            } completionHandler: { [weak self] error in
                if error != nil {
                    self?.running = false
                    cont.resume(returning: false)
                } else {
                    cont.resume(returning: true)
                }
            }
        }
    }

    func stop() async {
        guard running else { return }
        running = false
        let recorder = RPScreenRecorder.shared()
        if recorder.isRecording {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                recorder.stopCapture { _ in cont.resume() }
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
    private var stream: SCStream?

    init(videoSource: RTCVideoSource) {
        self.videoSource = videoSource
        super.init()
    }

    func start() async -> Bool {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return false }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first else { return false }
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
            self.stream = s
            return true
        } catch {
            self.stream = nil
            return false
        }
    }

    func stop() async {
        guard let s = stream else { return }
        stream = nil
        try? await s.stopCapture()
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
