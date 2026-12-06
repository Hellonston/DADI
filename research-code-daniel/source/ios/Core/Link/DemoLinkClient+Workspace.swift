import Foundation

extension DemoLinkClient {
    nonisolated static var workspaceFixture: JSONValue? {
        let environment = ProcessInfo.processInfo.environment
        let arguments = ProcessInfo.processInfo.arguments
        guard environment["HARNESS_TESTING"] == "1", let index = arguments.firstIndex(of: "--workspace-fixture"), index + 1 < arguments.count,
              let data = Data(base64Encoded: arguments[index + 1]), data.count < 1_000_000,
              let text = String(data: data, encoding: .utf8) else { return nil }
        return try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
    }

    nonisolated static var workspaceCapabilities: [String] {
        guard case .object(let fixture) = workspaceFixture else { return [] }
        return ["personal.inbox.v1"] + (fixture["generation"] == nil ? [] : ["generation.v1", "generation.submit.v1", "creator.workspace.v1"])
    }

    func workspaceRequest(action: String, input: JSONValue, idem: String?) async throws -> JSONValue {
        guard case .object(let fixture) = Self.workspaceFixture else { throw LinkClientError.featureUnavailable }
        if action == "integrations.list", idem == nil { return workspaceOverrides["connections"] ?? fixture["connections"] ?? .array([]) }
        if ["integrations.connect", "integrations.check", "integrations.disconnect"].contains(action), idem != nil,
           case .object(let fields) = input, let id = fields["connectionId"],
           case .array(var connections) = workspaceOverrides["connections"] ?? fixture["connections"],
           let index = connections.firstIndex(where: { if case .object(let row) = $0 { return row["id"] == id }; return false }),
           case .object(var row) = connections[index] {
            row["state"] = .string(action == "integrations.disconnect" ? "disconnected" : "connected")
            connections[index] = .object(row)
            workspaceOverrides["connections"] = .array(connections)
            return .object(row)
        }
        if case .object(var observation) = fixture["browserObservation"] {
            if ["browser.open", "browser.close"].contains(action), idem != nil {
                workspaceOverrides["browserOwner"] = .string(action == "browser.open" ? "human" : "agent")
                return .object([:])
            }
            if action == "browser.watch", idem == nil {
                let owner = workspaceOverrides["browserOwner"] ?? observation["owner"] ?? .string("agent")
                observation["owner"] = owner
                observation["state"] = .string(owner == .string("human") ? "controlling" : "watching")
                return .object(observation)
            }
        }
        if action == "agents.remove", idem != nil, case .object(let fields) = input,
           case .string(let id) = fields["workerId"], case .array(var agents) = workspaceOverrides["agents"] ?? fixture["agents"],
           let index = agents.firstIndex(where: { if case .object(let agent) = $0 { return agent["id"] == .string(id) }; return false }),
           case .object(var agent) = agents[index] {
            agent["removedAt"] = .number((Date().timeIntervalSince1970 * 1000).rounded(.down))
            agent["paused"] = .bool(true)
            agents.remove(at: index)
            workspaceOverrides["agents"] = .array(agents)
            if case .object(var view) = fixture["teamView"], case .array(var members) = view["members"] {
                for position in members.indices {
                    if case .object(let member) = members[position], member["id"] == .string(id) { members[position] = .object(agent) }
                }
                view["members"] = .array(members)
                workspaceOverrides["teamView"] = .object(view)
            }
            return .object(agent)
        }
        if action == "agents.configure", idem != nil, case .object(let fields) = input,
           case .object(let config) = fields["config"], case .string(let id) = fields["workerId"],
           case .array(var agents) = workspaceOverrides["agents"] ?? fixture["agents"],
           let index = agents.firstIndex(where: { if case .object(let agent) = $0 { return agent["id"] == .string(id) }; return false }),
           case .object(var agent) = agents[index] {
            agent.merge(config) { _, new in new }
            agents[index] = .object(agent)
            workspaceOverrides["agents"] = .array(agents)
            if case .object(var view) = workspaceOverrides["agentView"] ?? fixture["agentView"] {
                view["worker"] = .object(agent)
                workspaceOverrides["agentView"] = .object(view)
            }
            return .object(["worker": .object(agent), "complete": .bool(true)])
        }
        guard idem == nil else { throw LinkClientError.featureUnavailable }
        if action == "catalog.integrations", case .number(let delay) = fixture["catalogDelayMilliseconds"], delay > 0, delay <= 15000 {
            try await Task.sleep(for: .milliseconds(delay))
        }
        if ["agents.view", "teams.view"].contains(action) {
            workspaceReadAttempts[action, default: 0] += 1
            if case .number(let delay) = fixture["chatDelayMilliseconds"], delay > 0, delay <= 15000 {
                try await Task.sleep(for: .milliseconds(delay))
            }
            if case .number(let failures) = fixture["chatReadFailures"], Double(workspaceReadAttempts[action, default: 0]) <= failures {
                throw URLError(.networkConnectionLost)
            }
        }
        let keys = ["agents.list": "agents", "teams.list": "teams", "agents.view": "agentView", "teams.view": "teamView"]
        if let key = keys[action], let value = workspaceOverrides[key] ?? fixture[key] { return value }
        if action == "providers.models" { return fixture["models"] ?? .array([]) }
        if ["catalog.skills", "catalog.integrations", "schedules.list", "creator.assets", "creator.briefs", "creator.handoffs"].contains(action) { return .array([]) }
        if action == "assignments.read" { return .object(["accounts": .array([]), "workspaces": .object([:]), "projects": .object([:]), "grants": .object([:]), "secretAssignments": .array([])]) }
        throw LinkClientError.featureUnavailable
    }
}
