import Foundation

extension LiveLinkClient {
    func generationCatalog(projectId: String) async throws -> GenerationCatalog {
        struct Envelope: Decodable { let catalog: GenerationCatalog }
        let result: Envelope = try await call("generation.catalog", ["projectId": .string(projectId)])
        return result.catalog
    }

    func generationPrepare(_ request: GenerationSubmissionRequest, idem: String) async throws -> GenerationPreparation {
        struct Envelope: Decodable { let preparation: GenerationPreparation }
        let result: Envelope = try await call("generation.prepare", try fields(request), idem: idem, timeout: 45)
        return result.preparation
    }

    func generationStartPrepared(_ request: GenerationSubmissionRequest, preparationId: String, idem: String, submissionId: String) async throws -> GenerationRecord {
        var fields = try fields(request)
        fields["preparationId"] = .string(preparationId)
        fields["submissionId"] = .string(submissionId)
        let result: GenerationResult = try await call("generation.start", fields, idem: idem, timeout: 45)
        return result.generation
    }

    private func fields(_ request: GenerationSubmissionRequest) throws -> [String: JSONValue] {
        let json = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(request))
        guard case .object(let fields) = json else { throw LinkClientError.featureUnavailable }
        return fields
    }
}
