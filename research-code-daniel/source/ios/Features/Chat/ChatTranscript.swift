import SwiftUI

struct ChatTranscript: View {
    let entries: [ChatEntry]
    let identity: ChatIdentity
    var isWorking = false
    var emptyTitle = "Start a conversation"
    var emptyMessage = "Write your first message below."
    var namespace = "studio"
    var historyState: ChatHistoryState = .ready
    var scrollAnchor: Binding<String?>?
    var onRetry: (() -> Void)?
    var onStop: (() -> Void)?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isAtBottom = true
    @State private var localScrollAnchor: String?
    @ScaledMetric(relativeTo: .body) private var metadataSize: CGFloat = 11

    var body: some View {
        Group {
            switch historyState {
            case .loading:
                ChatLoadingView(identity: identity, namespace: namespace)
                    .transition(.opacity)
            case .failed(let message):
                ContentUnavailableView {
                    Label("Messages could not load", systemImage: "exclamationmark.bubble")
                } description: {
                    Text(message)
                } actions: {
                    if let onRetry {
                        Button("Try again", action: onRetry)
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("\(namespace).reload")
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("\(namespace).load-error")
            case .ready:
                transcript.transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: historyState)
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if entries.isEmpty {
                        VStack(spacing: 12) {
                            AgentAvatar(identity: identity, size: 58)
                            Text(emptyTitle)
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(HarnessTokens.content)
                            Text(emptyMessage)
                                .font(.subheadline)
                                .foregroundStyle(HarnessTokens.content50)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    }
                    ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                        if index == 0 || !sameDay(entries[index - 1], entry) {
                            Text(date(for: entry))
                                .font(.system(size: metadataSize, weight: .medium))
                                .foregroundStyle(HarnessTokens.content50)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                        }
                        MessageBubble(message: entry.message, identity: entry.author)
                    }
                    if isWorking, let onStop {
                        WorkingIndicator(agentName: identity.name, onStop: onStop)
                    }
                    Color.clear.frame(height: 1).id("chat-bottom")
                }
                .frame(maxWidth: 780)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .scrollTargetLayout()
            }
            .scrollPosition(id: scrollAnchor ?? $localScrollAnchor)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.visibleRect.maxY >= geometry.contentSize.height - 100
            } action: { _, value in
                isAtBottom = value
            }
            .onChange(of: entries.last?.message) { _, _ in
                if isAtBottom { scrollToBottom(proxy) }
            }
            .overlay(alignment: .bottom) {
                if !isAtBottom, !entries.isEmpty {
                    Button { scrollToBottom(proxy) } label: {
                        Label("Jump to latest", systemImage: "arrow.down")
                            .font(.footnote.weight(.semibold))
                            .padding(.horizontal, 14)
                            .frame(minHeight: 44)
                            .background(.regularMaterial, in: Capsule())
                    }
                    .padding(.bottom, 8)
                    .accessibilityIdentifier("\(namespace).jump")
                }
            }
        }
        .accessibilityIdentifier("\(namespace).conversation")
    }

    private func sameDay(_ lhs: ChatEntry, _ rhs: ChatEntry) -> Bool {
        Calendar.current.isDate(
            Date(timeIntervalSince1970: Double(lhs.message.at) / 1_000),
            inSameDayAs: Date(timeIntervalSince1970: Double(rhs.message.at) / 1_000)
        )
    }

    private func date(for entry: ChatEntry) -> String {
        let date = Date(timeIntervalSince1970: Double(entry.message.at) / 1_000)
        return Calendar.current.isDateInToday(date) ? "Today" : date.formatted(date: .abbreviated, time: .omitted)
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        if reduceMotion {
            proxy.scrollTo("chat-bottom", anchor: .bottom)
        } else {
            withAnimation(.easeOut(duration: 0.16)) { proxy.scrollTo("chat-bottom", anchor: .bottom) }
        }
    }
}
