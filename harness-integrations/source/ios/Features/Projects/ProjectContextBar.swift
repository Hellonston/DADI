import SwiftUI

struct ProjectContextBar: View {
    @Environment(HarnessStore.self) private var store
    @State private var showsSearch = false

    var body: some View {
        HStack(spacing: 10) {
            Menu {
                ForEach(store.projects.projects) { project in
                    Button {
                        store.selectProject(project)
                    } label: {
                        if project.id == store.currentProject?.id {
                            Label(project.name, systemImage: "checkmark")
                        } else {
                            Text(project.name)
                        }
                    }
                    .accessibilityIdentifier("project.choose.\(project.id)")
                }
                Divider()
                Button("Manage projects", systemImage: "folder") { store.navigate(to: .projects) }
            } label: {
                Label(store.currentProject?.name ?? "Choose a project", systemImage: "folder")
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                    .frame(minHeight: 44)
            }
            .accessibilityIdentifier("workspace.project")
            Spacer(minLength: 0)
            Menu {
                Button("Search", systemImage: "magnifyingglass") { showsSearch = true }
                Button("Runs and workers", systemImage: "waveform.path") { store.navigate(to: .activity(projectId: store.currentProject?.id)) }
                if let project = store.currentProject {
                    Button("Project tools", systemImage: "slider.horizontal.3") { store.navigate(to: .projectTools(projectId: project.id)) }
                        .accessibilityIdentifier("workspace.open-tools")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("Project tools")
            .accessibilityIdentifier("workspace.tools")
        }
        .foregroundStyle(HarnessTokens.content50)
        .padding(.horizontal, 16)
        .sheet(isPresented: $showsSearch) { ProjectSearchSheet() }
    }
}
