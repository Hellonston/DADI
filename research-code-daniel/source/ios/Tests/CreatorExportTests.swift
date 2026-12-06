import AVFoundation
import Foundation
import Testing
import UIKit
@testable import Harness

@MainActor
struct CreatorExportTests {
    @Test
    func subtitleImportPreservesMultilineCopyAndRoundTripsTimeCodes() throws {
        let text = "1\n00:00:00,200 --> 00:00:01,500\nFirst line\nSecond line\n\n2\n00:00:02,000 --> 00:00:03,000\nLast line\n"
        let captions = try CreatorCaption.parseSRT(text)
        #expect(captions.count == 2)
        #expect(captions[0].text == "First line\nSecond line")
        #expect(captions[0].start == 0.2)
        #expect(captions[0].end == 1.5)
        let restored = try CreatorCaption.parseSRT(CreatorCaption.srt(captions))
        #expect(restored.map(\.text) == captions.map(\.text))
        #expect(restored.map(\.start) == captions.map(\.start))
        #expect(throws: CreatorSubtitleError.self) { try CreatorCaption.parseSRT("1\n00:80:00,000 --> 00:00:03,000\nBad") }
        #expect(throws: CreatorSubtitleError.self) { try CreatorCaption(text: "Hello", start: 0, end: 5).validate(duration: 4) }
    }

    @Test
    func silentVideoExportsPortraitFramesWithVisibleTimedCaptions() async throws {
        let source = FileManager.default.temporaryDirectory.appending(path: "creator-source-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: source) }
        try await writeVideo(to: source)
        let output = try await CreatorVideoExport.export(url: source, trim: CreatorTimeEdit(start: 0, end: 0.8), captions: [CreatorCaption(text: "HELLO", start: 0, end: 0.6)], font: "Helvetica", portrait: true)
        defer { try? FileManager.default.removeItem(at: output) }
        let asset = AVURLAsset(url: output)
        #expect(abs(try await asset.load(.duration).seconds - 0.8) < 0.1)
        #expect(try await asset.loadTracks(withMediaType: .audio).isEmpty)
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        let frame = try await generator.image(at: CMTime(seconds: 0.3, preferredTimescale: 600)).image
        #expect(frame.width == 1080)
        #expect(frame.height == 1920)
        let frameFile = FileManager.default.temporaryDirectory.appending(path: "caption-frame.png")
        try UIImage(cgImage: frame).pngData()?.write(to: frameFile)
        print("Caption frame: \(frameFile.path)")
        let visible = whitePixels(frame)
        #expect(visible > 0)
        let after = try await generator.image(at: CMTime(seconds: 0.7, preferredTimescale: 600)).image
        let afterFile = FileManager.default.temporaryDirectory.appending(path: "caption-after.png")
        try UIImage(cgImage: after).pngData()?.write(to: afterFile)
        let hidden = whitePixels(after)
        #expect(hidden < visible / 4)
    }

    private func writeVideo(to url: URL) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 80, AVVideoHeightKey: 120])
        let adapter = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB, kCVPixelBufferWidthKey as String: 80, kCVPixelBufferHeightKey as String: 120])
        writer.add(input)
        #expect(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for index in 0..<10 {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            var buffer: CVPixelBuffer?
            #expect(CVPixelBufferCreate(kCFAllocatorDefault, 80, 120, kCVPixelFormatType_32ARGB, nil, &buffer) == kCVReturnSuccess)
            let pixel = try #require(buffer)
            CVPixelBufferLockBaseAddress(pixel, [])
            if let address = CVPixelBufferGetBaseAddress(pixel) { memset(address, 0, CVPixelBufferGetDataSize(pixel)) }
            CVPixelBufferUnlockBaseAddress(pixel, [])
            #expect(adapter.append(pixel, withPresentationTime: CMTime(value: Int64(index), timescale: 10)))
        }
        input.markAsFinished()
        await writer.finishWriting()
        #expect(writer.status == .completed)
    }

    private func whitePixels(_ image: CGImage) -> Int {
        var bytes = [UInt8](repeating: 0, count: 160 * 280 * 4)
        let count = bytes.withUnsafeMutableBytes { pointer -> Int in
            guard let context = CGContext(data: pointer.baseAddress, width: 160, height: 280, bitsPerComponent: 8, bytesPerRow: 160 * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 160, height: 280))
            let values = pointer.bindMemory(to: UInt8.self)
            return stride(from: 0, to: values.count, by: 4).filter { values[$0] > 180 && values[$0 + 1] > 180 && values[$0 + 2] > 180 }.count
        }
        return count
    }
}
