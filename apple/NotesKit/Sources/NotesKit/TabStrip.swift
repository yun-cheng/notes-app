import Foundation

/// One open tab inside a window, with its own current page and back stack.
public struct WindowTab<Value: Equatable & Sendable>: Identifiable, Equatable, Sendable {
    public let id: UUID
    public var value: Value
    public var trail: [Value]

    public init(id: UUID = UUID(), value: Value, trail: [Value] = []) {
        self.id = id
        self.value = value
        self.trail = trail
    }
}

/// Pure, testable state machine for a window's open tabs, active tab, drag reordering, and recently-closed stack.
public struct TabStrip<Value: Equatable & Sendable>: Equatable, Sendable {
    public static var maxClosed: Int { 20 }

    public private(set) var tabs: [WindowTab<Value>]
    public private(set) var activeId: UUID
    public private(set) var closed: [Value]

    public init(initial: Value) {
        let first = WindowTab(value: initial)
        self.tabs = [first]
        self.activeId = first.id
        self.closed = []
    }

    public init(values: [Value], activeIndex: Int = 0, fallback: Value) {
        let list = values.isEmpty ? [fallback] : values
        let built = list.map { WindowTab(value: $0) }
        let clamped = min(max(0, activeIndex), built.count - 1)
        self.tabs = built
        self.activeId = built[clamped].id
        self.closed = []
    }

    public var activeIndex: Int {
        tabs.firstIndex { $0.id == activeId } ?? 0
    }

    public var activeTab: WindowTab<Value> {
        tabs[activeIndex]
    }

    public var activeValue: Value {
        tabs[activeIndex].value
    }

    public var activeTrail: [Value] {
        tabs[activeIndex].trail
    }

    /// Updates the active tab's value, recording the previous value on its back trail when `place` changed
    /// (unless moving to or from a root list view, which clears the trail).
    ///
    /// Back never goes from one space to another, so opening a space, or leaving one, clears it too. Only a page that
    /// `keepsSpace`, a tag's, still goes back to the space it was opened from.
    public mutating func navigate(
        to next: Value, place: (Value) -> String, isRoot: (Value) -> Bool = { _ in false },
        space: (Value) -> String? = { _ in nil }, keepsSpace: (Value) -> Bool = { _ in false }
    ) {
        let idx = activeIndex
        let old = tabs[idx].value
        guard old != next else { return }
        let from = space(old), to = space(next)
        let opensSpace = to.map { place(next) == "space:\($0)" } ?? false
        let leavesSpace = from != nil && from != to && !keepsSpace(next)
        if isRoot(old) || isRoot(next) || opensSpace || leavesSpace {
            tabs[idx].trail = []
        } else if place(old) != place(next) {
            tabs[idx].trail.append(old)
            if tabs[idx].trail.count > 20 { tabs[idx].trail.removeFirst() }
        }
        tabs[idx].value = next
    }

    /// Replaces the active tab's value without pushing to its back trail (used for initial load / account switch).
    public mutating func replaceActive(with value: Value, clearingTrail: Bool = false) {
        let idx = activeIndex
        tabs[idx].value = value
        if clearingTrail { tabs[idx].trail = [] }
    }

    @discardableResult
    public mutating func goBack() -> Bool {
        let idx = activeIndex
        guard let previous = tabs[idx].trail.popLast() else { return false }
        tabs[idx].value = previous
        return true
    }

    @discardableResult
    public mutating func openTab(_ value: Value, activate: Bool = true, afterActive: Bool = true) -> UUID {
        let tab = WindowTab(value: value)
        if afterActive {
            let insertAt = min(activeIndex + 1, tabs.count)
            tabs.insert(tab, at: insertAt)
        } else {
            tabs.append(tab)
        }
        if activate { activeId = tab.id }
        return tab.id
    }

    @discardableResult
    public mutating func duplicate(_ id: UUID) -> UUID? {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return nil }
        let copy = WindowTab(value: tabs[idx].value)
        tabs.insert(copy, at: idx + 1)
        activeId = copy.id
        return copy.id
    }

    public mutating func select(_ id: UUID) {
        guard tabs.contains(where: { $0.id == id }) else { return }
        activeId = id
    }

    /// Safari/Chrome-style shortcut: 1–8 selects tab 1–8 if present; 9 always selects the last tab.
    public mutating func selectShortcut(_ number: Int) {
        guard number >= 1, !tabs.isEmpty else { return }
        if number == 9 {
            activeId = tabs[tabs.count - 1].id
        } else if number - 1 < tabs.count {
            activeId = tabs[number - 1].id
        }
    }

    public mutating func selectRelative(_ delta: Int) {
        guard tabs.count > 1 else { return }
        let count = tabs.count
        let next = ((activeIndex + delta) % count + count) % count
        activeId = tabs[next].id
    }

    /// Closes `id` and activates a neighbor. Returns `false` when `id` is the only remaining tab (caller closes window).
    @discardableResult
    public mutating func close(_ id: UUID) -> Bool {
        guard tabs.count > 1, let idx = tabs.firstIndex(where: { $0.id == id }) else { return false }
        let removed = tabs.remove(at: idx)
        recordClosed(removed.value)
        if activeId == id {
            let nextIdx = min(idx, tabs.count - 1)
            activeId = tabs[nextIdx].id
        }
        return true
    }

    public mutating func closeOthers(keeping id: UUID) {
        guard let kept = tabs.first(where: { $0.id == id }) else { return }
        for tab in tabs where tab.id != id {
            recordClosed(tab.value)
        }
        tabs = [kept]
        activeId = kept.id
    }

    public mutating func closeRight(of id: UUID) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }), idx + 1 < tabs.count else { return }
        let removed = tabs[(idx + 1)...]
        for tab in removed { recordClosed(tab.value) }
        tabs.removeSubrange((idx + 1)...)
        if !tabs.contains(where: { $0.id == activeId }) {
            activeId = tabs[idx].id
        }
    }

    @discardableResult
    public mutating func reopenClosed() -> UUID? {
        guard let value = closed.popLast() else { return nil }
        return openTab(value, activate: true, afterActive: true)
    }

    public mutating func move(id: UUID, to targetId: UUID) {
        guard id != targetId,
              let from = tabs.firstIndex(where: { $0.id == id }),
              let to = tabs.firstIndex(where: { $0.id == targetId }) else { return }
        let item = tabs.remove(at: from)
        tabs.insert(item, at: to)
    }

    /// Removes or replaces any references matching `predicate` (e.g. a deleted space) across open tabs, trails, and closed tabs.
    public mutating func prune(matching predicate: (Value) -> Bool, fallback: Value) {
        closed.removeAll(where: predicate)
        for i in tabs.indices {
            tabs[i].trail.removeAll(where: predicate)
            if predicate(tabs[i].value) {
                tabs[i].value = fallback
            }
        }
    }

    public mutating func reset(to initial: Value) {
        let first = WindowTab(value: initial)
        tabs = [first]
        activeId = first.id
        closed = []
    }

    private mutating func recordClosed(_ value: Value) {
        closed.append(value)
        if closed.count > Self.maxClosed {
            closed.removeFirst(closed.count - Self.maxClosed)
        }
    }
}

public struct PersistedTabStrip<Value: Codable & Equatable & Sendable>: Codable, Equatable, Sendable {
    public var values: [Value]
    public var activeIndex: Int

    public init(from strip: TabStrip<Value>) {
        self.values = strip.tabs.map(\.value)
        self.activeIndex = strip.activeIndex
    }

    public func restore(fallback: Value) -> TabStrip<Value> {
        TabStrip(values: values, activeIndex: activeIndex, fallback: fallback)
    }
}
