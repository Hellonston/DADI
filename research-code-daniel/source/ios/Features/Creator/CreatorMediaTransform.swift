import AVFoundation
import UIKit

struct CreatorImageEdit: Equatable {
    var x = 0
    var y = 0
    var cropWidth = 1
    var cropHeight = 1
    var width = 1
    var height = 1

    func render(_ original: UIImage) throws -> Data {
        guard let image = original.cgImage,
              x >= 0, y >= 0, cropWidth > 0, cropHeight > 0,
              x <= image.width - cropWidth, y <= image.height - cropHeight,
              width > 0, height > 0, width <= 16384, height <= 16384,
              width * height <= 64_000_000,
              let cropped = image.cropping(to: CGRect(x: x, y: y, width: cropWidth, height: cropHeight)) else { throw CreatorEditError.invalidImage }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let result = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { _ in
            UIImage(cgImage: cropped).draw(in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        guard let data = result.pngData() else { throw CreatorEditError.invalidImage }
        return data
    }
}

struct CreatorTimeEdit: Equatable {
    var start: Double = 0
    var end: Double = 0
    var volume: Float = 1

    func validate(duration: Double) throws {
        guard start.isFinite, end.isFinite, volume.isFinite, start >= 0, end > start, end <= duration + 0.001, volume >= 0, volume <= 2 else { throw CreatorEditError.invalidRange }
    }

    func export(_ url: URL, video: Bool) async throws -> URL {
        let asset = AVURLAsset(url: url)
        let duration = try await asset.load(.duration).seconds
        try validate(duration: duration)
        guard let session = AVAssetExportSession(asset: asset, presetName: video ? AVAssetExportPresetHighestQuality : AVAssetExportPresetAppleM4A) else { throw CreatorEditError.exportUnavailable }
        session.timeRange = CMTimeRange(start: CMTime(seconds: start, preferredTimescale: 600), end: CMTime(seconds: end, preferredTimescale: 600))
        let tracks = try await asset.loadTracks(withMediaType: .audio)
        let parameters = tracks.map { track in
            let parameter = AVMutableAudioMixInputParameters(track: track)
            parameter.setVolume(volume, at: .zero)
            return parameter
        }
        let mix = AVMutableAudioMix()
        mix.inputParameters = parameters
        session.audioMix = mix
        let output = FileManager.default.temporaryDirectory.appending(path: "creator-\(UUID().uuidString).\(video ? "mp4" : "m4a")")
        do {
            try await session.export(to: output, as: video ? .mp4 : .m4a)
            return output
        } catch {
            try? FileManager.default.removeItem(at: output)
            throw error
        }
    }
}

enum CreatorEditError: Error, LocalizedError {
    case invalidImage, invalidRange, exportUnavailable, fileTooLarge, invalidText
    var errorDescription: String? {
        switch self {
        case .invalidImage: "Crop and output dimensions must fit the image. Output is limited to 64 megapixels."
        case .invalidRange: "Choose a valid trim range and volume between 0 and 2."
        case .exportUnavailable: "This media format cannot be exported on this iPhone."
        case .fileTooLarge: "This file is too large to edit on this iPhone. You can preview or share it."
        case .invalidText: "This document is not UTF-8 text."
        }
    }
}
