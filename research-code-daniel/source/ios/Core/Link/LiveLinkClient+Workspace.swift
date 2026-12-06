import Foundation

extension LiveLinkClient {
    func workspaceRequest(action: String, input: JSONValue, idem: String?) async throws -> JSONValue {
        struct Envelope: Decodable { let value: JSONValue }
        let result: Envelope = try await call(
            idem == nil ? "workspace.read" : "workspace.mutate",
            ["action": .string(action), "input": input], idem: idem, timeout: 45
        )
        return result.value
    }
}
