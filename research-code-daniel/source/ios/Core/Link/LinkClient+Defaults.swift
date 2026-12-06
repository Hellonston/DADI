import Foundation

enum LinkClientError: Error, LocalizedError {
    case featureUnavailable

    var errorDescription: String? {
        "This computer does not provide this Link feature."
    }
}

extension LinkClient {
    func workspaceRequest(action: String, input: JSONValue, idem: String?) async throws -> JSONValue { throw LinkClientError.featureUnavailable }
    func readPresentation() async throws -> HostPresentation { throw LinkClientError.featureUnavailable }
    func updatePresentation(_ presentation: HostPresentation, name: String, kind: HostPresentation.Kind, requestId: String) async throws -> HostPresentation { throw LinkClientError.featureUnavailable }
    func currentHost() async -> HostHelloResult? { nil }
    func snapshotStream() async -> AsyncStream<LinkSnapshot> {
        AsyncStream { $0.finish() }
    }

    func connectionStream() async -> AsyncStream<LinkConnectionState> {
        AsyncStream { continuation in
            if isDemo { continuation.yield(.demo) }
            continuation.finish()
        }
    }

    func acknowledgeEvent(epoch: String, sequence: Int64) async {}
    func acknowledgeSnapshot(epoch: String, sequence: Int64) async {}

    func assetList(projectId: String, kind: String?) async throws -> AssetListResult { throw LinkClientError.featureUnavailable }
    func assetGet(assetId: String) async throws -> AssetResult { throw LinkClientError.featureUnavailable }
    func assetRead(assetId: String, offset: Int64, length: Int) async throws -> AssetReadResult { throw LinkClientError.featureUnavailable }
    func assetUploadBegin(projectId: String, name: String, mime: String, size: Int64, sha256: String) async throws -> UploadBeginResult { throw LinkClientError.featureUnavailable }
    func assetUploadChunk(uploadId: String, offset: Int64, data: String, idem: String, requestId: String?, transport: AssetUploadTransport) async throws -> UploadChunkResult { throw LinkClientError.featureUnavailable }
    func assetUploadFinish(uploadId: String) async throws -> AssetResult { throw LinkClientError.featureUnavailable }
    func generationList(projectId: String) async throws -> GenerationListResult { throw LinkClientError.featureUnavailable }
    func generationStart(projectId: String, kind: String, prompt: String, model: String, referenceAssetIds: [String]?, params: JSONValue?) async throws -> GenerationResult { throw LinkClientError.featureUnavailable }
    func generationSelect(generationId: String, takeId: String) async throws -> GenerationResult { throw LinkClientError.featureUnavailable }
    func timelineGet(projectId: String) async throws -> TimelineResult { throw LinkClientError.featureUnavailable }
    func timelinePlace(timelineId: String, revision: Int64, assetId: String, trackId: String, startMs: Int64) async throws -> TimelineResult { throw LinkClientError.featureUnavailable }
    func timelineCaptionEdit(timelineId: String, revision: Int64, captionId: String, text: String?, startMs: Int64?, endMs: Int64?, styleId: String?) async throws -> TimelineResult { throw LinkClientError.featureUnavailable }
    func exportStart(timelineId: String, revision: Int64, preset: String) async throws -> ExportResult { throw LinkClientError.featureUnavailable }
    func changesSummary(projectId: String, sessionId: String?) async throws -> ChangesSummaryResult { throw LinkClientError.featureUnavailable }
    func changesFileDiff(projectId: String, path: String, sessionId: String?) async throws -> FileDiffResult { throw LinkClientError.featureUnavailable }
    func automationList(projectId: String?) async throws -> AutomationListResult { throw LinkClientError.featureUnavailable }
    func automationSetEnabled(automationId: String, enabled: Bool) async throws -> AutomationResult { throw LinkClientError.featureUnavailable }
    func appearanceGet(projectId: String) async throws -> AppearanceRecord { throw LinkClientError.featureUnavailable }
}
