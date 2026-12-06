import SwiftUI

struct AgentLauncherView: View {
    @Environment(HarnessStore.self) private var store
    var mode: HarnessMode = .action
    @State private var launchError: String?
    @State private var showingHistory = false
    @State private var historySelection: SessionRecord?
    @FocusState private var composerFocused: Bool

    private var workspace: WorkspaceState { store.workspace(for: mode) }
    private var project: ProjectRecord? { store.projects.project(for: mode) }
    private var isStarting: Bool {
        guard let project else { return false }
        return store.studio.isLaunching(projectId: project.id, mode: mode)
    }

    private var draft: Binding<String> {
        let projectID = project?.id ?? "unselected"
        return Binding(
            get: { workspace.launchDrafts[projectID, default: ""] },
            set: { workspace.launchDrafts[projectID] = $0 }
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    AgentAvatar(identity: ChatIdentity(name: mode == .creative ? "Creator copilot" : "Agent", kind: mode == .creative ? .creator : .agent), size: 50)
                    Spacer()
                    Button {
                        composerFocused = false
                        showingHistory = true
                    } label: {
                        Image(systemName: "clock.arrow.circlepath")
                            .font(.system(size: 21))
                            .foregroundStyle(HarnessTokens.content50)
                            .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .disabled(project == nil)
                    .accessibilityLabel("Conversation history")
                    .accessibilityIdentifier("agents.history")
                }
                Text(mode == .creative ? "What do you want to create?" : "What should your agent do?")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(HarnessTokens.content)
                if mode == .creative {
                    Text("Describe your idea. Your copilot helps you create, refine, and organize it.")
                        .font(.subheadline)
                        .foregroundStyle(HarnessTokens.content50)
                }
            }
            .frame(maxWidth: 680, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 22)
            .padding(.top, 28)
            .padding(.bottom, 26)
            if project == nil {
                Button("Choose a project") { store.navigate(to: .projects) }
                    .frame(minHeight: 44)
            }
            Spacer(minLength: 0)
            ChatComposer(
                text: draft,
                placeholder: mode == .creative ? "Message Creator copilot…" : "Give your agent a task…",
                error: launchError,
                isSending: isStarting,
                isEnabled: project != nil && store.supports("session.send.v1"),
                namespace: mode == .creative ? "creator.launch" : "agents",
                focus: $composerFocused,
                onSend: launch
            )
        }
        .sheet(isPresented: $showingHistory, onDismiss: openHistorySelection) {
            if let project {
                AgentHistoryView(project: project, mode: mode) { session in
                    historySelection = session
                    showingHistory = false
                }
            }
        }
    }

    private func openHistorySelection() {
        guard let selection = historySelection else { return }
        historySelection = nil
        guard store.mode == mode, project?.id == selection.projectId else { return }
        store.studio.select(selection)
        store.navigate(to: .studio(projectId: selection.projectId))
    }

    private func launch() {
        let text = draft.wrappedValue
        guard !isStarting, let project, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        launchError = nil
        let targetWorkspace = workspace
        let studio = store.studio
        Task {
            guard let session = await studio.launch(projectId: project.id, mode: mode, text: text) else {
                if store.studio === studio {
                    launchError = studio.errorMessage ?? "The conversation could not start. Your draft is safe."
                }
                return
            }
            guard store.studio === studio else { return }
            if targetWorkspace.launchDrafts[project.id] == text {
                targetWorkspace.launchDrafts[project.id] = ""
            }
            guard store.mode == mode, store.currentProject?.id == project.id,
                  targetWorkspace.navigationPath.isEmpty,
                  mode == .creative || targetWorkspace.destination == .agents else { return }
            studio.select(session)
            store.navigate(to: .studio(projectId: project.id))
        }
    }
}
