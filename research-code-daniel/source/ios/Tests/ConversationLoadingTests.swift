import Foundation
import Testing
@testable import Harness

actor ControlledWorkspaceTransport: WorkspaceTransport {
    private(set) var requests: [String] = []
    private var pending: [String: CheckedContinuation<JSONValue, any Error>] = [:]
    private var waiters: [String: CheckedContinuation<Void, Never>] = [:]

    func workspaceRequest(action: String, input: JSONValue, idem: String?) async throws -> JSONValue {
        requests.append(action)
        return try await withCheckedThrowingContinuation { continuation in
            pending[action] = continuation
            waiters.removeValue(forKey: action)?.resume()
        }
    }

    func waitForRequest(_ action: String) async {
        if pending[action] != nil { return }
        await withCheckedContinuation { waiters[action] = $0 }
    }

    func complete(_ action: String, with result: Result<JSONValue, any Error>) {
        pending.removeValue(forKey: action)?.resume(with: result)
    }
}

@MainActor
struct ConversationLoadingTests {
    @Test
    func profilesWithoutAPhotoEncodeTheRequiredNullImage() throws {
        let workspace = PersonalWorkspaceStore(client: WorkspaceTestTransport())
        let config = WorkspaceAgentConfig(name: "Atlas", model: "default")
        guard case .object(let encoded) = try workspace.encode(config), case .object(let appearance) = encoded["appearance"] else {
            Issue.record("Expected an encoded profile appearance")
            return
        }
        #expect(appearance["image"] == .null)
        #expect(appearance["shape"] == .string("auto"))
        #expect(appearance["color"] == .string("blue"))
    }

    @Test
    func aChatWaitsForItsFirstHistoryAndKeepsMessagesVisibleDuringPollingFailure() async throws {
        let fixture = try fixture()
        let transport = ControlledWorkspaceTransport()
        let workspace = PersonalWorkspaceStore(client: transport)
        let conversation = WorkspaceConversationStore(workspace: workspace, chat: .agent("agent"))
        #expect(conversation.historyState == .loading)
        let initial = Task { await conversation.refresh() }
        await transport.waitForRequest("agents.view")
        #expect(conversation.historyState == .loading)
        await transport.complete("agents.view", with: .success(try #require(fixture["agentView"])))
        await initial.value
        #expect(conversation.historyState == .ready)
        let messages = conversation.entries.map(\.id)
        #expect(!messages.isEmpty)
        let refresh = Task { await conversation.refresh() }
        await transport.waitForRequest("agents.view")
        #expect(conversation.historyState == .ready)
        await transport.complete("agents.view", with: .failure(URLError(.networkConnectionLost)))
        await refresh.value
        #expect(conversation.historyState == .ready)
        #expect(conversation.entries.map(\.id) == messages)
        #expect(conversation.error != nil)
        let retry = Task { await conversation.refresh() }
        await transport.waitForRequest("agents.view")
        await transport.complete("agents.view", with: .success(try #require(fixture["agentView"])))
        await retry.value
        #expect(conversation.error == nil)
        workspace.drafts[conversation.chat] = "Keep this unsent draft"
        let send = Task { await conversation.send() }
        await transport.waitForRequest("agents.submit")
        await transport.complete("agents.submit", with: .failure(URLError(.networkConnectionLost)))
        await send.value
        let sendError = conversation.error
        #expect(sendError != nil)
        let poll = Task { await conversation.refresh() }
        await transport.waitForRequest("agents.view")
        await transport.complete("agents.view", with: .success(try #require(fixture["agentView"])))
        await poll.value
        #expect(conversation.error == sendError)
        #expect(workspace.drafts[conversation.chat] == "Keep this unsent draft")
    }

    @Test
    func anInitialFailureCanRetryAndLeavingTheChatKeepsItsAsyncLoad() async throws {
        let fixture = try fixture()
        let transport = ControlledWorkspaceTransport()
        let workspace = PersonalWorkspaceStore(client: transport)
        let conversation = WorkspaceConversationStore(workspace: workspace, chat: .team("team"))
        let first = Task { await conversation.refresh() }
        await transport.waitForRequest("teams.view")
        await transport.complete("teams.view", with: .failure(URLError(.networkConnectionLost)))
        await first.value
        guard case .failed = conversation.historyState else { Issue.record("Expected a retryable history failure"); return }
        let retry = Task { await conversation.refresh() }
        await transport.waitForRequest("teams.view")
        #expect(conversation.historyState == .loading)
        retry.cancel()
        await transport.complete("teams.view", with: .success(try #require(fixture["teamView"])))
        await retry.value
        #expect(conversation.historyState == .ready)
        #expect(!conversation.entries.isEmpty)
    }

    @Test
    func savedProfilesSurviveOlderInboxAndConversationResponses() async throws {
        let fixture = try fixture()
        let transport = ControlledWorkspaceTransport()
        let workspace = PersonalWorkspaceStore(client: transport)
        let agents = try JSONDecoder().decode([WorkspaceAgent].self, from: JSONEncoder().encode(try #require(fixture["agents"])))
        let agent = try #require(agents.first)
        workspace.agents = agents
        workspace.agents[0].mode = "orchestrate"
        #expect(workspace.agents[0].config.mode == "normal")
        let conversation = WorkspaceConversationStore(workspace: workspace, chat: .agent(agent.id))
        let inboxRefresh = Task { await workspace.refresh() }
        await transport.waitForRequest("agents.list")
        await transport.waitForRequest("teams.list")
        let chatRefresh = Task { await conversation.refresh() }
        await transport.waitForRequest("agents.view")
        var config = agent.config
        config.name = "Orion"
        config.role = "Reviewer"
        config.instructions = "Keep these saved instructions."
        config.appearance.color = .rose
        guard case .array(let fixtureAgents) = fixture["agents"], case .object(var saved) = fixtureAgents.first else {
            Issue.record("Expected an agent fixture")
            return
        }
        guard case .object(let fields) = try workspace.encode(config) else { Issue.record("Expected profile fields"); return }
        saved.merge(fields) { _, new in new }
        let save = Task { try await workspace.saveAgent(config, id: agent.id, projectID: nil, catalogWrite: false) }
        await transport.waitForRequest("agents.configure")
        await transport.complete("agents.configure", with: .success(.object(["worker": .object(saved), "complete": .bool(true)])))
        let result = try await save.value
        #expect(result.complete)
        await transport.complete("agents.list", with: .success(try #require(fixture["agents"])))
        await transport.complete("teams.list", with: .success(try #require(fixture["teams"])))
        await transport.complete("agents.view", with: .success(try #require(fixture["agentView"])))
        await inboxRefresh.value
        await chatRefresh.value
        let reopened = try #require(workspace.agents.first).config
        #expect(reopened.name == "Orion")
        #expect(reopened.instructions == config.instructions)
        #expect(reopened.role == "Reviewer")
        #expect(reopened.appearance.color == .rose)
    }

    @Test
    func studioHistoryIsScopedAndAnEmptyResultEndsLoading() async {
        let studio = StudioStore(client: DemoLinkClient())
        #expect(studio.historyState(for: "new") == .loading)
        await studio.loadHistory(for: "new")
        #expect(studio.historyState(for: "new") == .ready)
        #expect(studio.historyState(for: "other") == .loading)
    }

    @Test
    func replacingACancelledHistoryWaiterSharesTheReadAndFinishesLoading() async {
        let client = DemoLinkClient(historyDelay: .milliseconds(100))
        let studio = StudioStore(client: client)
        let first = Task { await studio.loadHistory(for: "new") }
        for _ in 0..<1000 {
            if await client.historyRequestCount > 0 { break }
            await Task.yield()
        }
        #expect(await client.historyRequestCount == 1)
        first.cancel()
        let replacement = Task { await studio.loadHistory(for: "new") }
        await first.value
        await replacement.value
        #expect(studio.historyState(for: "new") == .ready)
        #expect(await client.historyRequestCount == 1)
    }

    @Test
    func reopeningInboxChatsKeepsHistoryScrollAndDraftsWithoutAnotherRead() async throws {
        let fixture = try fixture()
        let transport = ControlledWorkspaceTransport()
        let workspace = PersonalWorkspaceStore(client: transport)
        let chat = WorkspaceChat.agent("cached-agent")
        let first = workspace.conversation(for: chat)
        let loading = Task { await first.refresh() }
        await transport.waitForRequest("agents.view")
        let replacement = workspace.conversation(for: chat)
        let secondWaiter = Task { await replacement.refreshIfNeeded() }
        await Task.yield()
        await transport.complete("agents.view", with: .success(try #require(fixture["agentView"])))
        await loading.value
        await secondWaiter.value
        first.scrollAnchor = first.messages.first?.id
        workspace.drafts[chat] = "Keep this draft"
        let reopened = workspace.conversation(for: chat)
        #expect(first === reopened)
        #expect(reopened.historyState == .ready)
        #expect(reopened.scrollAnchor == first.messages.first?.id)
        #expect(workspace.drafts[chat] == "Keep this draft")
        await reopened.refreshIfNeeded()
        #expect(await transport.requests == ["agents.view"])
        let otherHost = PersonalWorkspaceStore(client: transport)
        #expect(otherHost.conversation(for: chat) !== reopened)
        #expect(otherHost.conversation(for: chat).messages.isEmpty)
    }

    @Test
    func conversationCacheReleasesItsComputerAndHistoriesWhenTheHostChanges() {
        weak var computer: PersonalWorkspaceStore?
        weak var history: WorkspaceConversationStore?
        do {
            let workspace = PersonalWorkspaceStore(client: WorkspaceTestTransport())
            computer = workspace
            history = workspace.conversation(for: .agent("cached"))
            #expect(history != nil)
        }
        #expect(computer == nil)
        #expect(history == nil)
    }

    @Test
    func completedStudioHistoryIsCachedAndOnlyExplicitRefreshReadsAgain() async {
        let client = DemoLinkClient()
        let studio = StudioStore(client: client)
        await studio.loadHistory(for: "saved")
        await studio.loadHistory(for: "saved")
        #expect(await client.historyRequestCount == 1)
        await studio.loadHistory(for: "saved", refresh: true)
        #expect(await client.historyRequestCount == 2)
    }

    @Test
    func aCompletedSessionUpdateRefreshesItsCachedFinalReply() async throws {
        let client = DemoLinkClient()
        let session = try await client.sessionCreate(projectId: "project", mode: .action, title: "Cached session").session
        let studio = StudioStore(client: client)
        studio.apply(session)
        await studio.loadHistory(for: session.id)
        #expect(studio.messages(for: session.id).isEmpty)
        _ = try await client.sessionSend(sessionId: session.id, text: "Newest message", revision: session.revision, attachments: [])
        var completed = session
        completed.revision += 1
        completed.updatedAt += 1
        studio.apply(completed)
        for _ in 0..<1000 {
            if studio.messages(for: session.id).count == 2 { break }
            await Task.yield()
        }
        #expect(studio.messages(for: session.id).first?.text == "Newest message")
        #expect(studio.messages(for: session.id).last?.role == .assistant)
        #expect(await client.historyRequestCount == 2)
    }

    @Test
    func aSessionCompletionDuringAnOlderReadQueuesAFreshHistoryRead() async throws {
        let client = DemoLinkClient(historyDelay: .milliseconds(80))
        let session = try await client.sessionCreate(projectId: "project", mode: .action, title: "Pending session").session
        let studio = StudioStore(client: client)
        studio.apply(session)
        await studio.loadHistory(for: session.id)
        let poll = Task { await studio.loadHistory(for: session.id, refresh: true) }
        for _ in 0..<1000 {
            if await client.historyRequestCount == 2 { break }
            await Task.yield()
        }
        #expect(await client.historyRequestCount == 2)
        _ = try await client.sessionSend(sessionId: session.id, text: "Arrived after the read started", revision: session.revision, attachments: [])
        var completed = session
        completed.revision += 1
        completed.updatedAt += 1
        studio.apply(completed)
        await poll.value
        #expect(await client.historyRequestCount == 3)
        #expect(studio.messages(for: session.id).first?.text == "Arrived after the read started")
    }

    @Test
    func reconnectSnapshotsRefreshChangedCachedSessionsInTheBackground() async throws {
        let client = DemoLinkClient()
        let session = try await client.sessionCreate(projectId: "project", mode: .action, title: "Reconnected").session
        let studio = StudioStore(client: client)
        studio.apply(session)
        await studio.loadHistory(for: session.id)
        _ = try await client.sessionSend(sessionId: session.id, text: "Sent while disconnected", revision: session.revision, attachments: [])
        var snapshot = try await client.snapshotGet()
        var changed = session
        changed.revision += 1
        changed.updatedAt += 1
        snapshot.sessions = [changed]
        studio.load(snapshot)
        for _ in 0..<1000 {
            if studio.messages(for: session.id).count == 2 { break }
            await Task.yield()
        }
        #expect(studio.messages(for: session.id).first?.text == "Sent while disconnected")
        #expect(studio.historyState(for: session.id) == .ready)
    }

    @Test
    func sendingDuringAPendingRefreshReadsTheAcceptedMessageAfterThatRefresh() async throws {
        let fixture = try fixture()
        let transport = ControlledWorkspaceTransport()
        let workspace = PersonalWorkspaceStore(client: transport)
        let chat = WorkspaceChat.agent("agent")
        let conversation = workspace.conversation(for: chat)
        let oldView = try #require(fixture["agentView"])
        let initial = Task { await conversation.refresh() }
        await transport.waitForRequest("agents.view")
        await transport.complete("agents.view", with: .success(oldView))
        await initial.value
        let poll = Task { await conversation.refresh() }
        await transport.waitForRequest("agents.view")
        workspace.drafts[chat] = "The latest message"
        let send = Task { await conversation.send() }
        await transport.waitForRequest("agents.submit")
        await transport.complete("agents.submit", with: .success(.object(["messageId": .string("new-message"), "runId": .string("new-run")])))
        await transport.complete("agents.view", with: .success(oldView))
        await poll.value
        await transport.waitForRequest("agents.view")
        guard case .object(var updated) = oldView, case .array(var messages) = updated["messages"] else { Issue.record("Expected a conversation fixture"); return }
        messages.append(.object(["id": .string("new-message"), "role": .string("user"), "content": .string("The latest message"), "createdAt": .number(2000000000000)]))
        updated["messages"] = .array(messages)
        await transport.complete("agents.view", with: .success(.object(updated)))
        await send.value
        #expect(conversation.messages.last?.content == "The latest message")
        #expect(workspace.drafts[chat] == "")
        #expect(await transport.requests.filter { $0 == "agents.view" }.count == 3)
    }

    private func fixture() throws -> [String: JSONValue] {
        let url = try #require(Bundle(for: ConversationFixtureMarker.self).url(forResource: "workspace", withExtension: "json"))
        return try JSONDecoder().decode([String: JSONValue].self, from: Data(contentsOf: url))
    }
}

private final class ConversationFixtureMarker: NSObject {}
