import SwiftUI

struct InboxView: View {
    @Environment(HarnessStore.self) private var store
    @Environment(InboxStore.self) private var inbox
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var creation: InboxCreationKind?
    @ScaledMetric(relativeTo: .body) private var metadataSize: CGFloat = 11

    var body: some View {
        Group {
            if horizontalSizeClass == .regular {
                HStack(spacing: 0) {
                    conversationList.frame(width: 300)
                    Divider()
                    if let selectedID = inbox.selectedID {
                        InboxConversationView(conversationID: selectedID, embedded: true)
                    } else {
                        ContentUnavailableView("Your conversations", systemImage: "bubble.left.and.bubble.right", description: Text("Choose an agent or a team."))
                            .frame(maxWidth: .infinity)
                    }
                }
            } else {
                conversationList
            }
        }
        .sheet(item: $creation) { kind in
            InboxCreationView(kind: kind) { id in
                creation = nil
                if let conversation = inbox.conversation(id) { open(conversation) }
            }
            .id(kind)
        }
    }

    private var conversationList: some View {
        ScrollView {
            VStack(spacing: 0) {
                HStack {
                    Text("Messages").font(.headline)
                    Spacer()
                    Menu {
                        ForEach(InboxCreationKind.allCases) { kind in
                            Button { creation = kind } label: {
                                Label(kind.title, systemImage: kind.symbol)
                            }
                            .accessibilityIdentifier("inbox.create.\(kind.rawValue)")
                        }
                    } label: {
                        Image(systemName: "plus")
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Create")
                    .accessibilityIdentifier("inbox.new")
                }
                .foregroundStyle(HarnessTokens.content)
                .padding(.horizontal, 20)
                if let error = inbox.persistenceError {
                    Text(error).font(.footnote).foregroundStyle(HarnessTokens.danger).padding(.horizontal, 20)
                }
                ForEach(inbox.conversations) { conversation in
                    Button { open(conversation) } label: { row(conversation) }
                        .buttonStyle(.plain)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(accessibilitySummary(conversation))
                        .accessibilityAddTraits(.isButton)
                        .accessibilityIdentifier("inbox.conversation.\(conversation.id)")
                }
            }
            .scrollTargetLayout()
            .padding(.top, 10)
        }
        .scrollPosition(id: store.workspace.scrollBinding(for: "inbox"), anchor: .top)
        .accessibilityIdentifier("inbox.list")
    }

    private func row(_ conversation: InboxConversation) -> some View {
        HStack(spacing: 12) {
            AgentAvatar(identity: inbox.identity(for: conversation), size: 44)
            VStack(alignment: .leading, spacing: 5) {
                Text(inbox.identity(for: conversation).name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(HarnessTokens.content)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                Text(conversation.entries.last?.message.text ?? inbox.subtitle(for: conversation))
                    .font(.subheadline)
                    .foregroundStyle(HarnessTokens.content50)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: 7) {
                if let at = conversation.entries.last?.message.at {
                    Text(Date(timeIntervalSince1970: Double(at) / 1_000).formatted(date: .omitted, time: .shortened))
                        .font(.system(size: metadataSize))
                        .foregroundStyle(HarnessTokens.content50)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if conversation.unread > 0 {
                    Text("\(conversation.unread)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(HarnessTokens.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(HarnessTokens.accent.opacity(0.14), in: Capsule())
                        .accessibilityLabel("\(conversation.unread) unread")
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 18)
        .background(inbox.selectedID == conversation.id && horizontalSizeClass == .regular ? HarnessTokens.selection : .clear)
        .overlay(alignment: .bottom) {
            Rectangle().fill(HarnessTokens.content07).frame(height: 1).padding(.leading, 76)
        }
        .contentShape(Rectangle())
    }

    private func accessibilitySummary(_ conversation: InboxConversation) -> String {
        [
            inbox.identity(for: conversation).name,
            inbox.subtitle(for: conversation),
            conversation.entries.last?.message.text,
            conversation.unread > 0 ? "\(conversation.unread) unread" : nil,
        ].compactMap { $0 }.joined(separator: ". ")
    }

    private func open(_ conversation: InboxConversation) {
        inbox.select(conversation.id)
        if horizontalSizeClass != .regular {
            store.workspace.navigationPath.append(.inboxConversation(id: conversation.id))
        }
    }
}
