import Foundation
import HarnessLink
import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

struct AssetsFeatureView: View {
    @Environment(HarnessStore.self) private var store
    let projectId: String
    @State private var selectedAsset: AssetRecord?
    @State private var selectedPhoto: PhotosPickerItem?
    @State private var isFilePickerPresented = false
    @State private var isUploading = false

    private var assets: [AssetRecord] { store.creative.assetsByProject[projectId, default: []] }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                SectionCaption(title: "Assets · \(assets.count)")
                Spacer()
                PhotosPicker(selection: $selectedPhoto, matching: .images) {
                    Image(systemName: "plus").frame(width: 44, height: 44)
                }
                .accessibilityLabel("Import photo")
                .accessibilityIdentifier("assets.import-photo")
                Button { isFilePickerPresented = true } label: {
                    Image(systemName: "doc.badge.plus").frame(width: 44, height: 44)
                }
                .accessibilityLabel("Import file")
                .accessibilityIdentifier("assets.import-file")
                Button { Task { await store.creative.loadAssets(projectId: projectId) } } label: {
                    Image(systemName: "arrow.clockwise").frame(width: 44, height: 44)
                }
                .accessibilityLabel("Refresh assets")
                .accessibilityIdentifier("assets.refresh")
            }
            if assets.isEmpty {
                EmptyState(title: "No assets yet", message: "Files uploaded or created on the computer will appear here.", systemImage: "photo.on.rectangle.angled")
            } else {
                ForEach(assets) { asset in
                    Button { selectedAsset = asset } label: {
                        HStack(spacing: 12) {
                            Image(systemName: assetSymbol(asset.kind))
                                .foregroundStyle(HarnessTokens.accent)
                                .frame(width: 38, height: 38)
                                .background(HarnessTokens.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
                            VStack(alignment: .leading, spacing: 4) {
                                Text(asset.name).font(.subheadline.weight(.medium)).foregroundStyle(HarnessTokens.content).lineLimit(1)
                                Text("\(asset.kind.capitalized) · \(ByteCountFormatter.string(fromByteCount: asset.size, countStyle: .file))")
                                    .font(.caption).foregroundStyle(HarnessTokens.content50)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(HarnessTokens.content50)
                        }
                        .padding(12)
                        .background(HarnessTokens.content05, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("assets.item.\(asset.id)")
                }
            }
            if let error = store.creative.errorMessage { Text(error).font(.caption).foregroundStyle(HarnessTokens.danger) }
            ForEach(store.uploads.forProject(projectId).filter { $0.assetId == nil }) { attachment in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(attachment.name).font(.caption).lineLimit(1)
                        Spacer()
                        Button("Remove", systemImage: "xmark") { store.uploads.remove(attachment) }
                            .labelStyle(.iconOnly)
                            .accessibilityLabel("Cancel upload of \(attachment.name)")
                    }
                    ProgressView(value: attachment.progress)
                    if let retry = attachment.retry {
                        Text(retry.message).font(.caption2).foregroundStyle(HarnessTokens.content50)
                        if !retry.automatic { Button("Retry upload") { store.uploads.retry(attachment) }.font(.caption) }
                    } else {
                        Text(store.uploads.uploadingIds.contains(attachment.id) ? "Uploading…" : "Queued")
                            .font(.caption2).foregroundStyle(HarnessTokens.content50)
                    }
                }
                .padding(12)
                .background(HarnessTokens.content05, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
                .accessibilityIdentifier("assets.upload.\(attachment.id)")
            }
            if let error = store.uploads.errorMessage { Text(error).font(.caption).foregroundStyle(HarnessTokens.danger) }
            if isUploading { ProgressView("Uploading assets…").tint(HarnessTokens.accent) }
        }
        .padding(16)
        .background(HarnessTokens.surface, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusLarge))
        .task { await store.creative.loadAssets(projectId: projectId) }
        .sheet(item: $selectedAsset) { AssetDetailSheet(asset: $0) }
        .fileImporter(isPresented: $isFilePickerPresented, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls):
                for url in urls {
                    let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                    do { try store.uploads.stage(url: url, projectId: projectId, mime: mime) }
                    catch { store.uploads.errorMessage = error.localizedDescription }
                }
                Task { await uploadAssets() }
            case .failure(let error): store.uploads.errorMessage = error.localizedDescription
            }
        }
        .onChange(of: selectedPhoto) { _, item in
            guard let item else { return }
            Task {
                do {
                    guard let data = try await item.loadTransferable(type: Data.self) else { throw AssetImportError.photoUnavailable }
                    let type = item.supportedContentTypes.first
                    try store.uploads.stage(
                        data: data,
                        projectId: projectId,
                        name: "Photo.\(type?.preferredFilenameExtension ?? "jpg")",
                        mime: type?.preferredMIMEType ?? "image/jpeg"
                    )
                    await uploadAssets()
                } catch { store.uploads.errorMessage = error.localizedDescription }
                selectedPhoto = nil
            }
        }
    }

    private func assetSymbol(_ kind: String) -> String {
        switch kind {
        case "image": "photo"
        case "video": "video"
        case "audio": "waveform"
        case "export": "square.and.arrow.up"
        default: "doc"
        }
    }

    private func uploadAssets() async {
        guard !isUploading else { return }
        isUploading = true
        defer { isUploading = false }
        guard await store.uploads.uploadAll(projectId: projectId) != nil else { return }
        store.uploads.markSent(projectId: projectId)
        await store.creative.loadAssets(projectId: projectId)
    }
}

private struct AssetDetailSheet: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let asset: AssetRecord
    @State private var currentAsset: AssetRecord?
    @State private var localCopy: URL?
    @State private var previewURL: URL?
    @State private var isReading = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                Label(asset.name, systemImage: "doc")
                    .font(.headline)
                    .foregroundStyle(HarnessTokens.content)
                    .textSelection(.enabled)
                Text("\(asset.mime) · \(ByteCountFormatter.string(fromByteCount: asset.size, countStyle: .file))")
                    .font(.caption).foregroundStyle(HarnessTokens.content50)
                Text("SHA-256 · \(asset.sha256)")
                    .font(.caption2.monospaced()).foregroundStyle(HarnessTokens.content50).textSelection(.enabled)
                if let currentAsset, let dimensions = dimensions(currentAsset) {
                    Text(dimensions).font(.caption).foregroundStyle(HarnessTokens.content50)
                }
                if let localCopy {
                    Button { previewURL = localCopy } label: {
                        Label("Preview", systemImage: "eye")
                            .frame(maxWidth: .infinity, minHeight: 48)
                    }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("assets.preview")
                }
                if let localCopy {
                    ShareLink(item: localCopy) {
                        Label("Share downloaded file", systemImage: "square.and.arrow.up")
                            .frame(maxWidth: .infinity, minHeight: 48)
                    }
                    .buttonStyle(.borderedProminent)
                } else {
                    Button { Task { await download() } } label: {
                        HStack {
                            if isReading { ProgressView().tint(.white) }
                            Label(isReading ? "Reading from computer…" : "Download from computer", systemImage: "arrow.down.circle")
                        }
                        .frame(maxWidth: .infinity, minHeight: 48)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(isReading)
                }
                if let errorMessage { Text(errorMessage).font(.caption).foregroundStyle(HarnessTokens.danger) }
                Spacer()
            }
            .padding(20)
            .background(HarnessTokens.background)
            .navigationTitle("Asset")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
            .quickLookPreview($previewURL)
            .task {
                do { currentAsset = try await store.client.assetGet(assetId: asset.id).asset }
                catch { errorMessage = error.localizedDescription }
            }
        }
    }

    private func download() async {
        isReading = true
        defer { isReading = false }
        do {
            localCopy = try await VerifiedAssetFile.download(asset, client: store.client)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func dimensions(_ asset: AssetRecord) -> String? {
        guard let width = asset.width, let height = asset.height else { return nil }
        return "\(width) × \(height)"
    }

}

private enum AssetImportError: Error, LocalizedError {
    case photoUnavailable
    var errorDescription: String? { "The selected photo could not be loaded." }
}
