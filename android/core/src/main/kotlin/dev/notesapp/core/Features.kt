package dev.notesapp.core

import kotlinx.serialization.Serializable

/**
 * Shared feature flags & user feature toggles for Android, mirroring `src/domain/features.ts`.
 *
 * - 5 user-toggleable specialized features: boards, planning, meetings, templates, private_spaces.
 * - 5 developer-only kill switches: calls, ai_mcp, photo_ai, telegram_sync, integrations.
 * - Core everyday primitives (Journal, Notes/Todos, Photos, Links, Files, Map, Stickers, and
 *   simple Voice/Video calls) stay always on for users.
 * - Turning a feature off only hides UI entry points — never deletes data.
 */

@Serializable
data class UserFeaturesState(
    val resolved: Map<String, Boolean> = FeatureFlags.defaultResolved(),
    val serverAllowed: Map<String, Boolean> = FeatureFlags.defaultResolved(),
    val serverFlags: Map<String, String> = FeatureFlags.defaultServerFlags(),
    val overrides: Map<String, Boolean> = emptyMap(),
    val goals: List<String> = emptyList(),
) {
    fun isEnabled(key: String): Boolean {
        if (key == FeatureFlags.MEETINGS && resolved[FeatureFlags.CALLS] == false) return false
        return resolved[key] ?: true
    }

    fun isServerAllowed(key: String): Boolean {
        if (key == FeatureFlags.MEETINGS && serverAllowed[FeatureFlags.CALLS] == false) return false
        return serverAllowed[key] ?: true
    }
}

data class FeatureMeta(
    val key: String,
    val title: String,
    val description: String,
    val userToggleable: Boolean,
)

data class UsageGoal(
    val id: String,
    val label: String,
    val hint: String,
    val enables: List<String>,
)

object FeatureFlags {
    const val BOARDS = "boards"
    const val PLANNING = "planning"
    const val MEETINGS = "meetings"
    const val TEMPLATES = "templates"
    const val PRIVATE_SPACES = "private_spaces"

    const val CALLS = "calls"
    const val AI_MCP = "ai_mcp"
    const val PHOTO_AI = "photo_ai"
    const val TELEGRAM_SYNC = "telegram_sync"
    const val INTEGRATIONS = "integrations"

    val USER_KEYS: List<String> = listOf(BOARDS, PLANNING, MEETINGS, TEMPLATES, PRIVATE_SPACES)
    val DEV_KEYS: List<String> = listOf(CALLS, AI_MCP, PHOTO_AI, TELEGRAM_SYNC, INTEGRATIONS)
    val ALL_KEYS: List<String> = USER_KEYS + DEV_KEYS

    val USER_KEY_SET: Set<String> = USER_KEYS.toSet()

    val META: List<FeatureMeta> = listOf(
        FeatureMeta(BOARDS, "Project Boards", "Kanban board layout and tag-group columns for organizing work.", true),
        FeatureMeta(PLANNING, "Timeline & Planning", "Calendar and Timeline views in navigation and space layouts.", true),
        FeatureMeta(
            MEETINGS,
            "Meeting Tools",
            "Drop-in voice rooms, external guest links, screen sharing, captions, and host moderation. Simple voice & video calls always stay on.",
            true,
        ),
        FeatureMeta(TEMPLATES, "Templates", "Reusable note and checklist templates.", true),
        FeatureMeta(PRIVATE_SPACES, "Private & Encrypted Spaces", "PIN locks, end-to-end encryption recovery keys, and hidden spaces.", true),
        FeatureMeta(CALLS, "Voice & Video Calls (global)", "Developer kill switch for all voice and video calling.", false),
        FeatureMeta(AI_MCP, "AI & MCP Connector (global)", "Developer kill switch for MCP / AI app settings.", false),
        FeatureMeta(PHOTO_AI, "AI Photo Search (global)", "Developer kill switch for AI photo scanning and semantic search.", false),
        FeatureMeta(TELEGRAM_SYNC, "Telegram Live Sync (global)", "Off stops every app writing to Telegram, within minutes: new messages, edits, reactions and deletes.", false),
        FeatureMeta(INTEGRATIONS, "External Integrations (global)", "Developer kill switch for Notion, Google Photos, and Calendar sync.", false),
    )

    val USAGE_GOALS: List<UsageGoal> = listOf(
        UsageGoal("simple", "Simple notes & chat", "Keep it calm — hides boards, timeline, meeting tools, templates, and locks", emptyList()),
        UsageGoal("projects", "Projects & planning", "Project Boards, Calendar & Timeline", listOf(BOARDS, PLANNING)),
        UsageGoal("meetings", "Team meetings", "Screen sharing, guest call links, voice rooms & moderation", listOf(MEETINGS)),
        UsageGoal("templates", "Reusable templates", "Checklists and repeat note templates", listOf(TEMPLATES)),
        UsageGoal("private", "Private & locked spaces", "PIN locks, end-to-end encryption & hidden spaces", listOf(PRIVATE_SPACES)),
    )

    fun defaultResolved(): Map<String, Boolean> = ALL_KEYS.associateWith { true }
    fun defaultServerFlags(): Map<String, String> = ALL_KEYS.associateWith { "on" }
    fun defaultState(): UserFeaturesState = UserFeaturesState()

    /** Derives active usage goals directly from effective feature booleans (mirrors Web `activeGoalsFromResolved`). */
    fun activeGoalsFromResolved(resolved: Map<String, Boolean>): List<String> {
        val active = mutableListOf<String>()
        for (goal in USAGE_GOALS) {
            if (goal.id == "simple") continue
            if (goal.enables.isNotEmpty() && goal.enables.all { resolved[it] != false }) {
                active.add(goal.id)
            }
        }
        if (active.isEmpty() && USER_KEYS.all { resolved[it] == false }) {
            return listOf("simple")
        }
        return active
    }

    /** Computes user overrides for all 5 user-toggleable keys from selected usage goals. */
    fun overridesFromGoals(goals: List<String>): Map<String, Boolean> {
        val enabled = mutableSetOf<String>()
        for (id in goals) {
            USAGE_GOALS.firstOrNull { it.id == id }?.enables?.forEach { enabled.add(it) }
        }
        return USER_KEYS.associateWith { it in enabled }
    }

    /** Applies an optimistic user toggle/goal patch while respecting server developer restrictions. */
    fun applyOptimistic(
        current: UserFeaturesState,
        overridesPatch: Map<String, Boolean>? = null,
        goalsPatch: List<String>? = null,
    ): UserFeaturesState {
        val mergedOverrides = current.overrides.toMutableMap()
        overridesPatch?.forEach { (k, v) -> if (k in USER_KEY_SET) mergedOverrides[k] = v }

        val nextResolved = current.resolved.toMutableMap()
        for (key in USER_KEYS) {
            if (current.isServerAllowed(key)) {
                nextResolved[key] = mergedOverrides[key] != false
            } else {
                nextResolved[key] = false
            }
        }
        if (nextResolved[CALLS] == false) nextResolved[MEETINGS] = false

        val nextGoals = goalsPatch ?: activeGoalsFromResolved(nextResolved)
        return current.copy(
            resolved = nextResolved,
            overrides = mergedOverrides,
            goals = nextGoals,
        )
    }
}
