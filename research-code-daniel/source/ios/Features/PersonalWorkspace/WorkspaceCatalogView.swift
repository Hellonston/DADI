import SwiftUI

struct WorkspaceCatalogView: View {
    @Environment(HarnessStore.self) private var store
    let zone: WorkspaceZone
    @State private var editingSchedule: WorkspaceSchedule?
    @State private var creating = false
    @State private var error: String?
    @State private var busy = false
    @State private var confirmation: WorkspaceSchedule?
    @State private var configuringBackground = false
    @State private var backgroundReady = false

    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(HarnessTokens.danger) }
            if zone == .automations {
                ForEach(store.personal.schedules) { schedule in
                    Section {
                        Button { editingSchedule = schedule } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(schedule.name).font(.headline)
                                Text("\(schedule.cron) · \(schedule.timezone)").font(.footnote).foregroundStyle(.secondary)
                                Text(schedule.enabled ? schedule.lastRunStatus ?? "Scheduled" : "Paused").font(.caption).foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        HStack {
                            Button(schedule.enabled ? "Pause" : "Resume") { Task { await scheduleAction(schedule.enabled ? "pause" : "resume", schedule) } }
                            Spacer()
                            Button("Run now") { confirmation = schedule }
                            Menu {
                                Button("Edit") { editingSchedule = schedule }
                                Button("Delete", role: .destructive) { Task { await scheduleAction("remove", schedule) } }
                            } label: { Image(systemName: "ellipsis").frame(width: 44, height: 44) }
                            .accessibilityLabel("Automation options")
                        }
                        .buttonStyle(.borderless)
                    }
                }
                Section("Computer") {
                    Button(backgroundReady ? "Background host ready" : "Run automations while Harness is closed") { configuringBackground = true }
                        .disabled(backgroundReady)
                }
                if store.personal.schedules.isEmpty { empty("No automations", "Schedule an agent to work at a set time.") }
            } else {
                let items = store.personal.skills
                ForEach(items, id: \.reference) { item in
                    DisclosureGroup {
                        Text("Revision \(item.revision)").font(.caption).foregroundStyle(.secondary)
                        if let description = item.description { Text(description).font(.subheadline) }
                        if let capabilities = item.capabilities { Text(capabilities.joined(separator: ", ")).font(.footnote) }
                        Text("Select this capability in an agent’s settings.").font(.footnote).foregroundStyle(.secondary)
                    } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(item.name).font(.headline)
                            if let category = item.category { Text(category).font(.footnote).foregroundStyle(.secondary) }
                        }
                    }
                }
                if items.isEmpty { empty("No skills", "Create a skill or import one from your computer.") }
            }
        }
        .disabled(busy || !store.usesPersonalWorkspace)
        .scrollContentBackground(.hidden)
        .background(HarnessTokens.background)
        .navigationTitle(zone.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { creating = true } label: { Image(systemName: "plus") }.accessibilityLabel(zone == .skills ? "Add skill" : "New automation")
            }
        }
        .task(id: store.usesPersonalWorkspace) {
            if store.usesPersonalWorkspace { await reload() }
        }
        .refreshable { await reload() }
        .sheet(isPresented: $creating) {
            if zone == .skills { WorkspaceSkillEditor() } else { WorkspaceScheduleEditor() }
        }
        .sheet(item: $editingSchedule) { WorkspaceScheduleEditor(schedule: $0) }
        .onChange(of: creating) { _, value in if !value { Task { await reload() } } }
        .confirmationDialog("Enable background automations?", isPresented: $configuringBackground, titleVisibility: .visible) {
            Button("Enable background host") {
                Task {
                    busy = true
                    defer { busy = false }
                    do {
                        try await store.personal.perform("background.install", [:])
                        backgroundReady = true
                    } catch { self.error = error.localizedDescription }
                }
            }
        } message: { Text("Your computer will run enabled schedules while the Harness app is closed.") }
        .confirmationDialog("Run this automation now?", isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }), titleVisibility: .visible) {
            if let schedule = confirmation {
                Button("Run \(schedule.name)") { Task { await scheduleAction("run", schedule) } }
            }
        } message: { Text("This starts real agent work on your computer.") }
    }

    private func empty(_ title: String, _ message: String) -> some View {
        ContentUnavailableView(title, systemImage: zone.symbol, description: Text(message)).listRowBackground(Color.clear)
    }

    private func reload() async {
        do {
            if zone == .automations { store.personal.schedules = try await store.personal.read("schedules.list") }
            else { store.personal.skills = try await store.personal.read("catalog.skills") }
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func scheduleAction(_ action: String, _ schedule: WorkspaceSchedule) async {
        busy = true
        defer { busy = false }
        do {
            try await store.personal.perform("schedules.\(action)", ["id": .string(schedule.id)])
            await reload()
        } catch { self.error = error.localizedDescription }
    }
}

struct WorkspaceSkillEditor: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var importing = false
    @State private var name = ""
    @State private var id = ""
    @State private var revision = "1"
    @State private var projectID = ""
    @State private var source = ""
    @State private var content = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Toggle("Import existing skill", isOn: $importing)
                TextField("Name", text: $name)
                TextField("Skill ID", text: $id).autocorrectionDisabled().textInputAutocapitalization(.never)
                TextField("Revision", text: $revision).autocorrectionDisabled()
                Picker("Project", selection: $projectID) {
                    Text("Choose a project").tag("")
                    ForEach(store.projects.projects) { Text($0.name).tag($0.id) }
                }
                TextField(importing ? "Skill folder on computer" : "SKILL.md path on computer", text: $source).autocorrectionDisabled().textInputAutocapitalization(.never)
                if !importing { TextField("Skill instructions", text: $content, axis: .vertical).lineLimit(8...20) }
                Text("Choose a path inside this project. New skills require an existing parent folder.").font(.footnote).foregroundStyle(.secondary)
                if let error { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .navigationTitle(importing ? "Import skill" : "New skill")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }.disabled(busy || name.isEmpty || id.isEmpty || source.isEmpty || projectID.isEmpty || (!importing && content.isEmpty))
                }
            }
            .task { projectID = store.currentProject?.id ?? "" }
        }
    }

    private func save() async {
        busy = true
        defer { busy = false }
        do {
            var input: [String: JSONValue] = ["id": .string(id), "revision": .string(revision), "name": .string(name), "projectId": .string(projectID), "source": .string(source)]
            if !importing { input["content"] = .string(content) }
            try await store.personal.perform(importing ? "skills.import" : "skills.create", input)
            try await store.personal.loadCatalogs()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

struct WorkspaceCredentialEditor: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let integration: WorkspaceCatalogItem
    @State private var workerID = ""
    @State private var accountID = "default"
    @State private var secret = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Picker("Agent", selection: $workerID) {
                    Text("Choose an agent").tag("")
                    ForEach(store.personal.agents.filter { $0.integrations.contains(integration.reference) }) { Text($0.name).tag($0.id) }
                }
                TextField("Account ID", text: $accountID).autocorrectionDisabled().textInputAutocapitalization(.never)
                SecureField("Credential", text: $secret).autocorrectionDisabled().textInputAutocapitalization(.never)
                Text("The credential stays in your computer’s secure storage. Enable this integration in the agent’s settings first.").font(.footnote).foregroundStyle(.secondary)
                if let error { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .navigationTitle(integration.name)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Connect") {
                        Task {
                            busy = true
                            defer { busy = false }
                            do {
                                guard let ref = integration.auth?.vaultRef else { return }
                                try await store.personal.perform("credentials.store", ["workerId": .string(workerID), "integrationId": .string(integration.id), "accountId": .string(accountID), "secretRef": .string(ref), "secret": .string(secret)])
                                secret = ""
                                dismiss()
                            } catch { self.error = error.localizedDescription }
                        }
                    }.disabled(busy || workerID.isEmpty || secret.isEmpty || accountID.isEmpty)
                }
            }
            .task { await store.personal.refresh() }
        }
    }
}
