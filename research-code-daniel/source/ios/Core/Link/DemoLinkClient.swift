import Foundation

actor DemoLinkClient: LinkClient {
    nonisolated let isDemo = true

    private var projects: [ProjectRecord]
    private var sessions: [SessionRecord]
    private var messages: [String: [MessageRecord]]
    var workspaceOverrides: [String: JSONValue] = [:]
    var workspaceReadAttempts: [String: Int] = [:]
    private let historyDelay: Duration
    private(set) var historyRequestCount = 0
    private var workers: [WorkerRecord]
    private var runs: [RunRecord]
    private var approvals: [ApprovalRecord] = []
    private var devices: [DeviceRecord]
    private let scenario = DemoChatScenario.current
    private let epoch = "demo-epoch-1"
    private var sequence: Int64 = 1
    private var eventContinuation: AsyncStream<LinkEvent>.Continuation
    private var outputContinuation: AsyncStream<StreamChunk>.Continuation
    private let events: AsyncStream<LinkEvent>
    private let output: AsyncStream<StreamChunk>

    init(historyDelay: Duration = .zero) {
        self.historyDelay = historyDelay
        let now = Self.now()
        let project = ProjectRecord(id: "project-harness", name: "Harness", path: "~/Projects/harness", color: nil, icon: "terminal", updatedAt: now)
        let studio = ProjectRecord(id: "project-studio", name: "Studio experiments", path: "~/Projects/studio", color: nil, icon: "sparkles", updatedAt: now)
        projects = [project, studio]
        sessions = [
            SessionRecord(id: "session-action", projectId: project.id, mode: .action, title: "Mobile companion", status: .working, engine: "Codex", model: "gpt-test-model", permissionMode: "full-access", permissionModes: Self.permissionModes, revision: 4, updatedAt: now),
            SessionRecord(id: "session-creative", projectId: studio.id, mode: .creative, title: "Opening sequence", status: .idle, engine: "Claude", model: "claude-test-model", permissionMode: "full-access", permissionModes: Self.permissionModes, revision: 2, updatedAt: now)
        ]
        messages = [
            "session-action": [
                MessageRecord(id: "message-1", sessionId: "session-action", role: .user, text: "Add a native companion for the current desktop work.", at: now - 3_600_000),
                MessageRecord(id: "message-2", sessionId: "session-action", role: .assistant, text: "I’m building the project rail, live activity view, and a keyboard-safe composer.", at: now - 1_800_000)
            ],
            "session-creative": [
                MessageRecord(id: "message-3", sessionId: "session-creative", role: .assistant, text: "Three visual directions are ready to explore.", at: now - 900_000)
            ]
        ]
        workers = [
            WorkerRecord(id: "worker-ios", projectId: project.id, title: "iOS app", engine: "Codex", status: .working, round: 1, worktree: "ios-app", branch: "LupinnnX/ios-app", streamId: "stream-ios", updatedAt: now),
            WorkerRecord(id: "worker-review", projectId: project.id, title: "Protocol review", engine: "Claude", status: .reviewing, round: 1, worktree: nil, branch: nil, streamId: nil, updatedAt: now - 60_000)
        ]
        runs = [RunRecord(id: "run-ios", projectId: project.id, title: "Native iOS delivery", status: "working", startedAt: now - 5_400_000, finishedAt: nil, receipt: nil)]
        devices = [DeviceRecord(id: "device-demo", name: DeviceModelName.current, platform: "ios", pairedAt: now - 86_400_000, lastSeenAt: now, revokedAt: nil, scope: DeviceScopeRecord(projects: .all))]
        let (eventStream, eventContinuation) = AsyncStream<LinkEvent>.makeStream()
        let (outputStream, outputContinuation) = AsyncStream<StreamChunk>.makeStream()
        events = eventStream
        self.eventContinuation = eventContinuation
        output = outputStream
        self.outputContinuation = outputContinuation
        if let scenario {
            sessions[0] = scenario.session(replacing: sessions[0])
            messages[sessions[0].id] = scenario.messages(sessionId: sessions[0].id, now: now)
        }
    }

    func hostHello(client: HostClientDescriptor) async throws -> HostHelloResult {
        if case .object(let fixture) = Self.workspaceFixture,
           case .number(let delay) = fixture["hostHelloDelayMilliseconds"], delay > 0, delay <= 15000 {
            try await Task.sleep(for: .milliseconds(delay))
        }
        return HostHelloResult(hostId: "host-demo", hostName: "My Mac · Demo", protocolVersion: 1, minClientProtocol: 1, capabilities: Self.workspaceCapabilities + ["link.events.v1", "link.streams.v1", "project.create.v1", "session.send.v1", "session.options.permissions-only.v1", "worker.control.v1", "usage.summary.v1", "device.self.v1", "mission.v1"], epoch: epoch, seq: sequence, time: Self.now())
    }

    func snapshotGet() async throws -> LinkSnapshot {
        LinkSnapshot(epoch: epoch, seq: sequence, projects: projects, sessions: sessions, workers: workers, runs: runs, approvals: approvals, missions: [], usage: UsageSummary(providers: []))
    }

    func eventsSubscribe(epoch: String, afterSeq: Int64) async throws -> EventsSubscriptionResult {
        EventsSubscriptionResult(epoch: self.epoch, replayed: 0, snapshotRequired: epoch != self.epoch)
    }

    func eventsUnsubscribe() async throws {}

    func eventStream() async -> AsyncStream<LinkEvent> { events }

    func projectList() async throws -> ProjectListResult { ProjectListResult(projects: projects) }

    func projectCreate(name: String, source: ProjectSource) async throws -> ProjectRecord {
        let path: String?
        let icon: String
        switch source {
        case .empty: path = nil; icon = "folder"
        case .folder(let value): path = value; icon = "folder"
        case .clone:
            let safeName = name.lowercased().replacingOccurrences(of: " ", with: "-")
            path = "~/Projects/\(safeName)"
            icon = "arrow.down.to.line"
        }
        let project = ProjectRecord(id: "project-\(UUID().uuidString.lowercased())", name: name, path: path, color: nil, icon: icon, updatedAt: Self.now())
        projects.insert(project, at: 0)
        sequence += 1
        eventContinuation.yield(LinkEvent(epoch: epoch, seq: sequence, at: Self.now(), topic: "project.changed", record: .project(project)))
        return project
    }

    func sessionList(projectId: String) async throws -> SessionListResult {
        SessionListResult(sessions: sessions.filter { $0.projectId == projectId })
    }

    func sessionHistory(sessionId: String, before: String?, limit: Int?) async throws -> SessionHistoryResult {
        historyRequestCount += 1
        let all = messages[sessionId, default: []]
        if historyDelay > .zero { try await Task.sleep(for: historyDelay) }
        let end = before.flatMap { id in all.firstIndex(where: { $0.id == id }) } ?? all.endIndex
        let previous = Array(all[..<end])
        let count = min(limit ?? previous.count, previous.count)
        return SessionHistoryResult(messages: Array(previous.suffix(count)), hasMore: previous.count > count)
    }

    func sessionCreate(projectId: String, mode: HarnessMode, title: String?) async throws -> SessionCreateResult {
        let session = SessionRecord(id: "session-\(UUID().uuidString.lowercased())", projectId: projectId, mode: mode, title: title ?? "New session", status: .idle, engine: nil, revision: 1, updatedAt: Self.now())
        sessions.insert(session, at: 0)
        messages[session.id] = []
        emitSession(session)
        return SessionCreateResult(session: session)
    }

    func sessionSend(sessionId: String, text: String, revision: Int64, attachments: [String]) async throws -> SessionSendResult {
        guard scenario?.rejectsSends != true, sessions.contains(where: { $0.id == sessionId }) else { throw LinkClientError.featureUnavailable }
        let now = Self.now()
        let message = MessageRecord(id: "message-\(UUID().uuidString.lowercased())", sessionId: sessionId, role: .user, text: text, at: now)
        let reply = MessageRecord(id: "message-\(UUID().uuidString.lowercased())", sessionId: sessionId, role: .assistant, text: "Received by the demo computer. Pair Harness Link to send this to your live session.", at: now + 1)
        messages[sessionId, default: []].append(contentsOf: [message, reply])
        sequence += 1
        eventContinuation.yield(LinkEvent(epoch: epoch, seq: sequence, at: message.at, topic: "session.message", record: .message(message)))
        sequence += 1
        eventContinuation.yield(LinkEvent(epoch: epoch, seq: sequence, at: reply.at, topic: "session.message", record: .message(reply)))
        return SessionSendResult(accepted: true, messageId: message.id)
    }

    func sessionPermissionSet(sessionId: String, permissionMode: String) async throws -> SessionPermissionResult {
        guard Self.permissionModes.contains(permissionMode), let index = sessions.firstIndex(where: { $0.id == sessionId }) else {
            throw LinkClientError.featureUnavailable
        }
        sessions[index].permissionMode = permissionMode
        return SessionPermissionResult(permissionMode: permissionMode)
    }

    func sessionCancel(sessionId: String) async throws -> CancelResult {
        guard let index = sessions.firstIndex(where: { $0.id == sessionId }) else { return CancelResult(cancelled: false) }
        sessions[index].status = .idle
        sessions[index].updatedAt = Self.now()
        emitSession(sessions[index])
        return CancelResult(cancelled: true)
    }

    func workerList(projectId: String?) async throws -> WorkerListResult {
        WorkerListResult(workers: workers.filter { projectId == nil || $0.projectId == projectId })
    }

    func workerMessage(workerId: String, text: String, idem: String?) async throws -> AcceptedResult {
        AcceptedResult(accepted: workers.contains(where: { $0.id == workerId }))
    }

    func workerStop(workerId: String) async throws -> StoppedResult {
        guard let index = workers.firstIndex(where: { $0.id == workerId }) else { return StoppedResult(stopped: false) }
        workers[index].status = .idle
        workers[index].updatedAt = Self.now()
        sequence += 1
        eventContinuation.yield(LinkEvent(epoch: epoch, seq: sequence, at: Self.now(), topic: "worker.changed", record: .worker(workers[index])))
        return StoppedResult(stopped: true)
    }

    func runList(projectId: String?) async throws -> RunListResult {
        RunListResult(runs: runs.filter { projectId == nil || $0.projectId == projectId })
    }

    func runCancel(runId: String) async throws -> CancelResult {
        guard let index = runs.firstIndex(where: { $0.id == runId }) else { return CancelResult(cancelled: false) }
        runs[index].status = "cancelled"
        runs[index].finishedAt = Self.now()
        sequence += 1
        eventContinuation.yield(LinkEvent(epoch: epoch, seq: sequence, at: Self.now(), topic: "run.changed", record: .run(runs[index])))
        return CancelResult(cancelled: true)
    }

    func approvalList(projectId: String?) async throws -> ApprovalListResult {
        ApprovalListResult(approvals: approvals.filter { projectId == nil || $0.projectId == projectId })
    }

    func approvalRespond(approvalId: String, actionHash: String, revision: Int64, nonce: String, decision: ApprovalDecision, note: String?) async throws -> ApprovalResponseResult {
        ApprovalResponseResult(resolved: approvals.contains(where: { $0.id == approvalId && $0.actionHash == actionHash && $0.revision == revision && $0.nonce == nonce }))
    }

    func usageSummary() async throws -> UsageSummaryResult { UsageSummaryResult(providers: []) }

    func streamSubscribe(streamId: String, fromOffset: Int64) async throws -> StreamSubscriptionResult {
        let lines = [
            "Preparing the iOS workspace…\n",
            "Building the project rail and typed navigation…\n",
            "Waiting for simulator verification.\n"
        ]
        let startOffset = fromOffset
        var offset = startOffset
        for line in lines {
            outputContinuation.yield(StreamChunk(streamId: streamId, offset: offset, text: line, eof: false, truncated: false))
            offset += Int64(line.utf8.count)
        }
        return StreamSubscriptionResult(streamId: streamId, offset: startOffset, truncated: false)
    }

    func streamUnsubscribe(streamId: String) async throws {}

    func outputStream() async -> AsyncStream<StreamChunk> { output }

    func deviceSelf() async throws -> DeviceSelfResult {
        if case .object(let fixture) = Self.workspaceFixture,
           case .number(let delay) = fixture["deviceDelayMilliseconds"], delay > 0, delay <= 15000 {
            try await Task.sleep(for: .milliseconds(delay))
        }
        return DeviceSelfResult(device: devices[0])
    }

    func deviceRename(name: String) async throws -> DeviceSelfResult {
        let renamed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !renamed.isEmpty, renamed.count <= 80 else { throw DemoLinkError.invalidName }
        devices[0].name = renamed
        return DeviceSelfResult(device: devices[0])
    }

    func notificationsRegister(apnsToken: String, environment: PushEnvironment, sessions: Bool, missions: Bool) async throws -> NotificationsRegistrationResult {
        NotificationsRegistrationResult(ok: false)
    }

    private func emitSession(_ session: SessionRecord) {
        sequence += 1
        eventContinuation.yield(LinkEvent(epoch: epoch, seq: sequence, at: Self.now(), topic: "session.changed", record: .session(session)))
    }

    private static let permissionModes = ["full-access"]

    private static func now() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1_000)
    }
}

private enum DemoLinkError: Error {
    case invalidName
}
