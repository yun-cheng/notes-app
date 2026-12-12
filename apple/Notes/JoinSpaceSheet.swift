import NotesKit
import SwiftUI

/// Preview and accept a space invite link (`/join/<token>`), supporting opt-in anonymous joining with a per-space alias.
/// Mirrors `src/ui/pages/join.tsx`.
struct JoinSpaceSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss

    let initialToken: String?

    @State private var linkInput = ""
    @State private var activeToken: String?
    @State private var preview: InviteLinkPreview?
    @State private var loading = false
    @State private var loadError: String?
    @State private var joining = false
    @State private var joinError: String?
    @State private var anonymous = false
    @State private var alias = ""

    private var cleanAlias: String? {
        anonymous ? Aliases.normalize(alias) : nil
    }

    private var handlePreview: String {
        cleanAlias.map(Aliases.mentionHandle) ?? ""
    }

    var body: some View {
        NavigationStack {
            Form {
                if activeToken == nil {
                    Section {
                        TextField("Paste invite link or code…", text: $linkInput)
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            #endif
                        Button("Check invite link") {
                            if let tok = Aliases.extractInviteToken(from: linkInput) {
                                activeToken = tok
                                Task { await loadPreview(token: tok) }
                            } else {
                                loadError = "Paste a valid /join/… link or invite code."
                            }
                        }
                        .disabled(linkInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    } header: {
                        Text("Invite link")
                    } footer: {
                        if let loadError {
                            Text(loadError).foregroundStyle(Theme.alert)
                        } else {
                            Text("Paste a link shared by a space’s owner or admin.")
                        }
                    }
                } else if loading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Checking invite link…").foregroundStyle(Theme.muted)
                        }
                    }
                } else if let loadError {
                    Section {
                        Label("Can’t join this space", systemImage: "exclamationmark.triangle")
                            .font(.headline)
                            .foregroundStyle(Theme.alert)
                        Text(loadError).foregroundStyle(Theme.muted)
                        Button("Try another link") {
                            activeToken = nil
                            self.loadError = nil
                        }
                    }
                } else if let preview {
                    Section {
                        HStack(spacing: 12) {
                            Image(systemName: (preview.encrypted || preview.membersNeedPin) ? "lock.fill" : "bubble.left.and.bubble.right.fill")
                                .font(.title2)
                                .foregroundStyle(Theme.accent)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(preview.vaultName).font(.headline)
                                Text("Invited by \(preview.inviterName) · \(preview.membersCount) \(preview.membersCount == 1 ? "member" : "members")")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                        LabeledContent("Access", value: preview.role == .viewer ? "Can view and comment" : "Can edit")
                        if let remaining = preview.remainingUses {
                            LabeledContent("Spots left", value: remaining == 1 ? "1 spot left" : "\(remaining) spots left")
                        }
                        if let exp = preview.expiresAt {
                            LabeledContent("Expires", value: Date(ms: exp).formatted(date: .abbreviated, time: .omitted))
                        }
                    }

                    if preview.allowAnonymous {
                        Section {
                            Toggle("Join anonymously with an alias", isOn: $anonymous)
                                .onChange(of: anonymous) { _, next in
                                    joinError = nil
                                    if next && alias.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                        alias = preview.suggestedAlias ?? Aliases.generate()
                                    }
                                }
                            if anonymous {
                                HStack {
                                    TextField("Your space alias", text: $alias)
                                        .onChange(of: alias) { _, _ in joinError = nil }
                                    Button("New alias") {
                                        let taken = Set(handlePreview.isEmpty ? [] : [handlePreview])
                                        alias = Aliases.generate(takenHandles: taken)
                                        joinError = nil
                                    }
                                    .buttonStyle(.bordered)
                                }
                                Text(
                                    handlePreview.isEmpty
                                        ? "Choose an alias between 2 and 32 characters (not a date word like today)."
                                        : "Your real name and email stay hidden here. Others see \(cleanAlias ?? alias) and can tag you with @\(handlePreview)."
                                )
                                .font(.caption)
                                .foregroundStyle(cleanAlias == nil ? Theme.alert : Theme.muted)
                            }
                        } header: {
                            Text("Anonymous join")
                        }
                    }

                    if preview.encrypted {
                        Section {
                            Text("This space is end-to-end encrypted. After joining, you’ll set your own PIN and ask the owner to let you in.")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    } else if preview.membersNeedPin {
                        Section {
                            Text("After joining, you’ll set a PIN of your own before seeing its entries.")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }

                    if let joinError {
                        Section {
                            Text(joinError).foregroundStyle(Theme.alert)
                        }
                    }

                    Section {
                        Button {
                            Task { await accept(preview) }
                        } label: {
                            if joining {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text("Joining…")
                                }
                            } else if anonymous, let cleanAlias {
                                Text("Join as \(cleanAlias)")
                            } else {
                                Text("Join “\(preview.vaultName)”")
                            }
                        }
                        .disabled(joining || (anonymous && cleanAlias == nil))
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Join space")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 380)
        #endif
        .task(id: initialToken) {
            if let tok = initialToken, !tok.isEmpty {
                activeToken = tok
                await loadPreview(token: tok)
            }
        }
    }

    private func loadPreview(token: String) async {
        loading = true
        loadError = nil
        joinError = nil
        preview = nil
        defer { loading = false }
        do {
            let info = try await model.api.previewInviteLink(token: token)
            preview = info
            if info.allowAnonymous {
                anonymous = true
                alias = info.suggestedAlias ?? Aliases.generate()
            } else {
                anonymous = false
                alias = ""
            }
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func accept(_ preview: InviteLinkPreview) async {
        guard let token = activeToken, !joining else { return }
        if anonymous && cleanAlias == nil {
            joinError = "Choose an alias between 2 and 32 characters (not a date word like today)."
            return
        }
        joining = true
        joinError = nil
        defer { joining = false }
        do {
            let res = try await model.api.acceptInviteLink(token: token, anonymous: anonymous, alias: cleanAlias)
            await model.sync?.sync()
            await model.caughtUp()
            if res.alreadyMember {
                model.say("You’re already in “\(res.vaultName)”")
            } else if res.anonymous == true, let a = res.alias, !a.isEmpty {
                model.say("Joined “\(res.vaultName)” as \(a)")
            } else {
                model.say("Joined “\(res.vaultName)”")
            }
            window.page = .journal(StreamFilter(vaultId: res.vaultId))
            dismiss()
        } catch {
            joinError = error.localizedDescription
        }
    }
}
