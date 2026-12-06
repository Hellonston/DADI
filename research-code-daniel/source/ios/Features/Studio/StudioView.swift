import SwiftUI

struct StudioView: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let projectId: String

    private var project: ProjectRecord? { store.projects.projects.first { $0.id == projectId } }
    private var session: SessionRecord? { store.studio.currentSession(projectId: projectId, mode: store.mode) }

    var body: some View {
        Group {
            if project == nil {
                ContentUnavailableView("Project unavailable", systemImage: "folder", description: Text("Choose another project from Agents."))
            } else if let session {
                if horizontalSizeClass == .regular, session.mode == .action {
                    HStack(spacing: 0) {
                        SessionConversationView(session: session)
                        ChangesInspector(projectId: projectId)
                            .frame(width: 300)
                    }
                } else {
                    SessionConversationView(session: session)
                }
            } else if store.supports("session.send.v1") {
                VStack(spacing: 12) {
                    if let error = store.studio.errorMessage {
                        ContentUnavailableView("Conversation unavailable", systemImage: "exclamationmark.bubble", description: Text(error))
                        Button("Try again") { Task { await startSession() } }
                            .frame(minWidth: 44, minHeight: 44)
                    } else {
                        ProgressView("Starting conversation")
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                FeatureUnavailableCard().padding(20)
            }
        }
        .background(HarnessTokens.background)
        .navigationTitle(session?.title ?? project?.name ?? "Conversation")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                if let session {
                    Menu {
                        Button("Changes", systemImage: "arrow.triangle.branch") { store.navigate(to: .changes(projectId: projectId)) }
                        Button("Runs and workers", systemImage: "waveform.path") { store.navigate(to: .activity(projectId: projectId)) }
                        Button("Assets", systemImage: "photo.on.rectangle.angled") { store.navigate(to: .feature(projectId: projectId, feature: .assets)) }
                    } label: {
                        HStack(spacing: 8) {
                            AgentAvatar(identity: .session(session), size: 30)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(ChatIdentity.session(session).name)
                                    .font(.subheadline.weight(.semibold))
                                Text(project?.name ?? "Conversation")
                                    .font(.caption2)
                                    .foregroundStyle(HarnessTokens.content50)
                            }
                            .lineLimit(1)
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("studio.header")
                    }
                    .accessibilityLabel("Conversation details")
                }
            }
            ToolbarItem(placement: .topBarTrailing) { ChatBrowserButton() }
        }
        .task(id: "\(projectId):\(store.mode.rawValue)") {
            if session == nil, project != nil, store.isReady, store.supports("session.send.v1") {
                await startSession()
            }
        }
    }

    private func startSession() async {
        _ = await store.studio.createSession(projectId: projectId, mode: store.mode)
    }
}
