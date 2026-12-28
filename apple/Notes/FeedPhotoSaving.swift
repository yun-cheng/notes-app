import NotesKit
import SwiftUI

/// Posts whose photos are being saved to Drive, and how far each has got, so none is saved twice at once.
@MainActor @Observable
final class FeedPhotoSaves {
    static let shared = FeedPhotoSaves()
    fileprivate(set) var running: [String: (done: Int, total: Int)] = [:]
}

extension AppModel {
    /// A feed post's photos that can be saved to Drive, as the entry's own: those only on their site so far.
    func feedPhotosToSave(_ card: Card) -> [String] {
        guard let feed = card.feed, !card.deleted, !card.sealed, canEdit(card) else { return [] }
        return FeedPostMedia.photoUrls(content: card.content, feed: feed)
    }

    /// Fetches a post's photos and keeps them at its top, as the web's `useSaveFeedImagesToDrive`. Some may have expired;
    /// the rest are still saved. `only` saves one of them.
    func saveFeedPhotos(_ card: Card, only: String? = nil) async {
        let urls = feedPhotosToSave(card).filter { only == nil || $0 == only }
        let saves = FeedPhotoSaves.shared, files = Attachments.shared
        guard !urls.isEmpty, saves.running[card.id] == nil else { return }
        let account = accountId, vaultId = card.vaultId, api = api
        saves.running[card.id] = (0, urls.count)
        defer { saves.running[card.id] = nil }

        var nodes: [JSONValue] = [], saved: [String] = [], failed = 0
        var stopped: String?
        func giveUp() { files.discard(nodes) }
        for (i, url) in urls.enumerated() {
            do {
                let data = try await api.fetchPicture(url)
                guard accountId == account else { return giveUp() }
                nodes.append(try await files.addPhoto(data, vaultId: vaultId, model: self))
                saved.append(url)
            } catch is CancellationError {
                return giveUp()
            } catch APIError.offline {
                stopped = "You’re offline. Connect to the internet to save the photos."
            } catch Attachments.AddError.locked {
                stopped = "Open the space first to save photos."
            } catch {
                failed += 1
            }
            guard accountId == account else { return giveUp() }
            if stopped != nil { break }
            saves.running[card.id] = (i + 1, urls.count)
        }
        guard !nodes.isEmpty else { return say(stopped ?? "Couldn’t download the photos. Their links may have expired.") }

        let (added, from) = (nodes, saved)
        let after = try? await repo.update(card.id) { latest in
            guard latest.vaultId == vaultId, !latest.deleted, let feed = latest.payload["feed"] else { return }
            let next = FeedPostMedia.withSavedPhotos(content: latest.content, feed: feed, nodes: added, savedUrls: from)
            latest.content = next.content
            latest.payload["feed"] = next.feed
        }
        guard accountId == account else { return }
        guard let after, after.vaultId == vaultId, !after.deleted else {
            giveUp()
            return say("The post was moved or deleted before its photos could be saved.")
        }
        if await files.tellKept(nodes, vaultId: vaultId, model: self) { return }
        guard accountId == account else { return }
        let done = "Saved \(nodes.count) \(nodes.count == 1 ? "photo" : "photos")"
        say(stopped.map { "\(done) before stopping. \($0)" } ?? "\(done) to Drive" + (failed > 0 ? " (\(failed) expired or unavailable)" : ""))
    }
}

/// "Save 3 photos to Drive", in a post's menu.
struct SaveFeedPhotosButton: View {
    @Environment(AppModel.self) private var model
    let card: Card

    var body: some View {
        let count = model.feedPhotosToSave(card).count
        if let saving = FeedPhotoSaves.shared.running[card.id] {
            Button("Saving \(saving.done)/\(saving.total)…") {}.disabled(true)
        } else if count > 0 {
            Button(count == 1 ? "Save photo to Drive" : "Save \(count) photos to Drive") {
                Task { await model.saveFeedPhotos(card) }
            }
        }
    }
}
