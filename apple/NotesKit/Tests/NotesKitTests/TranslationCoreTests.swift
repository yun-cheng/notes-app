import Foundation
import Testing

@testable import NotesKit

@Suite struct TranslationCoreTests {
    private func makeCard(
        id: String = "c1",
        vaultId: String = "v1",
        title: String = "",
        text: String,
        authorId: String? = nil,
        createdAt: Int64 = 1000,
        sentTranslation: SentTranslation? = nil
    ) -> Card {
        var payload: [String: JSONValue] = [
            "type": "note",
            "title": .string(title),
            "content": Doc.fromText(text),
            "tags": .array([]),
            "createdAt": .int(createdAt),
        ]
        if let authorId {
            payload["author"] = CardAuthor(id: authorId, name: authorId).json
        }
        if let sentTranslation {
            payload["sentTranslation"] = sentTranslation.json
        }
        return Card(id: id, vaultId: vaultId, updatedAt: createdAt, deleted: false, seq: 1, payload: payload)
    }

    @Test func canonicalAndSkipLangMatching() {
        #expect(TranslationCore.canonicalLang("zh-TW") == "zh-Hant")
        #expect(TranslationCore.canonicalLang("zh_CN") == "zh-Hans")
        #expect(TranslationCore.canonicalLang("en-US") == "en")
        #expect(TranslationCore.sameLanguageCode("zh-TW", "zh-Hant"))
        #expect(!TranslationCore.sameLanguageCode("zh-Hans", "zh-Hant"))
        #expect(TranslationCore.sameLanguageTag("zh-Hans", "zh-Hant"))
        #expect(TranslationCore.matchesSkipLang("zh-TW", skip: ["zh-Hant", "en"]))
        #expect(!TranslationCore.matchesSkipLang("ja", skip: ["zh-Hant", "en"]))
        #expect(TranslationCore.languages.contains { $0.code == "zh-Hant" && $0.nativeLabel == "繁體中文" })
    }

    @Test func draftConfigAndSkipLangsRoundTrip() {
        let cfg = SpaceTranslateConfig(enabled: true, to: "zh-Hant", mode: .replace, sendEnabled: true, sendTo: "ja")
        let encoded = TranslationCore.encodeSpaceTranslate(cfg)
        let decoded = TranslationCore.parseSpaceTranslate(encoded, defaultTo: "en")
        #expect(decoded == cfg)

        let skip = TranslationCore.parseSkipLangsDraft(TranslationCore.encodeSkipLangsDraft(["zh-TW", "en-US", "zh-Hant"]))
        #expect(skip == ["zh-Hant", "en"])
    }

    @Test func scriptDetectionAndSendLanguageInference() {
        #expect(TranslationCore.detectScriptLanguage("おはようございます") == "ja")
        #expect(TranslationCore.detectScriptLanguage("안녕하세요") == "ko")
        #expect(TranslationCore.detectScriptLanguage("這是繁體中文測試") == "zh-Hant")
        #expect(TranslationCore.detectScriptLanguage("这是简体中文测试") == "zh-Hans")

        let c1 = makeCard(id: "c1", text: "こんにちは", authorId: "peer", createdAt: 2000)
        let c2 = makeCard(id: "c2", text: "Hello there", authorId: "me", createdAt: 3000)
        let inferred = TranslationCore.inferSendLanguage(
            cards: [c1, c2],
            replyToId: nil,
            accountId: "me",
            myAliasId: nil,
            readingTo: "en",
            detectedFrom: { _ in nil },
            fallback: "es"
        )
        #expect(inferred.code == "ja")
        #expect(inferred.inferred)
        #expect(inferred.source == "chat")
    }

    @Test func resolveBubbleTranslationAndEngineLabel() {
        let pieces = ["", "おはようございます"]
        let sent = SentTranslation(from: "ja", to: "en", pieces: ["", "Good morning"], source: "\nおはようございます", via: .server, sig: "sig-1")
        let res = TranslationCore.resolveBubbleTranslation(
            sentTranslation: sent,
            pieces: pieces,
            translation: nil,
            autoOn: true,
            targetTo: "en",
            mode: .bilingual,
            skipLangs: [],
            mine: false
        )
        #expect(res.done?.pieces == ["", "Good morning"])
        #expect(res.bilingual)
        #expect(res.skipAutoRequest)
        #expect(translationEngineLabel(.server) == "Gemma 4")
        #expect(translationEngineLabel(.device) == "Apple (on-device)")
    }

    @Test func repositoryPersistsAndClearsTranslationsAndSentTranslation() async throws {
        let repo = try Repository(path: ":memory:")
        let saved = SavedTranslation(
            cardId: "c1",
            source: "\nこんにちは",
            pieces: ["", "Hello"],
            from: "ja",
            to: "en",
            shown: true,
            auto: true,
            via: .server,
            savedAt: 1234
        )
        try await repo.putTranslation(saved)
        let listed = try await repo.listTranslations()
        #expect(listed == [saved])

        try await repo.deleteTranslations(["c1"])
        #expect((try await repo.listTranslations()).isEmpty)

        let sent = SentTranslation(from: "en", to: "ja", pieces: ["", "おはようございます"], source: "\nGood morning", via: .server)
        let entry = Entry(kind: .note, title: "", content: Doc.fromText("Good morning"), tags: [], sentTranslation: sent)
        let vault = Vault(id: "v1", name: "Main", owner_id: "u1", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false)
        let ctx = SaveContext(accountId: "u1", vaults: [vault], locked: [], index: CardIndex([]), sharedInto: [:])
        let result = try await repo.save([entry], SaveOptions(vaultId: "v1"), in: ctx)
        guard case .saved(let ids, _) = result, let id = ids.first else {
            Issue.record("Expected saved card")
            return
        }
        let stored = try await repo.card(id)
        #expect(stored?.sentTranslation == sent)
    }

    @Test func telegramToTextFormatsBilingualSentTranslation() {
        let sent = SentTranslation(from: "en", to: "ja", pieces: ["", "おはようございます"], source: "\nGood morning", via: .server)
        let card = makeCard(text: "Good morning", sentTranslation: sent)
        let tg = TelegramToText.fromCard(card)
        #expect(tg.text == "おはようございます\nGood morning")
        #expect(tg.entities.contains { $0.type == "messageEntityBlockquote" && $0.offset == "おはようございます\n".utf16.count && $0.length == "Good morning".utf16.count })
    }
}
