import HarnessLink
import SwiftUI

struct RootView: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var inbox = InboxStore(storageURL: ProcessInfo.processInfo.environment["HARNESS_TESTING"] == "1" ? nil : InboxStore.localStorageURL)

    private var path: Binding<[HarnessRoute]> {
        store.workspace.pathBinding()
    }

    private var isEmbeddedChatPresented: Bool {
        return horizontalSizeClass == .regular && store.mode == .action && store.workspace.destination == .inbox && inbox.selectedID != nil
    }

    private var showsPersonalWorkspace: Bool {
        store.usesPersonalWorkspace || (store.settings.host == nil && (!store.isDemo || DemoLinkClient.workspaceFixture != nil))
    }

    var body: some View {
        ZStack {
            HarnessTokens.background.ignoresSafeArea()
            NavigationStack(path: path) {
                VStack(spacing: 0) {
                    if !isEmbeddedChatPresented {
                        SuiteHeader()
                    }
                    if store.mode == .action, store.workspace.destination == .inbox, !isEmbeddedChatPresented {
                        WorkspaceZonesBar()
                    }
                    rootContent
                    if store.mode == .action, !isEmbeddedChatPresented {
                        actionNavigationPill
                            .padding(.top, 8)
                            .padding(.bottom, 6)
                            .frame(maxWidth: .infinity)
                    }
                }
                .background(HarnessTokens.background)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: HarnessRoute.self) { route in
                    destination(for: route)
                        .toolbar(.visible, for: .navigationBar)
                }
            }
        }
        .environment(inbox)
        .preferredColorScheme(preferredColorScheme)
        .tint(HarnessTokens.accent)
        .task {
            await store.start()
            guard store.isDemo,
                  let code = ProcessInfo.processInfo.environment["HARNESS_TEST_PAIRING_CODE"] else { return }
            do {
                store.pairingCode = code
                try await store.pair(with: PairingOffer.decode(code))
                store.navigate(to: .activity(projectId: nil))
            } catch {
                store.errorMessage = error.localizedDescription
                store.settings.recordConnection(error.localizedDescription)
            }
        }
        .onOpenURL(perform: store.handleDeepLink)
    }

    @ViewBuilder
    private var rootContent: some View {
        if store.mode == .creative {
            CreatorView()
        } else {
            Group {
                switch store.workspace.destination {
                case .inbox:
                    if showsPersonalWorkspace {
                        WorkspaceInboxView()
                    } else if ProcessInfo.processInfo.environment["HARNESS_TESTING"] == "1" || ProcessInfo.processInfo.environment["HARNESS_FORCE_DEMO"] == "1" {
                        InboxView()
                    } else {
                        WorkspaceConnectionView()
                    }
                case .agents:
                    VStack(spacing: 0) {
                        ProjectContextBar()
                        AgentLauncherView()
                    }
                }
            }
        }
    }

    private var actionNavigationPill: some View {
        HStack(spacing: 4) {
            ForEach(ActionDestination.allCases) { destination in
                Button { store.workspace.destination = destination } label: {
                    Image(destination == .inbox ? "DesktopInbox" : "DesktopRobot")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 24, height: 24)
                        .foregroundStyle(store.workspace.destination == destination ? .primary : .secondary)
                        .frame(width: 64, height: 48)
                        .background {
                            if store.workspace.destination == destination {
                                Capsule().fill(.primary.opacity(0.10))
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("destination.\(destination.rawValue)")
                .accessibilityLabel(destination.title)
                .accessibilityAddTraits(store.workspace.destination == destination ? .isSelected : [])
            }
        }
        .padding(6)
        .glassEffect(.regular.interactive(), in: Capsule())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("destination.pill")
    }

    @ViewBuilder
    private func destination(for route: HarnessRoute) -> some View {
        switch route {
        case .workspaceChat(let chat):
            WorkspaceChatView(chat: chat)
        case .inboxConversation(let id):
            InboxConversationView(conversationID: id)
        case .projects:
            ProjectsView()
        case .workspaceZone(let zone):
            if zone == .integrations {
                WorkspaceIntegrationsView()
            } else if showsPersonalWorkspace {
                WorkspaceCatalogView(zone: zone)
            } else {
                WorkspaceZoneView(zone: zone)
            }
        case .projectTools(let projectId):
            ProjectToolsView(projectId: projectId)
        case .studio(let projectId):
            StudioView(projectId: projectId)
        case .creativeLibrary(let projectId):
            CreativeLibraryView(projectId: projectId)
        case .changes(let projectId):
            ChangesView(projectId: projectId)
        case .feature(let projectId, let feature):
            ProjectFeatureView(projectId: projectId, feature: feature)
        case .activity(let projectId):
            ActivityView(projectId: projectId)
        case .workerDetail(let workerId):
            WorkerDetailView(workerId: workerId)
        case .pairing:
            PairingView()
        case .integrations(let connectionId):
            WorkspaceIntegrationsView(selectedConnectionId: connectionId)
        case .settings:
            SettingsView()
        }
    }

    private var preferredColorScheme: ColorScheme? {
        switch store.settings.appearance {
        case "Light": .light
        case "System": nil
        default: .dark
        }
    }
}
