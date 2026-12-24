import CoreGraphics
import CoreImage
import CoreImage.CIFilterBuiltins
import CoreText
import ImageIO
import NotesKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import Vision

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// On-device Photo-to-Sticker rendering engine: uses Apple Vision foreground subject lifting
/// (`VNGenerateForegroundInstanceMaskRequest`) with corner flood-fill fallback, shape masks,
/// die-cut white outline, optional bottom caption, and 512px transparent PNG export.
enum StickerCutout {
    enum MaskStyle: String, CaseIterable, Identifiable {
        case auto = "Auto cutout"
        case rounded = "Rounded"
        case circle = "Circle"
        case original = "Original"

        var id: String { rawValue }
    }

    static let maxSide = 512
    private nonisolated static let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    /// Downscales raw photo bytes (applying EXIF orientation) to at most `maxSide` px.
    nonisolated static func loadNormalizedImage(_ data: Data, maxPixels: Int = maxSide) -> CGImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary)
    }

    /// Computes the masked & trimmed subject image (the expensive Vision/flood-fill step), reusable across outline/caption edits.
    nonisolated static func prepareCutout(sourceData: Data, mask: MaskStyle) -> CGImage? {
        guard let base = loadNormalizedImage(sourceData, maxPixels: maxSide) else { return nil }
        let masked: CGImage
        switch mask {
        case .auto:
            masked = liftSubjectVision(base) ?? cornerFloodFillCutout(base) ?? base
        case .rounded:
            masked = applyShapeMask(base, circle: false) ?? base
        case .circle:
            masked = applyShapeMask(base, circle: true) ?? base
        case .original:
            masked = ensureRGBA(base) ?? base
        }
        return trimTransparentBounds(masked) ?? masked
    }

    /// Composes a prepared cutout onto the final 512px transparent PNG canvas with optional outline and caption.
    nonisolated static func finish(
        cutout: CGImage,
        outline: Bool,
        caption: String
    ) -> (png: Data, cgImage: CGImage, width: Int, height: Int)? {
        let finalCG = composeCanvas(cutout, outline: outline, caption: caption.trimmingCharacters(in: .whitespacesAndNewlines))
        guard let finalCG, let png = encodePNG(finalCG) else { return nil }
        return (png, finalCG, finalCG.width, finalCG.height)
    }

    /// Renders a finished transparent sticker PNG + preview image from source photo bytes.
    nonisolated static func render(
        sourceData: Data,
        mask: MaskStyle,
        outline: Bool,
        caption: String
    ) -> (png: Data, cgImage: CGImage, width: Int, height: Int)? {
        guard let cutout = prepareCutout(sourceData: sourceData, mask: mask) else { return nil }
        return finish(cutout: cutout, outline: outline, caption: caption)
    }

    /// Apple Vision foreground instance mask lifting (`VNGenerateForegroundInstanceMaskRequest`).
    private nonisolated static func liftSubjectVision(_ cg: CGImage) -> CGImage? {
        let request = VNGenerateForegroundInstanceMaskRequest()
        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        do {
            try handler.perform([request])
            guard let result = request.results?.first, !result.allInstances.isEmpty else { return nil }
            let maskBuf = try result.generateScaledMaskForImage(forInstances: result.allInstances, from: handler)
            let inputCI = CIImage(cgImage: cg)
            let maskCI = CIImage(cvPixelBuffer: maskBuf)
            let blend = CIFilter.blendWithMask()
            blend.inputImage = inputCI
            blend.backgroundImage = CIImage.empty()
            blend.maskImage = maskCI
            guard let outCI = blend.outputImage else { return nil }
            return ciContext.createCGImage(outCI, from: inputCI.extent)
        } catch {
            return nil
        }
    }

    /// Deterministic border flood-fill background cutout fallback (works on Simulator or uniform backgrounds).
    private nonisolated static func cornerFloodFillCutout(_ cg: CGImage) -> CGImage? {
        let w = cg.width, h = cg.height
        guard w > 4, h > 4 else { return nil }
        var rgba = [UInt8](repeating: 0, count: w * h * 4)
        return rgba.withUnsafeMutableBytes { rawBuf -> CGImage? in
            guard let basePtr = rawBuf.baseAddress,
                  let ctx = makeRGBAContext(width: w, height: h, data: basePtr) else { return nil }
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            let px = rawBuf.bindMemory(to: UInt8.self)

            let corners = [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]
            var bgR = 0, bgG = 0, bgB = 0
            for (cx, cy) in corners {
                let idx = (cy * w + cx) * 4
                bgR += Int(px[idx])
                bgG += Int(px[idx + 1])
                bgB += Int(px[idx + 2])
            }
            bgR /= 4; bgG /= 4; bgB /= 4

            let tolSq = 48 * 48
            var visited = [Bool](repeating: false, count: w * h)
            var queue: [Int] = []
            queue.reserveCapacity(w * 2 + h * 2)

            func trySeed(_ x: Int, _ y: Int) {
                let p = y * w + x
                guard !visited[p] else { return }
                let idx = p * 4
                let dr = Int(px[idx]) - bgR
                let dg = Int(px[idx + 1]) - bgG
                let db = Int(px[idx + 2]) - bgB
                if dr * dr + dg * dg + db * db <= tolSq {
                    visited[p] = true
                    queue.append(p)
                }
            }

            for x in 0..<w { trySeed(x, 0); trySeed(x, h - 1) }
            for y in 0..<h { trySeed(0, y); trySeed(w - 1, y) }

            var head = 0
            while head < queue.count {
                let p = queue[head]; head += 1
                let x = p % w, y = p / w
                if x > 0 { trySeed(x - 1, y) }
                if x + 1 < w { trySeed(x + 1, y) }
                if y > 0 { trySeed(x, y - 1) }
                if y + 1 < h { trySeed(x, y + 1) }
            }

            // Only apply if flood-fill removed a meaningful background (4%..92%) without erasing the subject.
            let removedRatio = Double(queue.count) / Double(w * h)
            guard removedRatio >= 0.04, removedRatio <= 0.92 else { return nil }
            for p in queue {
                let idx = p * 4
                px[idx] = 0; px[idx + 1] = 0; px[idx + 2] = 0; px[idx + 3] = 0
            }
            return ctx.makeImage()
        }
    }

    /// An 8-bit premultiplied RGBA bitmap context, drawing into `data` (tightly packed rows) when given.
    private nonisolated static func makeRGBAContext(width: Int, height: Int, data: UnsafeMutableRawPointer? = nil) -> CGContext? {
        CGContext(
            data: data, width: width, height: height, bitsPerComponent: 8,
            bytesPerRow: data == nil ? 0 : width * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )
    }

    private nonisolated static func ensureRGBA(_ cg: CGImage) -> CGImage? {
        let w = cg.width, h = cg.height
        guard let ctx = makeRGBAContext(width: w, height: h) else { return nil }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage()
    }

    private nonisolated static func applyShapeMask(_ cg: CGImage, circle: Bool) -> CGImage? {
        let side = min(cg.width, cg.height)
        let rect = CGRect(x: 0, y: 0, width: side, height: side)
        guard let ctx = makeRGBAContext(width: side, height: side) else { return nil }
        if circle {
            ctx.addEllipse(in: rect)
        } else {
            let path = CGPath(roundedRect: rect, cornerWidth: CGFloat(side) * 0.18, cornerHeight: CGFloat(side) * 0.18, transform: nil)
            ctx.addPath(path)
        }
        ctx.clip()
        let ox = -CGFloat(cg.width - side) / 2
        let oy = -CGFloat(cg.height - side) / 2
        ctx.draw(cg, in: CGRect(x: ox, y: oy, width: CGFloat(cg.width), height: CGFloat(cg.height)))
        return ctx.makeImage()
    }

    private nonisolated static func trimTransparentBounds(_ cg: CGImage) -> CGImage? {
        let w = cg.width, h = cg.height
        guard w > 4, h > 4 else { return cg }
        var rgba = [UInt8](repeating: 0, count: w * h * 4)
        let cropRect: CGRect? = rgba.withUnsafeMutableBytes { rawBuf in
            guard let basePtr = rawBuf.baseAddress,
                  let ctx = makeRGBAContext(width: w, height: h, data: basePtr) else { return nil }
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            let px = rawBuf.bindMemory(to: UInt8.self)
            var minX = w, minY = h, maxX = -1, maxY = -1
            for y in 0..<h {
                for x in 0..<w {
                    if px[(y * w + x) * 4 + 3] > 16 {
                        if x < minX { minX = x }
                        if x > maxX { maxX = x }
                        if y < minY { minY = y }
                        if y > maxY { maxY = y }
                    }
                }
            }
            guard maxX >= minX, maxY >= minY else { return nil }
            return CGRect(x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1)
        }
        guard let cropRect else { return cg }
        return cg.cropping(to: cropRect) ?? cg
    }

    private nonisolated static func composeCanvas(_ fg: CGImage, outline: Bool, caption: String) -> CGImage? {
        let pad: CGFloat = outline ? 22 : 8
        let targetMax = CGFloat(maxSide)
        let available = targetMax - pad * 2
        let scale = min(available / CGFloat(max(1, fg.width)), available / CGFloat(max(1, fg.height)), 1.0)
        let drawW = max(1, (CGFloat(fg.width) * scale).rounded())
        let drawH = max(1, (CGFloat(fg.height) * scale).rounded())
        let canvasW = Int(min(targetMax, drawW + pad * 2).rounded())
        let canvasH = Int(min(targetMax, drawH + pad * 2).rounded())
        let drawRect = CGRect(
            x: (CGFloat(canvasW) - drawW) / 2,
            y: (CGFloat(canvasH) - drawH) / 2,
            width: drawW,
            height: drawH
        )

        guard let ctx = makeRGBAContext(width: canvasW, height: canvasH) else { return nil }
        ctx.interpolationQuality = .high

        if outline, let whiteSilhouette = makeWhiteSilhouette(fg) {
            let strokeRadius: CGFloat = 12
            let steps = 20
            for i in 0..<steps {
                let angle = (CGFloat(i) / CGFloat(steps)) * .pi * 2
                let dx = cos(angle) * strokeRadius
                let dy = sin(angle) * strokeRadius
                ctx.draw(whiteSilhouette, in: drawRect.offsetBy(dx: dx, dy: dy))
            }
        }
        ctx.draw(fg, in: drawRect)

        if !caption.isEmpty {
            drawCaption(caption, in: ctx, width: CGFloat(canvasW), height: CGFloat(canvasH))
        }
        return ctx.makeImage()
    }

    private nonisolated static func makeWhiteSilhouette(_ cg: CGImage) -> CGImage? {
        let w = cg.width, h = cg.height
        guard let ctx = makeRGBAContext(width: w, height: h) else { return nil }
        let rect = CGRect(x: 0, y: 0, width: w, height: h)
        ctx.clip(to: rect, mask: cg)
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(rect)
        return ctx.makeImage()
    }

    private nonisolated static func drawCaption(_ caption: String, in ctx: CGContext, width: CGFloat, height: CGFloat) {
        let maxW = width - 28
        guard maxW > 8 else { return }
        let fontSize = max(24, min(52, width * 0.115))
        let font = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, fontSize, nil)
        let attrs: [CFString: Any] = [
            kCTFontAttributeName: font,
            kCTForegroundColorAttributeName: CGColor(red: 1, green: 1, blue: 1, alpha: 1),
            kCTStrokeColorAttributeName: CGColor(red: 0.08, green: 0.08, blue: 0.1, alpha: 1),
            kCTStrokeWidthAttributeName: -6.0 as NSNumber,
        ]
        guard let cfStr = CFAttributedStringCreate(nil, caption as CFString, attrs as CFDictionary) else { return }
        let line = CTLineCreateWithAttributedString(cfStr)
        let bounds = CTLineGetBoundsWithOptions(line, .useOpticalBounds)
        let fitScale = bounds.width > maxW && bounds.width > 0 ? max(0.05, maxW / bounds.width) : 1.0
        ctx.saveGState()
        ctx.textMatrix = .identity
        let x = (width - bounds.width * fitScale) / 2 - bounds.origin.x * fitScale
        let y: CGFloat = max(18, height * 0.07) - bounds.origin.y * fitScale
        ctx.translateBy(x: x, y: y)
        ctx.scaleBy(x: fitScale, y: fitScale)
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }

    private nonisolated static func encodePNG(_ cg: CGImage) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, cg, nil)
        return CGImageDestinationFinalize(dest) ? (out as Data) : nil
    }
}

/// Interactive Photo-to-Sticker Maker sheet: pick any photo, lift subject (Apple Vision / masks),
/// add optional white die-cut outline and bottom caption, tag emoji & label, and save or send immediately.
struct StickerMakerSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    /// Target vault to send the newly created sticker into (`nil` when opened from Settings -> saves to Favorites/Collection only).
    let targetVaultId: String?
    var replyTo: CardReply? = nil
    var onSent: (() -> Void)? = nil

    @State private var pickedItem: PhotosPickerItem?
    @State private var importingFile = false
    @State private var sourceData: Data?
    @State private var sourceRevision = 0
    @State private var cachedCutout: (key: String, image: CGImage)?
    @State private var renderGen = 0
    @State private var maskStyle: StickerCutout.MaskStyle = .auto
    @State private var outline = true
    @State private var caption = ""
    @State private var emoji = "✨"
    @State private var label = ""
    @State private var saveToFavorites = true
    @State private var selectedCollectionId: String = ""
    @State private var renderedPng: Data?
    @State private var previewImage: PlatformImage?
    @State private var renderedSize: (w: Int, h: Int) = (512, 512)
    @State private var rendering = false
    @State private var saving = false

    private var canCommit: Bool {
        renderedPng != nil && !saving && !(targetVaultId == nil && !saveToFavorites && selectedCollectionId.isEmpty)
    }

    var body: some View {
        Group {
            #if os(macOS)
            // Explicit in-sheet header & bottom-right action bar per macOS HIG so Cancel/Save never hoist into the main titlebar.
            VStack(spacing: 0) {
                HStack {
                    Text("Make a sticker").font(.headline).foregroundStyle(Theme.text)
                    Spacer()
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 24, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Close")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(Theme.surface)
                Divider()
                ScrollView {
                    VStack(spacing: 16) {
                        previewCard
                        if sourceData != nil {
                            controlsSection
                        }
                    }
                    .padding(16)
                }
                .background(Theme.bg)
                Divider()
                HStack(spacing: 10) {
                    Spacer()
                    Button("Cancel") { dismiss() }
                        .buttonStyle(.bordered)
                        .keyboardShortcut(.cancelAction)
                    Button(targetVaultId != nil ? "Send" : "Save") {
                        Task { await commitSticker() }
                    }
                    .prominentOnAccent()
                    .disabled(!canCommit)
                    .keyboardShortcut(.defaultAction)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(Theme.surface)
            }
            .background(Theme.bg)
            .frame(minWidth: 420, idealWidth: 440, minHeight: sourceData == nil ? 380 : 520)
            #else
            NavigationStack {
                ScrollView {
                    VStack(spacing: 16) {
                        previewCard
                        if sourceData != nil {
                            controlsSection
                        }
                    }
                    .padding(16)
                }
                .background(Theme.bg)
                .navigationTitle("Make a sticker")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(targetVaultId != nil ? "Send" : "Save") {
                            Task { await commitSticker() }
                        }
                        .disabled(!canCommit)
                        .fontWeight(.semibold)
                    }
                }
            }
            .presentationDetents(sourceData == nil ? [.medium, .large] : [.large])
            #endif
        }
        .onChange(of: pickedItem) { _, item in
            guard let item else { return }
            pickedItem = nil
            Task {
                if let data = try? await item.loadTransferable(type: Data.self) {
                    sourceData = data
                    sourceRevision += 1
                }
            }
        }
        .fileImporter(isPresented: $importingFile, allowedContentTypes: [.image], allowsMultipleSelection: false) { result in
            guard case .success(let urls) = result, let url = urls.first else { return }
            Task {
                let data: Data? = await Task.detached(priority: .userInitiated) {
                    let access = url.startAccessingSecurityScopedResource()
                    defer { if access { url.stopAccessingSecurityScopedResource() } }
                    return try? Data(contentsOf: url)
                }.value
                if let data {
                    sourceData = data
                    sourceRevision += 1
                }
            }
        }
        .task(id: "\(sourceRevision)|\(maskStyle.rawValue)|\(outline)|\(caption)") {
            if !caption.isEmpty {
                try? await Task.sleep(for: .milliseconds(120))
                guard !Task.isCancelled else { return }
            }
            await rebuildPreview()
        }
    }

    private var previewCard: some View {
        VStack(spacing: 12) {
            ZStack {
                CheckerboardPattern()
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                if rendering {
                    ProgressView()
                } else if let previewImage {
                    Image(platform: previewImage)
                        .resizable()
                        .scaledToFit()
                        .padding(16)
                } else {
                    VStack(spacing: 10) {
                        Image(systemName: "wand.and.stars")
                            .font(.system(size: 32))
                            .foregroundStyle(Theme.muted)
                        Text("Choose a photo to cut out into a sticker")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    }
                }
            }
            .frame(height: 240)
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line))

            HStack(spacing: 10) {
                PhotosPicker(selection: $pickedItem, matching: .images) {
                    Label(sourceData == nil ? "Choose photo" : "Change photo", systemImage: "photo")
                }
                .prominentOnAccent()
                Button {
                    importingFile = true
                } label: {
                    Label("From file…", systemImage: "folder")
                }
                .buttonStyle(.bordered)
            }
        }
    }

    private var controlsSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            Picker("Cutout", selection: $maskStyle) {
                ForEach(StickerCutout.MaskStyle.allCases) { style in
                    Text(style.rawValue).tag(style)
                }
            }
            .pickerStyle(.segmented)
            .segmentedAccentTint()

            Toggle("White die-cut outline", isOn: $outline)

            VStack(alignment: .leading, spacing: 4) {
                Text("Bottom caption (optional)").font(.caption).foregroundStyle(Theme.muted)
                TextField("e.g. ON MY WAY!", text: $caption)
                    .textFieldStyle(.roundedBorder)
            }

            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Emoji").font(.caption).foregroundStyle(Theme.muted)
                    TextField("✨", text: $emoji)
                        .textFieldStyle(.roundedBorder)
                        .frame(width: 72)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Search label").font(.caption).foregroundStyle(Theme.muted)
                    TextField("e.g. happy cat", text: $label)
                        .textFieldStyle(.roundedBorder)
                }
            }

            Toggle("Save to Favorite stickers", isOn: $saveToFavorites)

            if !model.stickers.collections.isEmpty {
                Picker("Add to collection", selection: $selectedCollectionId) {
                    Text("None").tag("")
                    ForEach(model.stickers.collections) { col in
                        Text(col.name).tag(col.id)
                    }
                }
            }
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 14).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line))
    }

    private func rebuildPreview() async {
        guard let raw = sourceData else {
            cachedCutout = nil
            renderedPng = nil
            previewImage = nil
            return
        }
        renderGen += 1
        let gen = renderGen
        let style = maskStyle
        let hasOutline = outline
        let cap = caption
        let cutoutKey = "\(sourceRevision)|\(style.rawValue)"
        let existingCutout = cachedCutout?.key == cutoutKey ? cachedCutout?.image : nil
        if existingCutout == nil { rendering = true }
        let output: (cutout: CGImage, png: Data, cgImage: CGImage, width: Int, height: Int)? = await Task.detached(priority: .userInitiated) {
            guard let cutout = existingCutout ?? StickerCutout.prepareCutout(sourceData: raw, mask: style),
                  let done = StickerCutout.finish(cutout: cutout, outline: hasOutline, caption: cap) else { return nil }
            return (cutout, done.png, done.cgImage, done.width, done.height)
        }.value
        guard !Task.isCancelled, gen == renderGen else { return }
        rendering = false
        if let output {
            cachedCutout = (cutoutKey, output.cutout)
            renderedPng = output.png
            renderedSize = (output.width, output.height)
            #if os(macOS)
            previewImage = NSImage(cgImage: output.cgImage, size: NSSize(width: output.width, height: output.height))
            #else
            previewImage = UIImage(cgImage: output.cgImage)
            #endif
        }
    }

    private func commitSticker() async {
        guard let png = renderedPng, !saving else { return }
        saving = true
        defer { saving = false }
        let ok = await model.sendCreatedSticker(
            pngData: png,
            width: renderedSize.w,
            height: renderedSize.h,
            emoji: emoji.trimmingCharacters(in: .whitespacesAndNewlines),
            label: label.trimmingCharacters(in: .whitespacesAndNewlines),
            collectionId: selectedCollectionId.isEmpty ? nil : selectedCollectionId,
            saveToFavorites: saveToFavorites,
            toVault: targetVaultId,
            replyTo: replyTo
        )
        if ok {
            onSent?()
            dismiss()
        }
    }
}

private struct CheckerboardPattern: View {
    var body: some View {
        Canvas { ctx, size in
            let tile: CGFloat = 12
            let cols = Int(ceil(size.width / tile))
            let rows = Int(ceil(size.height / tile))
            for r in 0..<rows {
                for c in 0..<cols {
                    let dark = (r + c).isMultiple(of: 2)
                    let rect = CGRect(x: CGFloat(c) * tile, y: CGFloat(r) * tile, width: tile, height: tile)
                    ctx.fill(Path(rect), with: .color(dark ? Theme.sunken : Theme.surface))
                }
            }
        }
    }
}
