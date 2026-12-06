import CryptoKit
import Foundation
import HarnessLink
import Observation

enum AssetUploadUse: Codable, Equatable, Sendable {
    case creatorImport
    case creatorVersion(baseID: String, baseSHA256: String, operation: String)
}

struct PendingAttachment: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var projectId: String
    var name: String
    var mime: String
    var size: Int64
    var sha256: String
    var fileName: String?
    var assetId: String?
    var receivedBytes: Int64
    var chunkIdemOffset: Int64?
    var chunkIdem: String?
    var chunkRequestId: String?
    var use: AssetUploadUse?
    var retry: UploadRetry?

    var progress: Double {
        guard size > 0 else { return assetId == nil ? 0 : 1 }
        return min(1, Double(receivedBytes) / Double(size))
    }
}

struct UploadRetry: Codable, Equatable, Sendable {
    var attempts: Int
    var after: Date
    var message: String
    var automatic: Bool
}

@MainActor
@Observable
final class AssetUploadStore {
    private let client: any AssetUploadClient
    private let defaults: UserDefaults
    private let persistenceKey: String
    private let filesDirectory: URL?
    private let automaticRetry: Bool
    private let now: () -> Date
    @ObservationIgnored private var queueTask: Task<Void, Never>?
    @ObservationIgnored private var tasks: [String: Task<String?, Never>] = [:]
    @ObservationIgnored private var transferTail: Task<Void, Never>?
    @ObservationIgnored private var sleepTask: Task<Void, Error>?
    @ObservationIgnored private var stopped = false
    private(set) var attachments: [PendingAttachment]
    var uploadingIds: Set<String> = []
    var errorMessage: String?

    init(client: any AssetUploadClient, hostId: String? = nil, defaults: UserDefaults = .standard,
         filesDirectory: URL? = nil, automaticRetry: Bool = true, now: @escaping () -> Date = Date.init) {
        self.client = client
        self.defaults = defaults
        self.filesDirectory = filesDirectory
        self.automaticRetry = automaticRetry
        self.now = now
        persistenceKey = "HarnessLink.pendingAttachments.\(hostId ?? "demo")"
        if defaults.data(forKey: persistenceKey) == nil, let hostId,
           hostId == PairedComputerStore.legacyHostId(defaults: defaults),
           let legacy = defaults.data(forKey: "HarnessLink.pendingAttachments") {
            defaults.set(legacy, forKey: persistenceKey)
            defaults.removeObject(forKey: "HarnessLink.pendingAttachments")
        }
        attachments = Self.load(defaults: defaults, key: persistenceKey)
    }

    func forProject(_ projectId: String) -> [PendingAttachment] {
        attachments.filter { $0.projectId == projectId && $0.use == nil }
    }

    func creatorUploads(_ projectId: String) -> [PendingAttachment] {
        attachments.filter { $0.projectId == projectId && $0.use != nil }
    }

    @discardableResult
    func stage(url: URL, projectId: String, mime: String, use: AssetUploadUse? = nil) throws -> PendingAttachment {
        let hasAccess = url.startAccessingSecurityScopedResource()
        defer { if hasAccess { url.stopAccessingSecurityScopedResource() } }
        let fileName = UUID().uuidString
        let target = try directory().appendingPathComponent(fileName)
        try FileManager.default.copyItem(at: url, to: target)
        do {
            return try append(projectId: projectId, name: url.lastPathComponent, mime: mime, stagedURL: target, fileName: fileName, use: use)
        } catch {
            try? FileManager.default.removeItem(at: target)
            throw error
        }
    }

    @discardableResult
    func stage(data: Data, projectId: String, name: String, mime: String, use: AssetUploadUse? = nil) throws -> PendingAttachment {
        let fileName = UUID().uuidString
        let target = try directory().appendingPathComponent(fileName)
        try data.write(to: target, options: .atomic)
        do {
            return try append(projectId: projectId, name: name, mime: mime, stagedURL: target, fileName: fileName, use: use)
        } catch {
            try? FileManager.default.removeItem(at: target)
            throw error
        }
    }

    func remove(_ attachment: PendingAttachment) {
        tasks[attachment.id]?.cancel()
        if let fileName = attachment.fileName,
           let url = try? directory().appendingPathComponent(fileName) {
            try? FileManager.default.removeItem(at: url)
        }
        attachments.removeAll { $0.id == attachment.id }
        persist()
    }

    func removeAll() {
        for attachment in attachments { remove(attachment) }
    }

    func upload(_ attachment: PendingAttachment) async -> String? {
        guard !stopped, attachments.contains(where: { $0.id == attachment.id }) else { return nil }
        if let task = tasks[attachment.id] { return await task.value }
        let preceding = transferTail
        let task = Task {
            if let preceding { await preceding.value }
            guard !Task.isCancelled, !self.stopped else { return nil as String? }
            return await self.transfer(attachment)
        }
        transferTail = Task { _ = await task.value }
        tasks[attachment.id] = task
        let result = await task.value
        tasks[attachment.id] = nil
        return result
    }

    private func transfer(_ attachment: PendingAttachment) async -> String? {
        if let assetId = attachment.assetId { return assetId }
        guard let fileName = attachment.fileName,
              let fileURL = try? directory().appendingPathComponent(fileName),
              FileManager.default.fileExists(atPath: fileURL.path) else {
            recordFailure(attachment.id, error: UploadStoreError.fileChanged)
            return nil
        }

        uploadingIds.insert(attachment.id)
        defer { uploadingIds.remove(attachment.id) }
        do {
            let upload = try await client.assetUploadBegin(
                projectId: attachment.projectId,
                name: attachment.name,
                mime: attachment.mime,
                size: attachment.size,
                sha256: attachment.sha256
            )
            try Task.checkCancellation()
            guard upload.receivedBytes >= 0, upload.receivedBytes <= attachment.size,
                  upload.chunkSize > 0, upload.chunkSize <= 512 * 1024 else { throw UploadStoreError.invalidOffset }
            var offset = upload.receivedBytes
            update(attachment.id) { $0.receivedBytes = offset }
            let handle = try FileHandle(forReadingFrom: fileURL)
            defer { try? handle.close() }

            while offset < attachment.size {
                try Task.checkCancellation()
                try handle.seek(toOffset: UInt64(offset))
                guard let chunk = try handle.read(upToCount: min(upload.chunkSize, Int(attachment.size - offset))), !chunk.isEmpty else {
                    throw UploadStoreError.fileChanged
                }
                let pendingChunk = attachments.first(where: { $0.id == attachment.id }).flatMap { stored in
                    stored.chunkIdemOffset == offset ? stored : nil
                }
                let idem = try pendingChunk?.chunkIdem ?? ULID.generate()
                let requestId = try pendingChunk?.chunkRequestId ?? ULID.generate()
                if pendingChunk?.chunkIdem == nil || pendingChunk?.chunkRequestId == nil {
                    update(attachment.id) {
                        $0.chunkIdemOffset = offset
                        $0.chunkIdem = idem
                        $0.chunkRequestId = requestId
                    }
                }
                let response = try await client.assetUploadChunk(
                    uploadId: upload.uploadId,
                    offset: offset,
                    data: Base64URL.encode(chunk),
                    idem: idem,
                    requestId: requestId,
                    transport: attachment.size >= Self.backgroundUploadThreshold ? .backgroundSession : .webSocket
                )
                try Task.checkCancellation()
                guard response.receivedBytes > offset,
                      response.receivedBytes <= min(attachment.size, offset + Int64(chunk.count)) else { throw UploadStoreError.invalidOffset }
                offset = response.receivedBytes
                update(attachment.id) {
                    $0.receivedBytes = offset
                    $0.chunkIdemOffset = nil
                    $0.chunkIdem = nil
                    $0.chunkRequestId = nil
                }
            }

            let result = try await client.assetUploadFinish(uploadId: upload.uploadId)
            try Task.checkCancellation()
            guard result.asset.projectId == attachment.projectId,
                  result.asset.size == attachment.size,
                  result.asset.sha256 == attachment.sha256 else {
                throw UploadStoreError.finishedAssetMismatch
            }
            update(attachment.id) {
                $0.assetId = result.asset.id
                $0.receivedBytes = $0.size
                $0.retry = nil
            }
            if let fileName = attachment.fileName {
                try? FileManager.default.removeItem(at: directory().appendingPathComponent(fileName))
            }
            errorMessage = nil
            return result.asset.id
        } catch is CancellationError {
            return nil
        } catch {
            recordFailure(attachment.id, error: error)
            return nil
        }
    }

    func uploadAll(projectId: String) async -> [String]? {
        let pending = forProject(projectId)
        var assetIds: [String] = []
        for attachment in pending {
            guard let assetId = await upload(attachment) else { return nil }
            assetIds.append(assetId)
        }
        return assetIds
    }

    func resumeIncomplete(projectId: String) async {
        guard client.isDemo == false else { return }
        for attachment in forProject(projectId) where attachment.assetId == nil {
            _ = await upload(attachment)
        }
    }

    func start() {
        guard automaticRetry, !client.isDemo, !stopped, queueTask == nil else { return }
        queueTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, !self.stopped else { return }
                await self.drainReady()
                guard let next = self.attachments.filter({ $0.assetId == nil && $0.retry?.automatic != false })
                    .map({ $0.retry?.after ?? self.now() }).min() else { break }
                let delay = max(0.5, min(60, next.timeIntervalSince(self.now())))
                let sleeper = Task { try await Task.sleep(for: .seconds(delay)) }
                self.sleepTask = sleeper
                do { try await sleeper.value } catch { if Task.isCancelled { break } }
                self.sleepTask = nil
            }
            self?.queueTask = nil
        }
    }

    func drainReady() async {
        let ready = attachments.filter {
            $0.assetId == nil && $0.retry?.automatic != false && ($0.retry?.after ?? .distantPast) <= now()
        }
        // A single queue bounds background transfer concurrency across projects.
        for attachment in ready {
            guard !Task.isCancelled, !stopped else { return }
            _ = await upload(attachment)
        }
    }

    func retry(_ attachment: PendingAttachment) {
        update(attachment.id) { $0.retry = nil }
        sleepTask?.cancel()
        start()
    }

    func connectionRestored() {
        for attachment in attachments where attachment.retry?.automatic == true {
            update(attachment.id) { $0.retry?.after = now() }
        }
        sleepTask?.cancel()
        start()
    }

    func stop() {
        stopped = true
        queueTask?.cancel()
        sleepTask?.cancel()
        queueTask = nil
        for task in tasks.values { task.cancel() }
    }

    func markSent(projectId: String) {
        for attachment in forProject(projectId) where attachment.assetId != nil { remove(attachment) }
    }

    private func append(projectId: String, name: String, mime: String, stagedURL: URL, fileName: String, use: AssetUploadUse?) throws -> PendingAttachment {
        let attributes = try FileManager.default.attributesOfItem(atPath: stagedURL.path)
        let size = (attributes[.size] as? NSNumber)?.int64Value ?? 0
        let hash = try Self.sha256(of: stagedURL)
        let attachment = PendingAttachment(
            id: UUID().uuidString,
            projectId: projectId,
            name: name,
            mime: mime,
            size: size,
            sha256: hash,
            fileName: fileName,
            assetId: nil,
            receivedBytes: 0,
            chunkIdemOffset: nil,
            chunkIdem: nil,
            chunkRequestId: nil,
            use: use
        )
        attachments.append(attachment)
        persist()
        sleepTask?.cancel()
        start()
        return attachment
    }

    private func update(_ id: String, mutate: (inout PendingAttachment) -> Void) {
        guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
        mutate(&attachments[index])
        persist()
    }

    private func persist() {
        guard let data = try? JSONEncoder().encode(attachments) else { return }
        defaults.set(data, forKey: persistenceKey)
    }

    private static func load(defaults: UserDefaults, key: String) -> [PendingAttachment] {
        guard let data = defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([PendingAttachment].self, from: data)) ?? []
    }

    private static let backgroundUploadThreshold: Int64 = 8 * 1_024 * 1_024

    private func directory() throws -> URL {
        if let filesDirectory {
            try FileManager.default.createDirectory(at: filesDirectory, withIntermediateDirectories: true)
            return filesDirectory
        }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let url = support.appendingPathComponent("HarnessUploads", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private func recordFailure(_ id: String, error: Error) {
        let automatic = LinkRetryPolicy.retries(error)
        let attempts = (attachments.first { $0.id == id }?.retry?.attempts ?? 0) + 1
        let message = automatic ? "Waiting for connection. This file will retry automatically." : error.localizedDescription
        update(id) {
            $0.retry = UploadRetry(attempts: attempts, after: now().addingTimeInterval(min(60, pow(2, Double(min(attempts, 6))))), message: message, automatic: automatic)
        }
        errorMessage = automatic ? nil : message
    }

    private static func sha256(of url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var digest = SHA256()
        while let chunk = try handle.read(upToCount: 1_048_576), !chunk.isEmpty {
            digest.update(data: chunk)
        }
        return digest.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

private enum UploadStoreError: Error, LocalizedError {
    case fileChanged
    case invalidOffset
    case finishedAssetMismatch

    var errorDescription: String? {
        switch self {
        case .fileChanged: "The staged attachment changed while it was uploading."
        case .invalidOffset: "The host returned an invalid upload offset. Retry this file."
        case .finishedAssetMismatch: "The computer returned an asset that does not match the upload."
        }
    }
}
