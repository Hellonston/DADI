import PhotosUI
import SwiftUI

struct WorkspaceAgentEditor: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let agent: WorkspaceAgent?
    @State private var config: WorkspaceAgentConfig
    @State private var savedID: String?
    @State private var catalogWrite = false
    @State private var isSaving = false
    @State private var optionsLoaded = false
    @State private var error: String?
    @State private var photo: PhotosPickerItem?
    @State private var loadedPhoto: PhotosPickerItem?
    @State private var models: [WorkspaceModelChoice] = []
    @State private var modelError: String?
    @State private var modelsLoaded = false
    @State private var modelsLoading = false
    @State private var confirmingRemoval = false

    private var target: Binding<WorkspaceTarget> {
        Binding(get: { WorkspaceTarget(provider: config.provider, accountId: config.accountId, model: config.model) }, set: {
            config.provider = $0.provider
            config.accountId = $0.accountId
            config.model = $0.model
        })
    }

    private var validModel: Bool {
        ([target.wrappedValue] + config.fallbackTargets).allSatisfy { value in
            value.provider != "codex" || (!modelsLoaded && savedID != nil) || models.contains { $0.target == value }
        }
    }

    init(agent: WorkspaceAgent? = nil) {
        self.agent = agent
        _config = State(initialValue: agent?.config ?? WorkspaceAgentConfig(model: "default"))
        _savedID = State(initialValue: agent?.id)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 16) {
                        AgentAvatar(identity: identity, size: 60)
                        PhotosPicker("Choose photo", selection: $photo, matching: .images)
                        if config.appearance.image != nil {
                            Button("Remove", role: .destructive) {
                                photo = nil
                                loadedPhoto = nil
                                config.appearance.image = nil
                            }
                        }
                    }
                    TextField("Name", text: $config.name).autocorrectionDisabled().textInputAutocapitalization(.never)
                        .accessibilityIdentifier("inbox.profile.name")
                    TextField("Role", text: $config.role).accessibilityIdentifier("inbox.profile.role")
                    TextField("Instructions", text: $config.instructions, axis: .vertical).lineLimit(3...10)
                        .accessibilityIdentifier("inbox.profile.instructions")
                }
                Section {
                    if config.provider == "codex" {
                        WorkspaceModelPicker(target: target, choices: models, isLoading: modelsLoading)
                        Button("Reload models") { Task { await loadModels() } }.disabled(modelsLoading)
                    } else {
                        TextField("Model", text: $config.model).autocorrectionDisabled().textInputAutocapitalization(.never)
                    }
                }
                Section {
                    DisclosureGroup("Account") {
                        Picker("Provider", selection: $config.provider) {
                            Text("Codex").tag("codex")
                            Text("Claude").tag("claude")
                            Text("Open model").tag("omp")
                        }
                        .pickerStyle(.navigationLink)
                        TextField("Account ID", text: $config.accountId).autocorrectionDisabled().textInputAutocapitalization(.never)
                        if let accounts = store.personal.assignments?.accounts.filter({ $0.provider == config.provider }), !accounts.isEmpty {
                            Picker("Assigned accounts", selection: $config.accountId) {
                                Text(config.accountId).tag(config.accountId)
                                ForEach(accounts.filter { $0.accountId != config.accountId }, id: \.self) { account in Text(account.accountId).tag(account.accountId) }
                            }
                            .pickerStyle(.navigationLink)
                        }
                    }
                    DisclosureGroup("Appearance") {
                        Picker("Shape", selection: $config.appearance.shape) { ForEach(ChatIdentity.Shape.allCases) { Text($0.title).tag($0) } }
                            .pickerStyle(.navigationLink)
                            .accessibilityIdentifier("inbox.profile.shape")
                        Picker("Color", selection: $config.appearance.color) { ForEach(ChatIdentity.Tint.allCases) { Text($0.title).tag($0) } }
                            .pickerStyle(.navigationLink)
                            .accessibilityIdentifier("inbox.profile.color")
                    }
                    DisclosureGroup("Skills") {
                        capabilitySelection(store.personal.skills, selection: $config.skills)
                    }
                    DisclosureGroup("Integrations") {
                        capabilitySelection(store.personal.integrations, selection: $config.integrations)
                    }
                    DisclosureGroup("Advanced") {
                        Toggle("Allow integration creation", isOn: $catalogWrite)
                        ForEach(config.fallbackTargets.indices, id: \.self) { index in
                            VStack(alignment: .leading) {
                                Text("Fallback \(index + 1)").font(.subheadline.weight(.semibold))
                                Picker("Provider", selection: $config.fallbackTargets[index].provider) {
                                    Text("Codex").tag("codex"); Text("Claude").tag("claude"); Text("Open model").tag("omp")
                                }
                                .pickerStyle(.navigationLink)
                                TextField("Account ID", text: $config.fallbackTargets[index].accountId).autocorrectionDisabled()
                                if config.fallbackTargets[index].provider == "codex" {
                                    WorkspaceModelPicker(target: $config.fallbackTargets[index], choices: models)
                                } else { TextField("Model", text: $config.fallbackTargets[index].model).autocorrectionDisabled() }
                            }
                        }
                        if config.fallbackTargets.count < 2 {
                            Button("Add fallback") { config.fallbackTargets.append(models.first?.target ?? target.wrappedValue) }
                        }
                        if !config.fallbackTargets.isEmpty { Button("Remove last fallback", role: .destructive) { config.fallbackTargets.removeLast() } }
                    }
                }
                if let agent {
                    Section {
                        Button(agent.paused ? "Resume agent" : "Pause agent") {
                            Task {
                                do {
                                    try await store.personal.perform("agents.pause", ["workerId": .string(agent.id), "paused": .bool(!agent.paused)])
                                    await store.personal.refresh()
                                    dismiss()
                                } catch { self.error = error.localizedDescription }
                            }
                        }
                        Button("Remove agent", role: .destructive) { confirmingRemoval = true }
                            .accessibilityIdentifier("inbox.profile.remove")
                            .alert("Remove this agent?", isPresented: $confirmingRemoval) {
                                Button("Remove agent", role: .destructive) { Task { await remove() } }
                                Button("Cancel", role: .cancel) { }
                            } message: { Text("This stops its runs and removes it from Inbox. Its history stays on your computer.") }
                    }
                }
                if let error {
                    Section {
                        Text(error).foregroundStyle(HarnessTokens.danger)
                        if !optionsLoaded {
                            Button("Retry loading profile options") { Task { await loadOptions() } }
                        }
                    }
                }
            }
            .disabled(isSaving)
            .navigationTitle(savedID == nil ? "New agent" : "Edit agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(isSaving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "Saving…" : "Save") { Task { await save() } }
                        .disabled(isSaving || photo != loadedPhoto || !optionsLoaded || !validModel || config.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || config.model.isEmpty)
                        .accessibilityIdentifier("inbox.profile.save")
                }
            }
            .task { await loadOptions() }
            .task { await loadModels() }
            .alert("Models unavailable", isPresented: Binding(get: { modelError != nil }, set: { if !$0 { modelError = nil } })) {
                Button("Retry") { Task { await loadModels() } }
                Button("Cancel", role: .cancel) { modelError = nil }
            } message: { Text(modelError ?? "") }
            .task(id: photo) {
                guard let photo else { return }
                do {
                    let data = try await photo.loadTransferable(type: Data.self)
                    guard !Task.isCancelled else { return }
                    guard let data, let image = UIImage(data: data) else {
                        error = "This photo could not load. Choose another photo."
                        self.photo = loadedPhoto
                        return
                    }
                    guard !Task.isCancelled else { return }
                    let scale = min(1, 512 / max(image.size.width, image.size.height))
                    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
                    let format = UIGraphicsImageRendererFormat()
                    format.scale = 1
                    let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
                    guard let encoded = resized.jpegData(compressionQuality: 0.8) else {
                        error = "This photo could not load. Choose another photo."
                        self.photo = loadedPhoto
                        return
                    }
                    config.appearance.image = "data:image/jpeg;base64,\(encoded.base64EncodedString())"
                    loadedPhoto = photo
                } catch {
                    guard !Task.isCancelled else { return }
                    self.error = error.localizedDescription
                    self.photo = loadedPhoto
                }
            }
        }
        .interactiveDismissDisabled(isSaving)
    }

    private var identity: ChatIdentity {
        ChatIdentity(name: config.name.isEmpty ? "Agent" : config.name, tint: config.appearance.color, shape: config.appearance.shape, imageData: config.appearance.image.flatMap { $0.split(separator: ",").last }.flatMap { Data(base64Encoded: String($0)) })
    }

    private func loadOptions() async {
        do {
            try await store.personal.loadCatalogs()
            if let agent {
                catalogWrite = store.personal.assignments?.grants[agent.id]?.contains("catalog.write") == true
            }
            optionsLoaded = true
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func capabilitySelection(_ items: [WorkspaceCatalogItem], selection: Binding<[CapabilityReference]>) -> some View {
        Group {
            if items.isEmpty { Text("No capabilities added on your computer yet.").foregroundStyle(.secondary) }
            ForEach(items, id: \.reference) { item in
                Toggle(item.name, isOn: Binding(get: { selection.wrappedValue.contains(item.reference) }, set: { selected in
                    selection.wrappedValue.removeAll { $0.id == item.id }
                    if selected { selection.wrappedValue.append(item.reference) }
                }))
            }
        }
    }

    private func save() async {
        guard !isSaving, optionsLoaded, validModel, photo == loadedPhoto else { return }
        isSaving = true
        error = nil
        defer { isSaving = false }
        do {
            let result = try await store.personal.saveAgent(config, id: savedID, projectID: nil, catalogWrite: catalogWrite)
            savedID = result.worker.id
            if result.complete { dismiss() }
            else { error = result.error ?? "Your profile was saved, but setup is incomplete. Try saving again." }
        } catch { self.error = error.localizedDescription }
    }

    private func loadModels() async {
        guard !modelsLoading else { return }
        modelsLoading = true
        defer { modelsLoading = false }
        do {
            let choices: [WorkspaceModelChoice] = try await store.personal.read("providers.models")
            guard !Task.isCancelled else { return }
            models = WorkspaceModelChoice.current(choices)
            modelsLoaded = true
            modelError = models.isEmpty ? "Connect a supported model on this computer, then reload models." : nil
            if savedID == nil, config.model == "default", let first = models.first { target.wrappedValue = first.target }
        } catch {
            guard !Task.isCancelled else { return }
            modelError = "Models could not load from this computer. Retry to choose a model."
        }
    }

    private func remove() async {
        guard let savedID, !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            try await store.personal.removeAgent(savedID)
            store.workspace.navigationPath.removeAll { $0 == .workspaceChat(.agent(savedID)) }
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
