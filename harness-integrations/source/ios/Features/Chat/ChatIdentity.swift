import Foundation

struct ChatIdentity: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case agent
        case team
        case creator
    }

    enum Tint: String, CaseIterable, Identifiable, Codable, Sendable {
        case blue, mint, amber, violet, rose, cyan, olive, clay, steel, graphite
        var id: String { rawValue }
        var title: String { rawValue.capitalized }
    }

    enum Shape: String, CaseIterable, Identifiable, Codable, Sendable {
        case auto, circle, squircle, pill, triangle, hexagon, cloud, drop
        var id: String { rawValue }
        var title: String { rawValue.capitalized }
    }

    let name: String
    var kind: Kind = .agent
    var tint: Tint = .blue
    var shape: Shape = .auto
    var imageData: Data?

    var nameSeed: UInt32 {
        name.unicodeScalars.reduce(0) { seed, scalar in
            let code = scalar.value <= 0xffff ? scalar.value : 0xd800 + ((scalar.value - 0x10000) >> 10)
            return seed &* 31 &+ code
        }
    }

    var resolvedShape: Shape {
        shape == .auto ? Shape.allCases[1 + Int(nameSeed % UInt32(Shape.allCases.count - 1))] : shape
    }

    static func session(_ session: SessionRecord) -> ChatIdentity {
        ChatIdentity(
            name: session.mode == .creative ? "Creator copilot" : session.engineName ?? "Agent",
            kind: session.mode == .creative ? .creator : .agent
        )
    }
}

struct ChatEntry: Identifiable {
    let message: MessageRecord
    let author: ChatIdentity

    var id: String { message.id }
}
