import AVFoundation
import CoreImage
import UIKit

@MainActor
struct CreatorVideoExport {
    static func export(url: URL, trim: CreatorTimeEdit, captions: [CreatorCaption], font: String, portrait: Bool) async throws -> URL {
        let asset = AVURLAsset(url: url)
        try trim.validate(duration: try await asset.load(.duration).seconds)
        let duration = trim.end - trim.start
        for caption in captions { try caption.validate(duration: duration) }
        let range = CMTimeRange(start: CMTime(seconds: trim.start, preferredTimescale: 600), duration: CMTime(seconds: duration, preferredTimescale: 600))
        let composition = AVMutableComposition()
        guard let sourceVideo = try await asset.loadTracks(withMediaType: .video).first,
              let videoTrack = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else { throw CreatorEditError.exportUnavailable }
        try videoTrack.insertTimeRange(range, of: sourceVideo, at: .zero)
        let sourceSize = try await sourceVideo.load(.naturalSize)
        let preferred = try await sourceVideo.load(.preferredTransform)
        let oriented = CGRect(origin: .zero, size: sourceSize).applying(preferred)
        let size = portrait ? CGSize(width: 1080, height: 1920) : CGSize(width: abs(oriented.width), height: abs(oriented.height))
        guard size.width > 0, size.height > 0 else { throw CreatorEditError.exportUnavailable }
        let scale = max(size.width / abs(oriented.width), size.height / abs(oriented.height))
        let transform = preferred
            .concatenating(CGAffineTransform(translationX: -oriented.minX, y: -oriented.minY))
            .concatenating(CGAffineTransform(scaleX: scale, y: scale))
            .concatenating(CGAffineTransform(translationX: (size.width - abs(oriented.width) * scale) / 2, y: (size.height - abs(oriented.height) * scale) / 2))
        let overlays = captions.map { CaptionOverlay(caption: $0, image: captionImage($0.text, font: font, size: size)) }
        let context = renderContext()
        let video = AVMutableVideoComposition(asset: composition, applyingCIFiltersWithHandler: { request in
            var image = request.sourceImage.transformed(by: transform).cropped(to: CGRect(origin: .zero, size: size))
            let time = request.compositionTime.seconds
            for overlay in overlays where time >= overlay.caption.start && time < overlay.caption.end {
                image = overlay.image.composited(over: image)
            }
            request.finish(with: image, context: context)
        })
        video.renderSize = size
        video.frameDuration = CMTime(value: 1, timescale: 30)
        let mix = AVMutableAudioMix()
        var audioParameters: [AVMutableAudioMixInputParameters] = []
        for source in try await asset.loadTracks(withMediaType: .audio) {
            guard let track = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else { throw CreatorEditError.exportUnavailable }
            try track.insertTimeRange(range, of: source, at: .zero)
            let parameter = AVMutableAudioMixInputParameters(track: track)
            parameter.setVolume(trim.volume, at: .zero)
            audioParameters.append(parameter)
        }
        mix.inputParameters = audioParameters
        guard let session = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetHighestQuality) else { throw CreatorEditError.exportUnavailable }
        session.videoComposition = video
        session.audioMix = mix
        let output = FileManager.default.temporaryDirectory.appending(path: "creator-video-\(UUID().uuidString).mp4")
        do {
            try await session.export(to: output, as: .mp4)
            return output
        } catch {
            try? FileManager.default.removeItem(at: output)
            throw error
        }
    }

    private struct CaptionOverlay {
        let caption: CreatorCaption
        let image: CIImage
    }

    private static func renderContext() -> CIContext {
        #if targetEnvironment(simulator)
        CIContext(options: [.useSoftwareRenderer: true])
        #else
        CIContext()
        #endif
    }

    private static func captionImage(_ text: String, font: String, size: CGSize) -> CIImage {
        let fontSize = min(96, size.width * 0.08)
        let face = UIFont(name: font, size: fontSize) ?? UIFont.systemFont(ofSize: fontSize, weight: .semibold)
        let width = size.width * 0.86
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        let attributes: [NSAttributedString.Key: Any] = [.font: face, .foregroundColor: UIColor.white, .paragraphStyle: style]
        let height = min((text as NSString).boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: attributes, context: nil).height + 20, size.height * 0.5)
        let rect = CGRect(x: (size.width - width) / 2, y: size.height * 0.88 - height, width: width, height: height)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            UIColor.black.withAlphaComponent(0.6).setFill()
            UIBezierPath(roundedRect: rect, cornerRadius: 8).fill()
            (text as NSString).draw(in: rect.insetBy(dx: 8, dy: 5), withAttributes: attributes)
        }
        return image.cgImage.map(CIImage.init(cgImage:)) ?? CIImage.empty()
    }
}
