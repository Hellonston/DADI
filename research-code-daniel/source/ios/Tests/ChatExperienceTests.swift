import Foundation
import Testing
import UIKit
@testable import Harness

@MainActor
struct ChatExperienceTests {
    @Test
    func desktopNavigationIconsReachTheNativeBundle() {
        for name in ["DesktopInbox", "DesktopRobot", "DesktopBrowser"] {
            #expect(UIImage(named: name) != nil)
        }
    }

    @Test
    func automaticAvatarShapesMatchDesktopNames() {
        #expect(ChatIdentity(name: "Atlas").resolvedShape == .triangle)
        #expect(ChatIdentity(name: "Nova").resolvedShape == .circle)
        #expect(ChatIdentity(name: "Orion").resolvedShape == .squircle)
        #expect(ChatIdentity(name: "A\u{1f989}").nameSeed == 57373)
    }

    @Test
    func inboxDraftsAndUnreadStateStayWithTheirConversation() throws {
        let inbox = InboxStore()
        inbox.drafts["atlas"] = "A draft for Atlas"
        inbox.select("nova")
        inbox.drafts["nova"] = "A draft for Nova"
        inbox.select("atlas")

        #expect(try #require(inbox.conversation("atlas")).unread == 0)
        #expect(inbox.drafts["atlas"] == "A draft for Atlas")
        #expect(inbox.drafts["nova"] == "A draft for Nova")
        inbox.send(to: "atlas")

        let atlas = try #require(inbox.conversation("atlas"))
        #expect(atlas.entries.last?.message.text == "A draft for Atlas")
        #expect(atlas.entries.last?.message.role == .user)
        #expect(inbox.drafts["atlas"] == "")
        #expect(inbox.drafts["nova"] == "A draft for Nova")
        #expect(inbox.conversation("nova")?.entries.last?.message.text != "A draft for Atlas")
    }

    @Test
    func sampleRepliesKeepTheirActualAgentInTeamConversations() throws {
        let inbox = InboxStore()
        let team = try #require(inbox.conversation("team"))
        #expect(inbox.entries(for: team).map(\.author.name) == ["Atlas", "Nova"])
        #expect(inbox.identity(for: team).kind == .team)
        #expect(InboxStore().drafts.isEmpty)
    }

    @Test
    func blankAndUnknownInboxSendsPreserveConversationState() {
        let inbox = InboxStore()
        let count = inbox.conversation("atlas")?.entries.count
        inbox.drafts["atlas"] = " \n "
        inbox.send(to: "atlas")
        inbox.drafts["missing"] = "Keep this"
        inbox.send(to: "missing")

        #expect(inbox.conversation("atlas")?.entries.count == count)
        #expect(inbox.drafts["missing"] == "Keep this")
        #expect(inbox.conversations.count == 4)
    }

    @Test
    func actionDestinationsAndSuitesPreserveSeparatePathsAndLaunchDrafts() {
        let store = HarnessStore(client: DemoLinkClient())
        store.workspace.navigationPath = [.inboxConversation(id: "atlas")]
        store.navigate(to: .studio(projectId: "p1"))
        store.workspace.launchDrafts["p1"] = "Action task"
        store.workspace.destination = .inbox
        #expect(store.workspace.navigationPath == [.inboxConversation(id: "atlas")])
        store.setMode(.creative)
        store.workspace.launchDrafts["p1"] = "Creator idea"
        store.navigate(to: .studio(projectId: "p1"))
        store.setMode(.action)
        store.workspace.destination = .agents
        #expect(store.workspace.navigationPath == [.studio(projectId: "p1")])
        #expect(store.workspace.launchDrafts["p1"] == "Action task")
        store.setMode(.creative)
        #expect(store.workspace.launchDrafts["p1"] == "Creator idea")
    }

    @Test
    func launchingAnAgentCreatesOneScopedSessionAndDeliversThePrompt() async throws {
        let client = DemoLinkClient()
        let studio = StudioStore(client: client)
        let session = try #require(await studio.launch(projectId: "p1", mode: .action, text: "  Review the changes  "))
        let history = try await client.sessionHistory(sessionId: session.id, before: nil, limit: 100)

        #expect(studio.sessions.count == 1)
        #expect(session.projectId == "p1")
        #expect(session.mode == .action)
        #expect(history.messages.filter { $0.role == .user }.map(\.text) == ["Review the changes"])
        #expect(studio.drafts[session.id] == "")
    }

    @Test
    func blankLaunchDoesNotCreateAHostSession() async {
        let studio = StudioStore(client: DemoLinkClient())
        #expect(await studio.launch(projectId: "p1", mode: .creative, text: " \n") == nil)
        #expect(studio.sessions.isEmpty)
    }

    @Test
    func agentEditsUpdatePersonalAndTeamIdentityWithoutReplacingMessages() throws {
        let inbox = InboxStore()
        let team = try #require(inbox.conversation("team"))
        let originalIDs = team.entries.map(\.id)
        var draft = try #require(inbox.agents.first { $0.id == "atlas" })
        draft.name = "Orion"
        draft.tint = .rose
        #expect(inbox.identity(for: try #require(inbox.conversation("atlas"))).name == "Atlas")
        #expect(inbox.saveAgent(draft))
        #expect(inbox.identity(for: try #require(inbox.conversation("atlas"))).name == "Orion")
        #expect(inbox.entries(for: team).map(\.author.name) == ["Orion", "Nova"])
        #expect(inbox.entries(for: team).first?.author.tint == .rose)
        #expect(inbox.conversation("team")?.entries.map(\.id) == originalIDs)
    }

    @Test
    func editingAnOlderDraftAgentRetiresItsHiddenModeAndAllowsMessages() throws {
        let inbox = InboxStore()
        var agent = try #require(inbox.agents.first { $0.id == "atlas" })
        agent.mode = .draft
        #expect(inbox.saveAgent(agent))
        #expect(inbox.agents.first { $0.id == "atlas" }?.mode == .normal)
        inbox.drafts["atlas"] = "Keep until active"
        let count = inbox.conversation("atlas")?.entries.count
        inbox.send(to: "atlas")
        #expect(inbox.drafts["atlas"] == "")
        #expect(inbox.conversation("atlas")?.entries.count == (count ?? 0) + 1)
    }

    @Test
    func navigationCallbacksCannotReplaceAnotherDestinationsPath() {
        let workspace = WorkspaceState()
        let inboxPath = workspace.pathBinding()
        workspace.destination = .agents
        workspace.navigationPath = [.studio(projectId: "p")]
        inboxPath.wrappedValue = [.inboxConversation(id: "atlas")]
        #expect(workspace.navigationPath == [.studio(projectId: "p")])
        workspace.destination = .inbox
        #expect(workspace.navigationPath == [.inboxConversation(id: "atlas")])
    }

    @Test
    func launchContextRemainsBoundToItsOriginalSuite() {
        let store = HarnessStore(client: DemoLinkClient())
        let action = store.workspace(for: .action)
        action.launchDrafts["p"] = "Action task"
        store.setMode(.creative)
        store.workspace.launchDrafts["p"] = "Creator idea"
        #expect(store.workspace(for: .action) === action)
        #expect(store.workspace(for: .action).launchDrafts["p"] == "Action task")
        #expect(store.workspace(for: .creative).launchDrafts["p"] == "Creator idea")
        #expect(store.workspace(for: .creative) !== action)
    }
}
