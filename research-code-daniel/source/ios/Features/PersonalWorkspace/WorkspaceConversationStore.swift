import Foundation
import Observation

@MainActor
@Observable
final class WorkspaceConversationStore {
    private weak var workspace: PersonalWorkspaceStore?
    let chat: WorkspaceChat
    var messages: [WorkspaceMessage] = []
    var runs: [WorkspaceRun] = []
    var turns: [WorkspaceRun] = []
    var paused = false
    var scrollAnchor: String?
    @ObservationIgnored private var historyLoad: Task<Void, Never>?
    private var lastLoadedAt: ContinuousClock.Instant?
    private var readError: String?
    private var mutationError: String?
    var error: String? { mutationError ?? readError }
    var actionError: String? { mutationError }
    var isSending = false
    var isLoading = false
    var historyState: ChatHistoryState = .loading
    var isWorking: Bool { runs.contains(where: \.active) || turns.contains(where: \.active) }

    init(workspace: PersonalWorkspaceStore, chat: WorkspaceChat) {
        self.workspace = workspace
        self.chat = chat
    }

    var entries: [ChatEntry] {
        messages.map { message in
            let author = message.role == .user ? ChatIdentity(name: "You") : workspace?.agents.first { $0.id == message.workerId }?.identity ?? workspace?.identity(for: chat) ?? ChatIdentity(name: "Agent")
            return ChatEntry(message: MessageRecord(id: message.id, sessionId: chat.id, role: message.role, text: message.content, at: message.createdAt), author: author)
        }
    }

    func refresh(afterMutation: Bool = false) async {
        if let historyLoad {
            await historyLoad.value
            if !afterMutation { return }
        }
        guard let workspace else { return }
        isLoading = true
        if historyState != .ready { historyState = .loading }
        let task = Task {
            defer { isLoading = false; historyLoad = nil }
            await readHistory(workspace)
        }
        historyLoad = task
        await task.value
    }

    func refreshIfNeeded() async {
        if historyState == .ready, !isWorking, let lastLoadedAt, lastLoadedAt.duration(to: .now) < .seconds(15) { return }
        await refresh()
    }

    func observe() async {
        await refreshIfNeeded()
        while !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            guard historyState == .ready else { return }
            await refreshIfNeeded()
        }
    }

    func invalidate() {
        historyLoad?.cancel()
    }

    private func readHistory(_ workspace: PersonalWorkspaceStore) async {
        do {
            switch chat {
            case .agent:
                let view: WorkspaceAgentView = try await workspace.read("agents.view", chat.input)
                guard !Task.isCancelled else { return }
                messages = view.messages
                runs = view.runs
                paused = view.worker.paused
                if let index = workspace.agents.firstIndex(where: { $0.id == view.worker.id }) {
                    workspace.agents[index].paused = view.worker.paused
                    workspace.agents[index].lastMessagePreview = view.messages.last?.content
                    workspace.agents[index].lastMessageAt = view.messages.last?.createdAt
                    workspace.agents[index].lastRunState = view.runs.last?.state
                }
            case .team:
                let view: WorkspaceTeamView = try await workspace.read("teams.view", chat.input)
                guard !Task.isCancelled else { return }
                messages = view.messages
                runs = view.runs
                turns = view.turns
                paused = view.team.paused
                for member in view.members where member.removedAt == nil && !workspace.agents.contains(where: { $0.id == member.id }) { workspace.agents.append(member) }
                if let index = workspace.teams.firstIndex(where: { $0.id == view.team.id }) {
                    workspace.teams[index] = view.team
                    workspace.teams[index].lastMessagePreview = view.messages.last?.content
                    workspace.teams[index].lastMessageAt = view.messages.last?.createdAt
                    workspace.teams[index].lastRunState = view.turns.last?.state
                }
            }
            historyState = .ready
            lastLoadedAt = .now
            readError = nil
        } catch {
            guard !Task.isCancelled else { return }
            readError = error.localizedDescription
            if historyState != .ready { historyState = .failed(error.localizedDescription) }
        }
    }

    func send() async {
        guard let workspace else { return }
        guard !isSending else { return }
        let text = workspace.drafts[chat, default: ""]
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        isSending = true
        defer { isSending = false }
        do {
            try await workspace.perform("\(chat.group).submit", chat.input.merging(["content": .string(text)]) { _, new in new })
            if workspace.drafts[chat] == text { workspace.drafts[chat] = "" }
            mutationError = nil
            await refresh(afterMutation: true)
        } catch { mutationError = error.localizedDescription }
    }

    func stop() async {
        guard let workspace else { return }
        do {
            switch chat {
            case .agent:
                for run in runs where run.active {
                    try await workspace.perform("agents.cancel", chat.input.merging(["runId": .string(run.id)]) { _, new in new })
                }
            case .team:
                for turn in turns where turn.active {
                    try await workspace.perform("teams.cancel", chat.input.merging(["turnId": .string(turn.id)]) { _, new in new })
                }
            }
            mutationError = nil
            await refresh(afterMutation: true)
        } catch { mutationError = error.localizedDescription }
    }

    func retry(_ run: WorkspaceRun) async {
        guard let workspace else { return }
        do {
            let key = chat.group == "teams" ? "turnId" : "runId"
            try await workspace.perform("\(chat.group).retry", chat.input.merging([key: .string(run.id)]) { _, new in new })
            mutationError = nil
            await refresh(afterMutation: true)
        } catch { mutationError = error.localizedDescription }
    }
}
