import SwiftUI

struct CreatorView: View {
    @Environment(HarnessStore.self) private var store

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Creator")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(HarnessTokens.content)
                Spacer()
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 10)
            ProjectContextBar()
            if let project = store.currentProject {
                if store.usesPersonalWorkspace, store.supports("creator.workspace.v1") {
                    CreatorWorkspaceView(project: project)
                } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        Button { store.navigate(to: .studio(projectId: project.id)) } label: {
                            HStack(spacing: 14) {
                                AgentAvatar(identity: ChatIdentity(name: "Creator copilot", kind: .creator), size: 46)
                                VStack(alignment: .leading, spacing: 5) {
                                    Text("Creator copilot")
                                        .font(.headline)
                                        .foregroundStyle(HarnessTokens.content)
                                    Text("Talk through an idea or ask for the next edit.")
                                        .font(.subheadline)
                                        .foregroundStyle(HarnessTokens.content50)
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "arrow.up.right")
                                    .foregroundStyle(HarnessTokens.content50)
                            }
                            .harnessCard()
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("creator.copilot")
                        HStack(spacing: 12) {
                            creatorTool("Generate", symbol: "sparkles", feature: .generations, project: project)
                            creatorTool("Edit", symbol: "slider.horizontal.3", feature: .assets, project: project)
                            Button { store.navigate(to: .creativeLibrary(projectId: project.id)) } label: {
                                Label("Library", systemImage: "photo.on.rectangle.angled")
                                    .frame(maxWidth: .infinity, minHeight: 48)
                            }
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(HarnessTokens.content)
                        .buttonStyle(.bordered)
                        Text("Create, refine, and organize in one place.")
                            .font(.subheadline)
                            .foregroundStyle(HarnessTokens.content50)
                    }
                    .frame(maxWidth: 780)
                    .frame(maxWidth: .infinity)
                    .padding(20)
                }
                }
            } else {
                AgentLauncherView(mode: .creative)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("creator.workspace")
    }

    private func creatorTool(_ title: String, symbol: String, feature: ProjectFeature, project: ProjectRecord) -> some View {
        Button { store.navigate(to: .feature(projectId: project.id, feature: feature)) } label: {
            Label(title, systemImage: symbol)
                .frame(maxWidth: .infinity, minHeight: 48)
        }
    }
}
