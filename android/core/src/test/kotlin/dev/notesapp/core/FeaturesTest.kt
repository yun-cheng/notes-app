package dev.notesapp.core

import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class FeaturesTest {
    @Test
    fun derivesActiveGoalsAndOverridesCleanly() {
        val allOn = FeatureFlags.defaultResolved()
        assertEquals(listOf("projects", "meetings", "templates", "private"), FeatureFlags.activeGoalsFromResolved(allOn))

        val simpleOverrides = FeatureFlags.overridesFromGoals(listOf("simple"))
        assertEquals(
            mapOf(
                FeatureFlags.BOARDS to false,
                FeatureFlags.PLANNING to false,
                FeatureFlags.MEETINGS to false,
                FeatureFlags.TEMPLATES to false,
                FeatureFlags.PRIVATE_SPACES to false,
            ),
            simpleOverrides,
        )
        assertEquals(listOf("simple"), FeatureFlags.activeGoalsFromResolved(simpleOverrides))

        val projectAndMeeting = FeatureFlags.overridesFromGoals(listOf("projects", "meetings"))
        assertTrue(projectAndMeeting[FeatureFlags.BOARDS] == true)
        assertTrue(projectAndMeeting[FeatureFlags.PLANNING] == true)
        assertTrue(projectAndMeeting[FeatureFlags.MEETINGS] == true)
        assertFalse(projectAndMeeting[FeatureFlags.TEMPLATES] == true)
        assertFalse(projectAndMeeting[FeatureFlags.PRIVATE_SPACES] == true)
    }

    @Test
    fun optimisticUpdateRespectsServerAllowedAndCallsKillSwitch() {
        val state = UserFeaturesState(
            resolved = FeatureFlags.defaultResolved() + mapOf(
                FeatureFlags.BOARDS to false,
                FeatureFlags.CALLS to false,
                FeatureFlags.MEETINGS to false,
            ),
            serverAllowed = FeatureFlags.defaultResolved() + mapOf(
                FeatureFlags.BOARDS to false,
                FeatureFlags.CALLS to false,
                FeatureFlags.MEETINGS to false,
            ),
            serverFlags = FeatureFlags.defaultServerFlags() + mapOf(
                FeatureFlags.BOARDS to "owner",
                FeatureFlags.CALLS to "off",
            ),
        )

        val next = FeatureFlags.applyOptimistic(
            state,
            overridesPatch = mapOf(
                FeatureFlags.BOARDS to true,
                FeatureFlags.MEETINGS to true,
                FeatureFlags.TEMPLATES to false,
                FeatureFlags.CALLS to true, // ignored — dev-only key
            ),
        )
        // Server-restricted keys stay false even if user tries to turn them on.
        assertFalse(next.isEnabled(FeatureFlags.BOARDS))
        assertFalse(next.isEnabled(FeatureFlags.CALLS))
        assertFalse(next.isEnabled(FeatureFlags.MEETINGS))
        // User-toggleable allowed key updates immediately.
        assertFalse(next.isEnabled(FeatureFlags.TEMPLATES))
        assertTrue(next.isEnabled(FeatureFlags.PLANNING))
        assertTrue(FeatureFlags.CALLS !in next.overrides)
    }

    @Test
    fun decodesServerPayloadWithExtraFieldsGracefully() {
        val parser = Json { ignoreUnknownKeys = true; coerceInputValues = true }
        val payload = """
            {
              "resolved": {"boards": false, "planning": true, "meetings": false, "templates": true, "private_spaces": true, "calls": true},
              "serverAllowed": {"boards": true, "planning": true, "meetings": false, "templates": true, "private_spaces": true, "calls": true},
              "serverFlags": {"boards": "on", "meetings": "off"},
              "overrides": {"boards": false},
              "goals": ["templates"]
            }
        """.trimIndent()
        val parsed = parser.decodeFromString(UserFeaturesState.serializer(), payload)
        assertFalse(parsed.isEnabled(FeatureFlags.BOARDS))
        assertTrue(parsed.isEnabled(FeatureFlags.PLANNING))
        assertFalse(parsed.isEnabled(FeatureFlags.MEETINGS))
        assertFalse(parsed.isServerAllowed(FeatureFlags.MEETINGS))
        assertTrue(parsed.isServerAllowed(FeatureFlags.BOARDS))
        assertEquals(listOf("templates"), parsed.goals)
    }
}
