#if os(macOS)
import NotesKit
import SwiftUI

/// Horizontal tab bar at the top of the Mac detail pane when two or more tabs are open in a window.
struct MacTabBar: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.openWindow) private var openWindow
    @State private var hoveredTabId: UUID?
    @State private var dropTargetId: UUID?

    var body: some View {
        if window.tabs.count > 1 {
            HStack(spacing: 0) {
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 2) {
                            ForEach(window.tabs) { tab in
                                tabPill(tab)
                                    .id(tab.id)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                    }
                    .onChange(of: window.activeTabId) { _, active in
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(active)
                        }
                    }
                }

                Divider().frame(height: 16).padding(.vertical, 6)

                Button {
                    _ = window.openNewTab(in: model)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 26, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("New Tab (⌘T)")
                .accessibilityLabel("New Tab")
                .padding(.horizontal, 4)
            }
            .frame(height: 34)
            .background(Theme.bg)
            .overlay(alignment: .bottom) {
                Rectangle().fill(Theme.line).frame(height: 1)
            }
        }
    }

    @ViewBuilder
    private func tabPill(_ tab: WindowTab<Page>) -> some View {
        let isActive = tab.id == window.activeTabId
        let isHovered = hoveredTabId == tab.id
        let isDropTarget = dropTargetId == tab.id
        let meta = tab.value.tabMeta(in: model)
        let idx = window.tabs.firstIndex(where: { $0.id == tab.id }) ?? 0

        HStack(spacing: 6) {
            Image(systemName: meta.icon)
                .font(.system(size: 11))
                .foregroundStyle(isActive ? Theme.accent : Theme.muted)
            Text(meta.title)
                .font(.system(size: 12, weight: isActive ? .semibold : .regular))
                .foregroundStyle(isActive ? Theme.text : Theme.muted)
                .lineLimit(1)
            if meta.unread > 0 {
                Text(meta.unread > 99 ? "99+" : "\(meta.unread)")
                    .font(.system(size: 10, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(Theme.accent))
            }
            Button {
                _ = window.closeTab(tab.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 16, height: 16)
                    .background(Circle().fill(isHovered ? Theme.line.opacity(0.6) : .clear))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(isActive || isHovered ? 1 : 0)
            .help("Close Tab (⌘W)")
            .accessibilityLabel("Close \(meta.title)")
        }
        .padding(.leading, 10)
        .padding(.trailing, 6)
        .padding(.vertical, 5)
        .frame(minWidth: 96, maxWidth: 210, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 7)
                .fill(isActive ? Theme.surface : (isHovered ? Theme.surface.opacity(0.55) : .clear))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 7)
                .stroke(isDropTarget ? Theme.accent : (isActive ? Theme.line : .clear), lineWidth: isDropTarget ? 1.5 : 1)
        )
        .contentShape(Rectangle())
        .onTapGesture {
            window.selectTab(tab.id)
        }
        .onHover { over in
            hoveredTabId = over ? tab.id : (hoveredTabId == tab.id ? nil : hoveredTabId)
        }
        .draggable(tab.id.uuidString)
        .dropDestination(for: String.self) { items, _ in
            guard let raw = items.first, let draggedId = UUID(uuidString: raw) else { return false }
            withAnimation(.easeOut(duration: 0.15)) {
                window.moveTab(draggedId, to: tab.id)
            }
            return true
        } isTargeted: { targeted in
            dropTargetId = targeted ? tab.id : (dropTargetId == tab.id ? nil : dropTargetId)
        }
        .contextMenu {
            Button {
                _ = window.duplicateTab(tab.id)
            } label: {
                Label("Duplicate Tab", systemImage: "plus.square.on.square")
            }
            Button {
                openWindow(value: WindowRequest(page: tab.value))
                _ = window.closeTab(tab.id)
            } label: {
                Label("Move Tab to New Window", systemImage: "macwindow.badge.plus")
            }
            Divider()
            Button {
                _ = window.closeTab(tab.id)
            } label: {
                Label("Close Tab", systemImage: "xmark")
            }
            Button {
                window.closeOtherTabs(keeping: tab.id)
            } label: {
                Label("Close Other Tabs", systemImage: "xmark.square")
            }
            .disabled(window.tabs.count <= 1)
            Button {
                window.closeTabsToRight(of: tab.id)
            } label: {
                Label("Close Tabs to the Right", systemImage: "arrow.right.to.line")
            }
            .disabled(idx >= window.tabs.count - 1)
        }
    }
}
#endif
