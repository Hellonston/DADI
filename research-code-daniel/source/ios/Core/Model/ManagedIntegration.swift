import Foundation

struct ManagedIntegration: Codable, Identifiable, Sendable {
    struct Setup: Codable, Sendable {
        let label: String
        let guideUrl: URL
        let permissions: [String]
    }
    struct Action: Codable, Sendable {
        let label: String
        let url: URL
    }
    let id: String
    let hostId: String
    let workerId: String
    let integrationId: String
    let revision: String
    let name: String
    let state: String
    let checkedAt: Int64?
    let operations: [String]
    let setup: Setup
    let probeCost: String
    let actions: [Action]

    var statusText: String {
        switch state {
        case "connected": "Connected"
        case "checking": "Checking access…"
        case "needsKey": "Enter your key to continue."
        case "disconnected": "Disconnected"
        case "expired": "Replace the expired key."
        case "scopeDenied": "Check the key's permissions."
        case "quotaReached": "Check your provider quota, then retry."
        default: "Check your key and provider connection, then retry."
        }
    }
}

struct IntegrationListResponse: Codable, Sendable { let value: [ManagedIntegration] }
struct IntegrationActionResponse: Codable, Sendable { let value: ManagedIntegration }
