package dev.notesapp.core

/** Picking one space among many, to forward or save an entry to, as the web's `SpacePickerDialog.tsx`. */
object SpacePicker {
    data class Tab(val id: String, val label: String, val count: Int)

    private val KINDS = setOf(FolderTab.SHARED, FolderTab.PERSONAL)

    /** All, then only what narrows it: Shared and Personal where there are both, and the folders holding any of them. */
    fun tabs(spaces: List<Vault>, folders: List<ChatFolder>): List<Tab> {
        val counted = FolderTab.tabs(spaces, folders).filter { it.id != FolderTab.FEEDS }
            .map { Tab(it.id, it.label, FolderTab.spaces(it.id, spaces, folders).size) }
        val bothKinds = counted.count { it.id in KINDS && it.count > 0 } == 2
        return counted.filter { it.id == FolderTab.ALL || (if (it.id in KINDS) bothKinds else it.count > 0) }
    }

    /** The spaces in a folder whose names hold the words, the latest pinned first and the rest in the order given. */
    fun shown(spaces: List<Vault>, folder: String, folders: List<ChatFolder>, query: String): List<Vault> {
        val words = query.trim().lowercase()
        return FolderTab.spaces(folder, spaces, folders)
            .filter { words.isEmpty() || words in it.name.lowercase() }
            .sortedByDescending { it.pinned_at ?: 0 }
    }

    /** The line under a space's name. */
    fun about(space: Vault): String {
        val members = space.members ?: 1
        return listOfNotNull(
            "Pinned".takeIf { (space.pinned_at ?: 0) > 0 },
            if (members > 1) "Shared · $members members" else "Personal",
            "Encrypted".takeIf { space.isEncrypted },
        ).joinToString(" · ")
    }
}
