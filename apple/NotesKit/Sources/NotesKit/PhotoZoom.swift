import CoreGraphics

/// How far a photo in the viewer is zoomed, and what part shows: dragged no further than its own edges.
public struct PhotoZoom: Equatable {
    public static let most: CGFloat = 6
    static let doubleTap: CGFloat = 2.5

    /// The photo's size unzoomed, and the room it's shown in.
    public var photo = CGSize.zero
    public var room = CGSize.zero
    public private(set) var offset = CGSize.zero
    private var scale: CGFloat = 1
    /// Where a pinch began, and a drag, as each says how far it's come since.
    private var pinchFrom: (scale: CGFloat, offset: CGSize)?
    private var dragFrom: (offset: CGSize, moved: CGSize)?

    public init() {}

    public static func == (a: PhotoZoom, b: PhotoZoom) -> Bool {
        a.photo == b.photo && a.room == b.room && a.offset == b.offset && a.scale == b.scale
    }

    /// Pinched `by` that much since it began `at` a point, which stays under the fingers.
    public mutating func pinch(_ by: CGFloat, at point: CGPoint) -> CGFloat {
        let began = pinchFrom ?? (scale, offset)
        pinchFrom = began
        dragFrom = nil
        scale = min(max(began.scale * by, 1), Self.most)
        let x = point.x - photo.width / 2, y = point.y - photo.height / 2
        offset = within(CGSize(
            width: x - (x - began.offset.width) / began.scale * scale, height: y - (y - began.offset.height) / began.scale * scale
        ))
        return scale
    }

    /// Dragged `by` that much since the finger came down, which may have been to pinch.
    public mutating func drag(_ by: CGSize) {
        guard pinchFrom == nil else { return }
        let began = dragFrom ?? (offset, by)
        dragFrom = began
        offset = within(CGSize(width: began.offset.width + by.width - began.moved.width, height: began.offset.height + by.height - began.moved.height))
    }

    /// The fingers are up: hardly zoomed is whole again.
    public mutating func settle() -> CGFloat {
        pinchFrom = nil
        dragFrom = nil
        if scale < 1.1 { scaled(to: 1) }
        return scale
    }

    /// A double tap: closer, to where it was, or back to the whole photo.
    public mutating func toggle(at point: CGPoint) -> CGFloat {
        _ = settle()
        if scale > 1 {
            scaled(to: 1)
        } else {
            _ = pinch(Self.doubleTap, at: point)
            pinchFrom = nil
        }
        return scale
    }

    /// Zoomed some other way, by a key or a button: around the middle of what shows.
    public mutating func scaled(to next: CGFloat) {
        guard next != scale else { return }
        offset = CGSize(width: offset.width * next / scale, height: offset.height * next / scale)
        scale = next
        offset = within(offset)
    }

    private func within(_ to: CGSize) -> CGSize {
        let x = max(0, (photo.width * scale - room.width) / 2), y = max(0, (photo.height * scale - room.height) / 2)
        return CGSize(width: min(max(to.width, -x), x), height: min(max(to.height, -y), y))
    }
}
