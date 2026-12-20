#if os(macOS)
import NotesKit
import SwiftUI

/// Compact Safari-style horizontal tab strip hosted directly in the Mac window titlebar when 2+ tabs are open.
struct MacTabBar: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.openWindow) private var openWindow
    let maxWidth: CGFloat

    @State private var hoveredTabId: UUID?
    @State private var hoveredAdd = false
    @State private var dropTargetId: UUID?
    @State private var contentWidth: CGFloat = 0

    var body: some View {
        let tabs = window.tabs
        let scrollMax = max(84, maxWidth - 32)
        let scrollWidth = contentWidth > 0 ? min(contentWidth, scrollMax) : min(CGFloat(tabs.count) * 136, scrollMax)

        HStack(spacing: 4) {
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        ForEach(Array(tabs.enumerated()), id: \.element.id) { idx, tab in
                            tabPill(tab, index: idx, count: tabs.count)
                                .id(tab.id)
                            if idx < tabs.count - 1 {
                                let next = tabs[idx + 1]
                                let showSep = tab.id != window.activeTabId
                                    && next.id != window.activeTabId
                                    && tab.id != hoveredTabId
                                    && next.id != hoveredTabId
                                Rectangle()
                                    .fill(showSep ? Theme.line.opacity(0.8) : .clear)
                                    .frame(width: 1, height: 14)
                            }
                        }
                    }
                    .padding(.horizontal, 2)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { contentWidth = $0 }
                }
                .frame(width: scrollWidth, height: 28)
                .onChange(of: window.activeTabId) { _, active in
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo(active)
                    }
                }
            }

            Button {
                _ = window.openNewTab(in: model)
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(hoveredAdd ? Theme.text : Theme.muted)
                    .frame(width: 24, height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: 6)
                            .fill(hoveredAdd ? Theme.surface.opacity(0.75) : .clear)
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hoveredAdd = $0 }
            .help("New Tab (⌘T)")
            .accessibilityLabel("New Tab")

            Spacer(minLength: 0)
        }
        // Keep the toolbar item's outer width stable as tabs are added or closed so right-aligned
        // toolbar icons never shift or reflow.
        .frame(width: maxWidth, height: 28, alignment: .leading)
    }

    @ViewBuilder
    private func tabPill(_ tab: WindowTab<Page>, index idx: Int, count: Int) -> some View {
        let isActive = tab.id == window.activeTabId
        let isHovered = hoveredTabId == tab.id
        let isDropTarget = dropTargetId == tab.id
        let meta = tab.value.tabMeta(in: model)

        HStack(spacing: 5) {
            Button {
                window.selectTab(tab.id)
            } label: {
                HStack(spacing: 5) {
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
                            .foregroundStyle(Theme.onAccent)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Theme.accent))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(isActive ? .isSelected : [])
            Button {
                _ = window.closeTab(tab.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 15, height: 15)
                    .background(Circle().fill(isHovered ? Theme.line.opacity(0.65) : .clear))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(isActive || isHovered ? 1 : 0)
            .help("Close Tab (⌘W)")
            .accessibilityLabel("Close \(meta.title)")
        }
        .padding(.leading, 9)
        .padding(.trailing, 5)
        .frame(height: 26)
        .frame(minWidth: 84, maxWidth: 168, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 7)
                .fill(isActive ? Theme.surface : (isHovered ? Theme.surface.opacity(0.5) : .clear))
                .shadow(color: isActive ? .black.opacity(0.07) : .clear, radius: 1.5, y: 0.5)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 7)
                .stroke(isDropTarget ? Theme.accent : (isActive ? Theme.line : .clear), lineWidth: isDropTarget ? 1.5 : 1)
        )
        .contentShape(Rectangle())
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
            .disabled(count <= 1)
            Button {
                window.closeTabsToRight(of: tab.id)
            } label: {
                Label("Close Tabs to the Right", systemImage: "arrow.right.to.line")
            }
            .disabled(idx >= count - 1)
        }
    }
}
#endif
