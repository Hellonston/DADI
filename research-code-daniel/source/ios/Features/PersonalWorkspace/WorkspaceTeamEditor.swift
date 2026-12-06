import SwiftUI

struct WorkspaceTeamEditor: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let team: WorkspaceTeam?
    @State private var name: String
    @State private var members: Set<String>
    @State private var error: String?
    @State private var isSaving = false
    @State private var confirmingArchive = false

    private var availableMembers: Set<String> { members.intersection(store.personal.agents.map(\.id)) }

    init(team: WorkspaceTeam? = nil) {
        self.team = team
        _name = State(initialValue: team?.name ?? "")
        _members = State(initialValue: Set(team?.memberIds ?? []))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Team name", text: $name).autocorrectionDisabled().textInputAutocapitalization(.never)
                }
                Section {
                    if store.personal.agents.isEmpty { Text("Create an agent before creating a team.").foregroundStyle(.secondary) }
                    ForEach(store.personal.agents) { agent in
                        Button {
                            if members.contains(agent.id) { members.remove(agent.id) } else { members.insert(agent.id) }
                        } label: {
                            HStack {
                                AgentAvatar(identity: agent.identity, size: 30)
                                Text(agent.name)
                                Spacer()
                                Image(systemName: members.contains(agent.id) ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(members.contains(agent.id) ? HarnessTokens.accent : HarnessTokens.content50)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(members.contains(agent.id) ? .isSelected : [])
                        .accessibilityIdentifier("team.member.\(agent.id)")
                    }
                } header: { Text("Agents") } footer: {
                    Text("Each message runs once with every selected agent. Member changes apply to future messages.")
                }
                if let team {
                    Section {
                        Button(team.paused ? "Resume team" : "Pause team") {
                            Task { await change("teams.pause", ["teamId": .string(team.id), "paused": .bool(!team.paused)]) }
                        }
                        Button("Archive team", role: .destructive) { confirmingArchive = true }
                    }
                }
                if let error { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .navigationTitle(team == nil ? "New team" : "Edit team")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(isSaving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "Saving…" : "Save") { Task { await save() } }
                        .disabled(isSaving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || availableMembers.isEmpty || availableMembers.count > 20)
                }
            }
            .task { await store.personal.refresh() }
            .confirmationDialog("Archive this team? Pending work will stop. Conversation history stays on your computer.", isPresented: $confirmingArchive, titleVisibility: .visible) {
                Button("Archive team", role: .destructive) {
                    if let team { Task { await change("teams.archive", ["teamId": .string(team.id)]) } }
                }
            }
        }
    }

    private func save() async {
        var input: [String: JSONValue] = ["name": .string(name), "memberIds": .array(availableMembers.sorted().map(JSONValue.string))]
        if let team { input["teamId"] = .string(team.id) }
        await change(team == nil ? "teams.create" : "teams.configure", input)
    }

    private func change(_ action: String, _ input: [String: JSONValue]) async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            try await store.personal.perform(action, input)
            await store.personal.refresh()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
