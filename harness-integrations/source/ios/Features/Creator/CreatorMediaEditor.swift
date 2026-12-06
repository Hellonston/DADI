import AVKit
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

struct CreatorMediaEditor: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let asset: AssetRecord
    @State private var file: URL?
    @State private var preview: URL?
    @State private var image: UIImage?
    @State private var imageEdit = CreatorImageEdit()
    @State private var timeEdit = CreatorTimeEdit()
    @State private var text = ""
    @State private var dirty = false
    @State private var busy = false
    @State private var loaded = false
    @State private var editing = false
    @State private var confirmClose = false
    @State private var error: String?
    @State private var staged: PendingAttachment?
    @State private var player: AVPlayer?
    @State private var captions: [CreatorCaption] = []
    @State private var captionFont = "Helvetica"
    @State private var portrait = true
    @State private var importingSubtitles = false

    private var canEditText: Bool { ["txt", "md", "json", "csv", "srt"].contains(URL(fileURLWithPath: asset.name).pathExtension.lowercased()) }
    private var pendingVersion: PendingAttachment? {
        store.uploads.creatorUploads(asset.projectId).first { upload in
            if case .creatorVersion(let id, let sha, _) = upload.use { return id == asset.id && sha == asset.sha256 }
            return false
        }
    }
    private var canEdit: Bool { ["image", "audio", "video"].contains(asset.kind) || canEditText }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let image { Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 320) }
                    else if let player { VideoPlayer(player: player).frame(height: asset.kind == "audio" ? 100 : 280) }
                    else if !loaded { ProgressView("Reading from computer…") }
                    if let file {
                        HStack {
                            Button("Preview", systemImage: "eye") { preview = file }
                            Spacer()
                            ShareLink(item: file) { Label("Share", systemImage: "square.and.arrow.up") }
                        }.buttonStyle(.bordered)
                        if canEdit {
                            Toggle("Edit media", isOn: $editing)
                            if editing { editControls }
                        }
                    }
                    if let pendingVersion, staged == nil {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("An edited version is waiting to save.").font(.subheadline)
                            Button("Retry saved version") {
                                staged = pendingVersion
                                Task { await save() }
                            }
                            Button("Discard saved version", role: .destructive) { store.uploads.remove(pendingVersion) }
                        }
                    }
                    DisclosureGroup("Inspector") {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(asset.mime)
                            Text(ByteCountFormatter.string(fromByteCount: asset.size, countStyle: .file))
                            Text("SHA-256 \(asset.sha256)").font(.caption.monospaced()).textSelection(.enabled)
                        }
                    }
                    if let error { Text(error).font(.footnote).foregroundStyle(HarnessTokens.danger) }
                }
                .padding(20)
                .disabled(busy)
            }
            .background(HarnessTokens.background)
            .navigationTitle(asset.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { if dirty { confirmClose = true } else { dismiss() } }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if editing {
                        Button(busy ? "Saving…" : "Save version") { Task { await save() } }.disabled(busy || !dirty)
                    }
                }
            }
            .task { await load() }
            .quickLookPreview($preview)
            .onChange(of: imageEdit) { _, _ in changed() }
            .onChange(of: timeEdit) { _, _ in changed() }
            .onChange(of: text) { _, _ in changed() }
            .onChange(of: captions) { _, _ in changed() }
            .onChange(of: captionFont) { _, _ in changed() }
            .onChange(of: portrait) { _, _ in changed() }
            .fileImporter(isPresented: $importingSubtitles, allowedContentTypes: [.item]) { result in
                do {
                    let url = try result.get()
                    let access = url.startAccessingSecurityScopedResource()
                    defer { if access { url.stopAccessingSecurityScopedResource() } }
                    captions = try CreatorCaption.parseSRT(String(contentsOf: url, encoding: .utf8))
                } catch { self.error = error.localizedDescription }
            }
            .confirmationDialog("Save your changes?", isPresented: $confirmClose, titleVisibility: .visible) {
                Button("Save version") { Task { await save() } }
                Button("Discard changes", role: .destructive) { if let staged { store.uploads.remove(staged) }; dismiss() }
                Button("Keep editing", role: .cancel) {}
            }
        }
        .interactiveDismissDisabled(dirty || busy)
        .onDisappear { player?.pause() }
    }

    @ViewBuilder
    private var editControls: some View {
        if asset.kind == "image" {
            VStack(spacing: 12) {
                Text("Crop").font(.headline).frame(maxWidth: .infinity, alignment: .leading)
                HStack { integer("X", value: $imageEdit.x); integer("Y", value: $imageEdit.y) }
                HStack { integer("Width", value: $imageEdit.cropWidth); integer("Height", value: $imageEdit.cropHeight) }
                Text("Output size").font(.headline).frame(maxWidth: .infinity, alignment: .leading)
                HStack { integer("Width", value: $imageEdit.width); integer("Height", value: $imageEdit.height) }
            }
        } else if asset.kind == "audio" || asset.kind == "video" {
            VStack(alignment: .leading, spacing: 12) {
                Text("Trim · seconds").font(.headline)
                HStack {
                    TextField("Start", value: $timeEdit.start, format: .number).keyboardType(.decimalPad).textFieldStyle(.roundedBorder)
                    TextField("End", value: $timeEdit.end, format: .number).keyboardType(.decimalPad).textFieldStyle(.roundedBorder)
                }
                Text("Volume \(Int(timeEdit.volume * 100))%")
                Slider(value: $timeEdit.volume, in: 0...2)
                if asset.kind == "video" {
                    Toggle("Portrait 9:16", isOn: $portrait)
                    DisclosureGroup("Captions") {
                        Picker("Font", selection: $captionFont) {
                            Text("Helvetica").tag("Helvetica")
                            Text("Georgia").tag("Georgia")
                            Text("Courier").tag("Courier")
                        }
                        ForEach($captions) { $caption in
                            VStack(alignment: .leading, spacing: 8) {
                                TextField("Caption", text: $caption.text, axis: .vertical)
                                HStack {
                                    TextField("Start", value: $caption.start, format: .number).keyboardType(.decimalPad)
                                    TextField("End", value: $caption.end, format: .number).keyboardType(.decimalPad)
                                }
                                Button("Remove caption", role: .destructive) { captions.removeAll { $0.id == caption.id } }
                            }.padding(.vertical, 8)
                        }
                        Button("Add caption") { captions.append(CreatorCaption(text: "", start: 0, end: min(3, timeEdit.end - timeEdit.start))) }
                        Button("Import SRT") { importingSubtitles = true }
                        Text("Caption times are relative to the exported clip.").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Button("Preview trim") {
                    player?.seek(to: CMTime(seconds: timeEdit.start, preferredTimescale: 600))
                    player?.play()
                }
            }
        } else if canEditText {
            TextEditor(text: $text).font(.body.monospaced()).frame(minHeight: 300)
        }
    }

    private func integer(_ label: String, value: Binding<Int>) -> some View {
        VStack(alignment: .leading) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            TextField(label, value: value, format: .number).keyboardType(.numberPad).textFieldStyle(.roundedBorder)
        }
    }

    private func changed() {
        guard loaded, editing else { return }
        dirty = true
        if let staged { store.uploads.remove(staged) }
        staged = nil
    }

    private func load() async {
        busy = true
        defer { busy = false; loaded = true }
        do {
            let url = try await VerifiedAssetFile.download(asset, client: store.client)
            file = url
            if asset.kind == "image" {
                guard asset.size <= 80_000_000, let original = UIImage(contentsOfFile: url.path), let cgImage = original.cgImage else { throw CreatorEditError.fileTooLarge }
                image = original
                imageEdit = CreatorImageEdit(cropWidth: cgImage.width, cropHeight: cgImage.height, width: cgImage.width, height: cgImage.height)
            } else if asset.kind == "audio" || asset.kind == "video" {
                let media = AVURLAsset(url: url)
                timeEdit.end = try await media.load(.duration).seconds
                player = AVPlayer(url: url)
            } else if canEditText {
                guard asset.size <= 10_000_000 else { throw CreatorEditError.fileTooLarge }
                guard let value = String(data: try Data(contentsOf: url), encoding: .utf8) else { throw CreatorEditError.invalidText }
                text = value
            }
        } catch { self.error = error.localizedDescription }
    }

    private func save() async {
        guard !busy, let file else { return }
        busy = true
        defer { busy = false }
        player?.pause()
        do {
            let operation: String
            if asset.kind == "image" { operation = "crop-resize" }
            else if asset.kind == "audio" { operation = "trim-volume" }
            else if asset.kind == "video" { operation = "video-edit" }
            else { operation = "edit-content" }
            if staged == nil {
                let base = URL(fileURLWithPath: asset.name).deletingPathExtension().lastPathComponent
                if asset.kind == "image", let image {
                    staged = try store.uploads.stage(data: imageEdit.render(image), projectId: asset.projectId, name: "\(base)-edited.png", mime: "image/png", use: .creatorVersion(baseID: asset.id, baseSHA256: asset.sha256, operation: operation))
                } else if asset.kind == "audio" || asset.kind == "video" {
                    let output = asset.kind == "video"
                        ? try await CreatorVideoExport.export(url: file, trim: timeEdit, captions: captions, font: captionFont, portrait: portrait)
                        : try await timeEdit.export(file, video: false)
                    defer { try? FileManager.default.removeItem(at: output) }
                    let ext = asset.kind == "video" ? "mp4" : "m4a"
                    staged = try store.uploads.stage(data: Data(contentsOf: output), projectId: asset.projectId, name: "\(base)-edited.\(ext)", mime: asset.kind == "video" ? "video/mp4" : "audio/mp4", use: .creatorVersion(baseID: asset.id, baseSHA256: asset.sha256, operation: operation))
                } else {
                    staged = try store.uploads.stage(data: Data(text.utf8), projectId: asset.projectId, name: "\(base)-edited.\(URL(fileURLWithPath: asset.name).pathExtension)", mime: asset.mime, use: .creatorVersion(baseID: asset.id, baseSHA256: asset.sha256, operation: operation))
                }
            }
            guard let staged, let upload = await store.uploads.upload(staged) else {
                error = store.uploads.errorMessage ?? "The edited file could not upload. Your changes remain open."
                return
            }
            try await store.personal.perform("creator.import", ["projectId": .string(asset.projectId), "uploadAssetId": .string(upload), "baseAssetId": .string(asset.id), "baseSha256": .string(asset.sha256), "operation": .string(operation)])
            store.uploads.remove(staged)
            dirty = false
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
