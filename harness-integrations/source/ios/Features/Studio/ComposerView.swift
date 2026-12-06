import SwiftUI

struct ComposerView: View {
    @Environment(HarnessStore.self) private var store
    let session: SessionRecord
    @State private var isSending = false
    @State private var sendCount = 0

    private var draft: Binding<String> {
        Binding(
            get: { store.studio.drafts[session.id, default: ""] },
            set: { store.studio.drafts[session.id] = $0 }
        )
    }

    var body: some View {
        ChatComposer(
            text: draft,
            placeholder: session.mode == .creative ? "Message Creator copilot…" : "Message \(session.engineName ?? "your agent")…",
            detail: session.appAvailable == false ? "Open Harness on your Mac to send messages" : session.modelLabel,
            error: store.studio.sendFailed.contains(session.id) ? "Your message did not reach your computer. Your draft is safe." : nil,
            isSending: isSending,
            isEnabled: session.appAvailable != false,
            onSend: { Task { await send() } }
        )
        .sensoryFeedback(.impact(weight: .light), trigger: sendCount)
    }

    private func send() async {
        guard !isSending else { return }
        isSending = true
        defer { isSending = false }
        sendCount += 1
        _ = await store.studio.send(text: draft.wrappedValue, to: session)
    }
}
