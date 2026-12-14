import Foundation
import Testing

@testable import NotesKit

@Suite struct FeaturesTests {
    @Test func defaultStateEnablesAllFeatures() {
        let state = FeatureFlags.defaultState()
        for key in FeatureFlags.allKeys {
            #expect(state.isEnabled(key))
            #expect(state.isServerAllowed(key))
        }
        #expect(FeatureFlags.userKeys.count == 5)
        #expect(FeatureFlags.devKeys.count == 5)
    }

    @Test func activeGoalsDerivedFromResolvedState() {
        let allOn = FeatureFlags.defaultResolved()
        #expect(FeatureFlags.activeGoalsFromResolved(allOn) == ["projects", "meetings", "templates", "private"])

        var allOff = allOn
        for key in FeatureFlags.userKeys {
            allOff[key] = false
        }
        #expect(FeatureFlags.activeGoalsFromResolved(allOff) == ["simple"])

        var partial = allOn
        partial[FeatureFlags.boards] = false
        partial[FeatureFlags.planning] = false
        #expect(FeatureFlags.activeGoalsFromResolved(partial) == ["meetings", "templates", "private"])
    }

    @Test func overridesFromGoalsMapsSimpleAndMultiSelect() {
        let simple = FeatureFlags.overridesFromGoals(["simple"])
        #expect(simple == [
            FeatureFlags.boards: false,
            FeatureFlags.planning: false,
            FeatureFlags.meetings: false,
            FeatureFlags.templates: false,
            FeatureFlags.privateSpaces: false,
        ])

        let projectsAndMeetings = FeatureFlags.overridesFromGoals(["projects", "meetings"])
        #expect(projectsAndMeetings == [
            FeatureFlags.boards: true,
            FeatureFlags.planning: true,
            FeatureFlags.meetings: true,
            FeatureFlags.templates: false,
            FeatureFlags.privateSpaces: false,
        ])
    }

    @Test func callsKillSwitchCascadesToMeetings() {
        var resolved = FeatureFlags.defaultResolved()
        resolved[FeatureFlags.calls] = false
        resolved[FeatureFlags.meetings] = true
        var serverAllowed = FeatureFlags.defaultResolved()
        serverAllowed[FeatureFlags.calls] = false

        let state = UserFeaturesState(resolved: resolved, serverAllowed: serverAllowed)
        #expect(!state.isEnabled(FeatureFlags.calls))
        #expect(!state.isEnabled(FeatureFlags.meetings))
        #expect(!state.isServerAllowed(FeatureFlags.meetings))
    }

    @Test func optimisticUpdateRespectsServerAllowedAndIgnoresDevKeys() {
        var serverAllowed = FeatureFlags.defaultResolved()
        serverAllowed[FeatureFlags.boards] = false
        var resolved = FeatureFlags.defaultResolved()
        resolved[FeatureFlags.boards] = false

        let initial = UserFeaturesState(resolved: resolved, serverAllowed: serverAllowed)
        let next = FeatureFlags.applyOptimistic(
            current: initial,
            overridesPatch: [
                FeatureFlags.boards: true,
                FeatureFlags.planning: false,
                FeatureFlags.calls: false,
            ],
            goalsPatch: ["meetings"]
        )
        #expect(!next.isEnabled(FeatureFlags.boards))
        #expect(!next.isEnabled(FeatureFlags.planning))
        #expect(next.isEnabled(FeatureFlags.calls))
        #expect(next.overrides[FeatureFlags.calls] == nil)
        #expect(next.goals == ["meetings"])
    }

    @Test func decodesServerResponseAndPartialPayloadGracefully() throws {
        let json = """
        {
          "resolved": { "boards": false, "planning": true, "meetings": false, "templates": true, "private_spaces": true, "calls": true, "ai_mcp": true, "photo_ai": false, "telegram_sync": true, "integrations": true },
          "serverAllowed": { "boards": true, "planning": true, "meetings": true, "templates": true, "private_spaces": true, "calls": true, "ai_mcp": true, "photo_ai": false, "telegram_sync": true, "integrations": true },
          "serverFlags": { "photo_ai": "off" },
          "overrides": { "boards": false, "meetings": false },
          "goals": ["templates", "private"]
        }
        """
        let decoded = try JSONDecoder().decode(UserFeaturesState.self, from: Data(json.utf8))
        #expect(!decoded.isEnabled(FeatureFlags.boards))
        #expect(decoded.isEnabled(FeatureFlags.planning))
        #expect(!decoded.isEnabled(FeatureFlags.photoAi))
        #expect(!decoded.isServerAllowed(FeatureFlags.photoAi))
        #expect(decoded.goals == ["templates", "private"])

        let emptyDecoded = try JSONDecoder().decode(UserFeaturesState.self, from: Data("{}".utf8))
        #expect(emptyDecoded.isEnabled(FeatureFlags.boards))
        #expect(emptyDecoded.isServerAllowed(FeatureFlags.boards))
    }
}
