import ImageIO
import NotesKit
import SwiftUI
import UniformTypeIdentifiers

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Decodes and caches inline `data:image/...` URLs and Telegram avatar bytes so scrolling never re-decodes them.
@MainActor
enum AvatarImageCache {
    private static let cache: NSCache<NSString, PlatformImage> = {
        let c = NSCache<NSString, PlatformImage>()
        c.countLimit = 200
        return c
    }()

    static func image(forDataURL src: String) -> PlatformImage? {
        let key = src as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard let data = Doc.decodeDataImage(src), let img = decode(data) else { return nil }
        cache.setObject(img, forKey: key)
        return img
    }

    static func image(forData data: Data, key rawKey: String) -> PlatformImage? {
        let sig = "\(data.count):\(data.prefix(16).base64EncodedString()):\(data.suffix(16).base64EncodedString())"
        let key = "bytes:\(rawKey):\(sig)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard let img = decode(data) else { return nil }
        cache.setObject(img, forKey: key)
        return img
    }

    static func clear() {
        cache.removeAllObjects()
    }

    private static func decode(_ data: Data) -> PlatformImage? {
        #if os(macOS)
        return NSImage(data: data)
        #else
        return UIImage(data: data)
        #endif
    }

    /// Resizes a chosen profile image to a square <= 192px JPEG data URL under `Presence.maxAvatarBytes` (64 KB).
    nonisolated static func encodeProfilePhoto(_ raw: Data) -> String? {
        guard let cg = Attachments.shrink(raw, pixels: 192) else { return nil }
        for quality in [0.82, 0.72, 0.6, 0.45] {
            guard let jpeg = Attachments.jpeg(cg, quality: quality) else { continue }
            let url = "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
            if url.utf8.count <= Presence.maxAvatarBytes {
                return url
            }
        }
        if let smaller = Attachments.shrink(raw, pixels: 128),
           let jpeg = Attachments.jpeg(smaller, quality: 0.65) {
            let url = "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
            if url.utf8.count <= Presence.maxAvatarBytes { return url }
        }
        return nil
    }
}

/// An account's profile photo (Google URL or custom resized data URL), custom emoji, or initial letter.
struct Avatar: View {
    let account: Account
    var size: CGFloat = 28

    var body: some View {
        AvatarGraphic(
            picture: account.picture,
            avatarData: nil,
            cacheKey: "acct:\(account.id)",
            initial: String(account.name.prefix(1)).uppercased(),
            fallbackBackground: Color(red: 0.93, green: 0.55, blue: 0.45),
            fallbackForeground: .white,
            size: size
        )
    }
}

/// Any person's avatar (space member, anonymous alias, 1-on-1 peer, or bubble sender) with optional green online dot.
struct PersonAvatar: View {
    let id: String
    let name: String
    var picture: String? = nil
    var avatarData: Data? = nil
    var size: CGFloat = 28
    var online: Bool = false

    private var color: Color { Theme.senderColor(for: id) }

    var body: some View {
        let initial = name.trimmingCharacters(in: .whitespacesAndNewlines).first.map { String($0).uppercased() } ?? "?"
        AvatarGraphic(
            picture: picture,
            avatarData: avatarData,
            cacheKey: "person:\(id)",
            initial: initial,
            fallbackBackground: color.opacity(0.18),
            fallbackForeground: color,
            size: size
        )
        .onlineDot(online, size: size)
    }
}

/// A space's avatar in the sidebar or header, with optional online dot. `resolve` picks the first that applies, in
/// the same order as the Web and Android resolvers:
/// 1. the emoji icon the (possibly locked) display shows — a disguise's own emoji when disguised;
/// 2. the locked-space rules: a padlock in padlock mode, else a neutral icon for disguised or hidden spaces;
/// 3. the linked Telegram chat photo;
/// 4. the other person's avatar, only in a 2-member DM named after that peer;
/// 5. a per-space initial monogram for shared spaces;
/// 6. the standard space SF Symbol.
struct SpaceAvatar: View {
    enum Resolution: Equatable, Sendable {
        case lock
        case emoji(String)
        case fallback
        case telegram
        case peer(Vault.Peer)
        case monogram(id: String, name: String)
    }

    let vault: Vault
    let fallbackIcon: String
    var telegramAvatarData: Data? = nil
    var size: CGFloat = 26
    var locked: Bool = false
    var online: Bool = false

    nonisolated static func resolve(vault: Vault, locked: Bool, hasTelegramAvatar: Bool = false) -> Resolution {
        let display = vault.resolveLockedDisplay(locked: locked)
        // Emoji can lead because the locked display already drops it in padlock mode and for hidden spaces, so it
        // never shows through a lock that's meant to hide it.
        if let emoji = display.icon, !emoji.isEmpty {
            return .emoji(emoji)
        }
        if locked && display.showLockIcon {
            return .lock
        }
        // Disguised and hidden locked spaces stay neutral — never leak a Telegram photo, peer identity, or colored monogram.
        if locked && (display.isDisguised || vault.hidden) {
            return .fallback
        }
        if hasTelegramAvatar {
            return .telegram
        }
        if let peer = dmPeer(for: vault) {
            return .peer(peer)
        }
        if (vault.members ?? 1) > 1 {
            return .monogram(id: vault.id, name: display.name)
        }
        return .fallback
    }

    var body: some View {
        let tgImage = telegramAvatarData.flatMap { AvatarImageCache.image(forData: $0, key: "tg-vault:\(vault.id)") }
        Group {
            switch Self.resolve(vault: vault, locked: locked, hasTelegramAvatar: tgImage != nil) {
            case .lock:
                symbolIcon("lock")
            case .emoji(let emoji):
                emojiBadge(emoji)
            case .fallback:
                symbolIcon(fallbackIcon)
            case .telegram:
                if let tgImage {
                    Image(platform: tgImage)
                        .resizable()
                        .scaledToFill()
                        .frame(width: size, height: size)
                        .clipShape(Circle())
                } else {
                    symbolIcon(fallbackIcon)
                }
            case .peer(let peer):
                PersonAvatar(
                    id: peer.id,
                    name: peer.name,
                    picture: peer.anonymous == true ? nil : peer.picture,
                    size: size,
                    online: false
                )
            case .monogram(let id, let name):
                PersonAvatar(id: id, name: name, size: size, online: false)
            }
        }
        .accessibilityHidden(true)
        .onlineDot(online, size: size)
    }

    private nonisolated static func dmPeer(for vault: Vault) -> Vault.Peer? {
        guard (vault.members ?? 1) == 2, let peer = vault.peer else { return nil }
        let trimmedVaultName = vault.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPeerName = peer.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedVaultName.isEmpty, trimmedVaultName.lowercased() == trimmedPeerName.lowercased() else { return nil }
        return peer
    }

    private func symbolIcon(_ systemName: String) -> some View {
        Image(systemName: systemName)
            .font(.system(size: max(13, size * 0.54)))
            .foregroundStyle(Theme.muted)
            .frame(width: size, height: size)
    }

    private func emojiBadge(_ emoji: String) -> some View {
        Text(emoji)
            .font(.system(size: size * 0.62))
            .frame(width: size, height: size)
            .background(Circle().fill(Theme.sunken))
            .clipShape(Circle())
    }
}

private struct AvatarGraphic: View {
    let picture: String?
    let avatarData: Data?
    let cacheKey: String
    let initial: String
    let fallbackBackground: Color
    let fallbackForeground: Color
    let size: CGFloat

    var body: some View {
        Group {
            if let avatarData, let img = AvatarImageCache.image(forData: avatarData, key: cacheKey) {
                Image(platform: img)
                    .resizable()
                    .scaledToFill()
            } else if let picture, picture.hasPrefix("data:image/"),
                      let img = AvatarImageCache.image(forDataURL: picture) {
                Image(platform: img)
                    .resizable()
                    .scaledToFill()
            } else if let picture, Presence.isImageAvatar(picture), let url = URL(string: picture) {
                AsyncImage(url: url) { phase in
                    if case .success(let image) = phase {
                        image.resizable().scaledToFill()
                    } else {
                        initialBadge
                    }
                }
            } else if let picture, !picture.isEmpty, !Presence.isImageAvatar(picture) {
                Text(picture)
                    .font(.system(size: size * 0.62))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Theme.sunken)
            } else {
                initialBadge
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        // The name is beside it: VoiceOver would say its letter first.
        .accessibilityHidden(true)
    }

    private var initialBadge: some View {
        Text(initial.isEmpty ? "?" : initial)
            .font(.system(size: size * 0.44, weight: .semibold))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(fallbackBackground)
            .foregroundStyle(fallbackForeground)
    }
}

private extension View {
    @ViewBuilder
    func onlineDot(_ online: Bool, size: CGFloat) -> some View {
        if online {
            let dot = max(7, min(10, size * 0.34))
            overlay(alignment: .bottomTrailing) {
                Circle()
                    .fill(Color.green)
                    .frame(width: dot, height: dot)
                    .overlay(Circle().stroke(Theme.bg, lineWidth: 1.5))
                    .accessibilityLabel("Online")
            }
        } else {
            self
        }
    }
}
