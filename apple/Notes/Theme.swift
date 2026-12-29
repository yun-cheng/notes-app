import NotesKit
import SwiftUI

#if os(macOS)
import AppKit
typealias PlatformColor = NSColor
#else
import UIKit
typealias PlatformColor = UIColor
#endif

/// The web app's colors (`styles.css` `:root`), in light and dark.
enum Theme {
    static func color(_ light: UInt32, _ dark: UInt32) -> Color {
        func make(_ hex: UInt32) -> PlatformColor {
            PlatformColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        }
        #if os(macOS)
        return Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? make(dark) : make(light)
        })
        #else
        return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? make(dark) : make(light) })
        #endif
    }

    static let bg = color(0xF5F2EA, 0x111312)
    static let surface = color(0xFFFEFB, 0x1A1E1D)
    static let sunken = color(0xE8E3D8, 0x242A28)
    static let raised = color(0xFFFFFF, 0x333B38)
    static let line = color(0xD6CFC1, 0x2D3431)
    static let text = color(0x22262A, 0xF0EEE9)
    static let muted = color(0x5F6563, 0xA1ABA7)
    static let accent = color(0x1F5C57, 0x5DB5A6)
    static let accentSoft = color(0xC6E1D7, 0x1C3833)
    static let onAccent = color(0xFBFAF6, 0x0A1715)
    static let alert = color(0xB23A2E, 0xEF8B7A)
    static let added = color(0xD6ECD2, 0x1D3A24)
    static let removed = color(0xF5D9D3, 0x42221E)
    static let codeKeyword = color(0x8A3F9E, 0xD19AE0)
    static let codeString = color(0x3D7A35, 0xA6D189)
    static let codeNumber = color(0xA35A12, 0xEFB37A)
    static let codeComment = color(0x7D837F, 0x8B938F)
    static let codeTitle = color(0x2160A8, 0x8CB8F0)
    static let codeType = color(0x1F6F74, 0x7FD0C8)
    static let codeMeta = color(0xA3434F, 0xF19AA5)

    /// An entry's tint (`.tint--red` and the rest).
    static func tint(_ color: CardColor) -> Color {
        switch color {
        case .red: Color(red: 0xD4 / 255, green: 0x57 / 255, blue: 0x4A / 255)
        case .orange: Color(red: 0xDE / 255, green: 0x8A / 255, blue: 0x3A / 255)
        case .yellow: Color(red: 0xD6 / 255, green: 0xB2 / 255, blue: 0x36 / 255)
        case .green: Color(red: 0x5A / 255, green: 0x9E / 255, blue: 0x5F / 255)
        case .blue: Color(red: 0x4F / 255, green: 0x86 / 255, blue: 0xC6 / 255)
        case .purple: Color(red: 0x8A / 255, green: 0x6C / 255, blue: 0xC2 / 255)
        case .pink: Color(red: 0xCF / 255, green: 0x6A / 255, blue: 0x9B / 255)
        case .gray: Color(red: 0x8A / 255, green: 0x8F / 255, blue: 0x8C / 255)
        }
    }

    static func colorName(_ color: CardColor) -> String { color.rawValue.capitalized }

    /// Seven deterministic sender colors matching the web's `--sender-0` .. `--sender-6` in light and dark.
    static let senderPalette: [Color] = [
        color(0xC03D33, 0xFF8A80), // red
        color(0xB45A0C, 0xFFB36B), // orange
        color(0x7C4DBD, 0xC4A1FF), // violet
        color(0x3A8A2E, 0x8FD17F), // green
        color(0x1A7F8E, 0x74D0DE), // cyan
        color(0x2F6FC0, 0x8AB8FF), // blue
        color(0xB8407C, 0xFF97C6), // pink
    ]

    static func senderColor(for authorId: String) -> Color {
        senderPalette[SenderColors.index(for: authorId)]
    }

    /// The page titles' serif.
    static let mono = Font.system(.body, design: .monospaced)
    /// An entry's text, scaled by Settings → Appearance → Text size.
    @MainActor
    static var bodyFont: Font {
        #if os(macOS)
        Font.system(size: (14 * DisplayPrefs.shared.entryScale).rounded())
        #else
        Font.system(size: (16 * DisplayPrefs.shared.entryScale).rounded())
        #endif
    }
}

/// Applies the entry body font while scaling with iOS Dynamic Type (`AX1–AX5`) and Settings → Appearance → Text size.
struct EntryBodyFontModifier: ViewModifier {
    #if !os(macOS)
    @ScaledMetric(relativeTo: .body) private var baseSize: CGFloat = 16
    #endif

    func body(content: Content) -> some View {
        #if os(macOS)
        content.font(Theme.bodyFont)
        #else
        content.font(.system(size: (baseSize * DisplayPrefs.shared.entryScale).rounded()))
        #endif
    }
}

/// The system font at `size`, which on an iPhone or iPad grows and shrinks with the text size set there. A fixed
/// `.system(size:)` stays small for someone who needs large text, so it's only for what has no room to grow.
private struct ScaledFontModifier: ViewModifier {
    #if os(iOS)
    @ScaledMetric private var size: CGFloat
    #else
    private let size: CGFloat
    #endif
    private let weight: Font.Weight
    private let design: Font.Design

    init(size: CGFloat, weight: Font.Weight, design: Font.Design) {
        #if os(iOS)
        _size = ScaledMetric(wrappedValue: size, relativeTo: .body)
        #else
        self.size = size
        #endif
        self.weight = weight
        self.design = design
    }

    func body(content: Content) -> some View { content.font(.system(size: size, weight: weight, design: design)) }
}

extension View {
    func scaledFont(_ size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default) -> some View {
        modifier(ScaledFontModifier(size: size, weight: weight, design: design))
    }

    /// For an icon in a circle or a box of a set size, which a larger one would spill out of.
    func iconInFixedFrame() -> some View { dynamicTypeSize(...DynamicTypeSize.xLarge) }

    func entryBodyFont() -> some View { modifier(EntryBodyFontModifier()) }
}

/// Device-local display and lock preferences, matching the web app's `displayPrefs.ts`.
@MainActor
@Observable
final class DisplayPrefs {
    static let shared = DisplayPrefs()

    var theme: String {
        didSet {
            UserDefaults.standard.set(theme, forKey: "appTheme")
            applyMacAppearance()
        }
    }
    var textSize: String {
        didSet { UserDefaults.standard.set(textSize, forKey: "textSize") }
    }
    var weekStart: String {
        didSet { UserDefaults.standard.set(weekStart, forKey: "weekStart") }
    }
    var lockAfter: String {
        didSet { UserDefaults.standard.set(lockAfter, forKey: "lockAfter") }
    }
    var sidebarHidden: Bool {
        didSet { UserDefaults.standard.set(sidebarHidden, forKey: "sidebarHidden") }
    }
    /// Default for automatically attaching location to new entries on this device (`"off"` or `"on"`).
    var addPlace: String {
        didSet { UserDefaults.standard.set(addPlace, forKey: "addPlace") }
    }
    /// Per-space overrides for auto-location (`vaultId -> "on" | "off"`).
    var placeChoices: [String: String] {
        didSet {
            if let data = try? JSONEncoder().encode(placeChoices) {
                UserDefaults.standard.set(data, forKey: "placeChoices")
            }
        }
    }
    /// Whether Photos collapses rapid visually similar bursts into Photo Stacks (default true).
    var photoStacks: Bool {
        didSet { UserDefaults.standard.set(photoStacks, forKey: "photoStacks") }
    }
    /// Whether non-encrypted photos are automatically scanned for search (summary, labels, OCR, embeddings; default true).
    var photoSearch: Bool {
        didSet { UserDefaults.standard.set(photoSearch, forKey: "photoScan") }
    }
    /// How maps look.
    var mapLook: MapLook {
        didSet { UserDefaults.standard.set(mapLook.rawValue, forKey: "mapLook") }
    }
    /// Where the feedback button sits: at which edge, how far down (0 to 1), or not at all.
    private(set) var feedbackLeft: Bool
    private(set) var feedbackY: Double
    var feedbackOff: Bool {
        didSet { UserDefaults.standard.set(feedbackOff, forKey: "feedbackOff") }
    }
    func feedbackAt(left: Bool, y: Double) {
        feedbackLeft = left
        feedbackY = min(0.94, max(0.08, y))
        UserDefaults.standard.set(left, forKey: "feedbackLeft")
        UserDefaults.standard.set(feedbackY, forKey: "feedbackY")
    }
    /// Stack keys the user explicitly unstacked.
    var unstackedPhotoStacks: Set<String> {
        didSet { UserDefaults.standard.set(Array(unstackedPhotoStacks), forKey: "unstackedPhotoStacks") }
    }
    /// User-chosen Top pick photo ID keyed by stackKey.
    var photoStackTopPicks: [String: String] {
        didSet { UserDefaults.standard.set(photoStackTopPicks, forKey: "photoStackTopPicks") }
    }
    /// Whether anonymous product analytics and scrubbed crash reports are enabled (default true).
    var telemetryEnabled: Bool {
        didSet { UserDefaults.standard.set(telemetryEnabled, forKey: Self.telemetryEnabledKey) }
    }

    nonisolated static let telemetryEnabledKey = "telemetryEnabled"
    nonisolated static var isTelemetryEnabled: Bool {
        UserDefaults.standard.object(forKey: telemetryEnabledKey) as? Bool ?? true
    }

    private init() {
        let d = UserDefaults.standard
        theme = d.string(forKey: "appTheme") ?? "system"
        textSize = d.string(forKey: "textSize") ?? "default"
        weekStart = d.string(forKey: "weekStart") ?? "auto"
        lockAfter = d.string(forKey: "lockAfter") ?? "5"
        sidebarHidden = d.bool(forKey: "sidebarHidden")
        addPlace = d.string(forKey: "addPlace") ?? "off"
        if let data = d.data(forKey: "placeChoices"), let map = try? JSONDecoder().decode([String: String].self, from: data) {
            placeChoices = map
        } else {
            placeChoices = [:]
        }
        photoStacks = d.object(forKey: "photoStacks") == nil ? true : d.bool(forKey: "photoStacks")
        // Off until turned on, under a key of its own: before 2026-12-08 it was on without saying what it sent.
        photoSearch = d.bool(forKey: "photoScan")
        mapLook = d.string(forKey: "mapLook").flatMap(MapLook.init) ?? .auto
        // Clear of the date rail: below it on a wide screen, at the other edge on a phone, as the web's.
        #if os(macOS)
        let wide = true
        #else
        let wide = UIDevice.current.userInterfaceIdiom == .pad
        #endif
        feedbackLeft = d.object(forKey: "feedbackLeft") as? Bool ?? !wide
        feedbackY = d.object(forKey: "feedbackY") as? Double ?? (wide ? 0.94 : 0.62)
        // Hidden until turned on in Settings, as on every platform; a choice made before keeps.
        feedbackOff = d.object(forKey: "feedbackOff") as? Bool ?? true
        unstackedPhotoStacks = Set(d.stringArray(forKey: "unstackedPhotoStacks") ?? [])
        photoStackTopPicks = (d.dictionary(forKey: "photoStackTopPicks") as? [String: String]) ?? [:]
        telemetryEnabled = d.object(forKey: Self.telemetryEnabledKey) as? Bool ?? true
    }

    func setPlaceChoice(_ vaultId: String, _ choice: String?) {
        var next = placeChoices
        if choice == "on" || choice == "off" { next[vaultId] = choice } else { next.removeValue(forKey: vaultId) }
        placeChoices = next
    }

    func shouldAddPlace(forVault vaultId: String?) -> Bool {
        if let vaultId, let own = placeChoices[vaultId] { return own == "on" }
        return addPlace == "on"
    }

    var colorScheme: ColorScheme? {
        switch theme {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }

    var entryScale: CGFloat {
        switch textSize {
        case "small": 0.9
        case "large": 1.15
        default: 1.0
        }
    }

    /// Shifts the user's system Dynamic Type size by -1 / 0 / +1 step for Settings → Appearance → Text size,
    /// preserving Accessibility Larger Text (`AX1–AX5`) instead of clamping back to `.large`.
    func adjustedDynamicTypeSize(from system: DynamicTypeSize) -> DynamicTypeSize {
        let all = DynamicTypeSize.allCases
        guard let idx = all.firstIndex(of: system) else { return system }
        let delta: Int = switch textSize {
        case "small": -1
        case "large": 1
        default: 0
        }
        return all[min(all.count - 1, max(0, idx + delta))]
    }

    var entryDynamicTypeSize: DynamicTypeSize {
        adjustedDynamicTypeSize(from: .large)
    }

    /// 1 = Sunday, 2 = Monday, or the device calendar's default.
    var firstWeekday: Int {
        switch weekStart {
        case "sunday": 1
        case "monday": 2
        default: Calendar.current.firstWeekday
        }
    }

    /// Seconds before open private vaults auto-lock while idle, or nil for "Leaving the space" / "Leaving the app".
    var lockIdleSeconds: Double? {
        switch lockAfter {
        case "1": 60
        case "5": 5 * 60
        case "15": 15 * 60
        case "space", "leave": nil
        default: 5 * 60
        }
    }

    /// Whether private spaces lock immediately when leaving the space or unfocusing the app window.
    var lockOnSpaceLeave: Bool { lockAfter == "space" }

    func applyMacAppearance() {
        #if os(macOS)
        guard let app = NSApp else { return }
        switch theme {
        case "light": app.appearance = NSAppearance(named: .aqua)
        case "dark": app.appearance = NSAppearance(named: .darkAqua)
        default: app.appearance = nil
        }
        #endif
    }

    static let themes: [(String, String)] = [("system", "As the device"), ("light", "Light"), ("dark", "Dark")]
    static let textSizes: [(String, String)] = [("small", "Smaller"), ("default", "Default"), ("large", "Larger")]
    static let weekStarts: [(String, String)] = [("auto", "As the language"), ("sunday", "Sunday"), ("monday", "Monday")]
    static let lockAfters: [(String, String)] = [("space", "Leaving the space"), ("1", "1 minute"), ("5", "5 minutes"), ("15", "15 minutes"), ("leave", "Leaving the app")]
}

extension View {
    /// The web's page background behind a scrolling page, and on iOS the navigation bar opaque in it too, so its
    /// trailing Liquid Glass items never leave a seam between the bar and the page.
    func pageBackground() -> some View {
        background(Theme.bg.ignoresSafeArea())
        #if os(iOS)
            .toolbarBackground(Theme.bg, for: .navigationBar)
            .toolbarBackgroundVisibility(.visible, for: .navigationBar)
        #endif
    }

    /// Grouped form on `Theme.bg` instead of the default system grouped-form background.
    func themedForm() -> some View {
        #if os(macOS)
        self
            .formStyle(ThemedMacGroupedFormStyle())
            .scrollContentBackground(.hidden)
            .background(Theme.bg.ignoresSafeArea())
            .tint(Theme.accent)
        #else
        self
            .formStyle(.grouped)
            .scrollContentBackground(.hidden)
            .background(Theme.bg.ignoresSafeArea())
            .tint(Theme.accent)
        #endif
    }

    /// Gives rows/sections inside a macOS grouped `Form` crisp `Theme.surface` card fills instead of AppKit's darkened translucent group fill.
    func macGroupedCardSurface() -> some View {
        #if os(macOS)
        listRowBackground(Theme.surface)
        #else
        self
        #endif
    }

    /// Ensures macOS Dark segmented pickers use a deeper forest-teal fill so white selected labels remain WCAG AA readable.
    func segmentedAccentTint() -> some View {
        #if os(macOS)
        tint(Theme.color(0x1F5C57, 0x24665E))
        #else
        self
        #endif
    }

    /// Sets `.navigationTitle` with inline display mode on iOS so top filter bars never collide with a large title.
    func inlineNavigationTitle(_ title: String) -> some View {
        self
            .navigationTitle(title)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
    }

    /// Sets `.navigationTitle` (and `.navigationSubtitle` on iOS) and, on macOS when a single tab is open, renders the
    /// title in warm serif with an optional back button, quiet subtitle, and count pill; omits the custom title item
    /// when multiple tabs own the titlebar while keeping any space/settings back button intact.
    func macSerifTitle(
        _ title: String,
        subtitle: String? = nil,
        count: String? = nil,
        inlineOnIOS: Bool = false,
        backVaultId: String? = nil,
        showSettingsBack: Bool = false
    ) -> some View {
        modifier(MacSerifTitle(title: title, subtitle: subtitle, count: count, inlineOnIOS: inlineOnIOS, backVaultId: backVaultId, showSettingsBack: showSettingsBack))
    }

    /// Accent-filled primary button with guaranteed WCAG-compliant `Theme.onAccent` text on both macOS and iOS.
    func prominentOnAccent(destructive: Bool = false) -> some View {
        modifier(ProminentOnAccent(destructive: destructive))
    }
}

extension EnvironmentValues {
    @Entry var settingsBack: (() -> Void)? = nil
}

#if os(macOS)
/// Elevated card-based grouped `FormStyle` for macOS so Light mode renders crisp elevated white (`#FCFBF7`)
/// cards with subtle hairline borders over warm cream `Theme.bg` instead of AppKit's recessed darker beige group boxes.
private struct ThemedMacGroupedFormStyle: FormStyle {
    func makeBody(configuration: Configuration) -> some View {
        FormBody(configuration: configuration)
    }

    private struct FormBody: View {
        @Environment(\.colorScheme) private var colorScheme
        let configuration: Configuration

        var body: some View {
            let cardFill = colorScheme == .dark ? Theme.surface : Color(red: 0xFC / 255, green: 0xFB / 255, blue: 0xF7 / 255)
            let borderColor = colorScheme == .dark ? Theme.line : Theme.line.opacity(0.95)
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Group(sections: configuration.content) { sections in
                        ForEach(sections) { section in
                            if !section.content.isEmpty || !section.header.isEmpty || !section.footer.isEmpty {
                                VStack(alignment: .leading, spacing: 6) {
                                    if !section.header.isEmpty {
                                        section.header
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(Theme.muted)
                                            .padding(.horizontal, 12)
                                    }
                                    if !section.content.isEmpty {
                                        VStack(alignment: .leading, spacing: 0) {
                                            Group(subviews: section.content) { subviews in
                                                ForEach(Array(subviews.enumerated()), id: \.element.id) { idx, subview in
                                                    if idx > 0 {
                                                        Divider()
                                                            .overlay(Theme.line.opacity(0.75))
                                                            .padding(.leading, 14)
                                                    }
                                                    subview
                                                        .frame(maxWidth: .infinity, alignment: .leading)
                                                        .padding(.horizontal, 14)
                                                        .padding(.vertical, 9)
                                                }
                                            }
                                        }
                                        .background(
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .fill(cardFill)
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .strokeBorder(borderColor, lineWidth: 1)
                                        )
                                        .shadow(color: colorScheme == .dark ? .clear : .black.opacity(0.035), radius: 3, y: 1)
                                    }
                                    if !section.footer.isEmpty {
                                        section.footer
                                            .font(.footnote)
                                            .foregroundStyle(Theme.muted)
                                            .padding(.horizontal, 12)
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 20)
                .frame(maxWidth: 740, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .center)
            }
            .toggleStyle(MacFormRowToggleStyle())
            .labeledContentStyle(MacFormRowLabeledContentStyle())
        }
    }
}

private struct MacFormRowToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Group(subviews: configuration.label) { subviews in
                    ForEach(Array(subviews.enumerated()), id: \.element.id) { idx, subview in
                        if idx == 0 {
                            subview.foregroundStyle(Theme.text)
                        } else {
                            subview
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Toggle("", isOn: configuration.$isOn)
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
        }
    }
}

private struct MacFormRowLabeledContentStyle: LabeledContentStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .center, spacing: 12) {
            configuration.label
                .foregroundStyle(Theme.text)
            Spacer(minLength: 8)
            configuration.content
        }
    }
}
#endif

private struct MacSerifTitle: ViewModifier {
    #if os(macOS)
    @Environment(WindowState.self) private var window: WindowState?
    @Environment(\.settingsBack) private var settingsBack
    #endif
    let title: String
    let subtitle: String?
    let count: String?
    let inlineOnIOS: Bool
    let backVaultId: String?
    let showSettingsBack: Bool

    func body(content: Content) -> some View {
        #if os(macOS)
        let showSerif = (window?.tabs.count ?? 1) <= 1
        let settingsBackAction = (showSettingsBack && backVaultId == nil) ? settingsBack : nil
        content
            .navigationTitle(title)
            .navigationBarBackButtonHidden(settingsBackAction != nil)
            .toolbar(removing: showSerif ? .title : nil)
            .toolbar {
                if showSerif {
                    ToolbarItem(placement: .navigation) {
                        HStack(alignment: .center, spacing: 6) {
                            if let backVaultId {
                                SpaceBackButton(vaultId: backVaultId, iconOnly: true)
                                    .buttonStyle(.borderless)
                            } else if let settingsBackAction {
                                Button {
                                    settingsBackAction()
                                } label: {
                                    Image(systemName: "chevron.left")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(Theme.muted)
                                        .frame(width: 24, height: 24)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.borderless)
                                .help("Back to Settings")
                                .accessibilityLabel("Back to Settings")
                            }
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(title)
                                    .font(.system(size: 17, weight: .semibold, design: .serif))
                                    .foregroundStyle(Theme.text)
                                    .lineLimit(1)
                                if let subtitle, !subtitle.isEmpty {
                                    Text(subtitle)
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(1)
                                }
                                if let count, !count.isEmpty {
                                    Text(count)
                                        .font(.caption.weight(.medium))
                                        .monospacedDigit()
                                        .foregroundStyle(Theme.muted)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(Capsule().fill(Theme.sunken))
                                        .lineLimit(1)
                                        .fixedSize()
                                }
                            }
                        }
                    }
                    .sharedBackgroundVisibility(.hidden)
                    ToolbarSpacer(.flexible, placement: .navigation)
                } else if let backVaultId {
                    ToolbarItem(placement: .navigation) {
                        SpaceBackButton(vaultId: backVaultId)
                    }
                } else if let settingsBackAction {
                    ToolbarItem(placement: .navigation) {
                        Button {
                            settingsBackAction()
                        } label: {
                            Label("Settings", systemImage: "chevron.left")
                        }
                        .accessibilityLabel("Back to Settings")
                    }
                }
            }
        #else
        if inlineOnIOS {
            content
                .navigationTitle(title)
                .navigationSubtitle(subtitle ?? "")
                .navigationBarTitleDisplayMode(.inline)
        } else {
            content
                .navigationTitle(title)
                .navigationSubtitle(subtitle ?? "")
        }
        #endif
    }
}

/// Custom accent-filled button style that binds foreground ink directly inside the label so macOS AppKit bezels
/// never override dark-mode text back to low-contrast white on pale sage-mint.
struct ProminentAccentButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.controlSize) private var controlSize
    @Environment(\.colorScheme) private var colorScheme
    var destructive: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        let isDark = colorScheme == .dark
        let fill: Color = {
            if !isEnabled {
                return isDark
                    ? Color(red: 0x24 / 255, green: 0x2A / 255, blue: 0x28 / 255)
                    : Color(red: 0xE8 / 255, green: 0xE3 / 255, blue: 0xD8 / 255)
            }
            if destructive || configuration.role == .destructive {
                return isDark
                    ? Color(red: 0xEF / 255, green: 0x8B / 255, blue: 0x7A / 255)
                    : Color(red: 0xB2 / 255, green: 0x3A / 255, blue: 0x2E / 255)
            }
            return isDark
                ? Color(red: 0x5D / 255, green: 0xB5 / 255, blue: 0xA6 / 255)
                : Color(red: 0x1F / 255, green: 0x5C / 255, blue: 0x57 / 255)
        }()
        let ink: Color = {
            if !isEnabled {
                return isDark
                    ? Color(red: 0xA1 / 255, green: 0xAB / 255, blue: 0xA7 / 255)
                    : Color(red: 0x5F / 255, green: 0x65 / 255, blue: 0x63 / 255)
            }
            return isDark
                ? Color(red: 0x0A / 255, green: 0x17 / 255, blue: 0x15 / 255)
                : Color(red: 0xFB / 255, green: 0xFA / 255, blue: 0xF6 / 255)
        }()
        let (hPad, vPad, radius): (CGFloat, CGFloat, CGFloat) = switch controlSize {
        case .mini: (8, 3, 6)
        case .small: (10, 5, 7)
        case .large, .extraLarge: (16, 10, 10)
        default: (12, 7, 8)
        }
        return configuration.label
            .fontWeight(.medium)
            .foregroundStyle(ink)
            .padding(.horizontal, hPad)
            .padding(.vertical, vPad)
            .background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(fill))
            .opacity(configuration.isPressed ? 0.85 : 1)
            .contentShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
    }
}

private struct ProminentOnAccent: ViewModifier {
    var destructive: Bool = false
    func body(content: Content) -> some View {
        content.buttonStyle(ProminentAccentButtonStyle(destructive: destructive))
    }
}

/// A PIN typed in, hidden, that the system doesn't take for an account's password: no strong-password offer, no
/// saving it to Passwords. Numbers on a phone's keyboard first.
struct PinField: View {
    let title: String
    @Binding var text: String
    var onSubmit: () -> Void = {}

    init(_ title: String, text: Binding<String>, onSubmit: @escaping () -> Void = {}) {
        self.title = title
        _text = text
        self.onSubmit = onSubmit
    }

    var body: some View {
        SecureField(title, text: $text)
            .textContentType(.oneTimeCode)
            #if os(iOS)
            .keyboardType(.numbersAndPunctuation)
            .textInputAutocapitalization(.never)
            #endif
            .autocorrectionDisabled()
            .onSubmit(onSubmit)
    }
}

/// A small button that takes a finger: it answers around its icon by `across` and `along`, and takes no more room.
private struct SmallButtonStyle: ButtonStyle {
    let reach: EdgeInsets

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(reach)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

extension View {
    /// `across` is at most half the gap to the next button, so each keeps its own side of it.
    func smallButton(across: CGFloat, along: CGFloat) -> some View {
        buttonStyle(SmallButtonStyle(reach: EdgeInsets(top: along, leading: across, bottom: along, trailing: across)))
            .padding(EdgeInsets(top: -along, leading: -across, bottom: -along, trailing: -across))
    }
}
