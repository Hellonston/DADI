import CryptoKit
import Foundation
import HarnessLink
import Observation

struct AgentBrowserActivity: Decodable, Equatable, Sendable {
    let type: String
    let actor: String
    let status: String
    let startedAt: Double
    let finishedAt: Double?

    var label: String {
        let action = ["navigate": "Navigating", "click": "Clicking", "pointer": "Clicking", "type": "Typing", "text": "Typing", "key": "Using keyboard", "scroll": "Scrolling", "download": "Downloading"][type] ?? "Browsing"
        return status == "failed" ? "Browser action failed" : action
    }
}

struct AgentBrowserObservation: Decodable, Equatable, Sendable {
    let state: String
    let owner: String?
    let sessionId: String?
    let runId: String?
    let data: String?
    let mediaType: String
    let width: Double
    let height: Double
    let url: String
    let title: String
    let activity: AgentBrowserActivity?
}

@MainActor
@Observable
final class AgentBrowserStore {
    typealias Request = @Sendable (String, [String: JSONValue], String?) async throws -> JSONValue

    let workerId: String
    private let request: Request
    private var revision = 0
    private var refreshing = false
    private var pending: [String: String] = [:]
    private var controlRequested = false
    var observation: AgentBrowserObservation?
    var hasControl = false
    var isBusy = false
    var hasLoaded = false
    var error: String?
    var needsRelease: Bool { hasControl || controlRequested }

    init(workerId: String, request: @escaping Request) {
        self.workerId = workerId
        self.request = request
    }

    var status: String {
        if hasControl { return "You have control" }
        if controlRequested { return "Control request unconfirmed" }
        if observation?.owner == "human" { return "Owner has control" }
        return observation?.state == "watching" ? "Watching agent" : "Waiting for agent"
    }

    func refresh() async {
        guard !refreshing else { return }
        refreshing = true
        let currentRevision = revision
        defer { refreshing = false }
        do {
            let result = try await request("browser.watch", ["workerId": .string(workerId)], nil)
            let frame = try JSONDecoder().decode(AgentBrowserObservation.self, from: JSONEncoder().encode(result))
            guard currentRevision == revision else { return }
            observation = frame
            hasLoaded = true
            hasControl = frame.owner == "human" && controlRequested
            error = nil
        } catch {
            guard currentRevision == revision else { return }
            self.error = "Could not refresh the agent browser. Check the connection and try again."
        }
    }

    func takeControl() async {
        guard !isBusy else { return }
        isBusy = true
        controlRequested = true
        revision += 1
        defer { isBusy = false }
        do {
            try await mutate("browser.open", [:])
            hasControl = true
            error = nil
            await refresh()
        } catch { self.error = "Could not take control. Refresh the browser before trying again." }
    }

    func releaseControl() async {
        guard needsRelease, !isBusy else { return }
        isBusy = true
        revision += 1
        defer { isBusy = false }
        do {
            try await mutate("browser.close", [:])
            hasControl = false
            controlRequested = false
            error = nil
            await refresh()
        } catch { self.error = "Could not confirm control was returned. Try Return to agent again." }
    }

    func command(_ command: [String: JSONValue]) async {
        guard hasControl, !isBusy else { return }
        isBusy = true
        revision += 1
        defer { isBusy = false }
        do {
            try await mutate("browser.command", ["command": .object(command)])
            error = nil
            await refresh()
        } catch { self.error = "The action may have completed. Check the page before repeating it." }
    }

    private func mutate(_ action: String, _ extra: [String: JSONValue]) async throws {
        let input = extra.merging(["workerId": .string(workerId)]) { _, identity in identity }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let bytes = try encoder.encode(JSONValue.object(["action": .string(action), "input": .object(input)]))
        let key = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let receipt = try pending[key] ?? ULID.generate()
        pending[key] = receipt
        _ = try await request(action, input, receipt)
        pending[key] = nil
    }
}
