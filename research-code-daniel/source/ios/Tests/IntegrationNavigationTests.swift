import Foundation
import Testing
@testable import Harness

struct IntegrationNavigationTests {
    @Test func routesKeepHostIdentity() throws {
        let integration = try #require(IntegrationNavigation(url: URL(string: "harness://integration?hostId=vps&connectionId=connection-one")!))
        #expect(integration.hostId == "vps")
        #expect(integration.destination == .integration("connection-one"))
        let agent = try #require(IntegrationNavigation(url: URL(string: "harness://agent?hostId=vps&workerId=sofia")!))
        #expect(agent.destination == .agent("sofia"))
    }

    @Test func rejectsAmbiguousOrSecretLinks() {
        for value in ["harness://integration?hostId=vps&hostId=mac&connectionId=one", "harness://integration?hostId=vps&connectionId=one&secret=private", "harness://integration/other?hostId=vps&connectionId=one", "harness://integration?hostId=vps&connectionId=../other"] {
            #expect(IntegrationNavigation(url: URL(string: value)!) == nil)
        }
    }
}
