package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class AliasesTest {
    @Test
    fun `mentionHandle strips punctuation and joins words`() {
        assertEquals("BlueOtter", Aliases.mentionHandle("Blue Otter"))
        assertEquals("SamLee", Aliases.mentionHandle("  Sam   Lee! "))
        assertEquals("", Aliases.mentionHandle("   "))
    }

    @Test
    fun `normalizeAlias rejects short or reserved due words`() {
        assertEquals("Blue Otter", Aliases.normalizeAlias("  Blue   Otter "))
        assertNull(Aliases.normalizeAlias("a"))
        assertNull(Aliases.normalizeAlias("today"))
        assertNull(Aliases.normalizeAlias("weekly"))
        assertNull(Aliases.normalizeAlias("3pm"))
    }

    @Test
    fun `extractMentionHandles skips emails and due words`() {
        val handles = Aliases.extractMentionHandles("Hey @BlueOtter and @Sam, let's meet @today @3pm email a@b.com (@Alice)")
        assertEquals(listOf("blueotter", "sam", "alice"), handles)
    }

    @Test
    fun `authorForVault uses space alias without leaking real account`() {
        val real = CardAuthor("u1", "Real Name", "https://pic")
        val anonVault = Vault("v1", "Room", "u2", my_alias = "Blue Otter", my_alias_id = "anon:123")
        val normalVault = Vault("v2", "Room", "u1")
        assertEquals(CardAuthor("anon:123", "Blue Otter", null), Aliases.authorForVault(real, anonVault))
        assertEquals(real, Aliases.authorForVault(real, normalVault))
    }

    @Test
    fun `parseJoinToken handles full URLs and bare tokens`() {
        assertEquals("abcDEF123456", Aliases.parseJoinToken("https://notes.example.com/join/abcDEF123456"))
        assertEquals("abcDEF123456", Aliases.parseJoinToken("abcDEF123456"))
        assertNull(Aliases.parseJoinToken("short"))
    }
}
