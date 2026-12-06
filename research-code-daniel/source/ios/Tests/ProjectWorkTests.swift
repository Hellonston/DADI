import Foundation
import Testing
@testable import Harness

@MainActor
struct ProjectWorkTests {
    @Test
    func projectWorkReflectsSessionsWaitingForTheUser() {
        let store = HarnessStore(client: DemoLinkClient())
        store.studio.sessions = [
            SessionRecord(id: "working", projectId: "p1", mode: .action, title: "Working", status: .working, engine: nil, revision: 1, updatedAt: 1),
            SessionRecord(id: "waiting", projectId: "p2", mode: .action, title: "Waiting", status: .needsAttention, engine: nil, revision: 1, updatedAt: 1),
        ]
        #expect(store.work(in: "p1") == .working)
        #expect(store.work(in: "p2") == .needsApproval)
        #expect(store.work(in: "p3") == .idle)
    }
}
