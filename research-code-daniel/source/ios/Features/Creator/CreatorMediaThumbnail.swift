import SwiftUI

@MainActor
private enum CreatorThumbnailCache {
    static let images = NSCache<NSString, UIImage>()
}

struct CreatorMediaThumbnail: View {
    @Environment(HarnessStore.self) private var store
    let asset: AssetRecord
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill().frame(height: 100).clipped()
            } else {
                Image(systemName: symbol).font(.system(size: 32)).frame(maxWidth: .infinity, minHeight: 100).foregroundStyle(HarnessTokens.accent)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityHidden(true)
        .task(id: asset.sha256) {
            if let cached = CreatorThumbnailCache.images.object(forKey: asset.sha256 as NSString) { image = cached; return }
            do {
                let thumbnail: AssetRecord
                if let id = asset.thumbnailAssetId { thumbnail = try await store.client.assetGet(assetId: id).asset }
                else if asset.kind == "image", asset.size <= 5_000_000 { thumbnail = asset }
                else { return }
                let file = try await VerifiedAssetFile.download(thumbnail, client: store.client)
                defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
                guard let original = UIImage(contentsOfFile: file.path), !Task.isCancelled else { return }
                let scale = min(1, 400 / max(original.size.width, original.size.height))
                let format = UIGraphicsImageRendererFormat()
                format.scale = 1
                let size = CGSize(width: original.size.width * scale, height: original.size.height * scale)
                let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in original.draw(in: CGRect(origin: .zero, size: size)) }
                CreatorThumbnailCache.images.countLimit = 100
                CreatorThumbnailCache.images.setObject(resized, forKey: asset.sha256 as NSString)
                image = resized
            } catch {}
        }
    }

    private var symbol: String {
        switch asset.kind { case "image": "photo"; case "video": "video"; case "audio": "waveform"; default: "doc.text" }
    }
}
