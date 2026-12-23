import NotesKit
import SwiftUI
import UserNotifications
#if os(macOS)
import AppKit
import ScreenCaptureKit
#else
import UIKit
#endif

/// Problems and suggestions sent from inside the app, as the web's `state/reports.ts`: the form asked for, what's new,
/// and what waits for a connection.
@MainActor
@Observable
final class Feedback {
    static let shared = Feedback()

    /// The form asked for: with the picture of the screen it's about when it was asked for there, or the crash it's about.
    struct Asked {
        var kind = ReportKind.bug
        var screen: Shot?
        var crash: Crashes.Crash?
    }

    private(set) var asked: Asked?
    /// What's written and not sent, kept while the app runs, so a look back at the page doesn't lose it.
    var draft = ""
    var draftShots: [Shot] = []
    /// How many of this account's reports have something new.
    private(set) var unread = 0
    /// Goes up as one is sent, for the page of them to look again.
    private(set) var changed = 0
    /// How the app went down last time, until it's reported or put aside.
    var crash = Crashes.last
    /// Settings is to open at Help and feedback.
    var openPage = false
    #if os(macOS)
    /// Goes up as a picture is pasted in the form.
    var pasted = 0
    #endif

    let opened = Date()
    private var of: String?
    private var lookedAt = Date.distantPast
    private var sending = false
    @ObservationIgnored private let window = FeedbackWindow()
    @ObservationIgnored private var starting = false
    @ObservationIgnored private var generation: UInt64 = 0

    /// One form at a time: asked for again, it stays as it is.
    func ask(_ next: Asked = Asked(), model: AppModel) {
        guard asked == nil else { return window.front() }
        asked = next
        window.show(model) { [weak self] in self?.asked = nil }
    }

    /// Starts a report about what's on screen now, its picture taken before the form covers it.
    func here(_ model: AppModel, picture: Task<Shot?, Never>? = nil) {
        guard asked == nil, !starting else { return window.front() }
        let gen = generation
        starting = true
        Task {
            let screen = await (picture ?? Task { await screenPicture() }).value
            if generation == gen {
                starting = false
                ask(Asked(screen: screen), model: model)
            }
        }
    }

    func close() { window.close() }

    /// Closes any open feedback window and drops captured screen images when a private vault locks.
    func onLock() {
        generation &+= 1
        starting = false
        window.close()
        asked = nil
        draftShots = []
    }

    /// Resets transient feedback state across account switch or sign-out.
    func reset() {
        generation &+= 1
        starting = false
        window.close()
        asked = nil
        draft = ""
        draftShots = []
        unread = 0
        of = nil
        lookedAt = .distantPast
    }

    #if os(macOS)
    /// Cmd+V in the form with a picture copied adds it. False when the paste is for something else.
    func pastePicture() -> Bool {
        guard let form = window.window, form.isKeyWindow, Self.copied != nil else { return false }
        pasted += 1
        return true
    }

    /// The picture on the clipboard, or in the file copied there.
    static var copied: Data? {
        let board = NSPasteboard.general
        if let file = (board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true, .urlReadingContentsConformToTypes: ["public.image"]]) as? [URL])?.first { return try? Data(contentsOf: file) }
        return board.data(forType: .png) ?? board.data(forType: .tiff)
    }
    #endif

    private func waiting(_ account: String) -> ReportsWaiting { ReportsWaiting(AppBuild.folder.appending(path: "reports/\(account)", directoryHint: .isDirectory)) }

    /// On coming to the app, and after each sync that worked: sends what waits, and looks for news every five minutes, or `now`.
    func look(_ model: AppModel, now: Bool = false) async {
        guard let account = model.account?.id else { return }
        if of != account {
            of = account
            lookedAt = .distantPast
            unread = 0
        }
        let api = model.api
        if !sending {
            sending = true
            let sent = await Reports.sendWaiting(waiting(account)) { try await api.sendReport($0) }
            sending = false
            if sent > 0 {
                model.say(sent == 1 ? "Your report was sent" : "Your \(sent) reports were sent")
                lookedAt = .distantPast
                changed += 1
            }
        }
        guard now || Date().timeIntervalSince(lookedAt) >= 300 else { return }
        lookedAt = Date()
        if let n = try? await api.reportsUnread(), of == account { unread = n }
    }

    /// True when it went, false when it's kept to send later. Throws when the server turned it down.
    func send(_ report: NewReport, model: AppModel) async throws -> Bool {
        let api = model.api
        let went = try await Reports.sendOrKeep(report, waiting(model.accountId)) { try await api.sendReport($0) }
        if went {
            changed += 1
            model.trackEvent("report_submitted", route: "/settings")
        }
        return went
    }

    func forget(account: String) { waiting(account).forget() }
}

// MARK: - A screenshot

/// A screenshot added to a report, not yet sent: shrunk, as it will go.
struct Shot: Identifiable, @unchecked Sendable {
    let id: String
    let jpeg: Data
    let image: CGImage

    var toSend: NewShot { NewShot(width: image.width, height: image.height, data: jpeg.base64EncodedString()) }

    /// Small enough for the server, still sharp enough to read.
    nonisolated static func of(_ picture: CGImage, id: String = UUID().uuidString) -> Shot? {
        var side = Double(Reports.shotSide)
        while side > 100 {
            let scale = min(1, side / Double(max(picture.width, picture.height)))
            let size = CGSize(width: max(1, (Double(picture.width) * scale).rounded()), height: max(1, (Double(picture.height) * scale).rounded()))
            // A JPEG has no see-through: white, not black.
            guard let small = drawn(size, { c in
                c.setFillColor(CGColor(gray: 1, alpha: 1))
                c.fill(CGRect(origin: .zero, size: size))
                c.interpolationQuality = .high
                c.draw(picture, in: CGRect(origin: .zero, size: size))
            }) else { return nil }
            for quality in [0.9, 0.75, 0.6] {
                if let jpeg = Attachments.jpeg(small, quality: quality), jpeg.count <= Reports.shotBytes { return Shot(id: id, jpeg: jpeg, image: small) }
            }
            side *= 0.75
        }
        return nil
    }

    nonisolated static func of(_ data: Data) -> Shot? { Attachments.shrink(data, pixels: Reports.shotSide).flatMap { of($0) } }

    nonisolated static func drawn(_ size: CGSize, _ draw: (CGContext) -> Void) -> CGImage? {
        guard let c = CGContext(
            data: nil, width: Int(size.width), height: Int(size.height), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        draw(c)
        return c.makeImage()
    }
}

// MARK: - The picture of the screen

#if os(macOS)
/// The app's window as it is, with what's open over it, and without the feedback button. The system asks nothing for a
/// picture of the app's own windows.
@MainActor
func screenPicture() async -> Shot? {
    guard let window = FeedbackButton.window else { return nil }
    let image: CGImage?
    do {
        let content = try await SCShareableContent.currentProcess
        guard let shared = content.windows.first(where: { $0.windowID == CGWindowID(window.windowNumber) }) else { throw CocoaError(.featureUnsupported) }
        let filter = SCContentFilter(desktopIndependentWindow: shared)
        let config = SCStreamConfiguration()
        config.width = Int(filter.contentRect.width * CGFloat(filter.pointPixelScale))
        config.height = Int(filter.contentRect.height * CGFloat(filter.pointPixelScale))
        config.ignoreShadowsSingleWindow = true
        config.showsCursor = false
        // Behind the window's round corners.
        config.backgroundColor = window.backgroundColor.cgColor
        image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    } catch {
        Trail.shared.note("error", "Screen picture: \(Trail.plainError(error))")
        // Drawn again instead, without videos and maps.
        guard let view = window.contentView, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: rep)
        image = rep.cgImage
    }
    guard let image else { return nil }
    return await Task.detached { Shot.of(image) }.value
}
#else
/// The app's windows as they are, sheets and menus included, without the feedback button.
@MainActor
func screenPicture() async -> Shot? {
    guard let scene = FeedbackButton.scene else { return nil }
    let bounds = scene.effectiveGeometry.coordinateSpace.bounds
    let format = UIGraphicsImageRendererFormat.preferred()
    format.opaque = true
    let image = UIGraphicsImageRenderer(bounds: bounds, format: format).image { _ in
        // The app's own, not the one iOS keeps for the keyboard, which draws black over everything.
        for window in scene.windows where window.windowLevel == .normal && !window.isHidden {
            window.drawHierarchy(in: window.frame, afterScreenUpdates: false)
        }
    }
    guard let cg = image.cgImage else { return nil }
    return await Task.detached { Shot.of(cg) }.value
}
#endif

// MARK: - The button

/// A small tab at the window's edge that starts a report about what's on screen, as the web's. It's a window of its own,
/// so it stays over open notes, sheets and photos, and drags along either edge, out of the way.
struct FeedbackHost: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window

    func body(content: Content) -> some View {
        let feedback = Feedback.shared
        let prefs = DisplayPrefs.shared
        content
            .background(FeedbackButton(model: model, shown: feedback.asked == nil && !prefs.feedbackOff, left: prefs.feedbackLeft, y: prefs.feedbackY, scheme: prefs.theme))
            .onChange(of: window.page, initial: true) { _, page in
                Trail.shared.note("page", plainPage(page))
                model.trackPage(page)
            }
            .onChange(of: window.openEntry) { _, id in if let id { Trail.shared.note("page", "Open entry \(Trail.short(id))") } }
            .onChange(of: window.panel?.id) { _, _ in if let p = window.panel { Trail.shared.note("page", "Entry’s \(String(describing: p).prefix { $0.isLetter }) panel") } }
            // Each sync that worked means there's a connection for what waits.
            .task(id: "\(model.accountId) \(model.sync?.lastSyncedAt?.timeIntervalSince1970 ?? 0)") { await feedback.look(model) }
            .alert("Notes closed by itself", isPresented: Binding(get: { feedback.crash != nil && feedback.asked == nil }, set: { _ in })) {
                Button("Not now", role: .cancel) { feedback.crash = nil }
                Button("Report it") {
                    let crash = feedback.crash
                    feedback.crash = nil
                    feedback.ask(.init(crash: crash), model: model)
                }
            } message: {
                Text("Something went wrong last time. Your notes are safe. A report of it helps get it fixed.")
            }
    }
}

private struct TabLook: View {
    let left: Bool
    var held = false

    var body: some View {
        let edge = UnevenRoundedRectangle(topLeadingRadius: left ? 0 : 12, bottomLeadingRadius: left ? 0 : 12, bottomTrailingRadius: left ? 12 : 0, topTrailingRadius: left ? 12 : 0)
        Image(systemName: "exclamationmark.bubble").font(.system(size: 14)).foregroundStyle(Theme.accent)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.raised, in: held ? AnyShape(Circle()) : AnyShape(edge))
            .overlay((held ? AnyShape(Circle()) : AnyShape(edge)).stroke(Theme.line, lineWidth: 1))
            .opacity(held ? 1 : 0.75)
            .ignoresSafeArea()
    }
}

private let tabLabel = "Report a problem or suggest something"

#if os(iOS)
final class TabWindow: UIWindow {}

struct FeedbackButton: UIViewRepresentable {
    let model: AppModel
    let shown: Bool
    let left: Bool
    let y: Double
    let scheme: String

    /// The scene the button last showed in: what a report is about.
    static weak var scene: UIWindowScene?

    func makeUIView(context: Context) -> Anchor { Anchor(model: model) }
    func updateUIView(_ view: Anchor, context: Context) {
        view.shown = shown
        view.place()
    }
    static func dismantleUIView(_ view: Anchor, coordinator: ()) {
        view.shown = false
        view.place()
    }

    /// Where the button is kept from: it follows the scene the app's window is in, turned or resized.
    final class Anchor: UIView {
        let model: AppModel
        var shown = false
        private var tab: TabWindow?
        private var look: UIHostingController<TabLook>?

        init(model: AppModel) {
            self.model = model
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }
        required init?(coder: NSCoder) { fatalError() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            place()
        }
        override func layoutSubviews() {
            super.layoutSubviews()
            place()
            // Turned around, the scene has its new shape only once the turn is done.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.place() }
        }

        func place() {
            guard shown, let scene = window?.windowScene else {
                tab?.isHidden = true
                tab = nil
                return
            }
            Self.remember(scene)
            if tab?.windowScene !== scene {
                let w = TabWindow(windowScene: scene)
                w.windowLevel = .alert + 1
                w.backgroundColor = .clear
                let press = Press(model: model)
                press.moved = { [weak self] at in self?.move(to: at) }
                press.left = { [weak self] at in self?.drop(at: at) }
                let look = UIHostingController(rootView: TabLook(left: true))
                look.view.backgroundColor = .clear
                look.view.isUserInteractionEnabled = false
                let root = UIViewController()
                root.view = press
                root.addChild(look)
                press.addSubview(look.view)
                look.didMove(toParent: root)
                w.rootViewController = root
                self.look = look
                tab = w
                w.isHidden = false
            }
            tab?.overrideUserInterfaceStyle = switch DisplayPrefs.shared.theme { case "light": .light; case "dark": .dark; default: .unspecified }
            settle(scene)
        }

        private static func remember(_ scene: UIWindowScene) { FeedbackButton.scene = scene }

        private func settle(_ scene: UIWindowScene) {
            let all = scene.effectiveGeometry.coordinateSpace.bounds.size
            let prefs = DisplayPrefs.shared
            var y = prefs.feedbackY
            // On its side, a phone's camera is in the middle of an edge.
            if all.width > all.height, (window?.safeAreaInsets.left ?? 0) > 20, y > 0.25, y < 0.8 { y = y < 0.5 ? 0.25 : 0.8 }
            size(CGRect(x: prefs.feedbackLeft ? 0 : all.width - 26, y: y * all.height - 24, width: 26, height: 48))
            look?.rootView = TabLook(left: prefs.feedbackLeft)
        }

        private func size(_ frame: CGRect) {
            tab?.frame = frame
            look?.view.frame = CGRect(origin: .zero, size: frame.size)
        }

        private func move(to at: CGPoint) {
            size(CGRect(x: at.x - 24, y: at.y - 24, width: 48, height: 48))
            look?.rootView = TabLook(left: true, held: true)
        }

        private func drop(at: CGPoint?) {
            guard let scene = window?.windowScene else { return }
            let all = scene.effectiveGeometry.coordinateSpace.bounds.size
            if let at { DisplayPrefs.shared.feedbackAt(left: at.x < all.width / 2, y: at.y / all.height) }
            settle(scene)
        }
    }

    final class Press: UIView {
        let model: AppModel
        var moved: (CGPoint) -> Void = { _ in }
        var left: (CGPoint?) -> Void = { _ in }
        private var from = CGPoint.zero
        private var dragged = false
        private var picture: Task<Shot?, Never>?

        init(model: AppModel) {
            self.model = model
            super.init(frame: .zero)
            isAccessibilityElement = true
            accessibilityTraits = .button
            accessibilityLabel = tabLabel
        }
        required init?(coder: NSCoder) { fatalError() }

        override func accessibilityActivate() -> Bool {
            Feedback.shared.here(model)
            return true
        }

        /// In the scene, as the window it's in moves with the finger.
        private func at(_ touches: Set<UITouch>) -> CGPoint? {
            guard let touch = touches.first, let window, let scene = window.windowScene else { return nil }
            return window.convert(touch.location(in: window), to: scene.effectiveGeometry.coordinateSpace)
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            guard let at = at(touches) else { return }
            from = at
            dragged = false
            // Now, as an open menu closes at a press outside it.
            picture = Task { await screenPicture() }
        }
        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
            guard let at = at(touches) else { return }
            if hypot(at.x - from.x, at.y - from.y) > 8 { dragged = true }
            if dragged { moved(at) }
        }
        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
            if dragged { left(at(touches)) } else { Feedback.shared.here(model, picture: picture) }
            picture = nil
        }
        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
            left(nil)
            picture = nil
        }
    }
}

/// The form in a window of its own, so it opens over a sheet or a photo as well as over a page.
@MainActor
final class FeedbackWindow: NSObject, UIAdaptivePresentationControllerDelegate {
    private var window: UIWindow?
    private weak var before: UIWindow?
    private var closed: () -> Void = {}

    func show(_ model: AppModel, closed: @escaping () -> Void) {
        guard let scene = FeedbackButton.scene ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return closed() }
        self.closed = closed
        before = scene.keyWindow
        let w = UIWindow(windowScene: scene)
        w.windowLevel = .alert + 2
        w.overrideUserInterfaceStyle = switch DisplayPrefs.shared.theme { case "light": .light; case "dark": .dark; default: .unspecified }
        w.rootViewController = UIViewController()
        w.makeKeyAndVisible()
        window = w
        let form = UIHostingController(rootView: FeedbackForm().environment(model).tint(Theme.accent))
        form.modalPresentationStyle = scene.traitCollection.horizontalSizeClass == .regular ? .formSheet : .pageSheet
        form.presentationController?.delegate = self
        w.rootViewController?.present(form, animated: true)
    }

    func front() {}
    func close() { window?.rootViewController?.dismiss(animated: true) { self.done() } }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { done() }

    private func done() {
        guard window != nil else { return }
        window?.isHidden = true
        window = nil
        before?.makeKey()
        closed()
    }
}
#else
struct FeedbackButton: NSViewRepresentable {
    let model: AppModel
    let shown: Bool
    let left: Bool
    let y: Double
    let scheme: String

    private static weak var last: NSWindow?
    /// The window in front of those with a button: what a report is about.
    static var window: NSWindow? { last }

    func makeNSView(context: Context) -> Anchor { Anchor(model: model) }
    func updateNSView(_ view: Anchor, context: Context) {
        view.shown = shown
        view.place()
    }
    static func dismantleNSView(_ view: Anchor, coordinator: ()) {
        view.shown = false
        view.place()
        view.stop()
    }

    /// Where the button is kept from: it follows the window it's in.
    final class Anchor: NSView {
        let model: AppModel
        var shown = false
        private var tab: NSPanel?
        private var look: NSHostingView<TabLook>?
        private var watching: [any NSObjectProtocol] = []
        private var keys: Any?

        init(model: AppModel) {
            self.model = model
            super.init(frame: .zero)
        }
        required init?(coder: NSCoder) { fatalError() }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            stop()
            guard let window else { return place() }
            FeedbackButton.last = window
            let center = NotificationCenter.default
            func on(_ name: Notification.Name, of object: NSWindow? = window, _ run: @escaping @MainActor () -> Void) {
                watching.append(center.addObserver(forName: name, object: object, queue: .main) { _ in MainActor.assumeIsolated { run() } })
            }
            on(NSWindow.didResizeNotification) { [weak self] in self?.settle() }
            on(NSWindow.didBecomeKeyNotification) { [weak self] in FeedbackButton.last = self?.window }
            // Over a sheet too, and one over that: once it's there or gone, the button goes on top again.
            for name in [NSWindow.willBeginSheetNotification, NSWindow.didEndSheetNotification] {
                on(name, of: nil) { [weak self] in DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self?.rise() } }
            }
            // `!` anywhere but in a text field, as the web's.
            keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self, let window = self.window, event.window === window, event.characters == "!", event.modifierFlags.isDisjoint(with: [.command, .control, .option]), !(window.firstResponder is NSText) else { return event }
                Feedback.shared.here(self.model)
                return nil
            }
            place()
        }

        func stop() {
            watching.forEach(NotificationCenter.default.removeObserver)
            watching = []
            if let keys { NSEvent.removeMonitor(keys) }
            keys = nil
            if let tab { tab.parent?.removeChildWindow(tab); tab.orderOut(nil) }
            tab = nil
        }

        func place() {
            guard shown, let window else {
                if let tab { tab.parent?.removeChildWindow(tab); tab.orderOut(nil) }
                tab = nil
                return
            }
            if tab == nil {
                let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
                p.isOpaque = false
                p.backgroundColor = .clear
                p.hasShadow = false
                p.hidesOnDeactivate = false
                p.becomesKeyOnlyIfNeeded = true
                p.animationBehavior = .none
                p.isReleasedWhenClosed = false
                // Left out of the pictures it takes.
                p.sharingType = .none
                let press = Press(model: model)
                press.moved = { [weak self] at in self?.move(to: at) }
                press.left = { [weak self] at in self?.drop(at: at) }
                let look = NSHostingView(rootView: TabLook(left: true))
                look.autoresizingMask = [.width, .height]
                press.addSubview(look)
                p.contentView = press
                self.look = look
                tab = p
                settle()
                p.put(over: window)
            }
            settle()
        }

        private func rise() {
            if let tab, let window { tab.put(over: window) }
        }

        private func settle() {
            guard let window else { return }
            let all = window.frame
            let prefs = DisplayPrefs.shared
            tab?.setFrame(NSRect(x: prefs.feedbackLeft ? all.minX : all.maxX - 26, y: all.maxY - prefs.feedbackY * all.height - 24, width: 26, height: 48), display: true)
            look?.rootView = TabLook(left: prefs.feedbackLeft)
        }

        private func move(to at: NSPoint) {
            tab?.setFrame(NSRect(x: at.x - 24, y: at.y - 24, width: 48, height: 48), display: true)
            look?.rootView = TabLook(left: true, held: true)
        }

        private func drop(at: NSPoint) {
            guard let all = window?.frame else { return }
            DisplayPrefs.shared.feedbackAt(left: at.x < all.midX, y: (all.maxY - at.y) / all.height)
            settle()
        }
    }

    final class Press: NSView {
        let model: AppModel
        /// Where the pointer is on the screen.
        var moved: (NSPoint) -> Void = { _ in }
        var left: (NSPoint) -> Void = { _ in }
        private var from = NSPoint.zero
        private var dragged = false

        init(model: AppModel) {
            self.model = model
            super.init(frame: .zero)
            toolTip = "Report a problem or suggest something (!)"
            setAccessibilityElement(true)
            setAccessibilityRole(.button)
            setAccessibilityLabel(tabLabel)
        }
        required init?(coder: NSCoder) { fatalError() }

        override func accessibilityPerformPress() -> Bool {
            Feedback.shared.here(model)
            return true
        }
        override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func mouseDown(with event: NSEvent) {
            from = NSEvent.mouseLocation
            dragged = false
        }
        override func mouseDragged(with event: NSEvent) {
            let at = NSEvent.mouseLocation
            if hypot(at.x - from.x, at.y - from.y) > 5 { dragged = true }
            if dragged { moved(at) }
        }
        override func mouseUp(with event: NSEvent) {
            if dragged { left(NSEvent.mouseLocation) } else { Feedback.shared.here(model) }
        }
    }
}

/// The form in a window of its own, over the app's, so it opens over a sheet as well as over a page.
@MainActor
final class FeedbackWindow: NSObject, NSWindowDelegate {
    private(set) var window: NSWindow?
    private var closed: () -> Void = {}
    private var sheets: (any NSObjectProtocol)?

    func show(_ model: AppModel, closed: @escaping () -> Void) {
        self.closed = closed
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 540, height: 620), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        w.title = "Send feedback"
        w.isReleasedWhenClosed = false
        w.delegate = self
        w.contentView = NSHostingView(rootView: FeedbackForm().environment(model).tint(Theme.accent))
        window = w
        if let parent = FeedbackButton.window {
            w.setFrameOrigin(NSPoint(x: parent.frame.midX - w.frame.width / 2, y: parent.frame.midY - w.frame.height / 2))
            w.put(over: parent)
            // A sheet that closes takes the windows over it along.
            sheets = NotificationCenter.default.addObserver(forName: NSWindow.didEndSheetNotification, object: parent, queue: .main) { [weak w, weak parent] _ in
                MainActor.assumeIsolated {
                    guard let w, let parent else { return }
                    w.put(over: parent)
                    w.makeKeyAndOrderFront(nil)
                }
            }
        }
        w.makeKeyAndOrderFront(nil)
    }

    func front() { window?.makeKeyAndOrderFront(nil) }
    func close() { window?.close() }

    func windowWillClose(_ notification: Notification) {
        guard let w = window else { return }
        if let sheets { NotificationCenter.default.removeObserver(sheets) }
        sheets = nil
        w.parent?.removeChildWindow(w)
        window = nil
        closed()
    }
}

private extension NSWindow {
    /// Keeps this window over another, and over a sheet open on it.
    func put(over window: NSWindow) {
        var top = window
        while let sheet = top.attachedSheet { top = sheet }
        guard parent !== top || !isVisible else { return }
        parent?.removeChildWindow(self)
        top.addChildWindow(self, ordered: .above)
    }
}
#endif

// MARK: - What goes with it

/// What a page is, never what's in it.
func plainPage(_ page: Page) -> String {
    let (name, filter): (String, StreamFilter?) = switch page {
    case .journal(let f): (page.isList ? "Spaces" : "Journal", f)
    case .trash(let f): ("Trash", f)
    case .history(let f): ("History", f)
    case .calendar(let f): ("Calendar", f)
    case .timeline(let f): ("Timeline", f)
    case .map(let f): ("Map", f)
    case .photos(let f): ("Photos", f)
    case .links(let f): ("Links", f)
    case .files(let f): ("Files", f)
    case .spaceSettings: ("Space settings", nil)
    case .tags: ("Tags", nil)
    case .reminders: ("Reminders", nil)
    case .vaults: ("Spaces and folders", nil)
    case .settings: ("Settings", nil)
    }
    let shows = filter.map(Trail.plainFilter) ?? ""
    return shows.isEmpty ? name : "\(name): \(shows)"
}

enum ThisDevice {
    /// The kind of device, as "iPhone18,1" or "Mac16,12".
    static let model: String = {
        #if targetEnvironment(simulator)
        return (ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? "") + " simulator"
        #else
        #if os(macOS)
        let name = "hw.model"
        #else
        let name = "hw.machine"
        #endif
        var size = 0
        sysctlbyname(name, nil, &size, nil, 0)
        var value = [UInt8](repeating: 0, count: size)
        sysctlbyname(name, &value, &size, nil, 0)
        return String(decoding: value.prefix { $0 != 0 }, as: UTF8.self)
        #endif
    }()

    @MainActor static var platform: String {
        #if os(macOS)
        "Mac app on \(model)"
        #else
        "\(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone") app on \(model)"
        #endif
    }
}

/// About the app, device, account and sync, as they are now; never what's in the notes.
@MainActor
func reportDetails(_ model: AppModel, crash: Crashes.Crash?) async -> ReportDetails {
    func rows(_ pairs: [String: Any?]) -> [String: JSONValue] {
        pairs.compactMapValues { value in
            switch value {
            case .none: nil
            case let b as Bool: .bool(b)
            case let i as Int: .int(Int64(i))
            case .some(let v): .string("\(v)")
            }
        }
    }
    let now = Date()
    let prefs = DisplayPrefs.shared
    let d = UserDefaults.standard
    let notifications = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .authorized
    #if os(macOS)
    let size = FeedbackButton.window?.frame.size ?? .zero
    let scale = FeedbackButton.window?.backingScaleFactor ?? 0
    let dark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    let font: String? = nil
    #else
    let size = FeedbackButton.scene?.effectiveGeometry.coordinateSpace.bounds.size ?? .zero
    let scale = FeedbackButton.scene?.screen.scale ?? 0
    let dark = FeedbackButton.scene?.traitCollection.userInterfaceStyle == .dark
    let font: String? = UIApplication.shared.preferredContentSizeCategory.rawValue
    #endif
    let free = (try? URL.homeDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage
    let activePage = model.activeWindow?.page ?? .journal(StreamFilter())
    let here = activePage.filter?.vaultId.flatMap { id in model.vaults.first { $0.id == id } }
    let space = here.map { v in
        [
            v.role.map { "\($0)" } ?? "owner", (v.members ?? 1) > 1 ? "shared" : "not shared", v.encryption != nil ? "encrypted" : "not encrypted",
            !v.isPrivate ? "no PIN" : model.lockedVaults.contains(v.id) ? "locked" : "unlocked",
        ].joined(separator: ", ")
    }
    var facts = [
        "App": rows(["version": AppBuild.version, "build": AppBuild.isDev ? "dev" : "release", "open for": "\(Int(now.timeIntervalSince(Feedback.shared.opened) / 60)) min"]),
        "Device": rows([
            "model": ThisDevice.model, "system": ProcessInfo.processInfo.operatingSystemVersionString, "window": "\(Int(size.width)) × \(Int(size.height))", "scale": "\(scale)", "font size": font,
            "dark": dark, "language": Locale.preferredLanguages.first, "time zone": TimeZone.current.identifier, "notifications": notifications, "free space": free.map { "\($0 / 1_000_000) MB" },
        ]),
        "Settings": rows([
            "theme": prefs.theme, "textSize": prefs.textSize, "weekStart": prefs.weekStart, "lockAfter": prefs.lockAfter, "addPlace": prefs.addPlace, "photoStacks": prefs.photoStacks, "photoSearch": prefs.photoSearch,
            "mapLook": prefs.mapLook.rawValue, "photoStyle": d.string(forKey: "photoStyle"), "linkStyle": d.string(forKey: "linkStyle"), "copyStyle": d.string(forKey: "copyStyle"), "pasteStyle": d.string(forKey: "pasteStyle"),
        ]),
        "Page": rows(["page": plainPage(activePage), "entry open": model.activeWindow?.openEntry != nil, "view only": model.viewOnly, "sidebar hidden": model.activeWindow?.sidebarHidden ?? prefs.sidebarHidden, "space": space]),
        "Account": rows([
            "spaces": model.vaults.count, "shared spaces": model.vaults.count { ($0.members ?? 1) > 1 }, "encrypted spaces": model.vaults.count { $0.encryption != nil }, "locked now": model.lockedVaults.count,
            "entries and tags": model.cards.count,
        ]),
        "Sync": rows([
            "state": model.sync.map { "\($0.state)" }, "last synced": model.sync?.lastSyncedAt.map { "\(Int(now.timeIntervalSince($0)))s before" } ?? "not since opening", "changes not sent": model.unsynced.count,
            "photos waiting": model.uploads.waiting, "photo problem": model.uploads.problem.map { "\($0)" },
        ]),
    ]
    guard let crash else { return ReportDetails(facts: facts, trail: Trail.shared.steps(at: now)) }
    facts["Crash"] = rows(["version": crash.version])
    let since = Int(now.timeIntervalSince(crash.at))
    let before = crash.trail.map { TrailStep(ago: $0.ago + since, kind: $0.kind, what: $0.what) }
    return ReportDetails(facts: facts, trail: before + [TrailStep(ago: since, kind: "error", what: "The app closed by itself: \(crash.error)")])
}

// MARK: - A crash

nonisolated(unsafe) private var crashFile: Int32 = -1
nonisolated(unsafe) private var crashFrames: UnsafeMutablePointer<UnsafeMutableRawPointer?>!

/// Writes down where the app was as it goes down, and gives it back at the next opening, to offer to report.
enum Crashes {
    struct Crash: Sendable {
        let at: Date
        let version: String
        let error: String
        let trail: [TrailStep]
    }

    nonisolated(unsafe) private(set) static var last: Crash?
    @MainActor private static var telemetryConsumed = false

    /// Returns the previous launch's crash once for automatic scrubbed crash reporting.
    @MainActor
    static func consumeForTelemetry() -> Crash? {
        guard !telemetryConsumed, let crash = last else { return nil }
        telemetryConsumed = true
        return crash
    }

    /// Called once, as the app starts.
    static func watch() {
        let file = AppBuild.folder.appending(path: "crash.txt")
        let steps = AppBuild.folder.appending(path: "trail.json")
        let at = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date()
        let said = (try? FileHandle(forReadingFrom: file).read(upToCount: 8000)).flatMap { String(decoding: $0, as: UTF8.self) } ?? ""
        let trail = Trail.shared.keep(in: steps, at: at)
        // The first line is the version that was running; anything after it was written going down.
        let lines = said.split(separator: "\n", maxSplits: 1)
        if lines.count == 2 { last = Crash(at: at, version: String(lines[0]), error: String(lines[1].prefix(6000)), trail: trail) }

        crashFile = open(file.path(percentEncoded: false), O_WRONLY | O_CREAT | O_TRUNC, 0o600)
        guard crashFile >= 0 else { return }
        crashFrames = .allocate(capacity: 40)
        // Asked once beforehand: the first time loads what it needs, which a crashing app can't.
        _ = backtrace(crashFrames, 40)
        Self.write("\(AppBuild.version)\n")
        NSSetUncaughtExceptionHandler { e in
            Crashes.write("\(e.name.rawValue): \(Trail.plainWords(e.reason ?? "").prefix(400))\n" + e.callStackSymbols.prefix(25).joined(separator: "\n") + "\n")
        }
        for signal in [SIGABRT, SIGILL, SIGSEGV, SIGBUS, SIGFPE, SIGTRAP] {
            Darwin.signal(signal) { number in
                // Once only, whatever happens here: the system's own way of going down follows. Only what's safe in a
                // signal handler: nothing here allocates.
                Darwin.signal(number, SIG_DFL)
                var words: (UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8) = (83, 105, 103, 110, 97, 108, 32, UInt8(48 + number / 10), UInt8(48 + number % 10), 10)
                _ = Darwin.write(crashFile, &words, 10)
                backtrace_symbols_fd(crashFrames, backtrace(crashFrames, 40), crashFile)
                raise(number)
            }
        }
    }

    private static func write(_ words: String) { words.withCString { _ = Darwin.write(crashFile, $0, strlen($0)) } }
}
