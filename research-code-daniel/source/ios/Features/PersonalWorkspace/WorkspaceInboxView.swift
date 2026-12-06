import SwiftUI

struct WorkspaceInboxView: View {
    @Environment(HarnessStore.self) private var store
    @State private var creation: InboxCreationKind?

    private struct Summary: Identifiable {
        let chat: WorkspaceChat
        let identity: ChatIdentity
        let subtitle: String
        let at: Int64?
        let status: String?
        var id: WorkspaceChat { chat }
    }

    private var summaries: [Summary] {
        let agents = store.personal.agents.map { agent in
            Summary(chat: .agent(agent.id), identity: agent.identity, subtitle: agent.lastMessagePreview ?? (agent.paused ? "Paused" : agent.role ?? "Personal agent"), at: agent.lastMessageAt, status: agent.paused ? "paused" : agent.lastRunState)
        }
        let teams = store.personal.teams.map { team in
            Summary(chat: .team(team.id), identity: team.identity, subtitle: team.lastMessagePreview ?? (team.paused ? "Paused" : "\(team.memberIds.count) agents"), at: team.lastMessageAt, status: team.paused ? "paused" : team.lastRunState)
        }
        return (agents + teams).sorted {
            if $0.at != $1.at { return ($0.at ?? 0) > ($1.at ?? 0) }
            return $0.identity.name.localizedStandardCompare($1.identity.name) == .orderedAscending
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Messages").font(.headline)
                Spacer()
                Menu {
                    ForEach(InboxCreationKind.allCases) { kind in
                        Button { creation = kind } label: { Label(kind.title, systemImage: kind.symbol) }
                    }
                } label: { Image(systemName: "plus").frame(width: 44, height: 44) }
                .accessibilityLabel("Create")
                .accessibilityIdentifier("inbox.new")
                .disabled(!store.usesPersonalWorkspace)
            }
            .padding(.horizontal, 20)
            .background(HarnessTokens.background)
            List {
                if let error = store.personal.error {
                    Text(error).foregroundStyle(HarnessTokens.danger)
                }
                ForEach(summaries) { summary in
                    chatRow(summary)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .overlay {
                if store.personal.agents.isEmpty && store.personal.teams.isEmpty {
                    if store.personal.hasLoaded {
                        ContentUnavailableView("Your Inbox", systemImage: "bubble.left.and.bubble.right", description: Text("Create an agent or a team to start a conversation."))
                            .allowsHitTesting(false)
                    } else if store.personal.error == nil {
                        ProgressView("Loading conversations…")
                    }
                }
            }
            .refreshable { await store.personal.refresh() }
        }
        .task(id: store.usesPersonalWorkspace) {
            if store.usesPersonalWorkspace { await store.personal.refresh() }
        }
        .sheet(item: $creation) { kind in
            switch kind {
            case .agent: WorkspaceAgentEditor()
            case .team: WorkspaceTeamEditor()
            case .automation: WorkspaceScheduleEditor()
            }
        }
    }

    private func chatRow(_ summary: Summary) -> some View {
        Button { store.navigate(to: .workspaceChat(summary.chat)) } label: {
            HStack(spacing: 12) {
                AgentAvatar(identity: summary.identity, size: 44)
                VStack(alignment: .leading, spacing: 5) {
                    Text(summary.identity.name).font(.subheadline.weight(.semibold)).foregroundStyle(HarnessTokens.content)
                    Text(summary.subtitle).lineLimit(2).font(.footnote).foregroundStyle(HarnessTokens.content50)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 5) {
                    if let at = summary.at {
                        Text(Date(timeIntervalSince1970: Double(at) / 1000), style: .relative).font(.caption2).foregroundStyle(HarnessTokens.content50)
                    }
                    if let status = summary.status, ["running", "queued", "deferred", "failed", "interrupted", "blocked", "paused"].contains(status) {
                        Text(status.capitalized).font(.caption2).foregroundStyle(["failed", "blocked", "interrupted"].contains(status) ? HarnessTokens.warning : HarnessTokens.content50)
                    }
                }
            }
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(HarnessTokens.background)
        .accessibilityIdentifier("inbox.conversation.\(summary.chat.id)")
    }
}

struct WorkspaceConnectionView: View {
    @Environment(HarnessStore.self) private var store
    var body: some View {
        ContentUnavailableView {
            Label("Your Inbox", systemImage: "bubble.left.and.bubble.right")
        } description: {
            Text(store.isDemo ? "Pair your computer to see your agents and Teams." : "Update Harness on your computer to use the live Inbox on iPhone.")
        } actions: {
            Button(store.isDemo ? "Pair a computer" : "Connection settings") {
                store.navigate(to: store.isDemo ? .pairing : .settings)
            }
            .buttonStyle(.borderedProminent)
        }
    }
}
