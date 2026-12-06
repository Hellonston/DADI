import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct CreatorWorkspaceView: View {
    @Environment(HarnessStore.self) private var store
    let project: ProjectRecord
    @State private var section = "Media"
    @State private var selectedAsset: AssetRecord?
    @State private var assets: [AssetRecord] = []
    @State private var briefs: [CreatorBriefSummary] = []
    @State private var handoffs: [CreatorHandoff] = []
    @State private var importing = false
    @State private var photo: PhotosPickerItem?
    @State private var busy = false
    @State private var error: String?
    @State private var search = ""

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Picker("Creator", selection: $section) {
                    Text("Media").tag("Media")
                    Text("Generate").tag("Generate")
                    Text("Briefs").tag("Briefs")
                }.pickerStyle(.segmented)
                Button { store.navigate(to: .studio(projectId: project.id)) } label: {
                    AgentAvatar(identity: ChatIdentity(name: "Creator copilot", kind: .creator), size: 36).frame(width: 48, height: 48)
                }.accessibilityLabel("Creator copilot").accessibilityIdentifier("creator.copilot")
            }
            .padding(.horizontal, 16)
            if let error { Text(error).font(.footnote).foregroundStyle(HarnessTokens.danger).padding(12) }
            if busy { ProgressView("Importing media…").padding(12) }
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    switch section {
                    case "Generate": GenerationsFeatureView(projectId: project.id)
                    case "Briefs":
                        ForEach(briefs) { brief in
                            NavigationLink { CreatorBriefView(projectId: project.id, brief: brief) } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(brief.title).font(.headline)
                                    Text("Version \(brief.version) · \(brief.state.capitalized)").font(.caption).foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading).harnessCard()
                            }
                        }
                        if !handoffs.isEmpty {
                            Text("Handoffs").font(.headline)
                            ForEach(handoffs) { handoff in
                                Button {
                                    store.creative.generationHandoffs[project.id] = handoff
                                    section = "Generate"
                                } label: {
                                    Label("\(handoff.brief.title) · version \(handoff.brief.version)", systemImage: "doc.badge.arrow.up")
                                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                }.buttonStyle(.bordered)
                            }
                        }
                        if briefs.isEmpty { ContentUnavailableView("No briefs", systemImage: "doc.text", description: Text("Ask the Creator copilot to develop a brief with your reference media.")) }
                    default: media
                    }
                }
                .frame(maxWidth: 900).frame(maxWidth: .infinity).padding(16)
            }
            .refreshable { await reload() }
        }
        .background(HarnessTokens.background)
        .task(id: project.id) { await reload() }
        .onChange(of: section) { _, _ in Task { await reload() } }
        .sheet(item: $selectedAsset, onDismiss: { Task { await reload() } }) { CreatorMediaEditor(asset: $0) }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls):
                Task {
                    do {
                        for url in urls {
                            try store.uploads.stage(url: url, projectId: project.id, mime: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream", use: .creatorImport)
                        }
                        await importPending()
                    } catch { self.error = error.localizedDescription }
                }
            case .failure(let error): self.error = error.localizedDescription
            }
        }
        .onChange(of: photo) { _, item in
            guard let item else { return }
            Task {
                do {
                    guard let data = try await item.loadTransferable(type: Data.self) else { return }
                    let type = item.supportedContentTypes.first
                    try store.uploads.stage(data: data, projectId: project.id, name: "Media.\(type?.preferredFilenameExtension ?? "jpg")", mime: type?.preferredMIMEType ?? "image/jpeg", use: .creatorImport)
                    await importPending()
                } catch { self.error = error.localizedDescription }
                photo = nil
            }
        }
    }

    private var media: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                TextField("Search media", text: $search).textFieldStyle(.roundedBorder)
                PhotosPicker(selection: $photo, matching: .any(of: [.images, .videos])) {
                    Image(systemName: "photo.badge.plus").frame(width: 44, height: 44)
                }.accessibilityLabel("Import from Photos")
                Button { importing = true } label: { Image(systemName: "plus").frame(width: 44, height: 44) }.accessibilityLabel("Import files")
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 145), spacing: 12)], spacing: 12) {
                ForEach(assets.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }) { asset in
                    Button { selectedAsset = asset } label: {
                        VStack(alignment: .leading, spacing: 10) {
                            CreatorMediaThumbnail(asset: asset)
                            Text(asset.name).font(.subheadline.weight(.medium)).lineLimit(2).foregroundStyle(HarnessTokens.content)
                            Text(asset.kind.capitalized).font(.caption).foregroundStyle(HarnessTokens.content50)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading).harnessCard()
                    }.buttonStyle(.plain)
                }
            }
            if store.uploads.creatorUploads(project.id).contains(where: { $0.use == .creatorImport }) {
                Button("Retry pending imports") { Task { await importPending() } }.disabled(busy)
            }
            if assets.isEmpty { ContentUnavailableView("Your media", systemImage: "photo.on.rectangle", description: Text("Import an image, video, audio file, or document to begin.")) }
        }
    }

    private func reload() async {
        do {
            async let media: [AssetRecord] = store.personal.read("creator.assets", ["projectId": .string(project.id)])
            async let summaries: [CreatorBriefSummary] = store.personal.read("creator.briefs", ["projectId": .string(project.id)])
            async let packages: [CreatorHandoff] = store.personal.read("creator.handoffs", ["projectId": .string(project.id)])
            let result = try await (media, summaries, packages)
            assets = result.0
            briefs = result.1
            handoffs = result.2
            store.creative.assetsByProject[project.id] = assets
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func importPending() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let pending = store.uploads.creatorUploads(project.id).filter { $0.use == .creatorImport }
        for item in pending {
            guard let upload = await store.uploads.upload(item) else { error = store.uploads.errorMessage; return }
            do {
                try await store.personal.perform("creator.import", ["projectId": .string(project.id), "uploadAssetId": .string(upload)])
                store.uploads.remove(item)
            } catch { self.error = error.localizedDescription; return }
        }
        await reload()
    }
}

