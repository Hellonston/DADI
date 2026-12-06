import SwiftUI

struct WorkspaceChatView: View {
    @Environment(HarnessStore.self) private var store
    let chat: WorkspaceChat
    @State private var editing = false
    @State private var browser = false

    private var conversation: WorkspaceConversationStore { store.personal.conversation(for: chat) }

    var body: some View {
        transcript(conversation)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ChatComposer(
                text: Binding(get: { store.personal.drafts[chat, default: ""] }, set: { store.personal.drafts[chat] = $0 }),
                placeholder: chat.group == "teams" ? "Message the team…" : "Message \(store.personal.identity(for: chat).name)…",
                error: conversation.actionError,
                isSending: conversation.isSending,
                isEnabled: conversation.historyState == .ready,
                namespace: "inbox",
                onSend: {
                    let session = conversation
                    Task { await session.send() }
                }
            )
        }
        .background(HarnessTokens.background)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button { editing = true } label: {
                    HStack(spacing: 8) {
                        AgentAvatar(identity: store.personal.identity(for: chat), size: 30)
                        Text(store.personal.identity(for: chat).name).font(.subheadline.weight(.semibold))
                    }
                    .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Edit \(store.personal.identity(for: chat).name)")
            }
            ToolbarItem(placement: .topBarTrailing) {
                if case .agent = chat {
                    Button { browser = true } label: {
                        Image("DesktopBrowser").resizable().scaledToFit().frame(width: 22, height: 22).frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Open agent browser")
                }
            }
        }
        .sheet(isPresented: $editing) {
            switch chat {
            case .agent(let id): WorkspaceAgentEditor(agent: store.personal.agents.first { $0.id == id })
            case .team(let id): WorkspaceTeamEditor(team: store.personal.teams.first { $0.id == id })
            }
        }
        .fullScreenCover(isPresented: $browser) {
            WorkspaceBrowserView(workerId: chat.id)
        }
        .task(id: "\(chat):\(ObjectIdentifier(store.personal))") {
            await conversation.observe()
        }
    }

    private func transcript(_ session: WorkspaceConversationStore) -> some View {
        VStack(spacing: 0) {
            if session.paused {
                Text("Paused · New messages wait until you resume this \(chat.group == "teams" ? "team" : "agent").")
                    .font(.footnote).foregroundStyle(HarnessTokens.warning).padding(12)
            }
            ChatTranscript(entries: session.entries, identity: store.personal.identity(for: chat), isWorking: session.isWorking, namespace: "inbox", historyState: session.historyState, scrollAnchor: Binding(get: { session.scrollAnchor }, set: { session.scrollAnchor = $0 }), onRetry: { Task { await session.refresh() } }, onStop: { Task { await session.stop() } })
            if let failed = (chat.group == "teams" ? session.turns : session.runs).last(where: \.retryable) {
                HStack {
                    Text("Run \(failed.state)").font(.footnote)
                    Spacer()
                    Button("Retry run") { Task { await session.retry(failed) } }.frame(minHeight: 44)
                }
                .padding(.horizontal, 20)
            }
        }
    }
}
