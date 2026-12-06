import Foundation
import HarnessLink

actor LiveLinkClient: LinkClient {
    nonisolated let isDemo = false

    private let credentials: LinkPeerCredentials
    private let transport: (any LinkTransport)?
    private let cursorKey: String
    private var peer: LinkPeer?
    private var host: HostHelloResult?
    private var cursorEpoch: String?
    private var lastSequence: Int64
    private var state: LinkConnectionState = .connecting
    private var isStopped = false
    private var reconnectTask: Task<Void, Never>?
    private var incomingTask: Task<Void, Never>?
    private var closeTask: Task<Void, Never>?
    private var snapshotAck: CheckedContinuation<Void, Never>?
    private var eventContinuation: AsyncStream<LinkEvent>.Continuation
    private let events: AsyncStream<LinkEvent>
    private var snapshotContinuation: AsyncStream<LinkSnapshot>.Continuation
    private let snapshots: AsyncStream<LinkSnapshot>
    private var connectionContinuation: AsyncStream<LinkConnectionState>.Continuation
    private let connections: AsyncStream<LinkConnectionState>
    private var outputContinuation: AsyncStream<StreamChunk>.Continuation
    private let output: AsyncStream<StreamChunk>

    init(credentials: LinkPeerCredentials, transport: (any LinkTransport)? = nil) {
        self.credentials = credentials
        self.transport = transport
        cursorKey = "HarnessLink.cursor.\(credentials.hostId).\(credentials.deviceId)"
        cursorEpoch = UserDefaults.standard.string(forKey: "\(cursorKey).epoch")
        lastSequence = Int64(UserDefaults.standard.object(forKey: "\(cursorKey).sequence") as? Int ?? 0)
        (events, eventContinuation) = AsyncStream<LinkEvent>.makeStream(bufferingPolicy: .bufferingNewest(512))
        (snapshots, snapshotContinuation) = AsyncStream<LinkSnapshot>.makeStream(bufferingPolicy: .bufferingNewest(4))
        (connections, connectionContinuation) = AsyncStream<LinkConnectionState>.makeStream(bufferingPolicy: .bufferingNewest(8))
        (output, outputContinuation) = AsyncStream<StreamChunk>.makeStream(bufferingPolicy: .bufferingNewest(512))
        connectionContinuation.yield(.connecting)
    }

    func disconnect() async {
        isStopped = true
        reconnectTask?.cancel()
        reconnectTask = nil
        incomingTask?.cancel()
        closeTask?.cancel()
        closeTask = nil
        snapshotAck?.resume()
        snapshotAck = nil
        let previous = peer
        peer = nil
        if let previous { await previous.close() }
    }

    func recoverInitialConnection() async {
        guard !isStopped else { return }
        cursorEpoch = nil
        let previous = peer
        peer = nil
        incomingTask?.cancel()
        closeTask?.cancel()
        if let previous { await previous.close() }
        setState(.reconnecting)
        scheduleReconnect(closeCode: nil)
    }

    func hostHello(client: HostClientDescriptor) async throws -> HostHelloResult {
        do {
            if peer == nil { try await establish() }
            let hello: HostHelloResult = try await call("host.hello", [
                "client": try jsonValue(client),
                "protocol": .number(1),
                "capabilities": .array([
                    .string("link.events.v1"), .string("link.streams.v1"), .string("project.create.v1"),
                    .string("session.send.v1"), .string("worker.control.v1"), .string("approval.respond.v1"),
                    .string("session.options.v1"), .string("usage.summary.v1"), .string("device.scope.v1"),
                    .string("device.self.v1"), .string("mission.v1"), .string("asset.upload.v1"), .string("changes.v1"),
                    .string("automation.v1"), .string("appearance.v1"), .string("push.apns.v1"), .string("host.presentation.v1"),
                ]),
            ])
            host = hello
            setState(.connected(hello.hostName))
            return hello
        } catch {
            if peer == nil, !isRevoked(error) { scheduleReconnect(closeCode: nil) }
            throw error
        }
    }

    func snapshotGet() async throws -> LinkSnapshot {
        try await call("snapshot.get", [:])
    }

    func currentHost() -> HostHelloResult? { host }

    func eventsSubscribe(epoch: String, afterSeq: Int64) async throws -> EventsSubscriptionResult {
        try await call("events.subscribe", ["epoch": .string(epoch), "afterSeq": .number(Double(afterSeq))])
    }

    func eventsUnsubscribe() async throws { _ = try await call("events.unsubscribe", [:]) as EmptyResult }
    func eventStream() async -> AsyncStream<LinkEvent> { events }
    func snapshotStream() async -> AsyncStream<LinkSnapshot> { snapshots }
    func connectionStream() async -> AsyncStream<LinkConnectionState> { connections }
    func outputStream() async -> AsyncStream<StreamChunk> { output }

    func acknowledgeEvent(epoch: String, sequence: Int64) async {
        guard cursorEpoch == nil || cursorEpoch == epoch, sequence > lastSequence else { return }
        cursorEpoch = epoch
        lastSequence = sequence
        persistCursor()
    }

    func acknowledgeSnapshot(epoch: String, sequence: Int64) async {
        cursorEpoch = epoch
        lastSequence = sequence
        persistCursor()
        snapshotAck?.resume()
        snapshotAck = nil
    }

    func projectList() async throws -> ProjectListResult { try await call("project.list", [:]) }

    func projectCreate(name: String, source: ProjectSource) async throws -> ProjectRecord {
        let result: ProjectCreateResult = try await call("project.create", [
            "name": .string(name), "source": try jsonValue(source),
        ])
        return result.project
    }

    func sessionList(projectId: String) async throws -> SessionListResult {
        try await call("session.list", ["projectId": .string(projectId)])
    }

    func sessionHistory(sessionId: String, before: String?, limit: Int?) async throws -> SessionHistoryResult {
        var params: [String: JSONValue] = ["sessionId": .string(sessionId)]
        if let before { params["before"] = .string(before) }
        if let limit { params["limit"] = .number(Double(limit)) }
        return try await call("session.history", params)
    }

    func sessionCreate(projectId: String, mode: HarnessMode, title: String?) async throws -> SessionCreateResult {
        var params: [String: JSONValue] = ["projectId": .string(projectId), "mode": .string(mode.rawValue)]
        if let title { params["title"] = .string(title) }
        return try await call("session.create", params)
    }

    func sessionSend(sessionId: String, text: String, revision: Int64, attachments: [String]) async throws -> SessionSendResult {
        var params: [String: JSONValue] = [
            "sessionId": .string(sessionId), "text": .string(text), "revision": .number(Double(revision)),
        ]
        if !attachments.isEmpty { params["attachments"] = .array(attachments.map(JSONValue.string)) }
        return try await call("session.send", params)
    }

    func sessionPermissionSet(sessionId: String, permissionMode: String) async throws -> SessionPermissionResult {
        try await call("session.permissions.set", [
            "sessionId": .string(sessionId), "permissionMode": .string(permissionMode),
        ])
    }

    func sessionCancel(sessionId: String) async throws -> CancelResult {
        try await call("session.cancel", ["sessionId": .string(sessionId)])
    }

    func workerList(projectId: String?) async throws -> WorkerListResult {
        try await call("worker.list", optionalProject(projectId))
    }

    func workerMessage(workerId: String, text: String, idem: String?) async throws -> AcceptedResult {
        try await call("worker.message", ["workerId": .string(workerId), "text": .string(text)], idem: idem)
    }

    func workerStop(workerId: String) async throws -> StoppedResult {
        try await call("worker.stop", ["workerId": .string(workerId)])
    }

    func runList(projectId: String?) async throws -> RunListResult { try await call("run.list", optionalProject(projectId)) }
    func runCancel(runId: String) async throws -> CancelResult { try await call("run.cancel", ["runId": .string(runId)]) }
    func approvalList(projectId: String?) async throws -> ApprovalListResult { try await call("approval.list", optionalProject(projectId)) }

    func approvalRespond(approvalId: String, actionHash: String, revision: Int64, nonce: String, decision: ApprovalDecision, note: String?) async throws -> ApprovalResponseResult {
        var params: [String: JSONValue] = [
            "approvalId": .string(approvalId), "actionHash": .string(actionHash),
            "revision": .number(Double(revision)), "nonce": .string(nonce), "decision": .string(decision.rawValue),
        ]
        if let note { params["note"] = .string(note) }
        return try await call("approval.respond", params)
    }

    func usageSummary() async throws -> UsageSummaryResult { try await call("usage.summary", [:]) }
    func deviceSelf() async throws -> DeviceSelfResult { try await call("device.self", [:]) }
    func deviceRename(name: String) async throws -> DeviceSelfResult {
        try await call("device.rename", ["name": .string(name)])
    }

    func readPresentation() async throws -> HostPresentation {
        let response: PresentationCommandResult = try await call("host.read", [
            "domain": .string("presentation"), "action": .string("get"), "input": .object([:])
        ])
        return response.value.presentation
    }

    func updatePresentation(_ presentation: HostPresentation, name: String, kind: HostPresentation.Kind, requestId: String) async throws -> HostPresentation {
        let response: PresentationCommandResult = try await call("host.command", [
            "domain": .string("presentation"), "action": .string("update"),
            "input": .object(["name": .string(name), "kind": .string(kind.rawValue),
                              "expectedRevision": .number(Double(presentation.revision)), "requestId": .string(requestId)])
        ], idem: requestId)
        return response.value.presentation
    }

    func streamSubscribe(streamId: String, fromOffset: Int64) async throws -> StreamSubscriptionResult {
        try await call("stream.subscribe", ["streamId": .string(streamId), "fromOffset": .number(Double(fromOffset))])
    }

    func streamUnsubscribe(streamId: String) async throws {
        _ = try await call("stream.unsubscribe", ["streamId": .string(streamId)]) as EmptyResult
    }

    func notificationsRegister(apnsToken: String, environment: PushEnvironment, sessions: Bool, missions: Bool) async throws -> NotificationsRegistrationResult {
        try await call("notifications.register", ["apnsToken": .string(apnsToken), "environment": .string(environment.rawValue), "categories": .object(["sessions": .bool(sessions), "missions": .bool(missions)])])
    }

    func assetList(projectId: String, kind: String?) async throws -> AssetListResult {
        var params: [String: JSONValue] = ["projectId": .string(projectId)]
        if let kind { params["kind"] = .string(kind) }
        return try await call("asset.list", params)
    }

    func assetGet(assetId: String) async throws -> AssetResult { try await call("asset.get", ["assetId": .string(assetId)]) }

    func assetRead(assetId: String, offset: Int64, length: Int) async throws -> AssetReadResult {
        try await call("asset.read", ["assetId": .string(assetId), "offset": .number(Double(offset)), "length": .number(Double(length))])
    }

    func assetUploadBegin(projectId: String, name: String, mime: String, size: Int64, sha256: String) async throws -> UploadBeginResult {
        try await call("asset.uploadBegin", [
            "projectId": .string(projectId), "name": .string(name), "mime": .string(mime),
            "size": .number(Double(size)), "sha256": .string(sha256),
        ])
    }

    func assetUploadChunk(uploadId: String, offset: Int64, data: String, idem: String, requestId: String?, transport: AssetUploadTransport) async throws -> UploadChunkResult {
        let fields: [String: JSONValue] = [
            "uploadId": .string(uploadId), "offset": .number(Double(offset)), "data": .string(data),
        ]
        switch transport {
        case .webSocket:
            return try await call("asset.uploadChunk", fields, idem: idem, timeout: 60)
        case .backgroundSession:
            return try await backgroundUploadChunk(uploadId: uploadId, offset: offset, fields: fields, idem: idem, requestId: requestId)
        }
    }

    func assetUploadFinish(uploadId: String) async throws -> AssetResult {
        try await call("asset.uploadFinish", ["uploadId": .string(uploadId)])
    }

    func generationList(projectId: String) async throws -> GenerationListResult {
        try await call("generation.list", ["projectId": .string(projectId)])
    }

    func generationStart(projectId: String, kind: String, prompt: String, model: String, referenceAssetIds: [String]?, params extra: JSONValue?) async throws -> GenerationResult {
        var params: [String: JSONValue] = [
            "projectId": .string(projectId), "kind": .string(kind), "prompt": .string(prompt), "model": .string(model),
        ]
        if let referenceAssetIds { params["referenceAssetIds"] = .array(referenceAssetIds.map(JSONValue.string)) }
        if let extra { params["params"] = extra }
        return try await call("generation.start", params)
    }

    func generationSelect(generationId: String, takeId: String) async throws -> GenerationResult {
        try await call("generation.select", ["generationId": .string(generationId), "takeId": .string(takeId)])
    }

    func timelineGet(projectId: String) async throws -> TimelineResult {
        try await call("timeline.get", ["projectId": .string(projectId)])
    }

    func timelinePlace(timelineId: String, revision: Int64, assetId: String, trackId: String, startMs: Int64) async throws -> TimelineResult {
        try await call("timeline.place", [
            "timelineId": .string(timelineId), "revision": .number(Double(revision)), "assetId": .string(assetId),
            "trackId": .string(trackId), "startMs": .number(Double(startMs)),
        ])
    }

    func timelineCaptionEdit(timelineId: String, revision: Int64, captionId: String, text: String?, startMs: Int64?, endMs: Int64?, styleId: String?) async throws -> TimelineResult {
        var params: [String: JSONValue] = [
            "timelineId": .string(timelineId), "revision": .number(Double(revision)), "captionId": .string(captionId),
        ]
        if let text { params["text"] = .string(text) }
        if let startMs { params["startMs"] = .number(Double(startMs)) }
        if let endMs { params["endMs"] = .number(Double(endMs)) }
        if let styleId { params["styleId"] = .string(styleId) }
        return try await call("timeline.captionEdit", params)
    }

    func exportStart(timelineId: String, revision: Int64, preset: String) async throws -> ExportResult {
        try await call("export.start", ["timelineId": .string(timelineId), "revision": .number(Double(revision)), "preset": .string(preset)])
    }

    func changesSummary(projectId: String, sessionId: String?) async throws -> ChangesSummaryResult {
        var params: [String: JSONValue] = ["projectId": .string(projectId)]
        if let sessionId { params["sessionId"] = .string(sessionId) }
        return try await call("changes.summary", params)
    }

    func changesFileDiff(projectId: String, path: String, sessionId: String?) async throws -> FileDiffResult {
        var params: [String: JSONValue] = ["projectId": .string(projectId), "path": .string(path)]
        if let sessionId { params["sessionId"] = .string(sessionId) }
        return try await call("changes.fileDiff", params)
    }

    func automationList(projectId: String?) async throws -> AutomationListResult { try await call("automation.list", optionalProject(projectId)) }

    func automationSetEnabled(automationId: String, enabled: Bool) async throws -> AutomationResult {
        try await call("automation.setEnabled", ["automationId": .string(automationId), "enabled": .bool(enabled)])
    }

    func appearanceGet(projectId: String) async throws -> AppearanceRecord {
        let response: AppearanceResult = try await call("appearance.get", ["projectId": .string(projectId)])
        return response.appearance
    }

    func call<Result: Decodable>(_ method: String, _ fields: [String: JSONValue], idem: String? = nil, timeout: TimeInterval = 15) async throws -> Result {
        guard let peer else { throw LinkPeerError.disconnected(nil) }
        let parameters = try JSONEncoder().encode(JSONValue.object(fields))
        let response = try await peer.request(method: method, params: parameters, idem: idem, timeout: timeout)
        return try JSONDecoder().decode(Result.self, from: response)
    }

    private func backgroundUploadChunk<Result: Decodable>(uploadId: String, offset: Int64, fields: [String: JSONValue], idem: String, requestId: String?) async throws -> Result {
        let requestID = try requestId ?? ULID.generate()
        guard ULID.isCanonical(idem),
              ULID.isCanonical(requestID),
              let params = try JSONSerialization.jsonObject(with: JSONEncoder().encode(JSONValue.object(fields))) as? [String: Any] else {
            throw LinkPeerError.invalidIdempotencyKey
        }
        let request = try CanonicalJSON.data([
            "v": 1,
            "id": requestID,
            "type": "request",
            "method": "asset.uploadChunk",
            "params": params,
            "idem": idem,
        ])
        let cipher = try LinkTransferCipher(
            devicePrivateKey: credentials.devicePrivateKey,
            hostPublicKey: credentials.hostPublicKey,
            hostId: credentials.hostId,
            deviceId: credentials.deviceId
        )
        let encrypted = try cipher.seal(request, uploadId: uploadId, offset: offset, direction: .deviceToHost)
        let encryptedResponse = try await RelayAPI().uploadChunk(
            relayURL: credentials.relayURL,
            deviceToken: credentials.deviceToken,
            uploadId: uploadId,
            offset: offset,
            encryptedRequest: encrypted,
            idempotencyKey: idem
        )
        let responseData = try cipher.open(encryptedResponse, uploadId: uploadId, offset: offset, direction: .hostToDevice)
        guard let response = try JSONSerialization.jsonObject(with: responseData) as? [String: Any],
              response["id"] as? String == requestID,
              response["type"] as? String == "response" else {
            throw LinkPeerError.invalidResponse
        }
        if response["ok"] as? Bool == true,
           let result = response["result"], JSONSerialization.isValidJSONObject(result) {
            return try JSONDecoder().decode(Result.self, from: CanonicalJSON.data(result))
        }
        if let error = response["error"] as? [String: Any] {
            throw LinkPeerError.rpc(
                code: error["code"] as? String ?? "internal",
                message: error["message"] as? String ?? "The computer rejected the upload."
            )
        }
        throw LinkPeerError.invalidResponse
    }

    private func jsonValue<T: Encodable>(_ value: T) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
    }

    private func optionalProject(_ projectId: String?) -> [String: JSONValue] {
        projectId.map { ["projectId": .string($0)] } ?? [:]
    }

    private func establish() async throws {
        guard !isStopped else { throw CancellationError() }
        setState(.connecting)
        let candidate = LinkPeer(credentials: credentials, transport: transport)
        do { try await candidate.connect() }
        catch {
            await candidate.close()
            if let linkError = error as? LinkPeerError, case .revoked = linkError { setState(.revoked) }
            throw error
        }
        guard !isStopped, !Task.isCancelled else {
            await candidate.close()
            throw CancellationError()
        }
        peer = candidate
        let incoming = await candidate.incomingMessages()
        incomingTask = Task { [weak self] in
            for await message in incoming { await self?.receive(message) }
        }
        closeTask = Task { [weak self] in
            let code = await candidate.waitUntilClosed()
            await self?.connectionClosed(candidate, code: code)
        }
    }

    private func receive(_ data: Data) {
        guard let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        switch message["type"] as? String {
        case "event":
            guard let event = try? JSONDecoder().decode(LinkEvent.self, from: data) else { return }
            eventContinuation.yield(event)
        case "stream":
            guard let stream = try? JSONDecoder().decode(StreamEnvelope.self, from: data) else { return }
            outputContinuation.yield(StreamChunk(
                streamId: stream.streamId,
                offset: stream.offset,
                text: stream.data,
                eof: stream.eof,
                truncated: stream.truncated ?? false
            ))
        default:
            break
        }
    }

    private func connectionClosed(_ closingPeer: LinkPeer, code: Int?) {
        guard peer === closingPeer, !isStopped else { return }
        peer = nil
        incomingTask?.cancel()
        closeTask = nil
        if code == 4401 {
            setState(.revoked)
            return
        }
        setState(code == 4404 ? .offline : .reconnecting)
        scheduleReconnect(closeCode: code)
    }

    private func scheduleReconnect(closeCode: Int?) {
        guard !isStopped, reconnectTask == nil else { return }
        reconnectTask = Task { await reconnect(closeCode: closeCode) }
    }

    private func reconnect(closeCode: Int?) async {
        var attempt = 0
        var lastCloseCode = closeCode
        while !Task.isCancelled, !isStopped {
            let delay = reconnectDelay(attempt: attempt, closeCode: lastCloseCode)
            if delay > 0 {
                do { try await Task.sleep(for: .milliseconds(delay)) } catch { break }
            }
            guard !Task.isCancelled, !isStopped else { break }
            do {
                try await establish()
                let hello: HostHelloResult = try await call("host.hello", [
                    "client": .object(["app": .string("Harness"), "version": .string("1.0"), "platform": .string("ios")]),
                    "protocol": .number(1), "capabilities": .array([.string("host.presentation.v1")]),
                ])
                host = hello
                setState(.connected(hello.hostName))
                try await resumeEvents()
                reconnectTask = nil
                return
            } catch {
                if isRevoked(error) {
                    setState(.revoked)
                    reconnectTask = nil
                    return
                }
                if let peer { await peer.close() }
                peer = nil
                lastCloseCode = (error as? LinkPeerError).flatMap { error in
                    if case .disconnected(let code) = error { return code }
                    return nil
                }
                setState(lastCloseCode == 4404 ? .offline : .reconnecting)
                attempt += 1
            }
        }
        reconnectTask = nil
    }

    private func resumeEvents() async throws {
        guard let epoch = cursorEpoch else {
            let snapshot: LinkSnapshot = try await call("snapshot.get", [:])
            await yieldSnapshotAndWait(snapshot)
            _ = try await eventsSubscribe(epoch: snapshot.epoch, afterSeq: snapshot.seq)
            return
        }
        let subscription = try await eventsSubscribe(epoch: epoch, afterSeq: lastSequence)
        guard subscription.snapshotRequired else { return }
        let snapshot: LinkSnapshot = try await call("snapshot.get", [:])
        await yieldSnapshotAndWait(snapshot)
        _ = try await eventsSubscribe(epoch: snapshot.epoch, afterSeq: snapshot.seq)
    }

    private func yieldSnapshotAndWait(_ snapshot: LinkSnapshot) async {
        await withCheckedContinuation { continuation in
            snapshotAck = continuation
            snapshotContinuation.yield(snapshot)
        }
    }

    private func setState(_ state: LinkConnectionState) {
        self.state = state
        connectionContinuation.yield(state)
    }

    private func persistCursor() {
        UserDefaults.standard.set(cursorEpoch, forKey: "\(cursorKey).epoch")
        UserDefaults.standard.set(lastSequence, forKey: "\(cursorKey).sequence")
    }

    private func reconnectDelay(attempt: Int, closeCode: Int?) -> Int {
        if closeCode == 4404 { return Int.random(in: 5_000...15_000) }
        let caps = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000]
        guard attempt < caps.count else { return 90_000 }
        return Int.random(in: 0...caps[attempt])
    }

    private func isRevoked(_ error: Error) -> Bool {
        guard let linkError = error as? LinkPeerError else { return false }
        if case .revoked = linkError { return true }
        return false
    }
}

private struct EmptyResult: Decodable {}
private struct ProjectCreateResult: Decodable { var project: ProjectRecord }
private struct AppearanceResult: Decodable { var appearance: AppearanceRecord }

private struct StreamEnvelope: Decodable {
    let streamId: String
    let offset: Int64
    let data: String
    let eof: Bool
    let truncated: Bool?
}

struct PresentationCommandResult: Decodable {
    struct Value: Decodable { var presentation: HostPresentation }
    var value: Value
}
