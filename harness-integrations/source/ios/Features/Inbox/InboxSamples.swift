import Foundation

enum InboxSamples {
    static let automations = [InboxAutomation(id: "review", name: "Morning review", agentID: "atlas", prompt: "Summarize the latest work and next steps.")]
    static let agents = [
        InboxAgent(id: "atlas", name: "Atlas", title: "Personal agent"),
        InboxAgent(id: "nova", name: "Nova", title: "Creative partner", tint: .mint),
    ]

    static func conversations() -> [InboxConversation] {
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        func entry(_ conversationID: String, _ index: Int, _ role: MessageRole, _ text: String, author: String? = nil, offset: Int64) -> InboxMessage {
            InboxMessage(
                message: MessageRecord(id: "\(conversationID)-\(index)", sessionId: conversationID, role: role, text: text, at: now + offset),
                authorID: author
            )
        }
        return [
            InboxConversation(id: "atlas", name: "Atlas", kind: .personal(agentID: "atlas"), unread: 2, entries: [
                entry("atlas", 1, .assistant, "The release notes are ready. I can show you the summary first.", author: "atlas", offset: -240_000),
                entry("atlas", 2, .user, "Show me the navigation changes.", offset: -180_000),
                entry("atlas", 3, .assistant, "Inbox opens directly. Your agents stay one tap away, and you can focus on this conversation.", author: "atlas", offset: -120_000),
            ]),
            InboxConversation(id: "nova", name: "Nova", kind: .personal(agentID: "nova"), unread: 0, entries: [
                entry("nova", 1, .assistant, "What would you like to create today? Send me an idea and we can refine it together.", author: "nova", offset: -360_000),
            ]),
            InboxConversation(id: "team", name: "Release team", kind: .team(memberIDs: ["atlas", "nova"]), unread: 1, entries: [
                entry("team", 1, .assistant, "The implementation summary is ready for review.", author: "atlas", offset: -600_000),
                entry("team", 2, .assistant, "I can prepare the visuals once you choose a direction.", author: "nova", offset: -540_000),
            ]),
            InboxConversation(id: "review", name: "Morning review", kind: .automation(agentID: "atlas"), unread: 0, entries: [
                entry("review", 1, .system, "Morning review", offset: -900_000),
                entry("review", 2, .assistant, "Your morning summary will appear in this conversation. You can discuss each result here.", author: "atlas", offset: -890_000),
            ]),
        ]
    }
}
