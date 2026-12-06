import Observation
import SwiftUI

enum HarnessRoute: Hashable {
    case inboxConversation(id: String)
    case workspaceChat(WorkspaceChat)
    case projects
    case workspaceZone(WorkspaceZone)
    case projectTools(projectId: String)
    case studio(projectId: String)
    case creativeLibrary(projectId: String)
    case changes(projectId: String)
    case feature(projectId: String, feature: ProjectFeature)
    case activity(projectId: String?)
    case workerDetail(workerId: String)
    case pairing
    case settings
    case integrations(connectionId: String?)

}

enum ActionDestination: String, CaseIterable, Identifiable {
    case inbox
    case agents

    var id: String { rawValue }
    var title: String { self == .inbox ? "Inbox" : "Agents" }
}

enum ProjectFeature: String, CaseIterable, Identifiable, Hashable {
    case assets
    case generations
    case timeline
    case exports
    case changes
    case automations
    case appearance
    case research
    case meta

    var id: String { rawValue }

    var title: String {
        switch self {
        case .assets: "Assets"
        case .generations: "Generations"
        case .timeline: "Timeline"
        case .exports: "Exports"
        case .changes: "Changes"
        case .automations: "Automations"
        case .appearance: "Appearance"
        case .research: "Research"
        case .meta: "Meta publishing"
        }
    }

    var symbol: String {
        switch self {
        case .assets: "photo.on.rectangle.angled"
        case .generations: "sparkles"
        case .timeline: "timeline.selection"
        case .exports: "square.and.arrow.up"
        case .changes: "arrow.left.arrow.right"
        case .automations: "clock.arrow.circlepath"
        case .appearance: "paintbrush.pointed"
        case .research: "text.magnifyingglass"
        case .meta: "megaphone"
        }
    }

    var capability: String? {
        switch self {
        case .assets: "asset.upload.v1"
        case .generations: "generation.v1"
        case .timeline: "timeline.v1"
        case .exports: "export.v1"
        case .changes: "changes.v1"
        case .automations: "automation.v1"
        case .appearance: "appearance.v1"
        case .research, .meta: nil
        }
    }
}

@MainActor
@Observable
final class WorkspaceState {
    var destination: ActionDestination = .inbox
    private var navigationPaths: [ActionDestination: [HarnessRoute]] = [:]
    var scrollPositions: [String: String] = [:]
    var launchDrafts: [String: String] = [:]

    var navigationPath: [HarnessRoute] {
        get { navigationPaths[destination, default: []] }
        set { navigationPaths[destination] = newValue }
    }

    func pathBinding() -> Binding<[HarnessRoute]> {
        let destination = destination
        return Binding(
            get: { self.navigationPaths[destination, default: []] },
            set: { self.navigationPaths[destination] = $0 }
        )
    }

    func scrollBinding(for key: String) -> Binding<String?> {
        Binding(
            get: { self.scrollPositions[key] },
            set: { self.scrollPositions[key] = $0 }
        )
    }
}
