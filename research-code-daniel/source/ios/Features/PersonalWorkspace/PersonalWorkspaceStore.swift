import CryptoKit
import Foundation
import HarnessLink
import Observation

struct WorkspaceProfileSave: Decodable {
    let worker: WorkspaceAgent
    let complete: Bool
    let error: String?
}

@MainActor
@Observable
final class PersonalWorkspaceStore {
    let client: any WorkspaceTransport
    var agents: [WorkspaceAgent] = []
    var teams: [WorkspaceTeam] = []
    var skills: [WorkspaceCatalogItem] = []
    var integrations: [WorkspaceCatalogItem] = []
    var integrationsLoaded = false
    var integrationsError: String?
    var integrationsLoading = false
    @ObservationIgnored private var integrationLoad: Task<Void, Never>?
    var schedules: [WorkspaceSchedule] = []
    var assignments: WorkspaceAssignments?
    var error: String?
    var isLoading = false
    var hasLoaded = false
    var drafts: [WorkspaceChat: String] = [:]
    @ObservationIgnored private var conversations: [WorkspaceChat: WorkspaceConversationStore] = [:]
    private var pending: [String: String]
    private var agentRevision = 0
    private let defaults: UserDefaults
    private let receiptKey = "HarnessLink.workspaceReceipts"

    init(client: any WorkspaceTransport, defaults: UserDefaults = .standard) {
        self.client = client
        self.defaults = defaults
        pending = defaults.dictionary(forKey: receiptKey) as? [String: String] ?? [:]
    }

    func read<Result: Decodable>(_ action: String, _ input: [String: JSONValue] = [:]) async throws -> Result {
        let value = try await client.workspaceRequest(action: action, input: .object(input), idem: nil)
        return try JSONDecoder().decode(Result.self, from: JSONEncoder().encode(value))
    }

    func mutate<Result: Decodable>(_ action: String, _ input: [String: JSONValue]) async throws -> Result {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let bytes = try encoder.encode(JSONValue.object(["action": .string(action), "input": .object(input)]))
        let key = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let receipt = try pending[key] ?? ULID.generate()
        pending[key] = receipt
        defaults.set(pending, forKey: receiptKey)
        do {
            let value = try await client.workspaceRequest(action: action, input: .object(input), idem: receipt)
            let result = try JSONDecoder().decode(Result.self, from: JSONEncoder().encode(value))
            pending[key] = nil
            defaults.set(pending, forKey: receiptKey)
            return result
        } catch {
            if case LinkPeerError.rpc(let code, _) = error,
               ["invalid_params", "forbidden_project", "unauthorized", "not_found", "conflict"].contains(code) {
                pending[key] = nil
                defaults.set(pending, forKey: receiptKey)
            }
            throw error
        }
    }

    func perform(_ action: String, _ input: [String: JSONValue]) async throws {
        let _: JSONValue = try await mutate(action, input)
    }

    func conversation(for chat: WorkspaceChat) -> WorkspaceConversationStore {
        if let existing = conversations[chat] { return existing }
        let conversation = WorkspaceConversationStore(workspace: self, chat: chat)
        conversations[chat] = conversation
        return conversation
    }

    func refresh() async {
        guard !isLoading else { return }
        isLoading = true
        let revision = agentRevision
        defer { isLoading = false }
        do {
            async let nextAgents: [WorkspaceAgent] = read("agents.list")
            async let nextTeams: [WorkspaceTeam] = read("teams.list")
            let result = try await (nextAgents, nextTeams)
            if revision == agentRevision { agents = result.0 }
            teams = result.1
            hasLoaded = true
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    func saveAgent(_ config: WorkspaceAgentConfig, id: String?, projectID: String?, catalogWrite: Bool) async throws -> WorkspaceProfileSave {
        var input: [String: JSONValue] = ["config": try encode(config), "catalogWrite": .bool(catalogWrite)]
        if let id { input["workerId"] = .string(id) }
        if let projectID { input["projectId"] = .string(projectID) }
        let result: WorkspaceProfileSave = try await mutate(id == nil ? "agents.create" : "agents.configure", input)
        agentRevision += 1
        if let index = agents.firstIndex(where: { $0.id == result.worker.id }) {
            var worker = result.worker
            worker.lastMessagePreview = agents[index].lastMessagePreview
            worker.lastMessageAt = agents[index].lastMessageAt
            worker.lastRunState = agents[index].lastRunState
            agents[index] = worker
        } else { agents.insert(result.worker, at: 0) }
        return result
    }

    func loadCatalogs() async throws {
        async let nextSkills: [WorkspaceCatalogItem] = read("catalog.skills")
        async let nextIntegrations: [WorkspaceCatalogItem] = read("catalog.integrations")
        async let nextAssignments: WorkspaceAssignments = read("assignments.read")
        let result = try await (nextSkills, nextIntegrations, nextAssignments)
        skills = result.0
        integrations = result.1
        integrationsLoaded = true
        integrationsError = nil
        assignments = result.2
    }

    func loadIntegrations(refresh: Bool = false) async {
        if let integrationLoad { await integrationLoad.value; return }
        if integrationsLoaded && !refresh { return }
        integrationsLoading = true
        let task = Task {
            defer { integrationsLoading = false; integrationLoad = nil }
            do {
                let items: [WorkspaceCatalogItem] = try await read("catalog.integrations")
                integrations = items
                integrationsLoaded = true
                integrationsError = nil
            } catch { integrationsError = error.localizedDescription }
        }
        integrationLoad = task
        await task.value
    }

    func removeAgent(_ id: String) async throws {
        let _: WorkspaceAgent = try await mutate("agents.remove", ["workerId": .string(id)])
        agentRevision += 1
        agents.removeAll { $0.id == id }
        drafts[.agent(id)] = nil
        conversations.removeValue(forKey: .agent(id))?.invalidate()
    }

    func identity(for chat: WorkspaceChat) -> ChatIdentity {
        switch chat {
        case .agent(let id): agents.first { $0.id == id }?.identity ?? ChatIdentity(name: "Agent")
        case .team(let id): teams.first { $0.id == id }?.identity ?? ChatIdentity(name: "Team", kind: .team)
        }
    }

    func encode<Value: Encodable>(_ value: Value) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
    }
}
