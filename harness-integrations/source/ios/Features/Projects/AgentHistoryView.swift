import SwiftUI

struct AgentHistoryView: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let project: ProjectRecord
    let mode: HarnessMode
    let onSelect: (SessionRecord) -> Void

    private var sessions: [SessionRecord] {
        store.studio.sessions(projectId: project.id, mode: mode)
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    var body: some View {
        NavigationStack {
            List {
                ForEach(sessions) { session in
                    Button { onSelect(session) } label: {
                        HStack(spacing: 12) {
                            AgentAvatar(identity: .session(session), size: 36)
                            VStack(alignment: .leading, spacing: 5) {
                                Text(session.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(HarnessTokens.content)
                                Text(Date(timeIntervalSince1970: Double(session.updatedAt) / 1_000), style: .date)
                                    .font(.caption)
                                    .foregroundStyle(HarnessTokens.content50)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right")
                                .font(.caption)
                                .foregroundStyle(HarnessTokens.content50)
                        }
                        .padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(HarnessTokens.background)
                    .accessibilityIdentifier("agents.session.\(session.id)")
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(HarnessTokens.background)
            .overlay {
                if sessions.isEmpty {
                    ContentUnavailableView("No conversations yet", systemImage: "clock.arrow.circlepath", description: Text("Your conversations in \(project.name) will appear here."))
                        .allowsHitTesting(false)
                }
            }
            .navigationTitle("History")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("agents.history.done")
                }
            }
        }
    }
}
