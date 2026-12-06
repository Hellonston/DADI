import Foundation
import Observation

@MainActor
@Observable
final class StudioStore {
    private let client: any LinkClient
    var sessions: [SessionRecord] = []
    var messagesBySession: [String: [MessageRecord]] = [:]
    var selectedSessionIDs: [String: String] = [:]
    var drafts: [String: String] = [:]
    var scrollAnchors: [String: String] = [:]
    var errorMessage: String?
    var sendFailed: Set<String> = []
    private var pendingLaunches: Set<String> = []
    private var projectDraftSeeds: [String: String] = [:]
    private var historyStates: [String: ChatHistoryState] = [:]
    private var historyLoads: [String: Task<Void, Never>] = [:]
    private var historyInvalidations: [String: Int] = [:]

    init(client: any LinkClient) {
        self.client = client
    }

    func load(_ snapshot: LinkSnapshot) {
        let changed = snapshot.sessions.filter { next in
            guard let previous = sessions.first(where: { $0.id == next.id }), historyStates[next.id] != nil else { return false }
            return next.updatedAt > previous.updatedAt || next.revision > previous.revision
        }
        sessions = snapshot.sessions.sorted { $0.updatedAt > $1.updatedAt }
        for session in changed { Task { await loadHistory(for: session.id, refresh: true) } }
    }

    func sessions(projectId: String, mode: HarnessMode) -> [SessionRecord] {
        sessions.filter { $0.projectId == projectId && $0.mode == mode }
    }

    func currentSession(projectId: String, mode: HarnessMode) -> SessionRecord? {
        let key = Self.projectKey(projectId: projectId, mode: mode)
        if let selectedId = selectedSessionIDs[key], let selected = sessions.first(where: { $0.id == selectedId }) {
            return selected
        }
        return sessions(projectId: projectId, mode: mode).first
    }

    func seedDraft(_ text: String, projectId: String, mode: HarnessMode) {
        if let session = currentSession(projectId: projectId, mode: mode) {
            let previous = drafts[session.id, default: ""]
            drafts[session.id] = previous.isEmpty ? text : previous + "\n\n" + text
        }
        else { projectDraftSeeds[Self.projectKey(projectId: projectId, mode: mode)] = text }
    }

    func select(_ session: SessionRecord) {
        let key = Self.projectKey(projectId: session.projectId, mode: session.mode)
        if let text = projectDraftSeeds.removeValue(forKey: key) { drafts[session.id] = text }
        selectedSessionIDs[key] = session.id
    }

    func messages(for sessionId: String) -> [MessageRecord] {
        messagesBySession[sessionId, default: []].enumerated()
            .sorted { ($0.element.at, $0.offset) < ($1.element.at, $1.offset) }
            .map(\.element)
    }

    func historyState(for sessionID: String) -> ChatHistoryState {
        if messagesBySession[sessionID]?.isEmpty == false { return .ready }
        return historyStates[sessionID, default: .loading]
    }

    func loadHistory(for sessionId: String, refresh: Bool = false) async {
        if refresh { historyInvalidations[sessionId, default: 0] += 1 }
        if let task = historyLoads[sessionId] {
            await task.value
            return
        }
        if !refresh, historyStates[sessionId] == .ready { return }
        if historyStates[sessionId] != .ready { historyStates[sessionId] = .loading }
        let task = Task {
            defer { historyLoads[sessionId] = nil }
            while true {
                let revision = historyInvalidations[sessionId, default: 0]
                do {
                    let result = try await client.sessionHistory(sessionId: sessionId, before: nil, limit: 100)
                    result.messages.forEach(apply)
                    historyStates[sessionId] = .ready
                } catch {
                    if historyStates[sessionId] != .ready {
                        historyStates[sessionId] = .failed(error.localizedDescription)
                    }
                }
                if historyInvalidations[sessionId, default: 0] == revision { return }
            }
        }
        historyLoads[sessionId] = task
        await task.value
    }

    func createSession(projectId: String, mode: HarnessMode) async -> SessionRecord? {
        do {
            let result = try await client.sessionCreate(projectId: projectId, mode: mode, title: nil)
            apply(result.session)
            select(result.session)
            errorMessage = nil
            return result.session
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func launch(projectId: String, mode: HarnessMode, text: String) async -> SessionRecord? {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = Self.projectKey(projectId: projectId, mode: mode)
        guard !text.isEmpty, !pendingLaunches.contains(key) else { return nil }
        pendingLaunches.insert(key)
        defer { pendingLaunches.remove(key) }
        guard let session = await createSession(projectId: projectId, mode: mode) else { return nil }
        drafts[session.id] = text
        _ = await send(text: text, to: session)
        return sessions.first { $0.id == session.id } ?? session
    }

    func isLaunching(projectId: String, mode: HarnessMode) -> Bool {
        pendingLaunches.contains(Self.projectKey(projectId: projectId, mode: mode))
    }

    func send(text: String, to session: SessionRecord) async -> Bool {
        let cleanText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanText.isEmpty else { return false }
        let localId = "local-\(UUID().uuidString.lowercased())"
        let local = MessageRecord(id: localId, sessionId: session.id, role: .user, text: cleanText, at: Self.now())
        sendFailed.remove(session.id)
        drafts[session.id] = ""
        apply(local)
        do {
            let result = try await client.sessionSend(sessionId: session.id, text: cleanText, revision: session.revision, attachments: [])
            guard result.accepted else { throw LinkClientError.featureUnavailable }
            messagesBySession[session.id]?.removeAll { $0.id == localId }
            apply(MessageRecord(id: result.messageId, sessionId: session.id, role: .user, text: cleanText, at: local.at))
            return true
        } catch {
            messagesBySession[session.id]?.removeAll { $0.id == localId }
            if drafts[session.id, default: ""].isEmpty { drafts[session.id] = cleanText }
            sendFailed.insert(session.id)
            return false
        }
    }

    func setPermissionMode(_ mode: String, for session: SessionRecord) async -> Bool {
        do {
            let result = try await client.sessionPermissionSet(sessionId: session.id, permissionMode: mode)
            guard let index = sessions.firstIndex(where: { $0.id == session.id }) else { return false }
            sessions[index].permissionMode = result.permissionMode
            return true
        } catch {
            return false
        }
    }

    func cancel(_ session: SessionRecord) async {
        do {
            _ = try await client.sessionCancel(sessionId: session.id)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func apply(_ session: SessionRecord) {
        guard let index = sessions.firstIndex(where: { $0.id == session.id }) else {
            sessions.insert(session, at: 0)
            return
        }
        let current = sessions[index]
        guard session != current, session.updatedAt > current.updatedAt || (session.updatedAt == current.updatedAt && session.revision >= current.revision) else { return }
        sessions[index] = session
        if historyStates[session.id] != nil || messagesBySession[session.id] != nil { Task { await loadHistory(for: session.id, refresh: true) } }
    }

    func apply(_ message: MessageRecord) {
        var messages = messagesBySession[message.sessionId, default: []]
        if let index = messages.firstIndex(where: { $0.id == message.id }) {
            guard messages[index].text != message.text || messages[index].role != message.role else { return }
            var updated = message
            updated.at = messages[index].at
            messages[index] = updated
        } else {
            messages.append(message)
        }
        messagesBySession[message.sessionId] = messages
    }

    private static func projectKey(projectId: String, mode: HarnessMode) -> String {
        "\(mode.rawValue):\(projectId)"
    }

    private static func now() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1_000)
    }
}
