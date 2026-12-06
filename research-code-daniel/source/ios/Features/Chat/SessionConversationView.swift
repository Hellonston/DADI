import SwiftUI

struct SessionConversationView: View {
    @Environment(HarnessStore.self) private var store
    let session: SessionRecord

    private var currentSession: SessionRecord {
        store.studio.sessions.first { $0.id == session.id } ?? session
    }

    var body: some View {
        let current = currentSession
        ChatTranscript(
            entries: store.studio.messages(for: session.id).map { ChatEntry(message: $0, author: .session(current)) },
            identity: .session(current),
            isWorking: current.status == .working,
            emptyTitle: current.mode == .creative ? "Create with your copilot" : "Say hello to \(current.engineName ?? "your agent")",
            emptyMessage: current.mode == .creative ? "Describe an idea, refine an image, or ask for the next edit." : "Send a message to start work on your computer.",
            historyState: store.studio.historyState(for: session.id),
            scrollAnchor: Binding(get: { store.studio.scrollAnchors[session.id] }, set: { store.studio.scrollAnchors[session.id] = $0 }),
            onRetry: { Task { await store.studio.loadHistory(for: session.id) } },
            onStop: { Task { await store.studio.cancel(current) } }
        )
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if store.supports("session.send.v1") {
                ComposerView(session: current)
            } else {
                FeatureUnavailableCard().padding(12)
            }
        }
        .task(id: "\(session.id):\(current.status.rawValue)") {
            await store.studio.loadHistory(for: session.id, refresh: current.status == .working)
            while !Task.isCancelled, currentSession.status == .working {
                do { try await Task.sleep(for: .seconds(3)) }
                catch { return }
                if currentSession.status == .working {
                    await store.studio.loadHistory(for: session.id, refresh: true)
                }
            }
        }
        .id(session.id)
    }
}
