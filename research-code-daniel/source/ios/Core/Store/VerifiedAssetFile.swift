import CryptoKit
import Foundation
import HarnessLink

struct VerifiedAssetFile {
    static func download(_ asset: AssetRecord, client: any LinkClient) async throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appending(path: "HarnessAssets/\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let filename = URL(fileURLWithPath: asset.name).lastPathComponent
        let destination = directory.appending(path: filename.isEmpty ? asset.id : filename)
        FileManager.default.createFile(atPath: destination.path, contents: nil)
        do {
            let handle = try FileHandle(forWritingTo: destination)
            defer { try? handle.close() }
            var offset: Int64 = 0
            var digest = SHA256()
            while offset < asset.size {
                try Task.checkCancellation()
                let result = try await client.assetRead(assetId: asset.id, offset: offset, length: min(524_288, Int(asset.size - offset)))
                let bytes = try Base64URL.decode(result.data)
                guard !bytes.isEmpty, Int64(bytes.count) <= asset.size - offset else { throw Failure.invalidChunk }
                try handle.write(contentsOf: bytes)
                digest.update(data: bytes)
                offset += Int64(bytes.count)
                if result.eof { break }
            }
            guard offset == asset.size, digest.finalize().map({ String(format: "%02x", $0) }).joined() == asset.sha256 else { throw Failure.hashMismatch }
            return destination
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }

    enum Failure: Error, LocalizedError {
        case invalidChunk, hashMismatch
        var errorDescription: String? {
            switch self {
            case .invalidChunk: "The computer returned an incomplete file."
            case .hashMismatch: "The downloaded file failed its SHA-256 check."
            }
        }
    }
}
