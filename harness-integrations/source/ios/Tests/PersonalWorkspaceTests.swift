import AVFoundation
import Foundation
import HarnessLink
import Testing
import UIKit
@testable import Harness

actor WorkspaceTestTransport: WorkspaceTransport {
    struct Request: Sendable { let action: String; let input: JSONValue; let idem: String? }
    private(set) var requests: [Request] = []
    var failures = 0
    var response: JSONValue = .object([:])

    func setup(failures: Int = 0, response: JSONValue = .object([:])) {
        self.failures = failures
        self.response = response
    }

    func workspaceRequest(action: String, input: JSONValue, idem: String?) async throws -> JSONValue {
        requests.append(Request(action: action, input: input, idem: idem))
        if failures > 0 {
            failures -= 1
            throw URLError(.networkConnectionLost)
        }
        return response
    }
}

@MainActor
struct PersonalWorkspaceTests {
    @Test
    func modelChoicesKeepPreferredModelsAndNewerVersionsFromTheSelectedHost() throws {
        let names = ["gpt-5.6-sol", "gpt-6-sol", "gpt-6-astra", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-7-luna", "gpt-6.1-sol"]
        let choices = try names.map { model in
            try JSONDecoder().decode(WorkspaceModelChoice.self, from: JSONEncoder().encode(JSONValue.object([
                "provider": .string("codex"), "accountId": .string("cloud-account"), "model": .string(model), "name": .string(model), "isDefault": .bool(false)
            ])))
        }
        let current = WorkspaceModelChoice.current(choices)
        #expect(current.map(\.model) == ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-7-luna", "gpt-6.2-sol"])
        #expect(current.allSatisfy { $0.target.accountId == "cloud-account" })
    }

    @Test
    func removalUpdatesInboxOnlyAfterConfirmationFromTheHost() async throws {
        let url = try #require(Bundle(for: WorkspaceBundleMarker.self).url(forResource: "workspace", withExtension: "json"))
        struct Fixture: Decodable { let agents: [WorkspaceAgent] }
        let worker = try #require(JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url)).agents.first)
        let transport = WorkspaceTestTransport()
        let workspace = PersonalWorkspaceStore(client: transport)
        workspace.agents = [worker]
        workspace.drafts[.agent(worker.id)] = "Unsent draft"
        struct RawFixture: Decodable { let agents: [JSONValue] }
        let response = try #require(JSONDecoder().decode(RawFixture.self, from: Data(contentsOf: url)).agents.first)
        await transport.setup(failures: 1, response: response)
        do { try await workspace.removeAgent(worker.id); Issue.record("Expected a connection failure") } catch {}
        #expect(workspace.agents.count == 1)
        #expect(workspace.drafts[.agent(worker.id)] == "Unsent draft")
        try await workspace.removeAgent(worker.id)
        #expect(workspace.agents.isEmpty)
        #expect(workspace.drafts[.agent(worker.id)] == nil)
        let requests = await transport.requests
        #expect(requests.map(\.action) == ["agents.remove", "agents.remove"])
        #expect(requests[0].idem == requests[1].idem)
    }

    @Test
    func inboxOnlyBecomesEmptyAfterASuccessfulReadAndKeepsItsStateDuringRefreshFailure() async {
        let transport = WorkspaceTestTransport()
        let workspace = PersonalWorkspaceStore(client: transport)
        #expect(!workspace.hasLoaded)
        await transport.setup(failures: 1, response: .array([]))
        await workspace.refresh()
        #expect(!workspace.hasLoaded)
        #expect(workspace.error != nil)
        await transport.setup(response: .array([]))
        await workspace.refresh()
        #expect(workspace.hasLoaded)
        #expect(workspace.agents.isEmpty && workspace.teams.isEmpty)
        await transport.setup(failures: 1, response: .array([]))
        await workspace.refresh()
        #expect(workspace.hasLoaded)
        #expect(workspace.error != nil)
    }

    @Test
    func uncertainMutationsReuseReceiptsAcrossStoreRecreationWithoutStoringSecrets() async throws {
        let suite = "workspace-tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let transport = WorkspaceTestTransport()
        await transport.setup(failures: 1)
        let input: [String: JSONValue] = ["workerId": .string("agent"), "secret": .string("private-value")]
        let first = PersonalWorkspaceStore(client: transport, defaults: defaults)
        do {
            try await first.perform("credentials.store", input)
            Issue.record("Expected a network failure")
        } catch {}
        let disk = String(describing: defaults.persistentDomain(forName: suite))
        #expect(!disk.contains("private-value"))
        let restored = PersonalWorkspaceStore(client: transport, defaults: defaults)
        try await restored.perform("credentials.store", input)
        let requests = await transport.requests
        #expect(requests.count == 2)
        #expect(requests[0].idem == requests[1].idem)
        #expect(ULID.isCanonical(try #require(requests[0].idem)))
        try await restored.perform("credentials.store", input)
        let third = await transport.requests.last
        #expect(third?.idem != requests[0].idem)
    }

    @Test
    func failedTeamMessagesKeepDraftsAndSuccessfulRetryClearsOnlyTheSentDraft() async throws {
        let transport = WorkspaceTestTransport()
        await transport.setup(failures: 1)
        let workspace = PersonalWorkspaceStore(client: transport)
        let chat = WorkspaceChat.team("team-one")
        workspace.drafts[chat] = "Review the release"
        let conversation = WorkspaceConversationStore(workspace: workspace, chat: chat)
        await conversation.send()
        #expect(workspace.drafts[chat] == "Review the release")
        #expect(conversation.error != nil)
        await transport.setup(response: .object(["turnId": .string("turn-one")]))
        await conversation.send()
        #expect(workspace.drafts[chat] == "")
        let submitted = await transport.requests.filter { $0.action == "teams.submit" }
        #expect(submitted.count == 2)
        #expect(submitted[0].idem == submitted[1].idem)
        #expect(!conversation.isSending)
    }

    @Test
    func actualBackendMessagesDecodeWithMemberIdentityAndRunState() throws {
        struct Fixture: Decodable { let agents: [WorkspaceAgent]; let teams: [WorkspaceTeam]; let agentView: WorkspaceAgentView; let teamView: WorkspaceTeamView }
        let url = try #require(Bundle(for: WorkspaceBundleMarker.self).url(forResource: "workspace", withExtension: "json"))
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        #expect(fixture.teamView.members[0].id == fixture.agents[0].id)
        #expect(fixture.teamView.messages.first?.role == .user)
        #expect(fixture.teamView.messages.last?.content == "Actual reply: Review the release")
        #expect(fixture.teamView.messages.last?.workerId == fixture.agents[0].id)
        #expect(fixture.teamView.turns[0].state == "succeeded")
        #expect(!fixture.teamView.runs[0].active)
        #expect(fixture.agentView.worker.config.name == "Atlas")
    }

    @Test
    func nativeImageEditsKeepExactOutputSizeAndRejectOutOfBoundsCrops() throws {
        let original = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
        }
        let data = try CreatorImageEdit(x: 0, y: 0, cropWidth: 20, cropHeight: 10, width: 16, height: 8).render(original)
        let output = try #require(UIImage(data: data)?.cgImage)
        #expect(output.width == 16)
        #expect(output.height == 8)
        #expect(throws: CreatorEditError.self) { try CreatorImageEdit(x: -1).render(original) }
        #expect(throws: CreatorEditError.self) { try CreatorImageEdit(cropWidth: 1, cropHeight: 1, width: 20000).render(original) }
    }

    @Test
    func creatorStagingCannotAttachEditsToAnUnrelatedChat() throws {
        let suite = "upload-use-tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let uploads = AssetUploadStore(client: DemoLinkClient(), defaults: defaults)
        defer { uploads.removeAll() }
        let attachment = try uploads.stage(data: Data("chat".utf8), projectId: "project", name: "chat.txt", mime: "text/plain")
        let version = try uploads.stage(data: Data("edited".utf8), projectId: "project", name: "edited.txt", mime: "text/plain", use: .creatorVersion(baseID: "base", baseSHA256: "hash", operation: "edit-content"))
        #expect(uploads.forProject("project").map(\.id) == [attachment.id])
        #expect(uploads.creatorUploads("project").map(\.id) == [version.id])
        uploads.markSent(projectId: "project")
        #expect(uploads.creatorUploads("project").count == 1)
        let restored = AssetUploadStore(client: DemoLinkClient(), defaults: defaults)
        #expect(restored.creatorUploads("project").first?.use == version.use)
    }

    @Test
    func nativeAudioExportProducesTheSelectedTrimRange() async throws {
        let source = FileManager.default.temporaryDirectory.appending(path: "audio-\(UUID().uuidString).wav")
        defer { try? FileManager.default.removeItem(at: source) }
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 1))
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 44100))
        buffer.frameLength = 44100
        if let channel = buffer.floatChannelData?[0] {
            for index in 0..<44100 { channel[index] = sin(Float(index) * 0.04) * 0.2 }
        }
        do {
            let file = try AVAudioFile(forWriting: source, settings: format.settings)
            try file.write(from: buffer)
        }
        let output = try await CreatorTimeEdit(start: 0.2, end: 0.6, volume: 0.5).export(source, video: false)
        defer { try? FileManager.default.removeItem(at: output) }
        let duration = try await AVURLAsset(url: output).load(.duration).seconds
        #expect(abs(duration - 0.4) < 0.08)
        #expect((try Data(contentsOf: output)).count > 100)
    }

    @Test
    func nativeTrimRejectsInvalidDurationAndVolume() throws {
        try CreatorTimeEdit(start: 1, end: 4, volume: 0.5).validate(duration: 5)
        #expect(throws: CreatorEditError.self) { try CreatorTimeEdit(start: -1, end: 4).validate(duration: 5) }
        #expect(throws: CreatorEditError.self) { try CreatorTimeEdit(start: 1, end: 6).validate(duration: 5) }
        #expect(throws: CreatorEditError.self) { try CreatorTimeEdit(start: 1, end: 4, volume: 3).validate(duration: 5) }
    }
}

private final class WorkspaceBundleMarker: NSObject {}
