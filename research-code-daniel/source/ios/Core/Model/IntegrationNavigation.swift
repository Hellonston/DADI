import Foundation

struct IntegrationNavigation: Equatable {
    enum Destination: Equatable {
        case integration(String)
        case agent(String)
    }
    let hostId: String
    let destination: Destination

    init?(url: URL) {
        guard url.scheme == "harness", let host = url.host, ["integration", "agent"].contains(host),
              url.user == nil, url.password == nil, url.port == nil, url.fragment == nil, url.path.isEmpty,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems, items.count == 2 else { return nil }
        let field = host == "integration" ? "connectionId" : "workerId"
        guard items.filter({ $0.name == "hostId" }).count == 1,
              items.filter({ $0.name == field }).count == 1,
              let hostId = items.first(where: { $0.name == "hostId" })?.value,
              let id = items.first(where: { $0.name == field })?.value,
              Self.valid(hostId), Self.valid(id) else { return nil }
        self.hostId = hostId
        destination = host == "integration" ? .integration(id) : .agent(id)
    }

    private static func valid(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 128 && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
    }
}
