import Foundation
import Testing

@testable import NotesKit

@Suite struct AiActivityTests {
    @Test func decodesMixedCardAndSettingActivityItems() throws {
        let json = """
        {
          "items": [
            {
              "kind": "card",
              "id": "v:42",
              "at": 1700000001000,
              "via": "Claude",
              "action": "edited",
              "card_id": "c-1",
              "version_id": 42,
              "vault_id": "v-1",
              "vault_name": "Work",
              "title": "Plan sprint",
              "card_type": "todo",
              "deleted": false,
              "locked": false,
              "undo": {
                "started_at": 1700000000000,
                "after_payload": "{\\"type\\":\\"todo\\",\\"title\\":\\"Plan sprint\\",\\"content\\":{\\"type\\":\\"doc\\",\\"content\\":[]},\\"tags\\":[],\\"status\\":\\"open\\"}",
                "after_deleted": false,
                "before": {
                  "payload": "{\\"type\\":\\"todo\\",\\"title\\":\\"Old title\\",\\"content\\":{\\"type\\":\\"doc\\",\\"content\\":[]},\\"tags\\":[],\\"status\\":\\"open\\"}",
                  "deleted": false
                }
              }
            },
            {
              "kind": "setting",
              "id": "s:7",
              "at": 1700000002000,
              "via": "Claude",
              "is_latest": true,
              "change": {
                "id": "s:7",
                "at": 1700000002000,
                "scope": "vault",
                "vault_id": "v-1",
                "vault_name": "Work",
                "user_id": "u-1",
                "actor_id": "u-1",
                "actor_name": "Me",
                "via": "Claude",
                "field": "name",
                "before": "Old Work",
                "after": "Work"
              }
            }
          ],
          "counts_7d": { "Claude": 2 }
        }
        """
        let decoded = try JSONDecoder().decode(AiActivityResponse.self, from: Data(json.utf8))
        #expect(decoded.counts_7d["Claude"] == 2)
        #expect(decoded.items.count == 2)

        guard case .card(let cardItem) = decoded.items[0] else {
            Issue.record("Expected card item")
            return
        }
        #expect(cardItem.action == .edited)
        #expect(cardItem.action.label == "Edited")
        let recent = cardItem.toRecentVersion()
        #expect(recent?.card_id == "c-1")
        #expect(recent?.id == 42)
        #expect(recent?.before != nil)

        // Locked card item must not produce a RecentVersion for undo.
        var lockedItem = cardItem
        lockedItem.locked = true
        #expect(lockedItem.toRecentVersion() == nil)

        guard case .setting(let settingItem) = decoded.items[1] else {
            Issue.record("Expected setting item")
            return
        }
        #expect(settingItem.is_latest == true)
        #expect(settingItem.change.field == "name")
        #expect(SettingsChanges.revertible.contains(settingItem.change.field))
        #expect(SettingsChanges.revertible.contains("icon"))
        #expect(SettingsChanges.revertible.contains("sharePlaces"))
    }
}
