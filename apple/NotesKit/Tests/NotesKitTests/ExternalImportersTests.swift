import Foundation
import Testing

@testable import NotesKit

@Suite struct ExternalImportersTests {
    @Test func whatsappVaultSettingsAndTelegramAttachmentId() {
        let dm = Vault(
            id: "v-wa",
            name: "Alex",
            owner_id: "u1",
            lock: .none,
            ai_access: .off,
            created_at: 0,
            hidden: false,
            chat: Vault.ChatSettings(whatsapp: Vault.WhatsAppMeta(chat: "wa:alex", personal: true))
        )
        #expect(dm.isChatSpace)
        #expect(dm.isOneOnOne(others: 0))
        #expect(dm.isOneOnOne(others: 5))

        let group = Vault(
            id: "v-wag",
            name: "Trip",
            owner_id: "u1",
            lock: .none,
            ai_access: .off,
            created_at: 0,
            hidden: false,
            chat: Vault.ChatSettings(whatsapp: Vault.WhatsAppMeta(chat: "wa:trip", personal: false))
        )
        #expect(group.isChatSpace)
        #expect(!group.isOneOnOne(others: 0))

        let a1 = TelegramImport.attachmentId(vaultId: "v1", chatId: "user200", messageId: 42)
        let a2 = TelegramImport.attachmentId(vaultId: "v1", chatId: "user200", messageId: 42)
        let a3 = TelegramImport.attachmentId(vaultId: "v1", chatId: "user200", messageId: 43)
        #expect(a1 == a2)
        #expect(a1 != a3)
        #expect(a1.hasPrefix("tgatt-") && a1.count == 26)
    }

    @Test func parsesWhatsAppExportsWithUnicodeSendersAndDeterministicIds() {
        let ios = """
        [12/25/23, 9:15:00 AM] Alex: Messages and calls are end-to-end encrypted.
        [12/25/23, 9:16:05 AM] Alex: Morning! <This message was edited>
        [12/25/23, 9:17:10 AM] 田中太郎: <attached: 00000001-PHOTO-2023-12-25.jpg>
        Check out https://maps.google.com/?q=35.6812,139.7671
        [12/25/23, 9:18:00 AM] Alex: You deleted this message
        """
        let parsed = WhatsAppImport.parse(ios, fallbackName: "WhatsApp Chat with Alex.txt", timeZone: TimeZone(secondsFromGMT: 0)!)
        #expect(parsed.name == "Alex")
        #expect(parsed.personal)
        #expect(parsed.messages.count == 2)
        #expect(parsed.messages[0].edited)
        #expect(parsed.messages[0].text == "Morning!")
        #expect(parsed.messages[1].attachment?.filename == "00000001-PHOTO-2023-12-25.jpg")
        #expect(parsed.messages[1].attachment?.kind == .photo)
        #expect(parsed.messages[1].location != nil)

        let me = CardAuthor(id: "me-1", name: "Me")
        let u1 = WhatsAppImport.author(sender: "田中太郎", meName: "Alex", account: me)
        let u2 = WhatsAppImport.author(sender: "佐藤花子", meName: "Alex", account: me)
        #expect(u1.id.hasPrefix("wa:") && u1.id != "wa:")
        #expect(u1.id != u2.id)
        #expect(WhatsAppImport.author(sender: "Alex", meName: "Alex", account: me).id == "me-1")

        let id1 = WhatsAppImport.cardId(vaultId: "v1", chatKey: parsed.chatKey, msg: parsed.messages[0], occurrence: 0)
        let id2 = WhatsAppImport.cardId(vaultId: "v1", chatKey: parsed.chatKey, msg: parsed.messages[0], occurrence: 0)
        let id3 = WhatsAppImport.cardId(vaultId: "v1", chatKey: parsed.chatKey, msg: parsed.messages[0], occurrence: 1)
        #expect(id1 == id2 && id1 != id3)
        #expect(id1.hasPrefix("wa-") && id1.count == 27)
    }

    @Test func parsesGoogleKeepAndDayOneAndNotionBlocks() throws {
        let keepData = Data("""
        {
          "title": "Groceries",
          "textContent": "Before dinner",
          "listContent": [{"text": "Milk", "isChecked": true}],
          "labels": [{"name": "Errands"}],
          "color": "TEAL",
          "isPinned": true,
          "isArchived": true,
          "isTrashed": false,
          "createdTimestampUsec": 1700000000000000,
          "userEditedTimestampUsec": 1700000100000000
        }
        """.utf8)
        let keepJson = try JSONDecoder().decode(JSONValue.self, from: keepData)
        #expect(ExternalImporters.isKeepNoteJSON(keepJson))
        let note = ExternalImporters.parseKeepNote(keepJson, now: 1_800_000_000_000)
        #expect(note?.title == "Groceries")
        #expect(note?.color == "blue")
        #expect(note?.archived == true)
        #expect(note?.tags == ["Errands"])
        if let seed = note?.dedupSeed {
            let cid = ExternalImporters.keepCardId(vaultId: "v1", dedupSeed: seed)
            #expect(cid.hasPrefix("keep-") && cid.count == 29)
        }

        let dayOneData = Data("""
        {
          "entries": [{
            "uuid": "ABC-123",
            "creationDate": "2024-05-01T10:00:00Z",
            "text": "# Kyoto Walk\\n\\n![](dayone-moment:/photo/abc)\\nGreat tea\\\\.",
            "starred": true,
            "tags": ["travel"],
            "location": {"latitude": 35.0116, "longitude": 135.7681, "placeName": "Gion", "localityName": "Kyoto"},
            "photos": [{"md5": "deadbeef", "type": "jpeg"}]
          }]
        }
        """.utf8)
        let doJson = try JSONDecoder().decode(JSONValue.self, from: dayOneData)
        #expect(ExternalImporters.isDayOneJSON(doJson))
        let entries = ExternalImporters.parseDayOneExport(doJson, now: 1_800_000_000_000)
        #expect(entries.count == 1)
        #expect(entries[0].title == "Kyoto Walk")
        #expect(entries[0].location?.label == "Gion, Kyoto")
        #expect(!Doc.plainText(entries[0].content).contains("dayone-moment"))

        let blockData = Data("""
        [
          {
            "type": "paragraph",
            "paragraph": {
              "rich_text": [{"plain_text": "codeLink", "href": "https://example.com", "annotations": {"code": true, "bold": true}}]
            }
          },
          {"type": "table_row", "table_row": {"cells": [[{"plain_text": "A"}], [{"plain_text": "B"}]]}},
          {"type": "equation", "equation": {"expression": "E = mc^2"}},
          {"type": "image", "image": {"type": "external", "external": {"url": "https://cdn.example.com/pic.png"}}}
        ]
        """.utf8)
        let blocks = try JSONDecoder().decode([JSONValue].self, from: blockData)
        let converted = ExternalImporters.notionBlocksToDoc(blocks)
        #expect(converted.media.count == 1)
        #expect(converted.media[0].name == "pic.png")
        let firstMarks = converted.content["content"]?.arrayValue?.first?["content"]?.arrayValue?.first?["marks"]?.arrayValue
        #expect(firstMarks?.count == 1)
        #expect(firstMarks?.first?["type"]?.stringValue == "code")

        let n1 = ExternalImporters.notionCardId(vaultId: "v1", notionPageId: "11111111-2222-3333-4444-555555555555")
        let n2 = ExternalImporters.notionCardId(vaultId: "v1", notionPageId: "11111111222233334444555555555555")
        #expect(n1 == n2 && n1.hasPrefix("ntn-") && n1.count == 28)

        let na1 = ExternalImporters.notionAttachmentId(vaultId: "v1", notionPageId: "11111111-2222-3333-4444-555555555555", mediaIndex: 0, mediaName: "Pic.PNG")
        let na2 = ExternalImporters.notionAttachmentId(vaultId: "v1", notionPageId: "11111111222233334444555555555555", mediaIndex: 0, mediaName: "pic.png")
        #expect(na1 == na2 && na1.hasPrefix("ntnatt-") && na1.count == 27)
    }

    @Test func markdownHelpersAndNotionLinkReconciler() {
        #expect(ExternalImporters.stripNotionUuid("Roadmap 0123456789abcdef0123456789abcdef") == "Roadmap")
        #expect(ExternalImporters.hasNotionUuid("Export/Roadmap 0123456789abcdef0123456789abcdef.md"))
        #expect(!ExternalImporters.hasNotionUuid("Export/Roadmap.md"))

        let md = """
        ![cover](images/a (1).png "Title")
        ![already](attachment:att-123)
        `![inline](ignored.png)`
        ```
        ![fenced](ignored2.png)
        ```
        ![[diagram.png|200]]
        ![[Other Note.md]]
        """
        let (cleaned, refs) = ExternalImporters.extractLocalMediaRefs(markdown: md, filePath: "notes/sub/page.md")
        #expect(refs.count == 2)
        #expect(refs[0].resolved == "notes/sub/images/a (1).png")
        #expect(refs[1].resolved == "notes/sub/diagram.png")
        #expect(cleaned.contains("attachment:att-123"))
        #expect(cleaned.contains("![inline](ignored.png)"))
        #expect(cleaned.contains("![fenced](ignored2.png)"))

        let local = [
            ExternalImporters.LinkedNotionSource(id: "p-local", type: "page", title: "Local", vaultId: "v1", lastSyncedAt: 100, updatedAt: 100),
            ExternalImporters.LinkedNotionSource(id: "p-del", type: "page", title: "Old", vaultId: "v1", lastSyncedAt: 100, updatedAt: 100),
        ]
        let remote = [
            SyncedIntegrationLink(provider: "notion", sourceId: "p-del", sourceType: "page", title: "Old", vaultId: "v1", lastSyncedAt: 100, deleted: true, updatedAt: 200),
            SyncedIntegrationLink(provider: "notion", sourceId: "p-remote", sourceType: "database", title: "Tasks", vaultId: "v2", lastSyncedAt: 300, deleted: false, updatedAt: 300),
        ]
        let res = ExternalImporters.reconcileNotionLinks(local: local, remote: remote)
        #expect(res.changed)
        #expect(res.next.map(\.id) == ["p-remote", "p-local"])
        #expect(res.pushToServer.map(\.id) == ["p-local"])
    }
}
