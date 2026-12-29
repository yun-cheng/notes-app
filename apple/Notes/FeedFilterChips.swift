import NotesKit
import SwiftUI

/// A chip in the feed's filter row that opens a menu. As a plain button: the Mac's own menu button drops the capsule and
/// adds an arrow of its own.
struct FeedMenuChip<Name: View, Choices: View>: View {
    let set: Bool
    let says: String
    @ViewBuilder let choices: Choices
    @ViewBuilder let name: Name

    var body: some View {
        Menu {
            choices
        } label: {
            HStack(spacing: 4) {
                name
                Image(systemName: "chevron.down").scaledFont(9, weight: .semibold)
            }
            .feedChip(set: set)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel(says)
    }
}

extension FeedMenuChip where Name == Text {
    init(_ name: String, set: Bool, says: String, @ViewBuilder choices: () -> Choices) {
        self.init(set: set, says: says, choices: choices) { Text(name) }
    }
}

/// One choice in a chip's menu, ticked when it's the one picked.
struct FeedMenuChoice: View {
    let label: String
    let picked: Bool
    let pick: () -> Void

    init(_ label: String, picked: Bool, pick: @escaping () -> Void) {
        self.label = label
        self.picked = picked
        self.pick = pick
    }

    var body: some View {
        Button(action: pick) {
            if picked { Label(label, systemImage: "checkmark") } else { Text(label) }
        }
    }
}

/// What was picked on a post; pressing it clears it.
struct FeedPickedChip: View {
    let label: String
    let says: String
    let clear: () -> Void

    var body: some View {
        Button(action: clear) {
            HStack(spacing: 4) {
                Text(label)
                Image(systemName: "xmark").scaledFont(9, weight: .semibold)
            }
            .feedChip(set: true)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(says)
    }
}

struct FeedToggleChip: View {
    let label: String
    var icon: String?
    @Binding var isOn: Bool
    var tint = Theme.accent
    var fill = Theme.accentSoft

    var body: some View {
        Button { isOn.toggle() } label: {
            HStack(spacing: 4) {
                if let icon { Image(systemName: isOn ? "\(icon).fill" : icon) }
                Text(label)
            }
            .feedChip(set: isOn, tint: tint, fill: fill)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

extension View {
    func feedChip(set: Bool, tint: Color = Theme.accent, fill: Color = Theme.accentSoft) -> some View {
        lineLimit(1)
            .font(.caption.weight(set ? .semibold : .regular))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(set ? fill : Theme.sunken, in: Capsule())
            .foregroundStyle(set ? tint : Theme.text)
    }
}

/// One of several to pick, whether one of them or any number.
struct PickableChip: View {
    let label: String
    let on: Bool
    let action: () -> Void

    #if os(iOS)
    private let size = 13.5, across = 12.0, along = 8.0
    #else
    private let size = 12.0, across = 9.0, along = 4.0
    #endif

    var body: some View {
        Button(action: action) {
            Text(label)
                .scaledFont(size, weight: on ? .semibold : .regular)
                .foregroundStyle(on ? Theme.text : Theme.muted)
                .padding(.horizontal, across)
                .padding(.vertical, along)
                .background(on ? Theme.accentSoft : Theme.sunken, in: Capsule())
                .overlay(Capsule().strokeBorder(on ? Theme.accent : Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}
