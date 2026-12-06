import Foundation

enum LinkRequestEncoder {
    private static let mutatingMethods: Set<String> = [
        "project.create", "session.create", "session.send", "session.cancel", "session.permissions.set", "worker.message", "worker.stop",
        "run.cancel", "approval.respond", "device.rename", "notifications.register", "asset.uploadBegin", "asset.uploadChunk", "asset.uploadFinish",
        "generation.prepare", "generation.start", "generation.select", "timeline.place", "timeline.captionEdit", "export.start",
        "automation.setEnabled", "workspace.mutate", "host.command",
    ]

    static func encode(id: String, method: String, params: Data, idem: String?) throws -> Data {
        guard let payload = try JSONSerialization.jsonObject(with: params, options: [.fragmentsAllowed]) as? [String: Any] else { throw LinkPeerError.invalidResponse }
        var message: [String: Any] = ["v": 1, "id": id, "type": "request", "method": method, "params": payload]
        if mutatingMethods.contains(method) {
            let key = try idem ?? ULID.generate()
            guard ULID.isCanonical(key) else { throw LinkPeerError.invalidIdempotencyKey }
            message["idem"] = key
        } else if idem != nil { throw LinkPeerError.invalidIdempotencyKey }
        return try CanonicalJSON.data(message)
    }
}
