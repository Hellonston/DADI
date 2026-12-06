import Foundation
import Testing
@testable import Harness

@MainActor
struct InboxCreationTests {
    @Test
    func createdRecordsAndTheirMessagesSurviveRelaunch() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appending(path: "inbox.json")
        let inbox = InboxStore(storageURL: file)
        let agent = try #require(inbox.createAgent(name: "  Iris  ", description: "Research partner"))
        let team = try #require(inbox.createTeam(name: "Phone team", memberIDs: [agent, "atlas"]))
        let draft = InboxAutomation(name: "Daily research", agentID: agent, prompt: "Summarize today's research.")
        #expect(inbox.createAutomation(draft) == draft.id)
        inbox.drafts[team] = "Keep the next steps here"
        inbox.send(to: team)
        let restored = InboxStore(storageURL: file)
        #expect(restored.agents.first { $0.id == agent }?.name == "Iris")
        #expect(restored.conversation(team)?.entries.last?.message.text == "Keep the next steps here")
        #expect(restored.automations.first { $0.id == draft.id }?.agentID == agent)
        #expect(restored.conversation(draft.id)?.isAutomation == true)
        #expect(restored.persistenceError == nil)
    }

    @Test
    func invalidCreationsDoNotLeavePartialRecords() {
        let inbox = InboxStore()
        #expect(inbox.createAgent(name: " \n ", description: "") == nil)
        #expect(inbox.createTeam(name: "Empty", memberIDs: ["missing"]) == nil)
        #expect(inbox.createAutomation(InboxAutomation(name: "Task", agentID: "missing", prompt: "Run")) == nil)
        #expect(inbox.createAutomation(InboxAutomation(id: "atlas", name: "Task", agentID: "atlas", prompt: "Run")) == nil)
        #expect(inbox.createAutomation(InboxAutomation(name: "Task", agentID: "atlas", prompt: "Run", hour: 25)) == nil)
        #expect(inbox.agents.count == 2)
        #expect(inbox.conversations.count == 4)
    }

    @Test
    func aFailedWritePreservesRecordsAndTheMessageDraft() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let obstacle = folder.appending(path: "file")
        try Data("occupied".utf8).write(to: obstacle)
        let inbox = InboxStore(storageURL: obstacle.appending(path: "inbox.json"))
        #expect(inbox.createAgent(name: "Iris", description: "") == nil)
        #expect(inbox.agents.count == 2)
        let count = inbox.conversation("atlas")?.entries.count
        inbox.drafts["atlas"] = "Keep this draft"
        inbox.send(to: "atlas")
        #expect(inbox.conversation("atlas")?.entries.count == count)
        #expect(inbox.drafts["atlas"] == "Keep this draft")
        #expect(inbox.persistenceError != nil)
    }

    @Test
    func unreadableStorageIsNotOverwrittenWithFixtures() throws {
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let original = Data("unreadable Inbox".utf8)
        try original.write(to: file)
        let inbox = InboxStore(storageURL: file)
        #expect(inbox.persistenceError != nil)
        #expect(inbox.createTeam(name: "Team", memberIDs: ["atlas"]) == nil)
        #expect(try Data(contentsOf: file) == original)
    }

    @Test
    func globalZonesKeepTheOriginalActionDestination() {
        let store = HarnessStore(client: DemoLinkClient())
        store.navigate(to: .workspaceZone(.automations))
        #expect(store.workspace.destination == .inbox)
        #expect(store.workspace.navigationPath == [.workspaceZone(.automations)])
    }
}
