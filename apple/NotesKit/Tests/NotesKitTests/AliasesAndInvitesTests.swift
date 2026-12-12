import Foundation
import Testing

@testable import NotesKit

@Suite struct AliasesAndInvitesTests {
    @Test func mentionHandleAndAliasValidation() {
        #expect(Aliases.mentionHandle("Blue Otter") == "BlueOtter")
        #expect(Aliases.mentionHandle("  Sam's  Cat! ") == "SamsCat")
        #expect(Aliases.mentionHandle("") == "")

        #expect(Aliases.normalize("  Blue   Otter ") == "Blue Otter")
        #expect(Aliases.normalize("a") == nil) // too short
        #expect(Aliases.normalize("today") == nil) // reserved due word
        #expect(Aliases.normalize("friday") == nil)
        #expect(Aliases.normalize("weekly") == nil)
        #expect(Aliases.normalize("3pm") == nil)
        #expect(Aliases.normalize("everyone") == nil)
        #expect(Aliases.normalize(String(repeating: "x", count: 40)) == nil) // too long

        let generated = Aliases.generate(takenHandles: ["blueotter"], startAdj: 1, startAnimal: 7)
        #expect(Aliases.mentionHandle(generated).lowercased() != "blueotter")
        #expect(Aliases.normalize(generated) != nil)
    }

    @Test func mentionExtractionExcludesEmailsAndDueWords() {
        let text = "Hey @BlueOtter and (@Sam), ping test@example.com @today @3pm @weekly and @BlueOtter again!"
        let handles = Aliases.extractMentionHandles(from: text)
        #expect(handles == ["blueotter", "sam"])
    }

    @Test func authorForVaultUsesAnonymousAlias() {
        let me = CardAuthor(id: "u1", name: "Alice", picture: "https://example.com/a.jpg")
        let normal = Vault(
            id: "v1", name: "Normal", owner_id: "u1", lock: .none, ai_access: .off,
            created_at: 1000, pin: nil, hidden: false, role: .owner, members: 2,
            encryption: nil, waiting: nil, members_need_pin: nil, withheld: nil
        )
        #expect(Aliases.authorForVault(me, vault: normal) == me)

        var anon = normal
        anon.my_alias = "Silver Fox"
        anon.my_alias_id = "anon:xyz"
        let stamped = Aliases.authorForVault(me, vault: anon)
        #expect(stamped?.id == "anon:xyz")
        #expect(stamped?.name == "Silver Fox")
        #expect(stamped?.picture == nil)
    }

    @Test func deepLinksAndTrailRedaction() {
        let site = URL(string: "https://notes.example.com")!
        let joinURL = Aliases.inviteLinkURL(site: site, token: "tok_AbC12345")
        #expect(joinURL.absoluteString == "https://notes.example.com/join/tok_AbC12345")
        #expect(Aliases.parseDeepLink(joinURL) == .join(token: "tok_AbC12345"))
        #expect(Aliases.parseDeepLink(URL(string: "notesapp://join/tok_AbC12345")!) == .join(token: "tok_AbC12345"))
        #expect(Aliases.extractInviteToken(from: joinURL.absoluteString) == "tok_AbC12345")
        #expect(Aliases.extractInviteToken(from: "tok_AbC12345") == "tok_AbC12345")

        let entryURL = Aliases.directEntryURL(site: site, cardId: "card-99")
        #expect(entryURL.absoluteString == "https://notes.example.com/journal/card-99")
        #expect(Aliases.parseDeepLink(entryURL) == .entry(id: "card-99"))
        #expect(Aliases.parseDeepLink(URL(string: "notesapp://journal/card-99")!) == .entry(id: "card-99"))

        let redacted = Trail.plainWords("Opened https://notes.example.com/join/secretToken_99 failed")
        #expect(!redacted.contains("secretToken_99"))
        #expect(redacted.contains("/join/[redacted]"))
    }
}
