import AVKit
import SwiftUI

struct GenerationsFeatureView: View {
    @Environment(HarnessStore.self) private var store
    @FocusState private var focusedField: InputField?
    let projectId: String
    @State private var prompt = ""
    @State private var kind = "image"
    @State private var model = "default"
    @State private var isConfirming = false
    @State private var isStarting = false
    @State private var startError: String?
    @State private var playing: PlayableTake?

    private var generations: [GenerationRecord] {
        store.creative.generationsByProject[projectId, default: []].sorted { $0.createdAt > $1.createdAt }
    }

    private var trimmedPrompt: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var trimmedModel: String { model.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if store.supports("generation.submit.v1") { PreparedGenerationForm(projectId: projectId) }
            else if !store.isDemo { Text("Generation submission is not available on this computer yet.").font(.footnote).foregroundStyle(HarnessTokens.content50).accessibilityIdentifier("generations.submit-unavailable") }
            else { legacyForm }
            Divider().overlay(HarnessTokens.content10)
            SectionCaption(title: "Generations · \(generations.count)")
            if generations.isEmpty {
                EmptyState(title: "No generations", message: "Generation jobs reported by the computer will appear here.", systemImage: "sparkles")
            } else {
                ForEach(generations) { generation in
                    generationCard(generation)
                }
            }
            if let error = store.creative.errorMessage {
                Text(error).font(.caption).foregroundStyle(HarnessTokens.danger).accessibilityIdentifier("generations.error")
            }
        }
        .padding(16)
        .background(HarnessTokens.surface, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusLarge))
        .task { await store.creative.loadGenerations(projectId: projectId) }
        .sheet(isPresented: $isConfirming) {
            GenerationConfirmSheet(
                kind: kind,
                model: trimmedModel,
                prompt: trimmedPrompt
            ) { confirmedKind, confirmedPrompt, confirmedModel in
                Task { await start(kind: confirmedKind, prompt: confirmedPrompt, model: confirmedModel) }
            }
            .presentationDetents([.medium])
        }
        .sheet(item: $playing) { TakePlayerSheet(take: $0) }
    }

    private var legacyForm: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionCaption(title: "Start a generation")
            Picker("Type", selection: $kind) {
                Text("Image").tag("image")
                Text("Video").tag("video")
            }
            .pickerStyle(.segmented)
            TextField("Generation prompt", text: $prompt, axis: .vertical)
                .textFieldStyle(.roundedBorder)
                .lineLimit(2...5)
                .focused($focusedField, equals: .prompt)
                .accessibilityIdentifier("generations.prompt")
            TextField("Model", text: $model)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($focusedField, equals: .model)
                .accessibilityIdentifier("generations.model")
            Button {
                focusedField = nil
                startError = nil
                isConfirming = true
            } label: {
                Label("Generate", systemImage: "sparkles").frame(maxWidth: .infinity, minHeight: 46)
            }
            .buttonStyle(.borderedProminent)
            .disabled(trimmedPrompt.isEmpty || trimmedModel.isEmpty || isStarting)
            .accessibilityIdentifier("generations.generate")
            if isStarting { ProgressView("Starting on the computer…").tint(HarnessTokens.accent) }
            if let startError {
                Text(startError).font(.caption).foregroundStyle(HarnessTokens.danger)
                    .accessibilityIdentifier("generations.start-error")
            }
        }
    }

    private func start(kind: String, prompt: String, model: String) async {
        isStarting = true
        defer { isStarting = false }
        let failure = await store.creative.startGeneration(projectId: projectId, kind: kind, prompt: prompt, model: model)
        startError = failure
        if failure == nil { self.prompt = "" }
    }

    private func generationCard(_ generation: GenerationRecord) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack {
                Text(generation.kind.capitalized).font(.subheadline.weight(.semibold)).foregroundStyle(HarnessTokens.content)
                Spacer()
                if generation.isSample {
                    StatusBadge(title: "Sample", systemImage: "flask", color: HarnessTokens.warning)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Sample")
                        .accessibilityIdentifier("generation.sample.\(generation.id)")
                }
                StatusBadge(title: generation.status.capitalized, systemImage: "sparkles", color: HarnessTokens.accent)
            }
            Text(generation.prompt).font(.caption).foregroundStyle(HarnessTokens.content50).lineLimit(3)
                .accessibilityIdentifier("generation.prompt.\(generation.id)")
            Text(generation.model).font(.caption2).foregroundStyle(HarnessTokens.content50)
            ForEach(generation.takes) { take in
                takeRow(take, in: generation)
            }
        }
        .padding(12)
        .background(HarnessTokens.content05, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
    }

    private func takeRow(_ take: GenerationTakeRecord, in generation: GenerationRecord) -> some View {
        HStack(spacing: 10) {
            Button {
                if take.status == "done", let assetId = take.assetId { playing = PlayableTake(id: take.id, assetId: assetId) }
            } label: {
                TakeThumbnail(assetId: take.assetId, isVideo: generation.kind == "video")
            }
            .buttonStyle(.plain)
            .disabled(take.status != "done" || take.assetId == nil)
            .accessibilityLabel("Play take")
            .accessibilityIdentifier("generation.take.play.\(take.id)")
            VStack(alignment: .leading, spacing: 2) {
                Text("Take · \(take.status.capitalized)").font(.caption).foregroundStyle(HarnessTokens.content.opacity(0.8))
                if let error = take.error { Text(error).font(.caption2).foregroundStyle(HarnessTokens.danger) }
            }
            Spacer()
            if generation.selectedTakeId == take.id {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(HarnessTokens.success)
                    .accessibilityLabel("Selected take")
                    .accessibilityIdentifier("generation.take.selected.\(take.id)")
            } else {
                Button("Select") { Task { await store.creative.selectTake(generation, takeId: take.id) } }
                    .font(.caption.weight(.medium))
                    .frame(minHeight: 44)
                    .disabled(take.status != "done" || take.assetId == nil || store.creative.isSelectingTake(in: generation.id))
                    .accessibilityIdentifier("generation.take.select.\(take.id)")
            }
        }
    }
}

private enum InputField: Hashable {
    case prompt
    case model
}

private struct GenerationConfirmSheet: View {
    @Environment(\.dismiss) private var dismiss
    let kind: String
    let model: String
    let prompt: String
    let confirm: (String, String, String) -> Void

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Text("This runs on your computer and may use provider credits.")
                    .font(.subheadline).foregroundStyle(HarnessTokens.content.opacity(0.8))
                LabeledContent("Type", value: kind.capitalized)
                LabeledContent("Model") { Text(model).accessibilityIdentifier("generations.confirm.model") }
                LabeledContent("Estimate") { Text("Unknown").accessibilityIdentifier("generations.confirm.estimate") }
                Text("The computer hasn’t provided an estimate for this request.")
                    .font(.caption).foregroundStyle(HarnessTokens.content50)
                Text(prompt).font(.caption).foregroundStyle(HarnessTokens.content50).lineLimit(4)
                Spacer()
                Button {
                    dismiss()
                    confirm(kind, prompt, model)
                } label: {
                    Label("Start generation", systemImage: "sparkles").frame(maxWidth: .infinity, minHeight: 48)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("generations.confirm.start")
            }
            .padding(20)
            .background(HarnessTokens.background)
            .navigationTitle("Confirm generation")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Cancel") { dismiss() }.accessibilityIdentifier("generations.confirm.cancel") } }
        }
    }
}

struct PlayableTake: Identifiable {
    let id: String
    let assetId: String
}

private struct TakeThumbnail: View {
    @Environment(HarnessStore.self) private var store
    @StateObject private var media = TakeMedia()
    let assetId: String?
    let isVideo: Bool

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium).fill(HarnessTokens.content10)
            switch media.phase {
            case .ready(_, let asset) where asset.mime.hasPrefix("image/"):
                if let data = media.thumbnailData, let image = UIImage(data: data) {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Image(systemName: "photo").foregroundStyle(HarnessTokens.content50)
                }
            case .failed:
                Image(systemName: "exclamationmark.triangle").foregroundStyle(HarnessTokens.content50)
            default:
                Image(systemName: isVideo ? "play.rectangle" : "photo").foregroundStyle(HarnessTokens.content50)
            }
        }
        .frame(width: 56, height: 56)
        .clipShape(RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
        .overlay(alignment: .bottomTrailing) {
            if isVideo { Image(systemName: "play.circle.fill").font(.caption).foregroundStyle(.white).padding(3) }
        }
        .task(id: assetId) {
            guard let assetId else { return }
            await media.load(client: store.client, assetId: assetId, thumbnailOnly: true)
        }
    }
}

private struct TakePlayerSheet: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @StateObject private var media = TakeMedia()
    let take: PlayableTake

    var body: some View {
        NavigationStack {
            Group {
                switch media.phase {
                case .loading:
                    ProgressView("Reading from computer…").tint(HarnessTokens.accent)
                case .failed(let message):
                    Text(message).font(.caption).foregroundStyle(HarnessTokens.danger)
                case .thumbnailUnavailable:
                    Text("No preview available").font(.caption).foregroundStyle(HarnessTokens.content50)
                case .ready(let url, let asset):
                    if asset.mime.hasPrefix("image/"), let image = UIImage(contentsOfFile: url.path) {
                        Image(uiImage: image).resizable().scaledToFit().accessibilityIdentifier("generation.player.image")
                    } else {
                        TakeVideoPlayer(url: url).accessibilityIdentifier("generation.player.video")
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(HarnessTokens.background)
            .navigationTitle("Take")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() }.accessibilityIdentifier("generation.player.done") } }
            .task { await media.load(client: store.client, assetId: take.assetId, thumbnailOnly: false) }
        }
    }
}

private struct TakeVideoPlayer: View {
    @State private var player: AVPlayer

    init(url: URL) {
        _player = State(initialValue: AVPlayer(url: url))
    }

    var body: some View {
        VideoPlayer(player: player)
            .onAppear { player.play() }
            .onDisappear { player.pause() }
    }
}
