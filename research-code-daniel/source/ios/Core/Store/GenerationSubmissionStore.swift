import CryptoKit
import Foundation
import HarnessLink
import Observation

@MainActor
@Observable
final class GenerationSubmissionStore {
    struct Preview: Codable, Identifiable {
        let request: GenerationSubmissionRequest
        let preparation: GenerationPreparation
        var id: String { preparation.id }
    }
    private struct Pending: Codable {
        let preview: Preview
        let receipt: String
        let submissionID: String
    }

    let client: any GenerationSubmissionTransport
    private let storageURL: URL?
    private var pending: Pending?
    private var canWrite = true
    var catalog: GenerationCatalog?
    var preview: Preview?
    var error: String?
    var isPreparing = false
    var isStarting = false
    var hasUncertainRequest: Bool { pending != nil }

    init(client: any GenerationSubmissionTransport, storageURL: URL? = nil) {
        self.client = client
        self.storageURL = storageURL
        if let storageURL, FileManager.default.fileExists(atPath: storageURL.path) {
            do {
                let saved = try JSONDecoder().decode(Pending.self, from: Data(contentsOf: storageURL))
                guard ULID.isCanonical(saved.receipt), ULID.isCanonical(saved.submissionID), ULID.isCanonical(saved.preview.preparation.id) else { throw LinkClientError.featureUnavailable }
                pending = saved
                preview = saved.preview
            } catch {
                canWrite = false
                self.error = "A saved generation request could not load. Its receipt was preserved. Check generation history on your computer before submitting again."
            }
        }
    }

    static func storageURL(projectId: String) -> URL {
        let key = SHA256.hash(data: Data(projectId.utf8)).map { String(format: "%02x", $0) }.joined()
        return URL.applicationSupportDirectory.appending(path: "Harness/GenerationRequests/\(key).json")
    }

    func loadCatalog(projectId: String) async {
        do { catalog = try await client.generationCatalog(projectId: projectId) }
        catch { self.error = error.localizedDescription }
    }

    func prepare(_ request: GenerationSubmissionRequest) async {
        guard canWrite, pending == nil, !isPreparing, !isStarting else { return }
        isPreparing = true
        defer { isPreparing = false }
        do {
            let preparation = try await client.generationPrepare(request, idem: ULID.generate())
            guard preparation.projectId == request.projectId else { throw LinkClientError.featureUnavailable }
            preview = Preview(request: request, preparation: preparation)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    func confirm() async -> GenerationRecord? {
        guard canWrite, !isStarting, let preview else { return nil }
        isStarting = true
        defer { isStarting = false }
        do {
            let submission: Pending
            if let pending { submission = pending }
            else {
                submission = Pending(preview: preview, receipt: try ULID.generate(), submissionID: try ULID.generate())
                if let storageURL {
                    try FileManager.default.createDirectory(at: storageURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try JSONEncoder().encode(submission).write(to: storageURL, options: .atomic)
                }
                pending = submission
            }
            let generation = try await client.generationStartPrepared(submission.preview.request, preparationId: submission.preview.preparation.id, idem: submission.receipt, submissionId: submission.submissionID)
            try clearReceipt()
            self.preview = nil
            error = nil
            return generation
        } catch {
            self.error = error.localizedDescription
            return nil
        }
    }

    func refreshEstimate() async {
        guard canWrite, !isPreparing, !isStarting, let pending else { return }
        isPreparing = true
        defer { isPreparing = false }
        do {
            let preparation = try await client.generationPrepare(pending.preview.request, idem: ULID.generate())
            let preview = Preview(request: pending.preview.request, preparation: preparation)
            let updated = Pending(preview: preview, receipt: try ULID.generate(), submissionID: pending.submissionID)
            if let storageURL { try JSONEncoder().encode(updated).write(to: storageURL, options: .atomic) }
            self.pending = updated
            self.preview = preview
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func clearReceipt() throws {
        if let storageURL, FileManager.default.fileExists(atPath: storageURL.path) { try FileManager.default.removeItem(at: storageURL) }
        pending = nil
    }
}
