import Foundation

struct CapabilityReference: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var revision: String
}

struct WorkspaceAppearance: Codable, Equatable, Sendable {
    var shape: ChatIdentity.Shape = .auto
    var color: ChatIdentity.Tint = .blue
    var image: String?

    private enum CodingKeys: String, CodingKey { case shape, color, image }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(shape, forKey: .shape)
        try values.encode(color, forKey: .color)
        try values.encode(image, forKey: .image)
    }
}

struct WorkspaceTarget: Codable, Hashable, Sendable {
    var provider: String
    var accountId: String
    var model: String
}

struct WorkspaceAgentConfig: Codable, Sendable {
    var name = ""
    var provider = "codex"
    var accountId = "default"
    var model = ""
    var instructions = ""
    var role = "Engineer"
    var mode = "normal"
    var filesystemMode = "full"
    var skills: [CapabilityReference] = []
    var integrations: [CapabilityReference] = []
    var fallbackTargets: [WorkspaceTarget] = []
    var appearance = WorkspaceAppearance()
}

struct WorkspaceAgent: Decodable, Identifiable, Sendable {
    var removedAt: Int64?
    var id: String
    var name: String
    var provider: String
    var accountId: String
    var model: String
    var instructions: String
    var role: String?
    var mode: String?
    var skills: [CapabilityReference]
    var integrations: [CapabilityReference]
    var fallbackTargets: [WorkspaceTarget]?
    var appearance: WorkspaceAppearance?
    var paused: Bool
    var lastMessagePreview: String?
    var lastMessageAt: Int64?
    var lastRunState: String?

    var config: WorkspaceAgentConfig {
        WorkspaceAgentConfig(name: name, provider: provider, accountId: accountId, model: model, instructions: instructions, role: role ?? "Engineer", mode: "normal", skills: skills, integrations: integrations, fallbackTargets: fallbackTargets ?? [], appearance: appearance ?? WorkspaceAppearance())
    }

    var identity: ChatIdentity {
        let imageData = appearance?.image.flatMap { $0.split(separator: ",", maxSplits: 1).last }.flatMap { Data(base64Encoded: String($0)) }
        return ChatIdentity(name: name, tint: appearance?.color ?? .blue, shape: appearance?.shape ?? .auto, imageData: imageData)
    }
}

struct WorkspaceTeam: Decodable, Identifiable, Sendable {
    var id: String
    var name: String
    var memberIds: [String]
    var paused: Bool
    var lastMessagePreview: String?
    var lastMessageAt: Int64?
    var lastRunState: String?
    var identity: ChatIdentity { ChatIdentity(name: name, kind: .team) }
}

struct WorkspaceMessage: Decodable, Identifiable, Sendable {
    var id: String
    var role: MessageRole
    var content: String
    var createdAt: Int64
    var workerId: String?
    var runId: String?
}

struct WorkspaceRun: Decodable, Identifiable, Sendable {
    var id: String
    var state: String
    var workerId: String?
    var turnId: String?
    var error: JSONValue?
    var active: Bool { ["queued", "running", "deferred", "pending"].contains(state) }
    var retryable: Bool { ["failed", "interrupted", "blocked"].contains(state) }
}

struct WorkspaceAgentView: Decodable, Sendable {
    var worker: WorkspaceAgent
    var messages: [WorkspaceMessage]
    var runs: [WorkspaceRun]
}

struct WorkspaceTeamView: Decodable, Sendable {
    var team: WorkspaceTeam
    var members: [WorkspaceAgent]
    var messages: [WorkspaceMessage]
    var runs: [WorkspaceRun]
    var turns: [WorkspaceRun]
}

struct WorkspaceCatalogItem: Decodable, Identifiable, Sendable {
    var id: String
    var revision: String
    var name: String
    var category: String?
    var description: String?
    var projectId: String?
    var source: JSONValue?
    var driver: String?
    var capabilities: [String]?
    var auth: WorkspaceIntegrationAuth?
    var executable: Bool?
    var adapterId: String?
    var svg: String?
    var reference: CapabilityReference { CapabilityReference(id: id, revision: revision) }
}

struct WorkspaceIntegrationAuth: Decodable, Sendable {
    var vaultRef: String
}

struct WorkspaceAssignments: Decodable, Sendable {
    struct Account: Decodable, Hashable, Sendable {
        var provider: String
        var accountId: String
    }
    var accounts: [Account]
    var workspaces: [String: String]
    var projects: [String: String]?
    var grants: [String: [String]]
    var secretAssignments: [String]
}

struct WorkspaceSchedule: Codable, Identifiable, Sendable {
    var id: String
    var name: String
    var workerId: String
    var projectId: String
    var prompt: String
    var cron: String
    var timezone: String
    var enabled: Bool
    var reuseSession: Bool
    var workspaceMode: String
    var lastRunStatus: String?
    var nextRunAt: Int64?
}

enum WorkspaceChat: Hashable, Identifiable {
    case agent(String)
    case team(String)
    var id: String {
        switch self { case .agent(let id), .team(let id): id }
    }
    var group: String {
        switch self { case .agent: "agents"; case .team: "teams" }
    }
    var key: String {
        switch self { case .agent: "workerId"; case .team: "teamId" }
    }
    var input: [String: JSONValue] { [key: .string(id)] }
}
