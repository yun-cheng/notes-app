package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class AiActivityTest {
    @Test
    fun `AiActivityResponse decodes card and setting items and converts undo snapshot`() {
        val raw = """
            {
              "items": [
                {
                  "kind": "card",
                  "id": "v:42",
                  "at": 1700000000000,
                  "via": "Claude",
                  "action": "edited",
                  "card_id": "c1",
                  "version_id": 42,
                  "vault_id": "vault-1",
                  "vault_name": "Work",
                  "title": "Plan",
                  "card_type": "note",
                  "deleted": false,
                  "locked": false,
                  "undo": {
                    "started_at": 1699999990000,
                    "after_payload": "{\"title\":\"Plan\"}",
                    "after_deleted": false,
                    "before": { "payload": "{\"title\":\"Old\"}", "deleted": false }
                  }
                },
                {
                  "kind": "setting",
                  "id": "s:7",
                  "at": 1700000001000,
                  "via": "Claude",
                  "is_latest": true,
                  "change": {
                    "id": "7",
                    "at": 1700000001000,
                    "scope": "vault",
                    "vault_id": "vault-1",
                    "vault_name": "Work",
                    "user_id": "u1",
                    "actor_id": "u1",
                    "via": "Claude",
                    "field": "name",
                    "before": "Old",
                    "after": "Work"
                  }
                }
              ],
              "counts_7d": { "Claude": 2 }
            }
        """.trimIndent()
        val parsed = json.decodeFromString(AiActivityResponse.serializer(), raw)
        assertEquals(2, parsed.items.size)
        assertEquals(2, parsed.counts_7d["Claude"])
        val recent = parsed.items[0].toRecentVersion()
        assertNotNull(recent)
        assertEquals("c1", recent.card_id)
        assertEquals("Claude", recent.via)
        assertEquals("{\"title\":\"Old\"}", recent.before?.payload)
        assertNull(parsed.items[1].toRecentVersion())
    }
}
