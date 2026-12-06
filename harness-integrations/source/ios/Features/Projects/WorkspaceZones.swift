import SwiftUI

enum WorkspaceZone: String, CaseIterable, Identifiable {
    case automations, integrations, skills
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
    var symbol: String {
        switch self {
        case .automations: "bolt"
        case .integrations: "puzzlepiece.extension"
        case .skills: "square.stack.3d.up"
        }
    }
}

struct WorkspaceZonesBar: View {
    @Environment(HarnessStore.self) private var store

    var body: some View {
        HStack(spacing: 8) {
            ForEach(WorkspaceZone.allCases) { zone in
                Button { store.navigate(to: .workspaceZone(zone)) } label: {
                    Label(zone.title, systemImage: zone.symbol)
                        .font(.footnote.weight(.medium))
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("workspace.zone.\(zone.rawValue)")
            }
        }
        .foregroundStyle(HarnessTokens.content)
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
    }
}

struct WorkspaceZoneView: View {
    @Environment(HarnessStore.self) private var store
    @Environment(InboxStore.self) private var inbox
    let zone: WorkspaceZone
    @State private var creatingAutomation = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                switch zone {
                case .automations:
                    automationDrafts
                    computerAutomations
                case .integrations:
                    ContentUnavailableView("Integrations", systemImage: zone.symbol, description: Text("Manage integrations on your computer. Mobile integration access is not available yet."))
                    if store.isDemo { pairingButton }
                case .skills:
                    ContentUnavailableView("Skills", systemImage: zone.symbol, description: Text("Your skills will have a home here. Mobile support is coming later."))
                }
            }
            .frame(maxWidth: 780)
            .frame(maxWidth: .infinity)
            .padding(20)
        }
        .background(HarnessTokens.background)
        .navigationTitle(zone.title)
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("workspace.zone-page.\(zone.rawValue)")
        .toolbar {
            if zone == .automations {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { creatingAutomation = true } label: { Image(systemName: "plus") }
                        .accessibilityLabel("New automation")
                        .accessibilityIdentifier("automation.new")
                }
            }
        }
        .sheet(isPresented: $creatingAutomation) {
            InboxCreationView(kind: .automation) { id in
                creatingAutomation = false
                openConversation(id)
            }
        }
    }

    private var automationDrafts: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Drafts").font(.headline)
            Text("Saved on this iPhone. Drafts do not run until scheduling is available on your computer.")
                .font(.subheadline).foregroundStyle(HarnessTokens.content50)
            ForEach(inbox.automations) { automation in
                Button { openConversation(automation.id) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "bolt")
                        VStack(alignment: .leading, spacing: 4) {
                            Text(automation.name).font(.subheadline.weight(.medium))
                            Text(automation.scheduleLabel).font(.footnote).foregroundStyle(HarnessTokens.content50)
                        }
                        Spacer(minLength: 0)
                        Text("Draft").font(.caption).foregroundStyle(HarnessTokens.content50)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .harnessCard()
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("automation.draft.\(automation.id)")
            }
        }
        .foregroundStyle(HarnessTokens.content)
    }

    private var computerAutomations: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("On your computer").font(.headline).foregroundStyle(HarnessTokens.content)
            if store.isDemo {
                pairingButton
            } else if let project = store.currentProject {
                Text(project.name).font(.subheadline).foregroundStyle(HarnessTokens.content50)
                if store.supports("automation.v1") {
                    AutomationsFeatureView(projectId: project.id)
                } else {
                    FeatureUnavailableCard()
                }
            } else {
                Button("Choose a project") { store.navigate(to: .projects) }.frame(minHeight: 44)
            }
        }
    }

    private var pairingButton: some View {
        Button("Pair a computer") { store.navigate(to: .pairing) }
            .frame(maxWidth: .infinity, minHeight: 44)
            .buttonStyle(.bordered)
    }

    private func openConversation(_ id: String) {
        inbox.select(id)
        store.navigate(to: .inboxConversation(id: id))
    }
}
