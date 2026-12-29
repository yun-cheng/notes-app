import CryptoKit
import NotesKit
import SwiftUI

/// Sharing one entry, as the web app's `ShareDialog`: where it is now; with people by email; with another vault's
/// members, after saying where it goes; and by a read-only link anyone can open. Each with how far they may go (view,
/// comment, edit). One in a private vault asks first, since whoever it's shared with reads it without the PIN.
struct SharePanel: View {
    @Environment(AppModel.self) private var model
    let id: String
    @State private var shares: CardShares?
    @State private var email = ""
    @State private var role: SharedCard.Role = .view
    @State private var vaultRole: SharedCard.Role = .view
    @State private var target = ""
    @State private var failed: String?
    @State private var expires = 0
    @State private var confirmed = false

    static let roles: [(SharedCard.Role, String)] = [(.view, "Can view"), (.comment, "Can comment"), (.edit, "Can edit")]

    private func people(_ n: Int) -> String { n == 1 ? "1 person" : "\(n) people" }

    var body: some View {
        let card = model.card(id)
        let home = card.flatMap { model.vault($0.vaultId) }
        let isPrivate = home?.isPrivate == true
        Form {
            if let home {
                Text("This card is in \(home.name)\((home.members ?? 1) > 1 ? " (\(people(home.members ?? 1)))" : ""). Sharing it doesn't share the cards it links to.")
                    .foregroundStyle(Theme.muted)
            }
            if home?.isEncrypted == true {
                // The server shares nothing from an encrypted vault; the web says only that it didn't work.
                Text("This entry is in an encrypted space, so it can be shared only by sharing the space.").foregroundStyle(Theme.muted)
            } else if let failed {
                Text(failed).foregroundStyle(Theme.alert)
            }
            if isPrivate && !confirmed && home?.isEncrypted != true {
                Section {
                    Text("This card is in a private space. Whoever you share it with can read it without your PIN.")
                    Button("I understand, continue") { confirmed = true }
                }
            }
            if shares != nil && (!isPrivate || confirmed) && home?.isEncrypted != true {
                Section("People") {
                    peopleInviteControls
                    ForEach(shares?.people ?? []) { person in
                        row(person.name.isEmpty ? person.email : person.name, detail: person.email, role: person.role) { remove("user", person.user_id) } change: { change(email: person.email, $0) }
                    }
                    ForEach(shares?.invites ?? [], id: \.email) { invite in
                        row(invite.email, detail: "invited, sees it after signing up", role: invite.role) { remove("invite", invite.email) } change: { change(email: invite.email, $0) }
                    }
                }
                let others = model.vaults.filter {
                    $0.id != card?.vaultId
                        && !$0.isEncrypted
                        && !$0.isReports(of: model.accountId)
                        && isWriteOrImportTarget($0, lockedVaults: model.lockedVaults)
                }
                if !others.isEmpty {
                    Section("A space's members") {
                        spaceShareControls(others: others)
                        if let chosen = others.first(where: { $0.id == target }) {
                            Text("This card is in \(home?.name ?? "its space")\(home?.members.map { " (\(people($0)))" } ?? ""). Share it with \(chosen.name)\(chosen.members.map { " (\(people($0)))" } ?? "")?")
                            Button("Share with \(chosen.name)") {
                                let name = chosen.name
                                changeVault(chosen.id, vaultRole, done: "Shared with \(name)")
                                target = ""
                            }
                            .prominentOnAccent()
                        }
                        ForEach(shares?.vaults ?? [], id: \.vault_id) { v in
                            // Only a vault the sharer is in can have its access changed by them; omit hidden locked vaults and mask disguised ones.
                            if let localVault = model.vault(v.vault_id) {
                                let isLocked = model.lockedVaults.contains(v.vault_id)
                                if !(localVault.hidden && isLocked) {
                                    let displayName = isLocked ? localVault.resolveLockedDisplay(locked: true).name : v.name
                                    row(displayName, detail: people(v.members), role: v.role) { remove("vault", v.vault_id) } change: { changeVault(v.vault_id, $0) }
                                }
                            } else {
                                HStack {
                                    VStack(alignment: .leading) { Text(v.name); Text(people(v.members)).font(.caption).foregroundStyle(Theme.muted) }
                                    Spacer()
                                    Text(Self.roles.first { $0.0 == v.role }?.1 ?? "").foregroundStyle(Theme.muted)
                                    Button("Remove") { remove("vault", v.vault_id) }
                                        .buttonStyle(.borderless)
                                        .foregroundStyle(Theme.alert)
                                }
                            }
                        }
                    }
                }
                Section {
                    HStack {
                        Picker("", selection: $expires) {
                            Text("Never expires").tag(0)
                            Text("Expires in 1 day").tag(1)
                            Text("Expires in 7 days").tag(7)
                            Text("Expires in 30 days").tag(30)
                        }
                        .labelsHidden()
                        Spacer()
                        Button("Create link") { run(done: "Link created") { try await $0.createLink(id, expiresInDays: expires == 0 ? nil : expires) } }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .tint(Theme.accent)
                    }
                    ForEach(shares?.links ?? [], id: \.token) { link in
                        let url = model.api.publicLink(link.token)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(url.absoluteString).font(.callout.monospaced()).textSelection(.enabled).lineLimit(1)
                            HStack {
                                Text(link.expires_at.map { "Until " + Date(ms: $0).formatted(date: .abbreviated, time: .omitted) } ?? "No expiry")
                                    .font(.caption).foregroundStyle(Theme.muted)
                                Spacer()
                                Button("Copy") { Clipboard.copy(url.absoluteString); model.say("Link copied") }
                                Button("Turn off") { run(done: "Link turned off") { try await $0.deleteLink(id, token: link.token) } }
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                } header: {
                    Text("Anyone with the link")
                } footer: {
                    Text("Read only. The link isn't listed anywhere, and you can turn it off.")
                }
            }
        }
        .themedForm()
        .inlineNavigationTitle("Share “\(card?.displayTitle ?? "")”")
        .task {
            confirmed = !isPrivate
            run(missing: "This card can't be shared until it has synced.") { try await $0.shares(id) }
        }
    }

    @ViewBuilder
    private var peopleInviteControls: some View {
        let emailField = TextField("Email address", text: $email).onSubmit(addPerson)
        let rolePicker = Picker("", selection: $role) { rolePickerOptions }.labelsHidden().fixedSize()
        let shareButton = Button("Share", action: addPerson)
            .prominentOnAccent()
            .disabled(email.trimmingCharacters(in: .whitespaces).isEmpty)
        #if os(iOS)
        VStack(alignment: .leading, spacing: 10) {
            emailField.keyboardType(.emailAddress).textInputAutocapitalization(.never)
            HStack {
                rolePicker
                Spacer()
                shareButton
            }
        }
        #else
        HStack {
            emailField.textFieldStyle(.roundedBorder)
            rolePicker
            shareButton
        }
        #endif
    }

    @ViewBuilder
    private func spaceShareControls(others: [Vault]) -> some View {
        let spaceOptions = Group {
            Text("Choose a space").tag("")
            ForEach(others) { v in Text(v.name + (v.members.map { " (\(people($0)))" } ?? "")).tag(v.id) }
        }
        #if os(iOS)
        Picker("Space", selection: $target) { spaceOptions }
        Picker("Access", selection: $vaultRole) { rolePickerOptions }
        #else
        HStack {
            Picker("", selection: $target) { spaceOptions }.labelsHidden()
            Picker("", selection: $vaultRole) { rolePickerOptions }.labelsHidden().fixedSize()
        }
        #endif
    }

    @ViewBuilder
    private var rolePickerOptions: some View {
        ForEach(Self.roles, id: \.0) { Text($0.1).tag($0.0) }
    }

    private func row(_ name: String, detail: String, role: SharedCard.Role, remove: @escaping () -> Void, change: @escaping (SharedCard.Role) -> Void) -> some View {
        HStack {
            VStack(alignment: .leading) {
                Text(name)
                Text(detail).font(.caption).foregroundStyle(Theme.muted)
            }
            Spacer()
            Picker("", selection: Binding(get: { role }, set: change)) { ForEach(Self.roles, id: \.0) { Text($0.1).tag($0.0) } }.labelsHidden().fixedSize()
            Button("Remove", action: remove)
                .buttonStyle(.borderless)
                .foregroundStyle(Theme.alert)
        }
    }

    private func addPerson() {
        let address = email.trimmingCharacters(in: .whitespaces)
        guard address.contains("@") else { return }
        run(onSuccess: { email = "" }) { [role] in try await $0.share(id, email: address, role: role) }
    }

    private func change(email: String, _ role: SharedCard.Role) { run { try await $0.share(id, email: email, role: role) } }
    private func changeVault(_ vaultId: String, _ role: SharedCard.Role, done: String? = nil) {
        run(done: done) { try await $0.share(id, vaultId: vaultId, role: role) }
        model.sync?.schedule(after: 0.5)
    }
    private func remove(_ type: String, _ target: String) {
        run { try await $0.unshare(id, type: type, target: target) }
        model.sync?.schedule(after: 0.5)
    }

    private func run(done: String? = nil, missing: String? = nil, onSuccess: @escaping () -> Void = {}, _ work: @escaping (ServerAPI) async throws -> CardShares) {
        let api = model.api
        Task {
            do {
                shares = try await work(api)
                failed = nil
                onSuccess()
                if let done { model.say(done) }
            } catch APIError.offline {
                failed = "Sharing needs a connection."
            } catch {
                failed = missing ?? "That didn't work. Try again."
            }
        }
    }
}

/// An entry's comments, as the web app's: written, resolved and deleted, sealed with its vault's key in an encrypted
/// vault.
struct CommentsSection: View {
    @Environment(AppModel.self) private var model
    let card: Card
    @State private var comments: [CardComment] = []
    @State private var draft = ""
    private var sealed: Bool { model.vault(card.vaultId)?.isEncrypted == true }
    /// The entry `comments` are of: an answer that comes after another one is opened isn't shown on it.
    @State private var shownFor = ""
    @State private var sending = false
    @State private var problem: String?
    @State private var showResolved = false

    private var canWrite: Bool { model.canComment(card) && !model.viewOnly && !card.deleted }
    private var canEdit: Bool { model.canEdit(card) && !card.deleted }

    private var key: SymmetricKey? { model.vault(card.vaultId)?.isEncrypted == true ? model.repo.keyring.key(card.vaultId) : nil }

    var body: some View {
        let open = comments.filter { $0.resolved_at == nil }
        let resolved = comments.filter { $0.resolved_at != nil }
        // As on the web: only where someone else can read them, or where some were written before.
        let shown = card.seq > 0 && (model.canComment(card) || !comments.isEmpty)
        Group {
        if shown {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Comments").font(.headline)
                Spacer()
                if !resolved.isEmpty { Button(showResolved ? "Hide resolved" : "\(resolved.count) resolved") { showResolved.toggle() }.buttonStyle(.borderless).font(.caption) }
            }
            ForEach(open + (showResolved ? resolved : [])) { comment in
                let own = Presence.isOwnAuthor(comment.author_id, accountId: model.accountId, vault: model.vault(card.vaultId))
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(comment.author).font(.caption.weight(.semibold))
                        Text(Date(ms: comment.created_at), format: .relative(presentation: .named)).font(.caption).foregroundStyle(Theme.muted)
                        Spacer()
                        if canEdit || (canWrite && own) {
                            Button(comment.resolved_at == nil ? "Resolve" : "Reopen") { Task { await run { try await $0.resolveComment(card.id, id: comment.id, resolved: comment.resolved_at == nil) } } }.foregroundStyle(Theme.accent)
                            Button("Delete", role: .destructive) { Task { await run { try await $0.deleteComment(card.id, id: comment.id) } } }.foregroundStyle(Theme.alert)
                        }
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    Text(text(comment)).foregroundStyle(comment.resolved_at == nil ? Theme.text : Theme.muted).textSelection(.enabled)
                }
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
            }
            if canWrite {
                HStack(alignment: .bottom, spacing: 4) {
                    TextField("Add a comment", text: $draft, axis: .vertical)
                        .textFieldStyle(.plain)
                        .lineLimit(1...5)
                        .disabled(sending)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.line))
                    let off = sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    Button { Task { await send() } } label: {
                        Text(sending ? "Sending…" : "Comment")
                            .fontWeight(.semibold)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 9)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(off ? Theme.muted.opacity(0.6) : Theme.accent)
                    .disabled(off)
                }
            }
            if let problem { Text(problem).font(.caption).foregroundStyle(Theme.alert) }
        }
        .padding(.top, 12)
        }
        }
        .task(id: card.id) {
            draft = Drafts.shared.get("comment", card.id)?.stringValue ?? ""
            comments = []
            problem = nil
            shownFor = card.id
            await run(failing: "Comments couldn't be loaded.") { try await $0.comments(card.id) }
        }
        .onChange(of: draft) { _, t in
            let keepLocal = sealed || model.vault(card.vaultId)?.isPrivate == true
            Drafts.shared.set("comment", card.id, t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : .string(t), onlyHere: keepLocal)
        }
    }

    private func text(_ comment: CardComment) -> String {
        guard VaultCrypto.isEncrypted(comment.body) else { return comment.body }
        guard let key else { return "Locked comment" }
        return VaultKeys.decryptComment(key, comment.body, cardId: card.id, vaultId: card.vaultId) ?? "A comment this key can't open"
    }

    private func send() async {
        guard !sending else { return }
        let written = draft
        let body = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return }
        let sealed: String
        if model.vault(card.vaultId)?.isEncrypted == true {
            guard let key, let s = try? VaultKeys.encryptComment(key, body, cardId: card.id, vaultId: card.vaultId) else {
                problem = "Unlock the space to comment in it."
                return
            }
            sealed = s
        } else {
            sealed = body
        }
        sending = true
        defer { sending = false }
        // Its words stay in the box, and kept, until the server has them.
        guard await run({ try await $0.addComment(card.id, body: sealed) }) else { return }
        if shownFor == card.id && draft == written { draft = "" }
        Drafts.shared.set("comment", card.id, nil)
    }

    @discardableResult
    private func run(failing: String = "That comment couldn't be saved.", _ work: (ServerAPI) async throws -> [CardComment]) async -> Bool {
        do {
            let got = try await work(model.api)
            if shownFor == card.id {
                comments = got
                problem = nil
            }
            model.sync?.schedule(after: 0.5)
            return true
        } catch {
            if shownFor == card.id, !(error is CancellationError) { problem = (error as? APIError) == .offline ? "Comments need a connection." : failing }
            return false
        }
    }
}
