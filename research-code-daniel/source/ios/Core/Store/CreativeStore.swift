import Foundation
import HarnessLink
import Observation

@MainActor
@Observable
final class CreativeStore {
    typealias GenerationSelectionRequest = @Sendable (String, String) async throws -> GenerationRecord

    private let client: any LinkClient
    private let requestGenerationSelection: GenerationSelectionRequest
    private var pendingGenerationSelections: [String: PendingGenerationSelection] = [:]
    var generationHandoffs: [String: CreatorHandoff] = [:]
    var assetsByProject: [String: [AssetRecord]] = [:]
    var generationsByProject: [String: [GenerationRecord]] = [:]
    var timelinesByProject: [String: TimelineRecord] = [:]
    var exportsByProject: [String: [AssetRecord]] = [:]
    var exportJobsByProject: [String: [ExportRecord]] = [:]
    var changesByProject: [String: ChangesSummaryResult] = [:]
    var diffsByPath: [String: FileDiffResult] = [:]
    var automations: [AutomationRecord] = []
    var appearances: [String: AppearanceRecord] = [:]
    var errorMessage: String?

    init(client: any LinkClient) {
        self.client = client
        requestGenerationSelection = { generationId, takeId in
            try await client.generationSelect(generationId: generationId, takeId: takeId).generation
        }
    }

    init(client: any LinkClient, selectGeneration: @escaping GenerationSelectionRequest) {
        self.client = client
        requestGenerationSelection = selectGeneration
    }

    func loadAssets(projectId: String) async {
        await load { assetsByProject[projectId] = try await client.assetList(projectId: projectId, kind: nil).assets }
    }

    func loadGenerations(projectId: String) async {
        await load { generationsByProject[projectId] = try await client.generationList(projectId: projectId).generations }
    }

    func loadTimeline(projectId: String) async {
        await load { timelinesByProject[projectId] = try await client.timelineGet(projectId: projectId).timeline }
    }

    func loadExports(projectId: String) async {
        await load { exportsByProject[projectId] = try await client.assetList(projectId: projectId, kind: "export").assets }
    }

    func loadChanges(projectId: String) async {
        await load { changesByProject[projectId] = try await client.changesSummary(projectId: projectId, sessionId: nil) }
    }

    func loadDiff(projectId: String, path: String) async {
        await load { diffsByPath[path] = try await client.changesFileDiff(projectId: projectId, path: path, sessionId: nil) }
    }

    func loadAutomations(projectId: String?) async {
        await load { automations = try await client.automationList(projectId: projectId).automations }
    }

    func loadAppearance(projectId: String) async {
        await load { appearances[projectId] = try await client.appearanceGet(projectId: projectId) }
    }

    func place(assetId: String, projectId: String, on timeline: TimelineRecord, trackId: String, startMs: Int64) async {
        await load { timelinesByProject[projectId] = try await client.timelinePlace(timelineId: timeline.id, revision: timeline.revision, assetId: assetId, trackId: trackId, startMs: startMs).timeline }
    }

    func editCaption(_ caption: TimelineCaptionRecord, projectId: String, timeline: TimelineRecord, text: String) async {
        await load {
            timelinesByProject[projectId] = try await client.timelineCaptionEdit(
                timelineId: timeline.id,
                revision: timeline.revision,
                captionId: caption.id,
                text: text,
                startMs: nil,
                endMs: nil,
                styleId: nil
            ).timeline
        }
    }

    func startExport(timeline: TimelineRecord, preset: String) async -> ExportRecord? {
        do {
            let export = try await client.exportStart(timelineId: timeline.id, revision: timeline.revision, preset: preset).export
            apply(export)
            errorMessage = nil
            return export
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func setAutomation(_ automation: AutomationRecord, enabled: Bool) async {
        await load {
            let updated = try await client.automationSetEnabled(automationId: automation.id, enabled: enabled).automation
            if let index = automations.firstIndex(where: { $0.id == updated.id }) { automations[index] = updated }
        }
    }

    func apply(_ asset: AssetRecord) {
        var records = assetsByProject[asset.projectId, default: []]
        if let index = records.firstIndex(where: { $0.id == asset.id }) { records[index] = asset }
        else { records.insert(asset, at: 0) }
        assetsByProject[asset.projectId] = records
        if asset.kind == "export" {
            var exports = exportsByProject[asset.projectId, default: []]
            if !exports.contains(where: { $0.id == asset.id }) { exports.insert(asset, at: 0) }
            exportsByProject[asset.projectId] = exports
        }
    }

    func apply(_ generation: GenerationRecord) {
        var records = generationsByProject[generation.projectId, default: []]
        if let index = records.firstIndex(where: { $0.id == generation.id }) {
            guard generation.updatedAt >= records[index].updatedAt else { return }
            var incoming = generation
            if let pending = pendingGenerationSelections[generation.id] {
                if incoming.selectedTakeId == pending.takeId || incoming.selectedTakeId != pending.previousTakeId {
                    pendingGenerationSelections[generation.id] = nil
                } else {
                    incoming.selectedTakeId = pending.takeId
                }
            }
            records[index] = incoming
        } else {
            records.insert(generation, at: 0)
        }
        generationsByProject[generation.projectId] = records
    }

    /// Selects a take immediately and restores only that field when the host rejects it.
    func selectTake(_ generation: GenerationRecord, takeId: String) async {
        guard pendingGenerationSelections[generation.id] == nil else { return }
        var records = generationsByProject[generation.projectId, default: []]
        let index: Int
        if let existing = records.firstIndex(where: { $0.id == generation.id }) {
            index = existing
        } else {
            records.insert(generation, at: 0)
            index = records.startIndex
        }
        let previousTakeId = records[index].selectedTakeId
        let pending = PendingGenerationSelection(token: UUID(), takeId: takeId, previousTakeId: previousTakeId)
        pendingGenerationSelections[generation.id] = pending
        records[index].selectedTakeId = takeId
        generationsByProject[generation.projectId] = records
        do {
            let response = try await requestGenerationSelection(generation.id, takeId)
            guard pendingGenerationSelections[generation.id]?.token == pending.token else { return }
            pendingGenerationSelections[generation.id] = nil
            updateGeneration(generation.id, in: generation.projectId) {
                $0.selectedTakeId = response.selectedTakeId
                $0.updatedAt = max($0.updatedAt, response.updatedAt)
            }
            errorMessage = nil
        } catch {
            guard pendingGenerationSelections[generation.id]?.token == pending.token else { return }
            pendingGenerationSelections[generation.id] = nil
            updateGeneration(generation.id, in: generation.projectId) {
                if $0.selectedTakeId == takeId { $0.selectedTakeId = previousTakeId }
            }
            errorMessage = error.localizedDescription
        }
    }

    func isSelectingTake(in generationId: String) -> Bool {
        pendingGenerationSelections[generationId] != nil
    }

    /// Starts a generation after the user confirmed it. Returns the failure text instead of leaving a spinner.
    func startGeneration(projectId: String, kind: String, prompt: String, model: String) async -> String? {
        do {
            apply(try await client.generationStart(projectId: projectId, kind: kind, prompt: prompt, model: model, referenceAssetIds: nil, params: nil).generation)
            return nil
        } catch {
            return Self.startFailureMessage(error)
        }
    }

    nonisolated static func startFailureMessage(_ error: Error) -> String {
        if case LinkPeerError.rpc(let code, let message) = error, code == "unavailable", message.localizedCaseInsensitiveContains("not running") {
            return "desktop_not_running: The Harness desktop app is not running on this computer. Open it there, then start the generation again."
        }
        return error.localizedDescription
    }

    func apply(_ timeline: TimelineRecord, projectId: String) { timelinesByProject[projectId] = timeline }

    func apply(_ timeline: TimelineRecord) {
        guard let projectId = timelinesByProject.first(where: { $0.value.id == timeline.id })?.key else { return }
        timelinesByProject[projectId] = timeline
    }

    func apply(_ export: ExportRecord) {
        var records = exportJobsByProject[export.projectId, default: []]
        if let index = records.firstIndex(where: { $0.id == export.id }) { records[index] = export }
        else { records.insert(export, at: 0) }
        exportJobsByProject[export.projectId] = records
    }

    func apply(_ appearance: AppearanceRecord) { appearances[appearance.projectId] = appearance }

    private func updateGeneration(_ id: String, in projectId: String, _ update: (inout GenerationRecord) -> Void) {
        guard var records = generationsByProject[projectId],
              let index = records.firstIndex(where: { $0.id == id }) else { return }
        update(&records[index])
        generationsByProject[projectId] = records
    }

    private func load(_ operation: () async throws -> Void) async {
        do {
            try await operation()
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct PendingGenerationSelection {
    let token: UUID
    let takeId: String
    let previousTakeId: String?
}
