import SwiftUI

struct ProjectsView: View {
    @Environment(HarnessStore.self) private var store
    @State private var isNewProjectPresented = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                PageHeader(eyebrow: "Workspaces", title: "Projects", subtitle: "Choose a workspace connected to your computer.")
                HStack {
                    SectionCaption(title: "\(store.projects.projects.count) workspaces")
                    Spacer()
                    if store.supports("project.create.v1") {
                        Button {
                            isNewProjectPresented = true
                        } label: {
                            Label("New project", systemImage: "plus")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(HarnessTokens.content)
                                .padding(.horizontal, 13)
                                .frame(minHeight: 44)
                                .background(HarnessTokens.selectionStrong, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("projects.screen-new")
                    } else {
                        Text("Not available on this computer yet")
                            .font(.caption)
                            .foregroundStyle(HarnessTokens.content50)
                    }
                }
                VStack(spacing: 8) {
                    ForEach(store.projects.projects) { project in
                        projectRow(project)
                    }
                }
                if store.projects.projects.isEmpty {
                    EmptyState(title: "No projects yet", message: "Create an empty workspace, choose a computer folder, or clone a repository.", systemImage: "folder.badge.plus")
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 28)
        }
        .scrollPosition(id: store.workspace.scrollBinding(for: "projects"), anchor: .top)
        .background(HarnessTokens.background)
        .navigationTitle("Projects")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $isNewProjectPresented) {
            NewProjectSheet()
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
    }

    private func relativeActivity(_ milliseconds: Int64) -> String {
        let date = Date(timeIntervalSince1970: Double(milliseconds) / 1_000)
        if abs(date.timeIntervalSinceNow) < 60 { return "just now" }
        return date.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
    }

    private func projectRow(_ project: ProjectRecord) -> some View {
        Button {
            store.selectProject(project)
            store.showHome()
        } label: {
            HStack(spacing: 14) {
                Image(systemName: project.icon ?? "folder")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(store.mode.style.tint)
                    .frame(width: 42, height: 42)
                    .background(store.mode.style.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
                VStack(alignment: .leading, spacing: 4) {
                    Text(project.name)
                        .font(.body.weight(.medium))
                        .foregroundStyle(HarnessTokens.content)
                    Text("Active \(relativeActivity(project.updatedAt))")
                        .font(.caption)
                        .foregroundStyle(HarnessTokens.content50)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                WorkBadge(work: store.work(in: project.id))
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(HarnessTokens.content.opacity(0.35))
            }
            .harnessCard()
            .contentShape(RoundedRectangle(cornerRadius: HarnessTokens.radiusLarge))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("project.row.\(project.id)")
    }
}

struct NewProjectSheet: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var source: SourceChoice = .empty
    @State private var path = ""
    @State private var cloneURL = ""

    var body: some View {
        NavigationStack {
            Group {
                if store.supports("project.create.v1") {
                    ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("New project")
                            .font(.title2.weight(.semibold))
                            .foregroundStyle(HarnessTokens.content)
                        Text("The computer creates the workspace through Harness Link.")
                            .font(.subheadline)
                            .foregroundStyle(HarnessTokens.content50)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        SectionCaption(title: "Name")
                        TextField("Project name", text: $name)
                            .textContentType(.name)
                            .textFieldStyle(.plain)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 50)
                            .background(HarnessTokens.content05, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
                            .overlay { RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium).stroke(HarnessTokens.content10, lineWidth: 1) }
                            .accessibilityIdentifier("project.name")
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        SectionCaption(title: "Start from")
                        HStack(spacing: 8) {
                            sourceButton(.empty, title: "Empty", symbol: "folder")
                            sourceButton(.folder, title: "Folder", symbol: "folder.badge.gearshape")
                            sourceButton(.clone, title: "Clone URL", symbol: "arrow.down.to.line")
                        }
                    }
                    if source == .folder {
                        sourceField(title: "Folder path on computer", placeholder: "~/Projects/my-app", text: $path, identifier: "project.folder-path")
                    } else if source == .clone {
                        sourceField(title: "Repository URL", placeholder: "https://…", text: $cloneURL, identifier: "project.clone-url")
                            .textInputAutocapitalization(.never)
                            .keyboardType(.URL)
                    }
                    if let error = store.projects.errorMessage {
                        Label(error, systemImage: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(HarnessTokens.danger)
                    }
                    Button {
                        createProject()
                    } label: {
                        HStack(spacing: 8) {
                            if store.projects.isCreating { ProgressView().tint(HarnessTokens.content) }
                            Text("Create project")
                                .font(.body.weight(.semibold))
                        }
                        .foregroundStyle(HarnessTokens.content)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(HarnessTokens.accent, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canCreate || store.projects.isCreating)
                    .opacity(canCreate ? 1 : 0.48)
                    .accessibilityIdentifier("project.create")
                }
                .padding(22)
                    }
                } else {
                    FeatureUnavailableCard()
                        .padding(22)
                }
            }
            .background(HarnessTokens.background)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Cancel") { dismiss() }
                        .foregroundStyle(HarnessTokens.content.opacity(0.75))
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("project.cancel")
                }
            }
        }
    }

    private var canCreate: Bool {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return switch source {
        case .empty: true
        case .folder: !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .clone: URL(string: cloneURL)?.scheme != nil
        }
    }

    private func sourceButton(_ choice: SourceChoice, title: String, symbol: String) -> some View {
        let selected = source == choice
        return Button {
            source = choice
        } label: {
            VStack(spacing: 6) {
                Image(systemName: symbol).font(.system(size: 15))
                Text(title).font(.caption.weight(.medium)).lineLimit(1)
            }
            .foregroundStyle(selected ? HarnessTokens.content : HarnessTokens.content50)
            .frame(maxWidth: .infinity, minHeight: 62)
            .background(selected ? HarnessTokens.selectionStrong : HarnessTokens.content05, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
            .overlay { RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium).stroke(selected ? HarnessTokens.accent.opacity(0.6) : HarnessTokens.content07, lineWidth: 1) }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("project.source.\(choice.rawValue)")
        .accessibilityValue(selected ? "Selected" : "")
    }

    private func sourceField(title: String, placeholder: String, text: Binding<String>, identifier: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionCaption(title: title)
            TextField(placeholder, text: text)
                .textFieldStyle(.plain)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(.horizontal, 14)
                .frame(minHeight: 50)
                .background(HarnessTokens.content05, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
                .overlay { RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium).stroke(HarnessTokens.content10, lineWidth: 1) }
                .accessibilityIdentifier(identifier)
        }
    }

    private func createProject() {
        let selectedSource: ProjectSource
        switch source {
        case .empty: selectedSource = .empty
        case .folder: selectedSource = .folder(path: path.trimmingCharacters(in: .whitespacesAndNewlines))
        case .clone: selectedSource = .clone(url: cloneURL.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        Task {
            if let project = await store.projects.create(name: name, source: selectedSource) {
                store.projects.select(project, mode: store.mode)
                dismiss()
            }
        }
    }
}

private enum SourceChoice: String {
    case empty
    case folder
    case clone
}

struct ProjectSearchSheet: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var matches: [ProjectRecord] {
        guard !query.isEmpty else { return store.projects.projects }
        return store.projects.projects.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }

    private var matchingSessions: [SessionRecord] {
        let sessions = store.studio.sessions.filter { $0.mode == store.mode }
        guard !query.isEmpty else { return sessions }
        return sessions.filter { $0.title.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("Projects") {
                    ForEach(matches) { project in
                        Button {
                            store.selectProject(project)
                            store.navigate(to: store.mode == .action ? .studio(projectId: project.id) : .creativeLibrary(projectId: project.id))
                            dismiss()
                        } label: {
                            Label(project.name, systemImage: project.icon ?? "folder")
                                .foregroundStyle(HarnessTokens.content)
                                .frame(minHeight: 44)
                        }
                        .listRowBackground(HarnessTokens.surface)
                        .accessibilityIdentifier("search.project.\(project.id)")
                    }
                }
                Section("Sessions") {
                    ForEach(matchingSessions) { session in
                        Button {
                            if let project = store.projects.projects.first(where: { $0.id == session.projectId }) {
                                store.selectProject(project)
                            }
                            store.studio.select(session)
                            store.navigate(to: .studio(projectId: session.projectId))
                            dismiss()
                        } label: {
                            Label(session.title, systemImage: "bubble.left.and.bubble.right")
                                .foregroundStyle(HarnessTokens.content)
                                .frame(minHeight: 44)
                        }
                        .listRowBackground(HarnessTokens.surface)
                        .accessibilityIdentifier("search.session.\(session.id)")
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(HarnessTokens.background)
            .searchable(text: $query, prompt: "Search projects and sessions")
            .navigationTitle("Search")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
        }
    }
}

enum ProjectWork {
    case idle, working, needsApproval
}

extension HarnessStore {
    func work(in projectId: String) -> ProjectWork {
        let sessions = studio.sessions.filter { $0.projectId == projectId }
        if sessions.contains(where: { $0.status == .needsAttention }) || activity.approvals.contains(where: { $0.projectId == projectId }) {
            return .needsApproval
        }
        if sessions.contains(where: { $0.status == .working }) || activity.workers.contains(where: { $0.projectId == projectId && ($0.status == .working || $0.status == .reviewing) }) {
            return .working
        }
        return .idle
    }
}

struct WorkBadge: View {
    let work: ProjectWork

    var body: some View {
        switch work {
        case .idle:
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(HarnessTokens.content.opacity(0.35))
        case .working:
            StatusBadge(title: "Working", systemImage: "circle.dotted", color: HarnessTokens.success)
        case .needsApproval:
            StatusBadge(title: "Needs approval", systemImage: "hand.raised.fill", color: HarnessTokens.warning)
        }
    }
}
