import Foundation

extension DemoLinkClient {
    private func generationFixture<Value: Decodable>(_ key: String, as type: Value.Type) throws -> Value {
        guard case .object(let root) = Self.workspaceFixture, case .object(let generation) = root["generation"], let value = generation[key] else { throw LinkClientError.featureUnavailable }
        return try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
    }

    func generationCatalog(projectId: String) async throws -> GenerationCatalog {
        struct Envelope: Decodable { let catalog: GenerationCatalog }
        return try generationFixture("catalog", as: Envelope.self).catalog
    }

    func generationPrepare(_ request: GenerationSubmissionRequest, idem: String) async throws -> GenerationPreparation {
        struct Envelope: Decodable { let preparation: GenerationPreparation }
        let value = try generationFixture("imagePreparation", as: Envelope.self).preparation
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return GenerationPreparation(id: idem, projectId: request.projectId, requestHash: value.requestHash, estimate: value.estimate, preparedAt: now, expiresAt: now + 300000, sample: true)
    }

    func generationStartPrepared(_ request: GenerationSubmissionRequest, preparationId: String, idem: String, submissionId: String) async throws -> GenerationRecord {
        let _: GenerationCatalog = try await generationCatalog(projectId: request.projectId)
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return GenerationRecord(id: "fixture-generation", projectId: request.projectId, kind: request.kind, prompt: request.prompt, model: request.model, status: "queued", takes: [], estimate: GenerationEstimate(credits: 12), createdAt: now, updatedAt: now, sample: true)
    }

    func generationList(projectId: String) async throws -> GenerationListResult {
        let _: GenerationCatalog = try await generationCatalog(projectId: projectId)
        return GenerationListResult(generations: [])
    }
}
