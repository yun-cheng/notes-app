package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The web's `isNarrowed` cases. */
class NarrowedTest {
    @Test fun aSpaceIsNotAFilter() {
        // A space's own page is that space, not a filter to take off; across spaces, its Space chip is one.
        assertFalse(StreamFilter(vaultId = "v1").isNarrowed)
        assertTrue(StreamFilter(vaultId = "v1", tagId = "t1").isNarrowed)
        assertTrue(StreamFilter(vaultId = "v1", across = true).isNarrowed)
    }
}
