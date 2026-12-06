import Foundation
import Observation

struct InboxAgent: Identifiable, Codable, Sendable {
    enum Mode: String, CaseIterable, Identifiable, Codable, Sendable {
        case normal, plan, operatorMode = "operator", orchestrate, draft
        var id: String { rawValue }
        var title: String { rawValue.capitalized }
    }

    let id: String
    var name: String
    var title = "Personal agent"
    var description = ""
    var instructions = ""
    var role = "Engineer"
    var model = "Computer default"
    var mode: Mode = .normal
    var tint: ChatIdentity.Tint = .blue
    var shape: ChatIdentity.Shape = .auto
    var imageData: Data?

    var identity: ChatIdentity {
        ChatIdentity(name: name, tint: tint, shape: shape, imageData: imageData)
    }
}

struct InboxMessage: Identifiable, Codable {
    let message: MessageRecord
    let authorID: String?
    var id: String { message.id }
}

struct InboxConversation: Identifiable, Codable {
    enum Kind: Codable {
        case personal(agentID: String)
        case team(memberIDs: [String])
        case automation(agentID: String)
    }

    let id: String
    var name: String
    var kind: Kind
    var unread: Int
    var entries: [InboxMessage]

    var isAutomation: Bool {
        if case .automation = kind { return true }
        return false
    }

    var isTeam: Bool {
        if case .team = kind { return true }
        return false
    }
}

@MainActor
@Observable
final class InboxStore {
    private struct Archive: Codable {
        var agents: [InboxAgent]
        var conversations: [InboxConversation]
        var automations: [InboxAutomation]
    }

    private var data: Archive
    private let storageURL: URL?
    private var canWrite = true
    var persistenceError: String?
    var agents: [InboxAgent] { data.agents }
    var conversations: [InboxConversation] { data.conversations }
    var automations: [InboxAutomation] { data.automations }
    var selectedID: String?
    var drafts: [String: String] = [:]

    static var localStorageURL: URL {
        URL.applicationSupportDirectory.appending(path: "Harness/Inbox/v1.json")
    }

    init(storageURL: URL? = nil, agents: [InboxAgent] = InboxSamples.agents, conversations: [InboxConversation] = InboxSamples.conversations()) {
        self.storageURL = storageURL
        data = Archive(agents: agents, conversations: conversations, automations: InboxSamples.automations)
        if let storageURL, FileManager.default.fileExists(atPath: storageURL.path) {
            do {
                data = try JSONDecoder().decode(Archive.self, from: Data(contentsOf: storageURL))
            } catch {
                canWrite = false
                persistenceError = "Your saved Inbox could not load. Its data has not been replaced."
            }
        }
    }

    func conversation(_ id: String) -> InboxConversation? {
        conversations.first { $0.id == id }
    }

    func agent(for conversation: InboxConversation) -> InboxAgent? {
        switch conversation.kind {
        case .personal(let id), .automation(let id): agents.first { $0.id == id }
        case .team: nil
        }
    }

    func identity(for conversation: InboxConversation) -> ChatIdentity {
        switch conversation.kind {
        case .personal:
            agent(for: conversation)?.identity ?? ChatIdentity(name: conversation.name)
        case .team:
            ChatIdentity(name: conversation.name, kind: .team)
        case .automation:
            ChatIdentity(name: conversation.name, tint: agent(for: conversation)?.tint ?? .blue)
        }
    }

    func subtitle(for conversation: InboxConversation) -> String {
        switch conversation.kind {
        case .personal: agent(for: conversation)?.title ?? "Personal agent"
        case .team(let ids): agents.filter { ids.contains($0.id) }.map(\.name).joined(separator: " + ")
        case .automation: "Automation"
        }
    }

    func entries(for conversation: InboxConversation) -> [ChatEntry] {
        conversation.entries.map { entry in
            ChatEntry(message: entry.message, author: agents.first { $0.id == entry.authorID }?.identity ?? ChatIdentity(name: entry.message.role == .user ? "You" : "Agent"))
        }
    }

    func select(_ id: String) {
        guard let index = conversations.firstIndex(where: { $0.id == id }) else { return }
        if conversations[index].unread > 0 {
            _ = update { $0.conversations[index].unread = 0 }
        }
        selectedID = id
    }

    @discardableResult
    func saveAgent(_ draft: InboxAgent) -> Bool {
        guard !draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let index = agents.firstIndex(where: { $0.id == draft.id }) else { return false }
        var saved = draft
        saved.mode = .normal
        saved.name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return update { $0.agents[index] = saved }
    }

    @discardableResult
    func saveTeam(id: String, name: String, memberIDs: [String]) -> Bool {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let members = agents.filter { memberIDs.contains($0.id) }.map(\.id)
        guard !name.isEmpty, !members.isEmpty,
              let index = conversations.firstIndex(where: { $0.id == id }), conversations[index].isTeam else { return false }
        return update {
            $0.conversations[index].name = name
            $0.conversations[index].kind = .team(memberIDs: members)
        }
    }

    func createAgent(name: String, description: String) -> String? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return nil }
        let id = UUID().uuidString
        let agent = InboxAgent(id: id, name: name, description: description)
        guard update({
            $0.agents.append(agent)
            $0.conversations.insert(InboxConversation(id: id, name: name, kind: .personal(agentID: id), unread: 0, entries: []), at: 0)
        }) else { return nil }
        return id
    }

    func createTeam(name: String, memberIDs: Set<String>) -> String? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let members = agents.filter { memberIDs.contains($0.id) }.map(\.id)
        guard !name.isEmpty, !members.isEmpty else { return nil }
        let id = UUID().uuidString
        guard update({
            $0.conversations.insert(InboxConversation(id: id, name: name, kind: .team(memberIDs: members), unread: 0, entries: []), at: 0)
        }) else { return nil }
        return id
    }

    func createAutomation(_ draft: InboxAutomation) -> String? {
        var saved = draft
        saved.name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        saved.prompt = draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !saved.name.isEmpty, !saved.prompt.isEmpty,
              agents.contains(where: { $0.id == saved.agentID }),
              !automations.contains(where: { $0.id == saved.id }),
              !conversations.contains(where: { $0.id == saved.id }),
              (0..<24).contains(saved.hour), (0..<60).contains(saved.minute),
              saved.intervalMinutes > 0, TimeZone(identifier: saved.timezone) != nil else { return nil }
        guard update({
            $0.automations.append(saved)
            $0.conversations.insert(InboxConversation(id: saved.id, name: saved.name, kind: .automation(agentID: saved.agentID), unread: 0, entries: []), at: 0)
        }) else { return nil }
        return saved.id
    }

    func send(to id: String) {
        let text = drafts[id, default: ""].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let index = conversations.firstIndex(where: { $0.id == id }) else { return }
        let message = MessageRecord(
            id: UUID().uuidString, sessionId: id, role: .user, text: text,
            at: Int64(Date().timeIntervalSince1970 * 1_000)
        )
        if update({ $0.conversations[index].entries.append(InboxMessage(message: message, authorID: nil)) }) {
            drafts[id] = ""
        }
    }

    private func update(_ change: (inout Archive) -> Void) -> Bool {
        guard canWrite else { return false }
        var next = data
        change(&next)
        do {
            if let storageURL {
                try FileManager.default.createDirectory(at: storageURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                try JSONEncoder().encode(next).write(to: storageURL, options: .atomic)
            }
            data = next
            persistenceError = nil
            return true
        } catch {
            persistenceError = "Your Inbox could not save this change. Your draft is safe. Try again."
            return false
        }
    }
}
