import SwiftUI

struct WorkspaceIntegrationsView: View {
    @Environment(HarnessStore.self) private var store
    var selectedConnectionId: String? = nil
    @State private var connections: [ManagedIntegration] = []
    @State private var connectionError: String?
    private var representedIds: Set<String> { Set(connections.map(\.integrationId)) }
    @State private var scrolledToSelection = false
    @State private var fixing: WorkspaceIntegrationRecord?
    @State private var credential: WorkspaceCatalogItem?
    @State private var details: WorkspaceCatalogItem?
    @State private var creatingAgent = false
    @State private var showingError = false
    @State private var recovery: Recovery?
    @ScaledMetric(relativeTo: .footnote) private var statusHeight: CGFloat = 36

    private struct LoadIdentity: Hashable {
        let workspace: ObjectIdentifier
        let ready: Bool
    }

    private enum Recovery {
        case chat(WorkspaceIntegrationRecord, String, PersonalWorkspaceStore)
        case createAgent(PersonalWorkspaceStore)
    }

    var body: some View {
        ScrollViewReader { reader in
        List {
            if !store.usesPersonalWorkspace {
                Section {
                    Text("Connect a computer to check integration access.")
                    Button("Open Settings") { store.navigate(to: .settings) }
                }
            }
            ManagedIntegrationSections(connections: $connections, error: $connectionError)
                .id(ObjectIdentifier(store.personal))
            ForEach(WorkspaceIntegrationRecord.merged(with: store.personal.integrations).filter { !representedIds.contains($0.id) }) { record in
                let item = store.personal.integrations.first { $0.id == record.id }
                let status = WorkspaceIntegrationStatus(item: item, loaded: store.personal.integrationsLoaded, failed: !store.usesPersonalWorkspace || store.personal.integrationsError != nil)
                Section {
                    HStack(spacing: 14) {
                        Group {
                            if let icon = record.icon { Image(icon).resizable().scaledToFit() }
                            else { Image(systemName: "puzzlepiece.extension").resizable().scaledToFit() }
                        }
                        .frame(width: 28, height: 28)
                        .foregroundStyle(HarnessTokens.content)
                        .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item?.name ?? record.name).font(.headline).lineLimit(1)
                            Text(item?.category ?? record.category).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: status.symbol).foregroundStyle(.secondary)
                            .accessibilityLabel(status.label)
                    }
                    .padding(.vertical, 4)
                    Text(status.label).font(.footnote).foregroundStyle(.secondary)
                        .lineLimit(2).frame(height: statusHeight, alignment: .topLeading)
                    Button(status == .unavailable ? "Fix with agent" : status == .available ? "Manage" : "Check availability") {
                        if status == .unavailable { fixing = record }
                        else if status == .available, let item {
                            if item.driver == "http", item.auth != nil { credential = item }
                            else { details = item }
                        } else { Task { await store.personal.loadIntegrations(refresh: true) } }
                    }
                    .frame(minHeight: 44)
                    .disabled(status == .checking || !store.usesPersonalWorkspace)
                    .accessibilityIdentifier(status == .unavailable ? "integrations.fix.\(record.id)" : "integrations.manage.\(record.id)")
                }
            }
        }
        .onChange(of: representedIds) {
            if !scrolledToSelection, let selectedConnectionId, !representedIds.isEmpty {
                reader.scrollTo(selectedConnectionId, anchor: .top)
                scrolledToSelection = true
            }
        }
        .scrollContentBackground(.hidden)
        .background(HarnessTokens.background)
        .navigationTitle("Integrations")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if store.personal.integrationsError != nil {
                    Button { showingError = true } label: { Image(systemName: "exclamationmark.circle") }
                        .accessibilityLabel("Could not refresh integrations")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { Task { await store.personal.loadIntegrations(refresh: true) } } label: { Image(systemName: "arrow.clockwise") }
                    .disabled(store.personal.integrationsLoading)
                    .accessibilityLabel("Refresh catalog")
            }
        }
        .task(id: LoadIdentity(workspace: ObjectIdentifier(store.personal), ready: store.usesPersonalWorkspace)) {
            let workspace = store.personal
            connections = []
            connectionError = nil
            guard store.usesPersonalWorkspace else { return }
            await workspace.loadIntegrations()
            while !Task.isCancelled {
                await refreshRequests(workspace)
                try? await Task.sleep(for: .seconds(3))
            }
        }
        .refreshable {
            await store.personal.loadIntegrations(refresh: true)
            await refreshRequests(store.personal)
        }
        .sheet(item: $credential) { WorkspaceCredentialEditor(integration: $0) }
        .sheet(item: $details) { item in
            NavigationStack {
                Form {
                    Section {
                        Text(item.name).font(.headline)
                        if let category = item.category { Text(category).foregroundStyle(.secondary) }
                        if let description = item.description { Text(description) }
                        Text(WorkspaceIntegrationStatus.available.label).font(.footnote).foregroundStyle(.secondary)
                    }
                    if item.driver == "native" {
                        Section { Text("Manage this connection on your computer.") }
                    }
                }
                .navigationTitle(item.name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { details = nil } } }
            }
        }
        .sheet(isPresented: $creatingAgent) { WorkspaceAgentEditor() }
        .sheet(item: $fixing, onDismiss: finishChoosingAgent) { record in
            let workspace = store.personal
            WorkspaceAgentChooser(agents: workspace.agents) { agent in
                recovery = .chat(record, agent.id, workspace)
                fixing = nil
            } onCreate: {
                recovery = .createAgent(workspace)
                fixing = nil
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .alert("Could not load integrations", isPresented: $showingError) {
            Button("Retry") { Task { await store.personal.loadIntegrations(refresh: true) } }
            Button("Cancel", role: .cancel) { }
        } message: { Text("Try again to check the catalog. Your saved integrations are still available.") }
    }

    }

    private func refreshRequests(_ workspace: PersonalWorkspaceStore) async {
        let hostId = store.settings.pairedComputer?.hostId ?? store.settings.host?.hostId
        do {
            let next: [ManagedIntegration] = try await workspace.read("integrations.list")
            guard store.personal === workspace,
                  (store.settings.pairedComputer?.hostId ?? store.settings.host?.hostId) == hostId,
                  next.allSatisfy({ $0.hostId == hostId }) else { return }
            connections = next
            connectionError = nil
        } catch {
            guard store.personal === workspace else { return }
            connectionError = "Could not load integration requests. Check the computer connection and refresh."
        }
    }

    private func finishChoosingAgent() {
        guard let recovery else { return }
        self.recovery = nil
        switch recovery {
        case .createAgent(let workspace):
            guard store.personal === workspace else { return }
            creatingAgent = true
        case .chat(let record, let agentID, let workspace):
            guard store.personal === workspace, workspace.agents.contains(where: { $0.id == agentID }) else { return }
            prepareFix(record, agentID: agentID)
        }
    }

    private func prepareFix(_ record: WorkspaceIntegrationRecord, agentID: String) {
        let chat = WorkspaceChat.agent(agentID)
        let existing = store.personal.drafts[chat, default: ""]
        store.personal.drafts[chat] = existing.isEmpty ? record.fixPrompt : existing + "\n\n" + record.fixPrompt
        fixing = nil
        store.navigate(to: .workspaceChat(chat))
    }
}

private struct WorkspaceAgentChooser: View {
    @Environment(\.dismiss) private var dismiss
    let agents: [WorkspaceAgent]
    let onChoose: (WorkspaceAgent) -> Void
    let onCreate: () -> Void

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(agents) { agent in
                        Button { onChoose(agent) } label: {
                            HStack(spacing: 12) {
                                AgentAvatar(identity: agent.identity, size: 36)
                                Text(agent.name).foregroundStyle(HarnessTokens.content)
                                Spacer(minLength: 0)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .accessibilityIdentifier("integrations.agent.\(agent.id)")
                    }
                    if agents.isEmpty { Button("Create an agent", action: onCreate) }
                } footer: {
                    Text("Review the troubleshooting request in chat before sending it.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(HarnessTokens.background)
            .navigationTitle("Choose an agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}
