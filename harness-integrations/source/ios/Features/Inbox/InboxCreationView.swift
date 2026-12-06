import SwiftUI

enum InboxCreationKind: String, CaseIterable, Identifiable {
    case agent, team, automation
    var id: String { rawValue }
    var title: String { self == .agent ? "Personal agent" : rawValue.capitalized }
    var symbol: String {
        switch self {
        case .agent: "person.crop.square"
        case .team: "person.2"
        case .automation: "bolt"
        }
    }
}

struct InboxCreationView: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.dismiss) private var dismiss
    let kind: InboxCreationKind
    let onCreated: (String) -> Void
    @State private var name = ""
    @State private var description = ""
    @State private var members: Set<String> = []
    @State private var automation = InboxAutomation(agentID: "")
    @State private var time = Calendar.current.date(from: DateComponents(hour: 9, minute: 0)) ?? Date()

    private var canCreate: Bool {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        switch kind {
        case .agent: return true
        case .team: return !members.isEmpty
        case .automation:
            return !automation.agentID.isEmpty && !automation.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Name") {
                    TextField(kind == .team ? "Team name" : "Name", text: $name)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityIdentifier("inbox.create.name")
                }
                switch kind {
                case .agent:
                    Section("About your agent") {
                        TextField("Description", text: $description, axis: .vertical).lineLimit(3...6)
                    }
                case .team:
                    Section("Members") {
                        ForEach(inbox.agents) { agent in
                            Button {
                                if members.contains(agent.id) { members.remove(agent.id) } else { members.insert(agent.id) }
                            } label: {
                                HStack {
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
                            .accessibilityIdentifier("inbox.create.member.\(agent.id)")
                        }
                    }
                case .automation:
                    Section("Agent and task") {
                        Picker("Agent", selection: $automation.agentID) {
                            ForEach(inbox.agents) { Text($0.name).tag($0.id) }
                        }
                        TextField("What should the agent do?", text: $automation.prompt, axis: .vertical)
                            .lineLimit(3...8)
                            .accessibilityIdentifier("inbox.create.prompt")
                    }
                    Section {
                        Picker("Repeat", selection: $automation.frequency) {
                            ForEach(InboxAutomation.Frequency.allCases) { Text($0.title).tag($0) }
                        }
                        if automation.frequency == .interval {
                            Stepper("Every \(automation.intervalMinutes) minutes", value: $automation.intervalMinutes, in: 15...1440, step: 15)
                        } else {
                            DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                        }
                    } header: {
                        Text("Schedule")
                    } footer: {
                        Text("Save a draft here. Scheduling is managed on your computer. This draft does not run yet.")
                    }
                }
                if let error = inbox.persistenceError { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .navigationTitle("New \(kind == .agent ? "agent" : kind.rawValue)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(kind == .automation ? "Save draft" : "Create", action: create)
                        .disabled(!canCreate)
                        .accessibilityIdentifier("inbox.create.save")
                }
            }
            .onAppear { automation.agentID = inbox.agents.first?.id ?? "" }
        }
    }

    private func create() {
        let id: String?
        switch kind {
        case .agent:
            id = inbox.createAgent(name: name, description: description)
        case .team:
            id = inbox.createTeam(name: name, memberIDs: members)
        case .automation:
            automation.name = name
            automation.hour = Calendar.current.component(.hour, from: time)
            automation.minute = Calendar.current.component(.minute, from: time)
            id = inbox.createAutomation(automation)
        }
        if let id { onCreated(id) }
    }
}
