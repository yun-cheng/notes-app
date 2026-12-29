import NotesKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Something new about feedback.
struct NewDot: View {
    var body: some View { Circle().fill(Theme.accent).frame(width: 8, height: 8).accessibilityLabel("New") }
}

// MARK: - The form

struct FeedbackForm: View {
    @Environment(AppModel.self) private var model
    @State private var kind = Feedback.shared.asked?.kind ?? .bug
    @State private var words = Feedback.shared.draft
    @State private var shots: [Shot] = []
    @State private var include = true
    @State private var details: ReportDetails?
    @State private var busy = false
    @State private var problem: String?
    @State private var said: String?
    /// One report however often Send is pressed: the server keeps one of each.
    @State private var clientId = UUID().uuidString
    @State private var screen = Feedback.shared.asked?.screen
    @State private var crash = Feedback.shared.asked?.crash

    private var ready: Bool { !busy && details != nil && (crash != nil || !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }
    private var ask: String {
        if crash != nil { return "What were you doing? (optional)" }
        return kind == .bug ? "What went wrong, and what did you expect? What you did just before helps most." : "What would you like the app to do, and what would it help you with?"
    }

    var body: some View {
        Group {
            if let said {
                VStack(spacing: 12) {
                    Image(systemName: "checkmark.circle").font(.system(size: 44)).foregroundStyle(Theme.accent)
                    Text(said).font(.headline).multilineTextAlignment(.center)
                }
                .padding(30)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Theme.bg)
            } else {
                #if os(macOS)
                VStack(spacing: 0) {
                    fields
                    Divider()
                    HStack {
                        Spacer()
                        Button("Cancel") { Feedback.shared.close() }.keyboardShortcut(.cancelAction)
                        Button(busy ? "Sending…" : "Send", action: send).prominentOnAccent().keyboardShortcut(.return, modifiers: .command).disabled(!ready)
                    }
                    .padding(14)
                }
                .background(Theme.bg)
                .frame(minWidth: 440, minHeight: 420)
                #else
                NavigationStack {
                    fields
                        .background(Theme.bg)
                        .navigationTitle("Send feedback")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { Feedback.shared.close() } }
                            ToolbarItem(placement: .confirmationAction) { Button(busy ? "Sending…" : "Send", action: send).keyboardShortcut(.return, modifiers: .command).disabled(!ready) }
                        }
                }
                #endif
            }
        }
        .task {
            // As things were when the form was opened, not once it's written.
            details = await reportDetails(model, crash: crash)
        }
        .onAppear {
            shots = Feedback.shared.draftShots
            // With a private space open, what's on screen may be from it: the picture is offered, not added.
            if let screen, model.openVaults.isEmpty, shots.count < Reports.shots { shots.insert(screen, at: 0) }
        }
        .onChange(of: words) { _, now in
            if now.count > Reports.words { words = String(now.prefix(Reports.words)) }
            Feedback.shared.draft = words
        }
        // The page's own picture is of this time only: another report has its own.
        .onChange(of: shots.map(\.id)) { Feedback.shared.draftShots = shots.filter { $0.id != screen?.id } }
    }

    private var fields: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Picker("Kind", selection: $kind) { ForEach(ReportKind.allCases, id: \.self) { Text($0.label).tag($0) } }
                    .pickerStyle(.segmented).segmentedAccentTint().labelsHidden().fixedSize()
                WordsField(words: $words, prompt: ask, focus: true)
                ShotsField(shots: $shots, screen: screen)
                VStack(alignment: .leading, spacing: 8) {
                    Toggle("Include details about the app and this device", isOn: $include)
                    if include, let details {
                        DetailsView(details: details, title: "See what's included", note: "Your device and settings, the pages opened just before, and errors. Not what's in your notes.")
                    }
                }
                if let problem { Text(problem).foregroundStyle(Theme.alert) }
                Text("Goes to the person who runs this app, with your name and email, and may be read by their AI coding assistant.")
                    .font(.footnote).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            }
            .padding(18)
            .frame(maxWidth: 680, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func send() {
        guard ready else { return }
        busy = true
        problem = nil
        Task {
            let typed = words.trimmingCharacters(in: .whitespacesAndNewlines)
            let report = NewReport(
                client_id: clientId, kind: kind, body: typed.isEmpty ? "The app closed by itself." : typed, details: include ? details : nil, platform: ThisDevice.platform, version: AppBuild.version, shots: shots.map(\.toSend))
            do {
                let went = try await Feedback.shared.send(report, model: model)
                words = ""
                shots = []
                Feedback.shared.draft = ""
                Feedback.shared.draftShots = []
                let done = went ? "Sent. Thank you!" : "Saved on this device. It's sent once you're connected."
                if FeedbackForm.covered {
                    // Back on a sheet or a photo, the app's own message would be under it: said here first.
                    said = done
                    try? await Task.sleep(for: .seconds(1.4))
                } else {
                    model.toast = Toast(message: done, undo: false, action: went ? .init(name: "See it") { [model] in Feedback.shared.openPage = true; model.activeWindow?.page = .settings } : nil)
                }
                Feedback.shared.close()
            } catch {
                problem = (error as? ReportRefused)?.words ?? "That didn't go through. Try again."
                busy = false
            }
        }
    }

    /// Something is open over the app's page.
    private static var covered: Bool {
        #if os(macOS)
        FeedbackButton.window?.attachedSheet != nil
        #else
        FeedbackButton.scene?.windows.contains { !($0 is TabWindow) && $0.windowLevel == .normal && $0.rootViewController?.presentedViewController != nil } == true
        #endif
    }
}

private struct WordsField: View {
    @Binding var words: String
    let prompt: String
    var focus = false
    var lines = 5
    @FocusState private var focused: Bool

    var body: some View {
        TextEditor(text: $words)
            .font(.body)
            .scrollContentBackground(.hidden)
            .scrollIndicators(.never)
            .focused($focused)
            .frame(minHeight: CGFloat(lines) * 22 + 16)
            .fixedSize(horizontal: false, vertical: true)
            .overlay(alignment: .topLeading) {
                if words.isEmpty {
                    #if os(macOS)
                    Text(prompt).foregroundStyle(Theme.muted).padding(.leading, 5).allowsHitTesting(false).accessibilityHidden(true)
                    #else
                    Text(prompt).foregroundStyle(Theme.muted).padding(.leading, 5).padding(.top, 8).allowsHitTesting(false).accessibilityHidden(true)
                    #endif
                }
            }
            .accessibilityLabel(prompt)
            .padding(9)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
            .task {
                guard focus else { return }
                // The form's window takes the keyboard a moment after it's drawn.
                try? await Task.sleep(for: .milliseconds(150))
                focused = true
            }
    }
}

private struct DetailsView: View {
    let details: ReportDetails
    let title: String
    var note: String?
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { open.toggle() } label: {
                HStack(spacing: 5) {
                    Text(title)
                    Image(systemName: open ? "chevron.up" : "chevron.down").font(.caption)
                }
                .font(.subheadline).foregroundStyle(Theme.muted).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                if let note { Text(note).font(.footnote).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true) }
                ScrollView {
                    Text(details.text).font(.caption.monospaced()).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(12)
                }
                .frame(maxHeight: 280)
                .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }
}

// MARK: - Screenshots

/// Screenshots going with a report: each can be marked up (hide a part, point at one) or taken off. `screen` is the one
/// of the page, offered while it isn't among them.
private struct ShotsField: View {
    @Environment(AppModel.self) private var model
    @Binding var shots: [Shot]
    var screen: Shot?
    @State private var marking: Shot?
    @State private var problem: String?
    #if os(macOS)
    @State private var choosing = false
    #else
    @State private var picked: [PhotosPickerItem] = []
    #endif

    private var room: Int { Reports.shots - shots.count }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !shots.isEmpty {
                ScrollView(.horizontal) {
                    HStack(spacing: 12) {
                        ForEach(Array(shots.enumerated()), id: \.element.id) { i, s in
                            Button { marking = s } label: {
                                Image(decorative: s.image, scale: 1).resizable().scaledToFill()
                                    .frame(width: min(220, max(64, 150 * CGFloat(s.image.width) / CGFloat(s.image.height))), height: 150, alignment: .top)
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line))
                                    .overlay(alignment: .bottomLeading) {
                                        Image(systemName: "pencil").font(.caption).foregroundStyle(.white).frame(width: 24, height: 24).background(.black.opacity(0.6), in: Circle()).padding(5)
                                    }
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Mark up screenshot \(i + 1)")
                            .overlay(alignment: .topTrailing) {
                                Button { shots.removeAll { $0.id == s.id } } label: {
                                    Image(systemName: "xmark").font(.caption.weight(.semibold)).foregroundStyle(Theme.text).frame(width: 28, height: 28).background(Theme.raised, in: Circle()).overlay(Circle().stroke(Theme.line)).contentShape(Circle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove screenshot \(i + 1)")
                                .offset(x: 8, y: -8)
                            }
                        }
                    }
                    .padding(.top, 9).padding(.trailing, 10)
                }
                .scrollIndicators(.hidden)
            }
            HStack(spacing: 8) {
                if let screen, !shots.contains(where: { $0.id == screen.id }) {
                    Button { shots.insert(screen, at: 0) } label: { Label("Add this screen", systemImage: "rectangle.dashed") }.disabled(room < 1)
                }
                #if os(macOS)
                Button { choosing = true } label: { Label("Add screenshot", systemImage: "photo.badge.plus") }.disabled(room < 1)
                #else
                PhotosPicker(selection: $picked, maxSelectionCount: max(1, room), matching: .images) { Label("Add screenshot", systemImage: "photo.badge.plus") }.disabled(room < 1)
                #endif
            }
            .buttonStyle(.bordered)
            if let problem { Text(problem).font(.footnote).foregroundStyle(Theme.alert) }
            if !shots.isEmpty { Text("\(hint) a screenshot to hide anything private in it, or to point something out.").font(.footnote).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onDrop(of: [.image], isTargeted: nil) { items in
            for item in items { _ = item.loadDataRepresentation(for: .image) { data, _ in if let data { Task { @MainActor in await add([data]) } } } }
            return true
        }
        #if os(macOS)
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
            let files = (try? result.get()) ?? []
            Task {
                await add(files.compactMap { url in
                    let opened = url.startAccessingSecurityScopedResource()
                    defer { if opened { url.stopAccessingSecurityScopedResource() } }
                    return try? Data(contentsOf: url)
                })
            }
        }
        .onChange(of: Feedback.shared.pasted) { if let data = Feedback.copied { Task { await add([data]) } } }
        .sheet(item: $marking) { marker($0) }
        #else
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            Task {
                var all: [Data] = []
                for item in items { if let data = try? await item.loadTransferable(type: Data.self) { all.append(data) } }
                await add(all)
            }
        }
        .fullScreenCover(item: $marking) { marker($0) }
        #endif
    }

    #if os(macOS)
    private var hint: String { "Click" }
    #else
    private var hint: String { "Tap" }
    #endif

    private func marker(_ shot: Shot) -> some View {
        ShotMarker(shot: shot) { marked in
            if let marked, let i = shots.firstIndex(where: { $0.id == shot.id }) { shots[i] = marked }
            marking = nil
        }
    }

    private func add(_ pictures: [Data]) async {
        problem = nil
        for data in pictures {
            guard room > 0 else { problem = "Up to \(Reports.shots) screenshots"; return }
            if let shot = await Task.detached(operation: { Shot.of(data) }).value { if room > 0 { shots.append(shot) } } else { problem = "That picture couldn't be read." }
        }
    }
}

/// Boxes drawn over a screenshot: black ones that hide what's under them for good, or red outlines that point at it.
private struct ShotMarker: View {
    let shot: Shot
    /// The marked one, or nil when nothing changed.
    let done: (Shot?) -> Void
    @State private var hide = true
    @State private var marks: [Mark] = []
    @State private var drawing: Mark?

    /// In the picture's own pixels, from its top left.
    struct Mark {
        let hide: Bool
        let box: CGRect
    }

    private static let red = CGColor(srgbRed: 0xE5 / 255, green: 0x35 / 255, blue: 0x2B / 255, alpha: 1)
    private var size: CGSize { CGSize(width: shot.image.width, height: shot.image.height) }
    private var line: CGFloat { max(3, max(size.width, size.height) / 300) }

    var body: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                Button("Cancel") { done(nil) }.keyboardShortcut(.cancelAction).fixedSize()
                Spacer(minLength: 0)
                Picker("Mark", selection: $hide) {
                    Text("Hide").tag(true)
                    Text("Highlight").tag(false)
                }
                .pickerStyle(.segmented).segmentedAccentTint().labelsHidden().fixedSize()
                Spacer(minLength: 0)
                Button { marks.removeLast() } label: { Image(systemName: "arrow.uturn.backward") }.disabled(marks.isEmpty).accessibilityLabel("Undo the last box")
                Button(action: finish) { Text("Done") }.prominentOnAccent().keyboardShortcut(.defaultAction).fixedSize()
            }
            .tint(Theme.accent)
            Text(hide ? "Drag over anything private to black it out." : "Drag a box around what you mean.").font(.subheadline).foregroundStyle(.white.opacity(0.75))
            GeometryReader { g in
                let k = min(g.size.width / size.width, g.size.height / size.height)
                Image(decorative: shot.image, scale: 1).resizable()
                    .overlay {
                        Canvas { c, _ in
                            for m in marks + [drawing].compactMap(\.self) {
                                let box = m.box.applying(CGAffineTransform(scaleX: k, y: k))
                                if m.hide { c.fill(Path(box), with: .color(.black)) } else { c.stroke(Path(box), with: .color(Color(cgColor: Self.red)), lineWidth: max(2, line * k)) }
                            }
                        }
                    }
                    .frame(width: size.width * k, height: size.height * k)
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 2)
                            .onChanged { d in drawing = Mark(hide: hide, box: box(d.startLocation, d.location, k)) }
                            .onEnded { d in
                                let box = box(d.startLocation, d.location, k)
                                // A press without a drag draws nothing.
                                if box.width > line * 2, box.height > line * 2 { marks.append(Mark(hide: hide, box: box)) }
                                drawing = nil
                            }
                    )
                    .accessibilityLabel("Screenshot")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .padding(16)
        .background(Color(red: 0x11 / 255, green: 0x13 / 255, blue: 0x12 / 255))
        .environment(\.colorScheme, .dark)
        .interactiveDismissDisabled(!marks.isEmpty)
        #if os(macOS)
        .frame(minWidth: 760, idealWidth: 960, minHeight: 560, idealHeight: 700)
        #endif
    }

    private func box(_ a: CGPoint, _ b: CGPoint, _ k: CGFloat) -> CGRect {
        func at(_ p: CGPoint) -> CGPoint { CGPoint(x: min(size.width, max(0, p.x / k)), y: min(size.height, max(0, p.y / k))) }
        let (p, q) = (at(a), at(b))
        return CGRect(x: min(p.x, q.x), y: min(p.y, q.y), width: abs(p.x - q.x), height: abs(p.y - q.y))
    }

    private func finish() {
        guard !marks.isEmpty else { return done(nil) }
        let (image, marks, size, line, id) = (shot.image, marks, size, line, shot.id)
        let marked = Shot.drawn(size) { c in
            c.draw(image, in: CGRect(origin: .zero, size: size))
            // The marks are from the top left, the picture from the bottom left.
            c.translateBy(x: 0, y: size.height)
            c.scaleBy(x: 1, y: -1)
            c.setFillColor(CGColor(gray: 0, alpha: 1))
            c.setStrokeColor(Self.red)
            c.setLineWidth(line)
            for m in marks { if m.hide { c.fill(m.box) } else { c.stroke(m.box) } }
        }
        // Still the same one, marked: its ID says which is the page's.
        done(marked.flatMap { Shot.of($0, id: id) })
    }
}

/// Screenshots a report came with, each opening large.
private struct SentShots: View {
    @Environment(AppModel.self) private var model
    let shots: [ReportShot]
    @State private var images: [String: Shot] = [:]
    @State private var open: Shot?

    var body: some View {
        if !shots.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 10) {
                    ForEach(Array(shots.enumerated()), id: \.element.id) { i, s in
                        Button { open = images[s.id] } label: {
                            ZStack {
                                Theme.sunken
                                if let image = images[s.id] { Image(decorative: image.image, scale: 1).resizable().scaledToFill() }
                            }
                            .frame(width: 160 * min(1.8, max(0.4, CGFloat(s.width) / CGFloat(max(1, s.height)))), height: 160, alignment: .top)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Open screenshot \(i + 1)")
                    }
                }
                .padding(1)
            }
            .scrollIndicators(.hidden)
            .task(id: shots) {
                for s in shots where images[s.id] == nil {
                    guard let data = try? await model.api.reportShot(s.id) else { continue }
                    images[s.id] = await Task.detached { Attachments.shrink(data, pixels: Reports.shotSide).map { Shot(id: s.id, jpeg: data, image: $0) } }.value
                }
            }
            #if os(macOS)
            .sheet(item: $open) { large($0).frame(minWidth: 760, idealWidth: 1000, minHeight: 560, idealHeight: 720) }
            #else
            .fullScreenCover(item: $open) { large($0) }
            #endif
        }
    }

    private func large(_ shot: Shot) -> some View {
        Image(decorative: shot.image, scale: 1).resizable().scaledToFit()
            .accessibilityLabel("Screenshot")
            .padding(.top, 44).padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.black)
            .contentShape(Rectangle())
            .onTapGesture { open = nil }
            .overlay(alignment: .topLeading) {
                Button { open = nil } label: { Image(systemName: "xmark").font(.headline).foregroundStyle(.white).frame(width: 44, height: 44).contentShape(Rectangle()) }
                    .buttonStyle(.plain).keyboardShortcut(.cancelAction).accessibilityLabel("Close").padding(4)
            }
    }
}

// MARK: - The page

/// Sending a problem or suggestion, and the ones this account sent, with the answers.
struct FeedbackPage: View {
    @Environment(AppModel.self) private var model
    @State private var reports: [Report]?
    /// Why what was sent isn't listed.
    @State private var problem: String?
    @State private var open: Int?

    private var how: String {
        #if os(macOS)
        "To report something you see, click the button at the edge of the window, or press !. It adds a picture of it for you. Drag the button if it's in the way."
        #else
        "To report something you see, tap the button at the edge of that screen. It adds a picture of it for you. Drag the button if it's in the way."
        #endif
    }

    var body: some View {
        Form {
            Section {
                Toggle("Show the feedback button on every screen", isOn: Binding(get: { !DisplayPrefs.shared.feedbackOff }, set: { DisplayPrefs.shared.feedbackOff = !$0 }))
                Button("Report without a picture") { Feedback.shared.ask(model: model) }
                Button("Suggest something") { Feedback.shared.ask(.init(kind: .idea), model: model) }
            } header: {
                Text("Send feedback")
            } footer: {
                Text(how).foregroundStyle(Theme.muted)
            }
            Section("What you sent") {
                if let reports {
                    if reports.isEmpty { Text("Nothing sent yet.").foregroundStyle(Theme.muted) }
                    ForEach(reports) { r in
                        Button { open = r.id } label: {
                            HStack(spacing: 12) {
                                Image(systemName: r.kind == .bug ? "exclamationmark.circle" : "star").foregroundStyle(Theme.muted).accessibilityLabel(r.kind.label)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(r.body).foregroundStyle(Theme.text).lineLimit(2).multilineTextAlignment(.leading)
                                    Text("\(r.statusLabel) · \(Date(ms: r.created_at).formatted(date: .abbreviated, time: .shortened))").font(.caption).foregroundStyle(Theme.muted)
                                }
                                Spacer()
                                if r.unread == true { NewDot() }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    Text(problem ?? "Loading…").foregroundStyle(Theme.muted)
                }
            }
        }
        .themedForm()
        .macSerifTitle("Help and feedback", showSettingsBack: true)
        .navigationDestination(item: $open) { ReportPage(id: $0) }
        // Again as one is sent, or closed after reading it.
        .task(id: "\(Feedback.shared.changed) \(open ?? 0)") {
            guard open == nil else { return }
            do {
                reports = try await model.api.reports()
                problem = nil
            } catch { problem = error as? APIError == .offline ? "Connect to the internet to see them." : "They couldn't be loaded. Try again in a moment." }
            await Feedback.shared.look(model, now: true)
        }
    }
}

/// One report: what was sent and said since, with where it stands.
private struct ReportPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let id: Int
    @State private var report: Report?
    @State private var problem: String?
    @State private var deleting = false

    var body: some View {
        ScrollView {
            if let r = report {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 10) {
                        Text(r.statusLabel).font(.footnote.weight(.medium)).padding(.horizontal, 10).padding(.vertical, 3).background(Theme.accentSoft, in: Capsule())
                        Text("\(Date(ms: r.created_at).formatted(date: .abbreviated, time: .shortened)) · \(r.platform ?? "")").font(.footnote).foregroundStyle(Theme.muted)
                    }
                    Text(r.body).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    SentShots(shots: r.shots ?? [])
                    if let d = r.details { DetailsView(details: d, title: "About the app and device") }
                    ForEach(r.messages ?? []) { m in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 8) {
                                Text(m.author == "reporter" ? "You" : "Answer").font(.subheadline.weight(.semibold))
                                Text(Date(ms: m.created_at).formatted(date: .abbreviated, time: .shortened)).font(.footnote).foregroundStyle(Theme.muted)
                            }
                            Text(m.body).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                            SentShots(shots: m.shots ?? [])
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
                    }
                    AnswerBox(report: r) { report = $0 }
                    Button("Delete report", role: .destructive) { deleting = true }.buttonStyle(.plain).foregroundStyle(Theme.alert)
                        .confirmationDialog("Delete this report?", isPresented: $deleting, titleVisibility: .visible) {
                            Button("Delete", role: .destructive) {
                                Task {
                                    do {
                                        try await model.api.deleteReport(id)
                                        model.say("Deleted")
                                        dismiss()
                                    } catch { model.say("That couldn't be deleted. Try again.") }
                                }
                            }
                            Button("Keep", role: .cancel) {}
                        } message: {
                            Text("It's deleted for good, with its screenshots.")
                        }
                }
                .padding(18)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity)
            } else {
                Text(problem ?? "Loading…").foregroundStyle(Theme.muted).padding(20).frame(maxWidth: .infinity)
            }
        }
        .background(Theme.bg)
        .navigationTitle(report.map { "\($0.kind.label) #\($0.id)" } ?? "Feedback")
        .task {
            do { report = try await model.api.report(id) } catch {
                problem = (error as? ReportRefused)?.status == 404 ? "This report isn't here. It may have been deleted, or sent from another account."
                    : error as? APIError == .offline ? "Connect to the internet to see this." : "This couldn't be loaded. Try again in a moment."
            }
        }
    }
}

/// More about it, with screenshots.
private struct AnswerBox: View {
    @Environment(AppModel.self) private var model
    let report: Report
    let sent: (Report) -> Void
    @State private var words = ""
    @State private var shots: [Shot] = []
    @State private var busy = false

    var body: some View {
        let typed = words.trimmingCharacters(in: .whitespacesAndNewlines)
        WordsField(words: $words, prompt: report.resolved ? "Still not right? Say more to open it again" : "Add something", lines: 3)
            .onChange(of: words) { _, now in if now.count > Reports.words { words = String(now.prefix(Reports.words)) } }
        ShotsField(shots: $shots)
        HStack {
            Spacer()
            Button(busy ? "Sending…" : "Send") {
                busy = true
                Task {
                    do {
                        let now = try await model.api.answerReport(report.id, body: typed, shots: shots.map(\.toSend))
                        words = ""
                        shots = []
                        sent(now)
                    } catch { model.say(error as? APIError == .offline ? "Connect to the internet to send this." : (error as? ReportRefused)?.words ?? "That didn't go through. Try again.") }
                    busy = false
                }
            }
            .prominentOnAccent()
            .disabled(typed.isEmpty || busy)
        }
    }
}
