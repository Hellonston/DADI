import SwiftUI

struct PreparedGenerationForm: View {
    @Environment(HarnessStore.self) private var store
    let projectId: String
    @State private var submission: GenerationSubmissionStore?
    @State private var prompt = ""
    @State private var kind = "image"
    @State private var model = ""
    @State private var parameters: [String: String] = [:]
    @State private var isConfirming = false
    @State private var referenceIDs: Set<String> = []

    private var models: [GenerationCatalog.Model] { submission?.catalog?.models.filter { $0.kind == kind } ?? [] }
    private var selected: GenerationCatalog.Model? { models.first { $0.id == model } }
    private var handoff: CreatorHandoff? { store.creative.generationHandoffs[projectId] }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let submission {
                if submission.hasUncertainRequest {
                    Text("A confirmed request is waiting for its result. Recover it before starting another generation.").font(.subheadline)
                    Button("Recover generation") { isConfirming = true }.buttonStyle(.borderedProminent)
                } else {
                    Picker("Type", selection: $kind) { Text("Image").tag("image"); Text("Video").tag("video") }.pickerStyle(.segmented)
                    LabeledContent("Model") {
                        Picker("Model", selection: $model) {
                            Text("Choose a model").tag("")
                            ForEach(models) { Text($0.id).tag($0.id) }
                        }.labelsHidden()
                    }
                    TextField("Generation prompt", text: $prompt, axis: .vertical).lineLimit(3...8).textFieldStyle(.roundedBorder).accessibilityIdentifier("generations.prompt")
                    if let handoff {
                        HStack {
                            Label("\(handoff.brief.title) · \(handoff.assets.count) references", systemImage: "doc.badge.arrow.up").font(.footnote)
                            Spacer()
                            Button { store.creative.generationHandoffs[projectId] = nil } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }.accessibilityLabel("Remove handoff")
                        }
                    } else {
                        DisclosureGroup("Reference images") {
                            ForEach(store.creative.assetsByProject[projectId, default: []].filter { $0.kind == "image" }) { asset in
                                Button {
                                    if referenceIDs.contains(asset.id) { referenceIDs.remove(asset.id) } else if referenceIDs.count < 16 { referenceIDs.insert(asset.id) }
                                } label: {
                                    HStack { Text(asset.name); Spacer(); Image(systemName: referenceIDs.contains(asset.id) ? "checkmark.circle.fill" : "circle") }.frame(minHeight: 44)
                                }.buttonStyle(.plain)
                            }
                            Text("Choose up to 16 references.").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    if let selected {
                        ForEach(selected.params, id: \.name) { parameter in parameterControl(parameter) }
                    }
                    Button {
                        Task {
                            guard let request = request() else { return }
                            await submission.prepare(request)
                            isConfirming = submission.preview != nil
                        }
                    } label: { Label("Review estimate", systemImage: "sparkles").frame(maxWidth: .infinity, minHeight: 46) }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("generations.prepare")
                    .disabled(model.isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || submission.isPreparing || submission.catalog?.fresh != true)
                    if submission.isPreparing { ProgressView("Checking the estimate…") }
                }
                if let error = submission.error { Text(error).font(.footnote).foregroundStyle(HarnessTokens.danger) }
            } else { ProgressView("Loading generation models…") }
        }
        .task(id: projectId) {
            let testing = ProcessInfo.processInfo.environment["HARNESS_TESTING"] == "1"
            let model = GenerationSubmissionStore(client: store.client, storageURL: testing ? nil : GenerationSubmissionStore.storageURL(projectId: projectId))
            submission = model
            await model.loadCatalog(projectId: projectId)
            if store.supports("creator.workspace.v1") {
                do { store.creative.assetsByProject[projectId] = try await store.personal.read("creator.assets", ["projectId": .string(projectId)]) }
                catch { model.error = error.localizedDescription }
            }
            self.model = models.first?.id ?? ""
            if let handoff { prompt = ([handoff.brief.title] + handoff.copy).joined(separator: "\n") }
        }
        .onChange(of: kind) { _, _ in model = models.first?.id ?? "" }
        .onChange(of: model) { _, _ in
            parameters = [:]
            for parameter in selected?.params ?? [] {
                if let value = parameter.defaultValue { parameters[parameter.name] = display(value) }
            }
        }
        .sheet(isPresented: $isConfirming) {
            if let submission, let preview = submission.preview {
                NavigationStack {
                    VStack(alignment: .leading, spacing: 16) {
                        LabeledContent("Model", value: preview.request.model)
                        LabeledContent("Estimate", value: preview.preparation.estimate.credits.map { "\($0.formatted()) credits" } ?? "Unknown").accessibilityIdentifier("generations.confirm.estimate")
                        Text(preview.request.prompt).font(.subheadline).textSelection(.enabled)
                        LabeledContent("Expires") { Text(Date(timeIntervalSince1970: Double(preview.preparation.expiresAt) / 1000), style: .time) }
                        if preview.preparation.sample == true { Label("Sample estimate", systemImage: "flask").font(.footnote) }
                        Text("This runs on your computer and may use provider credits. Estimates can change before confirmation.").font(.footnote).foregroundStyle(.secondary)
                        if let error = submission.error { Text(error).font(.footnote).foregroundStyle(HarnessTokens.danger) }
                        Button(submission.hasUncertainRequest ? "Retry the same request" : "Start generation") {
                            Task {
                                if let generation = await submission.confirm() {
                                    store.creative.apply(generation)
                                    prompt = ""
                                    isConfirming = false
                                } else if submission.preview == nil { isConfirming = false }
                            }
                        }.buttonStyle(.borderedProminent).disabled(submission.isStarting).accessibilityIdentifier("generations.confirm.start")
                        if submission.hasUncertainRequest, submission.error != nil {
                            Button("Refresh estimate") { Task { await submission.refreshEstimate() } }.disabled(submission.isStarting || submission.isPreparing)
                        }
                        if submission.isStarting { ProgressView("Starting on your computer…") }
                        Spacer()
                    }
                    .padding(20).navigationTitle("Confirm generation")
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { isConfirming = false }.disabled(submission.isStarting) } }
                }.presentationDetents([.medium, .large]).interactiveDismissDisabled(submission.isStarting)
            }
        }
    }

    @ViewBuilder
    private func parameterControl(_ parameter: GenerationCatalog.Model.Parameter) -> some View {
        let binding = Binding(get: { parameters[parameter.name, default: ""] }, set: { parameters[parameter.name] = $0 })
        let title = parameter.name.replacingOccurrences(of: "_", with: " ").capitalized
        VStack(alignment: .leading, spacing: 6) {
            Text(parameter.required ? "\(title) (required)" : title).font(.caption).foregroundStyle(.secondary)
            if let values = parameter.values, !values.isEmpty {
                Picker(title, selection: binding) { Text("Default").tag(""); ForEach(values, id: \.self) { Text($0).tag($0) } }.labelsHidden()
            } else if parameter.kind == "boolean" {
                Picker(title, selection: binding) { Text("Default").tag(""); Text("Yes").tag("true"); Text("No").tag("false") }.labelsHidden()
            } else {
                TextField(title, text: binding).textFieldStyle(.roundedBorder).autocorrectionDisabled()
            }
        }
    }

    private func request() -> GenerationSubmissionRequest? {
        guard let selected else { return nil }
        var values: [String: JSONValue] = [:]
        for parameter in selected.params {
            let text = parameters[parameter.name, default: ""].trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty {
                if parameter.required { submission?.error = "Enter \(parameter.name.replacingOccurrences(of: "_", with: " "))."; return nil }
                continue
            }
            switch parameter.kind {
            case "integer", "number":
                guard let value = Double(text.replacingOccurrences(of: ",", with: ".")), value.isFinite, parameter.kind != "integer" || value.rounded() == value else { submission?.error = "Enter a valid number for \(parameter.name)."; return nil }
                values[parameter.name] = .number(value)
            case "boolean": values[parameter.name] = .bool(text == "true")
            default: values[parameter.name] = .string(text)
            }
        }
        return GenerationSubmissionRequest(projectId: projectId, kind: kind, prompt: prompt.trimmingCharacters(in: .whitespacesAndNewlines), model: model, referenceAssetIds: handoff?.assets.map(\.assetId) ?? referenceIDs.sorted(), params: values, handoffId: handoff?.handoffId)
    }

    private func display(_ value: JSONValue) -> String {
        switch value { case .string(let text): text; case .number(let number): String(number); case .bool(let flag): flag ? "true" : "false"; default: "" }
    }
}
