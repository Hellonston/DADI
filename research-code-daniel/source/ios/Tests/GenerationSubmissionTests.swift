import Foundation
import HarnessLink
import Testing
@testable import Harness

actor GenerationSubmissionFixture: GenerationSubmissionTransport {
    private(set) var receipts: [String] = []
    private(set) var submissionIDs: [String] = []
    private var failures = 0
    func failNext() { failures = 1 }
    func generationCatalog(projectId: String) async throws -> GenerationCatalog { throw LinkClientError.featureUnavailable }
    func generationPrepare(_ request: GenerationSubmissionRequest, idem: String) async throws -> GenerationPreparation {
        GenerationPreparation(id: idem, projectId: request.projectId, requestHash: String(repeating: "a", count: 64), estimate: .init(credits: 3, durationMs: nil), preparedAt: 1, expiresAt: Int64.max, sample: true)
    }
    func generationStartPrepared(_ request: GenerationSubmissionRequest, preparationId: String, idem: String, submissionId: String) async throws -> GenerationRecord {
        receipts.append(idem)
        submissionIDs.append(submissionId)
        if failures > 0 { failures -= 1; throw URLError(.networkConnectionLost) }
        return GenerationRecord(id: "job", projectId: request.projectId, kind: request.kind, prompt: request.prompt, model: request.model, status: "queued", takes: [], createdAt: 1, updatedAt: 1, sample: true)
    }
}

@MainActor
struct GenerationSubmissionTests {
    @Test
    func anUncertainPaidRequestSurvivesRelaunchAndReusesItsReceipt() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appending(path: "pending.json")
        let transport = GenerationSubmissionFixture()
        let store = GenerationSubmissionStore(client: transport, storageURL: file)
        let request = GenerationSubmissionRequest(projectId: "project", kind: "image", prompt: "A fox", model: "model")
        await store.prepare(request)
        #expect(await transport.receipts.isEmpty)
        await transport.failNext()
        #expect(await store.confirm() == nil)
        #expect(store.hasUncertainRequest)
        #expect(FileManager.default.fileExists(atPath: file.path))
        let restored = GenerationSubmissionStore(client: transport, storageURL: file)
        #expect(restored.preview?.request == request)
        #expect(await restored.confirm()?.id == "job")
        let receipts = await transport.receipts
        #expect(receipts.count == 2)
        #expect(receipts[0] == receipts[1])
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test
    func refreshingAnEstimateRetainsTheOriginalBusinessSubmission() async throws {
        let transport = GenerationSubmissionFixture()
        let store = GenerationSubmissionStore(client: transport)
        await store.prepare(GenerationSubmissionRequest(projectId: "project", kind: "image", prompt: "A fox", model: "model"))
        await transport.failNext()
        #expect(await store.confirm() == nil)
        await store.refreshEstimate()
        #expect(await store.confirm()?.id == "job")
        let rpc = await transport.receipts
        let business = await transport.submissionIDs
        #expect(rpc.count == 2)
        #expect(rpc[0] != rpc[1])
        #expect(business[0] == business[1])
    }

    @Test
    func aReceiptWriteFailureStartsNoPaidWork() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let transport = GenerationSubmissionFixture()
        let store = GenerationSubmissionStore(client: transport, storageURL: folder)
        let request = GenerationSubmissionRequest(projectId: "project", kind: "image", prompt: "A fox", model: "model")
        await store.prepare(request)
        #expect(await store.confirm() == nil)
        #expect(await transport.receipts.isEmpty)
        #expect(store.error != nil)
    }
}
