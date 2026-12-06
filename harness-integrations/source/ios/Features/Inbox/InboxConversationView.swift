import SwiftUI

struct InboxConversationView: View {
    @Environment(InboxStore.self) private var inbox
    let conversationID: String
    var embedded = false
    @State private var showIdentity = false

    private var draft: Binding<String> {
        Binding(
            get: { inbox.drafts[conversationID, default: ""] },
            set: { inbox.drafts[conversationID] = $0 }
        )
    }

    var body: some View {
        Group {
            if let conversation = inbox.conversation(conversationID) {
                VStack(spacing: 0) {
                    if embedded {
                        HStack {
                            Button { inbox.selectedID = nil } label: {
                                Image(systemName: "chevron.left").frame(width: 44, height: 44)
                            }
                            .accessibilityLabel("Back to Inbox")
                            .accessibilityIdentifier("inbox.back")
                            identityButton(conversation)
                            Spacer()
                            ChatBrowserButton()
                        }
                        .padding(12)
                    }
                    ChatTranscript(
                        entries: inbox.entries(for: conversation),
                        identity: inbox.identity(for: conversation),
                        emptyTitle: conversation.isAutomation ? "Automation draft" : "Start a conversation",
                        emptyMessage: conversation.isAutomation ? "No runs yet. Scheduling is managed on your computer." : "Write your first message below.",
                        namespace: "inbox"
                    )
                    .id(conversationID)
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        ChatComposer(
                            text: draft,
                            placeholder: conversation.isTeam ? "Message the team…" : "Message \(inbox.identity(for: conversation).name)…",
                            error: inbox.persistenceError,
                            namespace: "inbox",
                            onSend: { inbox.send(to: conversationID) }
                        )
                    }
                }
                .toolbar {
                    if !embedded {
                        ToolbarItem(placement: .principal) { identityButton(conversation) }
                        ToolbarItem(placement: .topBarTrailing) { ChatBrowserButton() }
                    }
                }
                .sheet(isPresented: $showIdentity) {
                    if let agent = inbox.agent(for: conversation) {
                        InboxAgentEditor(agent: agent)
                    } else {
                        InboxTeamEditor(conversation: conversation)
                    }
                }
            } else {
                ContentUnavailableView("Conversation unavailable", systemImage: "bubble.left.and.bubble.right")
            }
        }
        .background(HarnessTokens.background)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func identityButton(_ conversation: InboxConversation) -> some View {
        Button { showIdentity = true } label: {
            HStack(spacing: 8) {
                AgentAvatar(identity: inbox.identity(for: conversation), size: 30)
                Text(inbox.identity(for: conversation).name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(HarnessTokens.content)
                    .lineLimit(1)
            }
            .padding(.leading, 5)
            .padding(.trailing, 13)
            .frame(minHeight: 44)
            .background(HarnessTokens.surface, in: Capsule())
            .overlay { Capsule().strokeBorder(HarnessTokens.content07) }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel("Edit \(inbox.identity(for: conversation).name)")
        .accessibilityIdentifier("inbox.identity")
    }
}
