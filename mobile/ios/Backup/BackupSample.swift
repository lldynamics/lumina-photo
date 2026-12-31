import Foundation
import ImageIO
@preconcurrency import AVFoundation

// Keep restored bytes separate from the transfer cache and the photo library.
// A sample has no write path to a Receipt or to the space release queue.
enum BackupSample {
    enum Issue: LocalizedError {
        case inventory, receiver, owner, missing, storage, integrity, photo, movie, pair, cleanup
        case rejected(Int)

        var errorDescription: String? {
            switch self {
            case .inventory: "回执或资源清单不完整，请先重新备份。"
            case .receiver: "请将接收器更新到支持抽样恢复的版本。"
            case .rejected(let code): "接收器未能提供样本（HTTP \(code)），请重试。"
            case .owner: "当前授权与原回执不匹配。请确认设备、备份目标及旧回执授权。"
            case .missing: "独立副本缺失、损坏或无法读取。请检查备份卷。"
            case .storage: "临时空间不足，请释放空间或选择较小的样本。"
            case .integrity: "读回内容与回执记录的大小或摘要不符。"
            case .photo: "无法解码恢复的照片，请检查格式和副本。"
            case .movie: "视频无法播放或抽取画面，请检查编码和副本。"
            case .pair: "实况照片与视频的配对标识缺失或不一致。"
            case .cleanup: "无法移除测试临时文件，请检查设备存储。"
            }
        }
    }

    static let limit = 5

    // Join the launch sweep before creating a sample so it cannot delete
    // this process's own in-flight files.
    private static let startupCleanup = Task.detached(priority: .utility) {
        #if os(iOS)
        cleanInterruptedSamples(in: FileManager.default.temporaryDirectory)
        #endif
    }

    static func prepareForUse() { _ = startupCleanup }

    static func cleanInterruptedSamples(in directory: URL) {
        let fm = FileManager.default
        let prefix = "LuminaSample-"
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
        guard let children = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys)) else { return }
        for child in children where child.lastPathComponent.hasPrefix(prefix) {
            guard UUID(uuidString: String(child.lastPathComponent.dropFirst(prefix.count))) != nil,
                  let info = try? child.resourceValues(forKeys: keys),
                  info.isDirectory == true, info.isSymbolicLink == false else { continue }
            try? fm.removeItem(at: child)
        }
    }

    static func kind(_ receipt: Receipt) -> String {
        if receipt.parts.contains(where: { $0.role == "live-photo" }) { return "实况照片" }
        return receipt.isVideo ? "视频" : "照片"
    }

    static func eligible(_ receipt: Receipt) -> Bool {
        let roles = Set(receipt.parts.map(\.role))
        return receipt.hasCompleteInventory && (1...8).contains(receipt.parts.count) &&
            roles.count == receipt.parts.count && roles.intersection(["photo","video","live-photo"]).count == 1 &&
            roles.contains("live-photo") == roles.contains("live-video") &&
            receipt.receiptId.map(AssetPart.hasDigestFormat) == true && receipt.parts.allSatisfy {
                AssetPart.hasDigestFormat($0.sha256) && (1...16 * 1024 * 1024 * 1024).contains($0.bytes)
            } && receipt.totalBytes == receipt.parts.reduce(0) { $0 + $1.bytes }
    }

    // The caller checks the receiver identity and supplies its authorized
    // request. Keep names, contact information and local IDs out of the body.
    static func restore(_ receipt: Receipt, serverId: String, targetId: String, deviceId: String,
                        request: URLRequest, session: URLSession) async throws -> String {
        struct Part: Encodable {
            let sha256: String
            let bytes: Int
            let role: String
        }
        struct SampleRequest: Encodable {
            let serverId, targetId, deviceId, receiptId: String
            let resources: [Part]
            let index: Int
        }
        guard let id = receipt.receiptId else { throw Issue.inventory }
        let resources = receipt.parts.map { Part(sha256: $0.sha256, bytes: $0.bytes, role: $0.role) }
        return try await run(receipt) { index, destination in
            let part = receipt.parts[index]
            var req = request
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(SampleRequest(serverId: serverId, targetId: targetId, deviceId: deviceId,
                receiptId: id, resources: resources, index: index))
            let (url, response) = try await session.download(for: req, delegate: SampleSizeLimit(part.bytes))
            defer { try? FileManager.default.removeItem(at: url) }
            try Task.checkCancellation()
            guard let http = response as? HTTPURLResponse else { throw Issue.integrity }
            switch http.statusCode {
            case 200: break
            case 401, 403: throw Issue.owner
            case 404: throw Issue.receiver
            case 409: throw Issue.missing
            default: throw Issue.rejected(http.statusCode)
            }
            guard http.expectedContentLength == Int64(part.bytes),
                  http.value(forHTTPHeaderField: "X-Lumina-Sample") == "backup",
                  http.value(forHTTPHeaderField: "X-Lumina-SHA256") == part.sha256 else { throw Issue.integrity }
            #if os(iOS)
            // A rename keeps the source file's protection class.
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
            #endif
            try FileManager.default.moveItem(at: url, to: destination)
        }
    }

    private static func suffix(_ part: AssetPart) -> String {
        if part.role == "sidecar" { return "bin" }
        let ext = (part.filename as NSString?)?.pathExtension.lowercased() ?? ""
        if !ext.isEmpty && ext.utf8.count <= 10 && ext.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) { return ext }
        return part.role.contains("video") ? "mov" : "heic"
    }

    static func run(_ receipt: Receipt, receive: @Sendable (Int, URL) async throws -> Void) async throws -> String {
        guard eligible(receipt) else { throw Issue.inventory }
        await startupCleanup.value
        try Task.checkCancellation()
        let fm = FileManager.default
        var root = fm.temporaryDirectory.appending(path: "LuminaSample-" + UUID().uuidString, directoryHint: .isDirectory)
        let bytes = receipt.parts.reduce(0) { $0 + $1.bytes }
        if let free = try fm.temporaryDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
            .volumeAvailableCapacityForImportantUsage, free < Int64(bytes) + Int64(receipt.parts.map(\.bytes).max() ?? 0) + 512 * 1024 * 1024 { throw Issue.storage }
        var attributes: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
        #if os(iOS)
        attributes[.protectionKey] = FileProtectionType.complete
        #endif
        try fm.createDirectory(at: root, withIntermediateDirectories: false, attributes: attributes)
        let result: Result<String, Error>
        do {
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try root.setResourceValues(flags)
            var files: [String: URL] = [:]
            for (index, part) in receipt.parts.enumerated() {
                try Task.checkCancellation()
                let file = root.appending(path: "\(index)." + suffix(part))
                try await receive(index, file)
                let actual = try AssetPart.hash(file, role: part.role, filename: "")
                guard actual.bytes == part.bytes, actual.sha256 == part.sha256 else { throw Issue.integrity }
                files[part.role] = file
            }
            let details = try await inspect(files)
            try Task.checkCancellation()
            result = .success("\(files.count) 个资源读回一致 · " + details)
        } catch { result = .failure(error) }
        do { try fm.removeItem(at: root) } catch {
            if case .failure(let primary) = result { throw primary }
            throw Issue.cleanup
        }
        return try result.get()
    }

    private static func decodedPhoto(_ file: URL) throws -> CGImageSource {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: 768
              ] as CFDictionary) != nil, CGImageSourceGetStatus(source) == .statusComplete else { throw Issue.photo }
        return source
    }

    private static func inspect(_ files: [String: URL]) async throws -> String {
        if let movie = files["video"] {
            _ = try await checkMovie(movie, live: false)
            return "视频可播放，抽帧成功"
        }
        guard let file = files["photo"] ?? files["live-photo"] else { throw Issue.photo }
        let source = try decodedPhoto(file)
        if files["sidecar"] != nil {
            guard let edited = files["adjusted-photo"], files["adjustment-data"] != nil else { throw Issue.inventory }
            _ = try decodedPhoto(edited)
            return "原片和编辑后照片已解码，编辑参数和附件已核对"
        }
        guard let motion = files["live-video"] else { return "照片已解码" }
        let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let maker = info?[kCGImagePropertyMakerAppleDictionary] as? NSDictionary
        let stillID = (maker?["17"] ?? maker?[17]) as? String
        let videoID = try await checkMovie(motion, live: true)
        guard matches(stillID, videoID) else { throw Issue.pair }
        return "照片已解码 · 视频可播放 · 实况配对一致"
    }

    static func matches(_ still: String?, _ motion: String?) -> Bool {
        guard let a = still?.trimmingCharacters(in: .whitespacesAndNewlines), !a.isEmpty,
              let b = motion?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
        return a == b || (UUID(uuidString: a) != nil && UUID(uuidString: a) == UUID(uuidString: b))
    }

    private static func checkMovie(_ file: URL, live: Bool) async throws -> String? {
        do {
            let asset = AVURLAsset(url: file)
            guard try await asset.load(.isPlayable), !(try await asset.loadTracks(withMediaType: .video)).isEmpty else { throw Issue.movie }
            let duration = try await asset.load(.duration).seconds
            guard duration.isFinite, duration > 0 else { throw Issue.movie }
            let generator = AVAssetImageGenerator(asset: asset)
            generator.maximumSize = CGSize(width: 512, height: 512)
            for fraction in [0.1, 0.75] {
                try Task.checkCancellation()
                _ = try await generator.image(at: CMTime(seconds: duration * fraction, preferredTimescale: 600))
            }
            guard live else { return nil }
            let metadata = try await asset.load(.metadata)
            let id = metadata.first { $0.identifier == .quickTimeMetadataContentIdentifier }
            return try await id?.load(.stringValue)
        } catch {
            try Task.checkCancellation()
            throw Issue.movie
        }
    }
}

final class SampleSizeLimit: NSObject, URLSessionDownloadDelegate, Sendable {
    private let bytes: Int64
    init(_ count: Int) { bytes = Int64(count) }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > max(bytes, 4096) || totalBytesExpectedToWrite > max(bytes, 4096) { downloadTask.cancel() }
    }
}

// Aggregate device-local evidence only. Never persist names, local identifiers,
// paths, URLs or credentials, and never use a sample to grant deletion authority.
struct BackupSampleSummary: Codable, Equatable, Sendable {
    let date: Date
    let selected: Int
    let completed: Int
    let passed: Int

    var complete: Bool { selected == passed }
    private var valid: Bool {
        (1...BackupSample.limit).contains(selected) && (0...selected).contains(completed) &&
            (0...completed).contains(passed) && date.timeIntervalSince1970.isFinite
    }

    private static func key(_ scope: String) -> String { "lumina.backup.lastSample.v1." + scope }

    func save(for receipts: [Receipt], defaults: UserDefaults = .standard) {
        guard valid, selected == receipts.count, let scope = receipts.first?.scope, AssetPart.hasDigestFormat(scope),
              receipts.allSatisfy({ !$0.syntheticOnly && $0.scope == scope }),
              let data = try? JSONEncoder().encode(self) else { return }
        defaults.set(data, forKey: Self.key(scope))
    }

    static func last(scope: String, defaults: UserDefaults = .standard) -> Self? {
        guard AssetPart.hasDigestFormat(scope), let data = defaults.data(forKey: key(scope)),
              let result = try? JSONDecoder().decode(Self.self, from: data), result.valid else { return nil }
        return result
    }
}
