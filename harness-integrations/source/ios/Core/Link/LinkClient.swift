import Foundation

enum AssetUploadTransport: Sendable {
    case webSocket
    case backgroundSession
}

protocol WorkspaceTransport: Sendable {
    func workspaceRequest(action: String, input: JSONValue, idem: String?) async throws -> JSONValue
}

protocol AssetUploadClient: Sendable {
    var isDemo: Bool { get }
    func assetUploadBegin(projectId: String, name: String, mime: String, size: Int64, sha256: String) async throws -> UploadBeginResult
    func assetUploadChunk(uploadId: String, offset: Int64, data: String, idem: String, requestId: String?, transport: AssetUploadTransport) async throws -> UploadChunkResult
    func assetUploadFinish(uploadId: String) async throws -> AssetResult
}

protocol LinkClient: AssetUploadClient, WorkspaceTransport, GenerationSubmissionTransport {
    func currentHost() async -> HostHelloResult?
    var isDemo: Bool { get }
    func hostHello(client: HostClientDescriptor) async throws -> HostHelloResult
    func snapshotGet() async throws -> LinkSnapshot
    func eventsSubscribe(epoch: String, afterSeq: Int64) async throws -> EventsSubscriptionResult
    func eventsUnsubscribe() async throws
    func eventStream() async -> AsyncStream<LinkEvent>
    func snapshotStream() async -> AsyncStream<LinkSnapshot>
    func connectionStream() async -> AsyncStream<LinkConnectionState>
    func acknowledgeEvent(epoch: String, sequence: Int64) async
    func acknowledgeSnapshot(epoch: String, sequence: Int64) async
    func projectList() async throws -> ProjectListResult
    func projectCreate(name: String, source: ProjectSource) async throws -> ProjectRecord
    func sessionList(projectId: String) async throws -> SessionListResult
    func sessionHistory(sessionId: String, before: String?, limit: Int?) async throws -> SessionHistoryResult
    func sessionCreate(projectId: String, mode: HarnessMode, title: String?) async throws -> SessionCreateResult
    func sessionSend(sessionId: String, text: String, revision: Int64, attachments: [String]) async throws -> SessionSendResult
    func sessionPermissionSet(sessionId: String, permissionMode: String) async throws -> SessionPermissionResult
    func sessionCancel(sessionId: String) async throws -> CancelResult
    func workerList(projectId: String?) async throws -> WorkerListResult
    func workerMessage(workerId: String, text: String, idem: String?) async throws -> AcceptedResult
    func workerStop(workerId: String) async throws -> StoppedResult
    func runList(projectId: String?) async throws -> RunListResult
    func runCancel(runId: String) async throws -> CancelResult
    func approvalList(projectId: String?) async throws -> ApprovalListResult
    func approvalRespond(approvalId: String, actionHash: String, revision: Int64, nonce: String, decision: ApprovalDecision, note: String?) async throws -> ApprovalResponseResult
    func usageSummary() async throws -> UsageSummaryResult
    func readPresentation() async throws -> HostPresentation
    func updatePresentation(_ presentation: HostPresentation, name: String, kind: HostPresentation.Kind, requestId: String) async throws -> HostPresentation
    func deviceSelf() async throws -> DeviceSelfResult
    func deviceRename(name: String) async throws -> DeviceSelfResult
    func streamSubscribe(streamId: String, fromOffset: Int64) async throws -> StreamSubscriptionResult
    func streamUnsubscribe(streamId: String) async throws
    func outputStream() async -> AsyncStream<StreamChunk>
    func notificationsRegister(apnsToken: String, environment: PushEnvironment, sessions: Bool, missions: Bool) async throws -> NotificationsRegistrationResult
    func assetList(projectId: String, kind: String?) async throws -> AssetListResult
    func assetGet(assetId: String) async throws -> AssetResult
    func assetRead(assetId: String, offset: Int64, length: Int) async throws -> AssetReadResult
    func generationList(projectId: String) async throws -> GenerationListResult
    func generationStart(projectId: String, kind: String, prompt: String, model: String, referenceAssetIds: [String]?, params: JSONValue?) async throws -> GenerationResult
    func generationSelect(generationId: String, takeId: String) async throws -> GenerationResult
    func timelineGet(projectId: String) async throws -> TimelineResult
    func timelinePlace(timelineId: String, revision: Int64, assetId: String, trackId: String, startMs: Int64) async throws -> TimelineResult
    func timelineCaptionEdit(timelineId: String, revision: Int64, captionId: String, text: String?, startMs: Int64?, endMs: Int64?, styleId: String?) async throws -> TimelineResult
    func exportStart(timelineId: String, revision: Int64, preset: String) async throws -> ExportResult
    func changesSummary(projectId: String, sessionId: String?) async throws -> ChangesSummaryResult
    func changesFileDiff(projectId: String, path: String, sessionId: String?) async throws -> FileDiffResult
    func automationList(projectId: String?) async throws -> AutomationListResult
    func automationSetEnabled(automationId: String, enabled: Bool) async throws -> AutomationResult
    func appearanceGet(projectId: String) async throws -> AppearanceRecord
}

extension LinkClient {
    func sessionPermissionSet(sessionId: String, permissionMode: String) async throws -> SessionPermissionResult {
        throw LinkClientError.featureUnavailable
    }

    func workerMessage(workerId: String, text: String) async throws -> AcceptedResult {
        try await workerMessage(workerId: workerId, text: text, idem: nil)
    }

    func sessionSend(sessionId: String, text: String, revision: Int64) async throws -> SessionSendResult {
        try await sessionSend(sessionId: sessionId, text: text, revision: revision, attachments: [])
    }
}
