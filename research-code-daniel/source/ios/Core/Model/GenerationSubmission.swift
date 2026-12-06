import Foundation

struct GenerationSubmissionRequest: Codable, Equatable, Sendable {
    var projectId: String
    var kind: String
    var prompt: String
    var model: String
    var referenceAssetIds: [String] = []
    var params: [String: JSONValue] = [:]
    var handoffId: String?
}

struct GenerationCatalog: Codable, Sendable {
    struct Model: Codable, Identifiable, Sendable {
        struct Parameter: Codable, Sendable {
            let name: String
            let kind: String
            let values: [String]?
            let required: Bool
            let defaultValue: JSONValue?
            enum CodingKeys: String, CodingKey { case name, kind, values, required; case defaultValue = "default" }
        }
        let id: String
        let kind: String
        let params: [Parameter]
    }
    let fetchedAt: Int64
    let fresh: Bool
    let models: [Model]
    let sample: Bool?
}

struct GenerationPreparation: Codable, Identifiable, Sendable {
    struct Estimate: Codable, Sendable { let credits: Double?; let durationMs: Int64? }
    let id: String
    let projectId: String
    let requestHash: String
    let estimate: Estimate
    let preparedAt: Int64
    let expiresAt: Int64
    let sample: Bool?
}

protocol GenerationSubmissionTransport: Sendable {
    func generationCatalog(projectId: String) async throws -> GenerationCatalog
    func generationPrepare(_ request: GenerationSubmissionRequest, idem: String) async throws -> GenerationPreparation
    func generationStartPrepared(_ request: GenerationSubmissionRequest, preparationId: String, idem: String, submissionId: String) async throws -> GenerationRecord
}

extension LinkClient {
    func generationCatalog(projectId: String) async throws -> GenerationCatalog { throw LinkClientError.featureUnavailable }
    func generationPrepare(_ request: GenerationSubmissionRequest, idem: String) async throws -> GenerationPreparation { throw LinkClientError.featureUnavailable }
    func generationStartPrepared(_ request: GenerationSubmissionRequest, preparationId: String, idem: String, submissionId: String) async throws -> GenerationRecord { throw LinkClientError.featureUnavailable }
}
