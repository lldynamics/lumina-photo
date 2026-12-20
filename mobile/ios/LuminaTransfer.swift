import SwiftUI
import Combine
import Observation
import PhotosUI
import Photos
import CryptoKit
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

// MARK: - Protocol Models

struct Verdict: Codable, Sendable {
    struct Item: Codable, Sendable {
        var sha256: String
        var role: String
        var present: Bool
        var backed: Bool
    }
    var items: [Item]
    var complete: Bool
    var backupVerified: Bool
    var syntheticOnly: Bool
    var cleanupEligible: Bool
}

struct ServerStatus: Codable, Sendable {
    var ok: Bool
    var syntheticOnly: Bool
    var backupMounted: Bool
    var primaryFreeBytes: Int64?
    var backupFreeBytes: Int64?
    var minFreeBytes: Int64?
    var chunkedUploadSupported: Bool?
    var chunkSizeBytes: Int?
    var catalogConnected: Bool?
    var exportEnabled: Bool?
    var exportFreeBytes: Int64?
    var maxResourceBytes: Int64?
    var serverId: String?
    var targetId: String?
    var verifyBatchSupported: Bool?
    var chunkHashSupported: Bool?
    var devicesSupported: Bool?
}

struct BackupDeviceList: Decodable, Sendable {
    struct Device: Decodable, Identifiable, Sendable {
        let id: String
        let model: String
        let seen: Int64
        let commits: Int
    }
    let current: String?
    let devices: [Device]
}

struct CommitReceipt: Decodable, Sendable {
    let manifestStored: Bool
    let exportedPaths: [String]
    let receiptId: String?
    let ingestStatus: String

    private enum CodingKeys: String, CodingKey { case manifestStored, exportedPaths, receiptId, ingestStatus }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        manifestStored = try c.decode(Bool.self, forKey: .manifestStored)
        exportedPaths = try c.decode([String].self, forKey: .exportedPaths)
        receiptId = try c.decodeIfPresent(String.self, forKey: .receiptId)
        ingestStatus = try c.decodeIfPresent(String.self, forKey: .ingestStatus) ?? "unknown"
        guard manifestStored, ["pending", "imported", "duplicate", "failed", "disabled", "unknown"].contains(ingestStatus) else {
            throw TransferError.wrongReceipt
        }
    }
}

struct FailedItem: Identifiable, Sendable {
    var id: String
    var label: String
    var reason: String
    var albumName: String?
}

struct AlbumChoice: Identifiable, Hashable, Sendable {
    var id: String
    var title: String
    var count: Int
    var isSmartAlbum: Bool
}

enum ReceiptFilter: String, CaseIterable, Identifiable {
    case all = "全部"
    case cleanable = "可清理"
    case ingest = "等待入库", pendingBackup = "待独立备份", verified = "已独立备份"
    case ingestFailed = "入库或核验失败", unconfirmed = "待核验"

    static func forStage(_ stage: ReceiptStage) -> Self {
        switch stage {
        case .ingest: .ingest
        case .pendingBackup: .pendingBackup
        case .verified: .verified
        case .ingestFailed: .ingestFailed
        case .unconfirmed: .unconfirmed
        }
    }
    case skipped = "已跳过"
    case failed = "失败"
    var id: String { rawValue }
}

enum SelectionMode: String, CaseIterable, Identifiable {
    case allLibrary = "全部照片"
    case albums = "按相册"
    case manual = "手动选片"
    var id: String { rawValue }
}

enum MediaKindFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部"
    case photos = "仅照片"
    case videos = "仅视频"
    var id: String { rawValue }
}

enum DateRangeFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部时间"
    case days7 = "近 7 天"
    case days30 = "近 30 天"
    case days90 = "近 90 天"
    case thisYear = "今年"
    var id: String { rawValue }

    nonisolated func cutoffDate(now: Date = Date()) -> Date? {
        let cal = Calendar.current
        switch self {
        case .all: return nil
        case .days7: return cal.date(byAdding: .day, value: -7, to: now)
        case .days30: return cal.date(byAdding: .day, value: -30, to: now)
        case .days90: return cal.date(byAdding: .day, value: -90, to: now)
        case .thisYear:
            let comps = cal.dateComponents([.year], from: now)
            return cal.date(from: comps)
        }
    }
}

enum TransferError: LocalizedError {
    case changedTarget, localStorage, ingestFailed, changedAsset, inaccessibleAsset
    case invalidServer, permission, unavailable, unsupported, rateLimited, insufficientStorage, rejected(Int), wrongReceipt
    var errorDescription: String? {
        switch self {
        case .changedTarget: return "接收端或目标图库已变化。已保留未传任务，请重新选择原来的 NAS 或移除旧任务后重选。"
        case .localStorage: return "手机临时空间不足，已保留任务。请释放空间后继续。"
        case .ingestFailed: return "NAS 原件已核验，收件箱入库尚未成功。请检查 NAS 后重试。"
        case .inaccessibleAsset: return "该项目已不可读，可能已隐藏、移除或访问范围有变。已停止传输，请检查照片权限和排除条件。"
        case .changedAsset: return "原件在传输期间发生变化，请重新核验。"
        case .invalidServer: return "请提供受信任的 HTTPS 服务地址及至少 32 位访问令牌。"
        case .permission: return "未获得访问所选照片的权限。"
        case .unavailable: return "读不到原件。照片可能在 iCloud（可开启「允许从 iCloud 拉取」），或已不在本机图库。"
        case .unsupported: return "该项目的资源结构不完整或不受支持，已跳过。"
        case .rateLimited: return "鉴权失败次数过多，NAS 已临时限流，请稍后再试。"
        case .insufficientStorage: return "NAS 目标卷剩余空间不足（低于安全阈值），已暂停写入。"
        case .rejected(let code): return "NAS 没有确认这次操作（HTTP \(code)）。"
        case .wrongReceipt: return "NAS 的文件核验结果不完整，未标记为可清理。"
        }
    }
}

// MARK: - Credential Persistence (UserDefaults + Keychain)

enum CredentialStore {
    static let endpointKey = "lumina.transfer.endpoint.v1"
    private static let service = "com.jinfang.luminatransfer.credentials"
    private static let account = "nas-bearer-token"

    static func loadEndpoint() -> String {
        UserDefaults.standard.string(forKey: endpointKey) ?? ""
    }

    static func saveEndpoint(_ value: String) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            UserDefaults.standard.removeObject(forKey: endpointKey)
        } else {
            UserDefaults.standard.set(trimmed, forKey: endpointKey)
        }
    }

    static func loadToken(account: String = CredentialStore.account) -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data, let str = String(data: data, encoding: .utf8) else {
            return ""
        }
        return str
    }

    static func saveToken(_ value: String, account: String = CredentialStore.account) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            deleteToken(account: account)
            return
        }
        let data = Data(trimmed.utf8)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            _ = SecItemAdd(addQuery as CFDictionary, nil)
        }
    }

    static func deleteToken(account: String = CredentialStore.account) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        _ = SecItemDelete(query as CFDictionary)
    }
}

// A background URLSession owns the requests already submitted. Keep the
// coordinator alive briefly to enqueue subsequent chunks and finish assembly.
@MainActor
final class ChunkUploadActivity {
    private var identifier: UIBackgroundTaskIdentifier = .invalid

    init(name: String) {
        guard UIApplication.shared.applicationState != .background else { return }
        identifier = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            self?.end()
        }
    }

    static func run(_ operation: @Sendable () async throws -> Void) async throws {
        let activity = ChunkUploadActivity(name: "照片分片上传")
        defer { activity.end() }
        try Task.checkCancellation()
        try await operation()
    }

    func end() {
        guard identifier != .invalid else { return }
        let active = identifier
        identifier = .invalid
        UIApplication.shared.endBackgroundTask(active)
    }
}

// MARK: - Background URLSession Upload Runner

final class BackgroundUploadRunner: NSObject, URLSessionTaskDelegate, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = BackgroundUploadRunner()

    private struct PendingUpload {
        var continuation: CheckedContinuation<(Data, URLResponse), Error>
        var buffer: Data
        var onProgress: (@Sendable (Int64, Int64) -> Void)?
    }

    private let lock = NSLock()
    private struct TaskKey: Hashable {
        var session: ObjectIdentifier
        var task: Int
        init(_ session: URLSession, _ task: URLSessionTask) {
            self.session = ObjectIdentifier(session)
            self.task = task.taskIdentifier
        }
    }
    static let identifier = "com.jinfang.luminatransfer.bg.v1"
    private var pending: [TaskKey: PendingUpload] = [:]
    private var finishHandlers: [@Sendable () -> Void] = []
    private let sessionLock = NSLock()

    private lazy var bgSession: URLSession = {
        let cfg = URLSessionConfiguration.background(withIdentifier: Self.identifier)
        cfg.allowsCellularAccess = true
        cfg.isDiscretionary = false
        cfg.sessionSendsLaunchEvents = true
        cfg.timeoutIntervalForRequest = 180
        cfg.timeoutIntervalForResource = 3600
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    private lazy var fgSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.allowsCellularAccess = true
        cfg.timeoutIntervalForRequest = 180
        cfg.timeoutIntervalForResource = 1800
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    func reconnect(completion: @escaping @Sendable () -> Void) {
        lock.withLock { finishHandlers.append(completion) }
        _ = sessionLock.withLock { bgSession }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let handlers = lock.withLock {
            let copy = finishHandlers
            finishHandlers.removeAll()
            return copy
        }
        DispatchQueue.main.async { for completion in handlers { completion() } }
    }

    func uploadFile(
        _ fileURL: URL,
        request: URLRequest,
        useBackground: Bool,
        onProgress: (@Sendable (Int64, Int64) -> Void)? = nil
    ) async throws -> (Data, URLResponse) {
        let session = sessionLock.withLock { useBackground ? bgSession : fgSession }
        let task = session.uploadTask(with: request, fromFile: fileURL)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                guard !Task.isCancelled else {
                    lock.unlock()
                    task.cancel()
                    continuation.resume(throwing: CancellationError())
                    return
                }
                pending[TaskKey(session, task)] = PendingUpload(
                    continuation: continuation,
                    buffer: Data(),
                    onProgress: onProgress
                )
                lock.unlock()
                task.resume()
            }
        } onCancel: {
            let registered = self.lock.withLock { self.pending[TaskKey(session, task)] != nil }
            if registered { task.cancel() }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        lock.lock()
        let cb = pending[TaskKey(session, task)]?.onProgress
        lock.unlock()
        cb?(totalBytesSent, totalBytesExpectedToSend)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        pending[TaskKey(session, dataTask)]?.buffer.append(data)
        lock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let entry = pending.removeValue(forKey: TaskKey(session, task))
        lock.unlock()
        guard let entry else { return }
        if let error {
            if (error as NSError).code == NSURLErrorCancelled {
                entry.continuation.resume(throwing: CancellationError())
            } else {
                entry.continuation.resume(throwing: error)
            }
        } else if let response = task.response {
            entry.continuation.resume(returning: (entry.buffer, response))
        } else {
            entry.continuation.resume(throwing: TransferError.wrongReceipt)
        }
    }
}

// MARK: - NAS HTTP Client

struct ChunkInitResponse: Codable, Sendable {
    var stored: Bool?
    var alreadyPresent: Bool?
    var uploadId: String?
    var chunkSize: Int?
    var totalChunks: Int?
    var uploadedChunks: [Int]?
    var resumed: Bool?
}

struct AssetReadCheck: Sendable {
    let id: String
    let omitHidden: Bool
    let modified: Date?

    func check() throws {
        try Task.checkCancellation()
        let latest = try UploadModel.asset(id, omitHidden: omitHidden)
        guard latest.modificationDate == modified else { throw TransferError.changedAsset }
    }
}

struct NASClient: Sendable {
    static let chunkSizeBytes = 4 * 1024 * 1024
    static let chunkThresholdBytes = 16 * 1024 * 1024

    var base: URL
    var token: String

    init(endpoint: String, token: String) throws {
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", url.host != nil, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, cleanToken.count >= 32 else { throw TransferError.invalidServer }
        base = url
        self.token = cleanToken
    }

    private func request(_ path: String, method: String, timeout: TimeInterval = 180) -> URLRequest {
        var r = URLRequest(url: base.appending(path: path), timeoutInterval: timeout)
        r.httpMethod = method
        r.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        let policy = UserDefaults.standard.data(forKey: TransferRules.settingsKey)
            .flatMap { try? JSONDecoder().decode(TransferRules.self, from: $0) }
        r.allowsCellularAccess = policy?.useMobile == true && policy?.ssid.isEmpty == true &&
            base.absoluteString == CredentialStore.loadEndpoint()
        return r
    }

    private func validate(_ response: URLResponse) throws {
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 429 { throw TransferError.rateLimited }
        if code == 507 { throw TransferError.insufficientStorage }
        guard (200..<300).contains(code) else { throw TransferError.rejected(code) }
    }

    static func isRetryable(_ error: Error) -> Bool {
        if error is CancellationError { return false }
        if let te = error as? TransferError {
            switch te {
            case .rejected(let code): return code == 408 || code == 500 || code == 502 || code == 503 || code == 504
            default: return false
            }
        }
        return true
    }

    private func send(_ req: URLRequest) async throws -> Data {
        for attempt in 0...2 {
            try Task.checkCancellation()
            do {
                let (data, response) = try await URLSession.shared.data(for: req)
                try validate(response)
                return data
            } catch {
                if !Self.isRetryable(error) || attempt == 2 { throw error }
                try await Task.sleep(for: .seconds(1 << attempt))
            }
        }
        throw TransferError.wrongReceipt
    }

    func scope(for status: ServerStatus) -> TransferScope {
        TransferScope(endpoint: base.absoluteString, serverId: status.serverId, targetId: status.targetId)
    }

    func registeredDevices() async throws -> BackupDeviceList {
        let data = try await send(request("v1/devices", method: "GET", timeout: 15))
        return try JSONDecoder().decode(BackupDeviceList.self, from: data)
    }

    func revokeDevice(_ id: String) async throws {
        var req = request("v1/devices/revoke", method: "POST", timeout: 15)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(["id": id])
        _ = try await send(req)
    }

    func fetchStatus() async throws -> ServerStatus {
        let r = request("v1/status", method: "GET", timeout: 15)
        let data = try await send(r)
        let status = try JSONDecoder().decode(ServerStatus.self, from: data)
        guard status.ok else { throw TransferError.wrongReceipt }
        return status
    }

    private struct VerifyPart: Encodable {
        var sha256: String
        var bytes: Int
        var role: String
    }

    private struct Probe: Encodable {
        var resources: [VerifyPart]
        init(_ parts: [AssetPart]) {
            resources = parts.map { VerifyPart(sha256: $0.sha256, bytes: $0.bytes, role: $0.role) }
        }
    }

    private func validateVerdict(_ verdict: Verdict, _ parts: [AssetPart]) throws {
        guard !parts.isEmpty, verdict.items.count == parts.count, zip(verdict.items, parts).allSatisfy({
            $0.0.role == $0.1.role && $0.0.sha256 == $0.1.sha256
        }) else { throw TransferError.wrongReceipt }
    }

    func verify(_ parts: [AssetPart]) async throws -> Verdict {
        var r = request("v1/verify", method: "POST", timeout: 1800)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONEncoder().encode(Probe(parts))
        let v = try JSONDecoder().decode(Verdict.self, from: await send(r))
        try validateVerdict(v, parts)
        return v
    }

    func verifyBatch(_ groups: [[AssetPart]], supported: Bool) async throws -> [Verdict] {
        if groups.count < 2 || !supported || groups.joined().contains(where: { $0.bytes > 256 * 1024 * 1024 }) {
            var results: [Verdict] = []
            for group in groups { results.append(try await verify(group)) }
            return results
        }
        struct Batch: Encodable { var items: [Probe] }
        struct Results: Decodable { var items: [Verdict] }
        guard groups.count <= 16 else { throw TransferError.wrongReceipt }
        var r = request("v1/verify/batch", method: "POST", timeout: 1800)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONEncoder().encode(Batch(items: groups.map(Probe.init)))
        let results = try JSONDecoder().decode(Results.self, from: await send(r)).items
        guard groups.count == results.count else { throw TransferError.wrongReceipt }
        for (verdict, group) in zip(results, groups) { try validateVerdict(verdict, group) }
        return results
    }

    func upload(_ part: AssetPart, file: URL, useBackground: Bool = false, access: AssetReadCheck? = nil,
                onProgress: (@Sendable (Int64) -> Void)? = nil) async throws {
        var r = request("v1/objects/" + part.sha256, method: "PUT", timeout: 600)
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        r.setValue(String(part.bytes), forHTTPHeaderField: "Content-Length")
        var lastErr: Error?
        for attempt in 0..<3 {
            try Task.checkCancellation()
            try access?.check()
            do {
                let (_, response) = try await BackgroundUploadRunner.shared.uploadFile(
                    file,
                    request: r,
                    useBackground: useBackground
                ) { sent, _ in
                    onProgress?(sent)
                }
                try validate(response)
                return
            } catch {
                lastErr = error
                if !Self.isRetryable(error) || attempt == 2 { throw error }
                try await Task.sleep(for: .milliseconds(600 * (attempt + 1)))
            }
        }
        if let lastErr { throw lastErr }
    }

    private func sendChunk(_ idx: Int, id: String, size: Int, total: Int,
                           file: URL, stageDir: URL, background: Bool, access: AssetReadCheck?) async throws -> Int64 {
        try Task.checkCancellation()
        let length = min(size, total - idx * size)
        let chunk = stageDir.appending(path: "chunk-\(idx)-\(UUID().uuidString).part")
        defer { try? FileManager.default.removeItem(at: chunk) }
        let digest = try Self.extractChunk(from: file, offset: UInt64(idx * size), length: length, to: chunk)
        var r = request("v1/uploads/\(id)/\(idx)", method: "PUT", timeout: 300)
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        r.setValue(String(length), forHTTPHeaderField: "Content-Length")
        r.setValue(digest, forHTTPHeaderField: "X-Chunk-SHA256")
        for attempt in 0...2 {
            try Task.checkCancellation()
            try access?.check()
            do {
                let (_, response) = try await BackgroundUploadRunner.shared.uploadFile(chunk, request: r, useBackground: background)
                try validate(response)
                return Int64(length)
            } catch {
                if case TransferError.rejected(422) = error, attempt < 2 {
                    // Retry only this part if the receiver did not confirm its checksum.
                    continue
                }
                if !Self.isRetryable(error) || attempt == 2 { throw error }
                try await Task.sleep(for: .milliseconds(700 * (attempt + 1)))
            }
        }
        throw TransferError.wrongReceipt
    }

    func uploadChunked(
        _ part: AssetPart,
        file: URL,
        stageDir: URL,
        useBackground: Bool,
        concurrency: Int = 2,
        access: AssetReadCheck? = nil,
        onChunkDelta: (@Sendable (Int64) -> Void)? = nil
    ) async throws {
        struct InitBody: Encodable { var sha256: String; var bytes: Int; var chunkSize: Int }
        var initReq = request("v1/uploads", method: "POST", timeout: 1200)
        initReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        initReq.httpBody = try JSONEncoder().encode(InitBody(sha256: part.sha256, bytes: part.bytes, chunkSize: Self.chunkSizeBytes))
        try access?.check()
        let session = try JSONDecoder().decode(ChunkInitResponse.self, from: await send(initReq))
        if session.alreadyPresent == true || session.stored == true { return }
        guard let uploadId = session.uploadId,
              let chunkSize = session.chunkSize, (64 * 1024 ... 16 * 1024 * 1024).contains(chunkSize),
              let totalChunks = session.totalChunks, totalChunks > 0, totalChunks <= 4096,
              totalChunks == (part.bytes - 1) / chunkSize + 1 else {
            throw TransferError.wrongReceipt
        }
        let uploaded = Set(session.uploadedChunks ?? [])
        var todo = (0..<totalChunks).filter { !uploaded.contains($0) }.makeIterator()
        try await withThrowingTaskGroup(of: Int64.self) { group in
            func add(_ index: Int) {
                group.addTask {
                    try await sendChunk(index, id: uploadId, size: chunkSize, total: part.bytes,
                                        file: file, stageDir: stageDir, background: useBackground, access: access)
                }
            }
            for _ in 0..<min(3, max(1, concurrency)) {
                if let idx = todo.next() { add(idx) }
            }
            while let delta = try await group.next() {
                try Task.checkCancellation()
                onChunkDelta?(delta)
                if let idx = todo.next() { add(idx) }
            }
        }
        try access?.check()
        let req = request("v1/uploads/\(uploadId)/complete", method: "POST", timeout: 1200)
        _ = try await send(req)
    }

    func uploadSmart(
        _ part: AssetPart,
        file: URL,
        stageDir: URL,
        useBackground: Bool,
        supportsChunked: Bool,
        concurrency: Int = 2,
        access: AssetReadCheck? = nil,
        onBytesDelta: (@Sendable (Int64) -> Void)? = nil
    ) async throws {
        let shouldChunk = supportsChunked && (part.bytes >= Self.chunkThresholdBytes || (part.role == "video" && part.bytes > Self.chunkSizeBytes))
        if shouldChunk {
            let transfer: @Sendable () async throws -> Void = {
                try await uploadChunked(part, file: file, stageDir: stageDir, useBackground: useBackground,
                                        concurrency: concurrency, access: access, onChunkDelta: onBytesDelta)
            }
            if useBackground { try await ChunkUploadActivity.run(transfer) }
            else { try await transfer() }
        } else {
            try await upload(part, file: file, useBackground: useBackground, access: access)
            onBytesDelta?(Int64(part.bytes))
        }
    }

    @MainActor private static let deviceId: String = {
        let key = "lumina.deviceId.v1"
        if let saved = UserDefaults.standard.string(forKey: key) { return saved }
        let value = UUID().uuidString
        UserDefaults.standard.set(value, forKey: key)
        return value
    }()

    @discardableResult
    func commitItem(filename: String, albumName: String?, mtimeMs: Int64?, parts: [AssetPart],
                    albumPaths: [String] = [], favorite: Bool = false) async throws -> CommitReceipt {
        struct CommitBody: Encodable {
            var filename: String
            var albumName: String?
            var mtimeMs: Int64?
            var resources: [AssetPart]
            var albumPaths: [String]
            var favorite: Bool
            var deviceId: String
            var deviceName: String
        }
        var r = request("v1/items/commit", method: "POST", timeout: 1800)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body = await CommitBody(filename: filename, albumName: albumName, mtimeMs: mtimeMs, resources: parts,
                                    albumPaths: albumPaths.isEmpty ? [albumName].compactMap { $0 } : albumPaths, favorite: favorite,
                                    deviceId: Self.deviceId, deviceName: UIDevice.current.model)
        r.httpBody = try JSONEncoder().encode(body)
        let receipt = try JSONDecoder().decode(CommitReceipt.self, from: await send(r))
        guard receipt.ingestStatus != "failed" else { throw TransferError.ingestFailed }
        return receipt
    }

    func fetchReceipt(_ id: String) async throws -> CommitReceipt {
        let r = request("v1/receipts/" + id, method: "GET", timeout: 30)
        let receipt = try JSONDecoder().decode(CommitReceipt.self, from: await send(r))
        guard receipt.receiptId == id else { throw TransferError.wrongReceipt }
        return receipt
    }

    private static func extractChunk(from source: URL, offset: UInt64, length: Int, to destination: URL) throws -> String {
        var hash = SHA256()
        let reader = try FileHandle(forReadingFrom: source)
        defer { try? reader.close() }
        try reader.seek(toOffset: offset)
        FileManager.default.createFile(atPath: destination.path, contents: nil)
        let writer = try FileHandle(forWritingTo: destination)
        defer { try? writer.close() }
        var remaining = length
        while remaining > 0 {
            let step = min(remaining, 1024 * 1024)
            guard let buf = try reader.read(upToCount: step), !buf.isEmpty else {
                throw TransferError.unavailable
            }
            try Task.checkCancellation()
            hash.update(data: buf)
            try writer.write(contentsOf: buf)
            remaining -= buf.count
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: - Pure Resource & Pairing Policies (Directly Verified by ios/tests/run-resource-policy.sh)

// Only complete, explicitly supported resource sets may reach the cleanup flow.
func resourcePlan(media:PHAssetMediaType, live:Bool,
                  resources:[(type:PHAssetResourceType, content:UTType)]) -> [(Int,String)]? {
    if live && media != .image {return nil}
    let expected:[(PHAssetResourceType,String)]
    switch (media,live) {
    case (.image,true): expected=[(.photo,"live-photo"),(.pairedVideo,"live-video")]
    case (.image,false): expected=[(.photo,"photo")]
    case (.video,false): expected=[(.video,"video")]
    default: return nil
    }
    guard resources.count==expected.count else {return nil}
    var plan:[(Int,String)]=[]
    for (type,role) in expected {
        guard let index=resources.firstIndex(where:{$0.type==type}) else {return nil}
        let content=resources[index].content
        if type == .photo {
            guard [.heic,.heif,.jpeg,.png].contains(content) else {return nil}
        } else {
            guard [.quickTimeMovie,.mpeg4Movie].contains(content) else {return nil}
        }
        plan.append((index,role))
    }
    return plan
}

struct PlannedResource: Equatable, Sendable {
    var index: Int
    var role: String
}

struct BackupPlan: Equatable, Sendable {
    var entries: [PlannedResource]
    var cleanupAllowed: Bool
}

// Decouples backup eligibility from cleanup eligibility:
// - Exact unedited sets (resourcePlan != nil) return cleanupAllowed = true.
// - Edited photos/videos, ProRAW/RAW+JPG, GIF/TIFF/WebP return cleanupAllowed = false (backup-only, NEVER eligible for deletion).
func backupResourcePlan(media: PHAssetMediaType, live: Bool,
                        resources: [(type: PHAssetResourceType, content: UTType)]) -> BackupPlan? {
    if let exact = resourcePlan(media: media, live: live, resources: resources) {
        return BackupPlan(entries: exact.map { PlannedResource(index: $0.0, role: $0.1) }, cleanupAllowed: true)
    }
    // One primary, an optional Live pair and up to six distinct auxiliaries.
    // Refuse the entire asset if any resource cannot be represented by the receiver.
    guard !resources.isEmpty, resources.count <= 8, !live || media == .image else { return nil }
    var entries: [PlannedResource] = []
    if media == .image {
        guard let still = resources.firstIndex(where: {
            $0.type == .photo && ($0.content.conforms(to: .image) || $0.content.conforms(to: .rawImage))
        }) else { return nil }
        entries.append(PlannedResource(index: still, role: live ? "live-photo" : "photo"))
    }
    if live || media == .video {
        guard let motion = resources.firstIndex(where: {
            $0.type == (live ? .pairedVideo : .video) &&
                ($0.content.conforms(to: .movie) || [.quickTimeMovie, .mpeg4Movie].contains($0.content))
        }) else { return nil }
        entries.append(PlannedResource(index: motion, role: live ? "live-video" : "video"))
    }
    guard !entries.isEmpty else { return nil }
    let primary = Set(entries.map(\.index))
    var roles = Set<String>()
    for (index, resource) in resources.enumerated() where !primary.contains(index) {
        let role: String
        switch resource.type {
        case .fullSizePhoto where media == .image: role = "adjusted-photo"
        case .alternatePhoto where media == .image: role = "raw-photo"
        case .fullSizePairedVideo where live, .fullSizeVideo where media == .video: role = "adjusted-video"
        case .adjustmentBasePhoto where media == .image: role = "adjustment-base-photo"
        case .adjustmentBasePairedVideo where live: role = "adjustment-base-paired-video"
        case .adjustmentBaseVideo where media == .video: role = "adjustment-base-video"
        case .adjustmentData: role = "adjustment-data"
        default: return nil
        }
        guard roles.insert(role).inserted else { return nil }
        entries.append(PlannedResource(index: index, role: role))
    }
    return BackupPlan(entries: entries, cleanupAllowed: false)
}

struct PairingPayload: Equatable, Sendable {
    var endpoint: String
    var token: String
    var gallery: String? = nil
}

func parsePairingString(_ raw: String) -> PairingPayload? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    func validated(_ endpoint: String?, _ token: String?, _ gallery: String?) -> PairingPayload? {
        guard let e = endpoint?.trimmingCharacters(in: .whitespacesAndNewlines),
              let t = token?.trimmingCharacters(in: .whitespacesAndNewlines),
              let url = URL(string: e), url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              t.count >= 32 else { return nil }
        return PairingPayload(endpoint: e, token: t, gallery: gallery)
    }
    if trimmed.hasPrefix("{") {
        if let data = trimmed.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let endpoint = (obj["endpoint"] as? String) ?? (obj["url"] as? String)
            let token = obj["token"] as? String
            return validated(endpoint, token, obj["gallery"] as? String)
        }
        return nil
    }
    if let comps = URLComponents(string: trimmed), let items = comps.queryItems {
        let endpoint = items.first(where: { $0.name == "endpoint" || $0.name == "url" })?.value
        let token = items.first(where: { $0.name == "token" })?.value
        return validated(endpoint, token, items.first(where: { $0.name == "gallery" })?.value)
    }
    return nil
}

// MARK: - Upload Model

// SwiftUI only tracks the fields a progress view reads. Chunk callbacks must
// not invalidate the whole gallery through UploadModel.objectWillChange.
@MainActor @Observable
final class TransferMeter {
    var done = 0
    var total = 0
    var cloud: Double?
    var bytes: Int64 = 0
    var rate: Double = 0
    let speedSampled = PassthroughSubject<Void, Never>()
}

@MainActor
final class UploadModel: ObservableObject {
    @Published var running = false
    @Published var message = ""
    let meter = TransferMeter()
    var progressDone: Int {
        get { meter.done }
        set { meter.done = newValue }
    }
    var progressTotal: Int {
        get { meter.total }
        set { meter.total = newValue }
    }
    var iCloudDownloadProgress: Double? {
        get { meter.cloud }
        set { meter.cloud = newValue }
    }
    // Mutation of @Published arrays can copy the whole library for every receipt.
    // Notify explicitly and yield mutable storage for O(1) appends.
    private var received: [Receipt] = []
    private var failed: [FailedItem] = []
    private var jobs: ArraySlice<QueueEntry> = []
    var results: [Receipt] {
        get { received }
        _modify { objectWillChange.send(); yield &received }
    }
    var failures: [FailedItem] {
        get { failed }
        _modify { objectWillChange.send(); yield &failed }
    }
    var uploadedBytes: Int64 {
        get { meter.bytes }
        set { meter.bytes = newValue }
    }
    var bytesPerSecond: Double {
        get { meter.rate }
        set { meter.rate = newValue; meter.speedSampled.send() }
    }
    @Published var uploadedItemCount = 0
    @Published var skippedRemoteCount = 0
    @Published var skippedCacheCount = 0
    @Published var authStatus: PHAuthorizationStatus = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    @Published var loadingLibrary = false
    @Published var allLibraryCount = 0
    @Published var albums: [AlbumChoice] = []
    @Published var selectedAlbumIDs: Set<String> = []
    @Published var selectedAlbumsAssetCount = 0

    // Connection status & preferences
    @Published var serverStatus: ServerStatus? = nil
    @Published var checkingStatus = false
    @Published var statusError: String? = nil
    @Published var incrementalOnly = true
    @Published var allowICloudDownload = false
    @Published var keepScreenAwake = true
    @Published var useBackgroundSession = true
    @Published var mediaKindFilter: MediaKindFilter = .all
    @Published var dateRangeFilter: DateRangeFilter = .all
    @Published var cachedCount = 0
    @Published var loadedHistoryOffset = 0

    var queue: ArraySlice<QueueEntry> {
        get { jobs }
        _modify { objectWillChange.send(); yield &jobs }
    }
    @Published var history: [TransferHistory] = []
    @Published var lastSuccess: Date?
    @Published var paused = false
    @Published var preflight: PreflightReport?
    @Published var preflighting = false
    @Published var transferConcurrency = 2

    let store = TransferStore()
    var queueEndpoint = ""
    var queueGeneration = UUID()
    @Published var preparingQueue = false
    var activeTask: Task<Void, Never>?
    var inspectionTask: Task<Void, Never>?
    var libraryQueue = [String: QueueState]()
    var libraryGeneration = 0
    var workers: [String: Task<Void, Never>] = [:]
    var speedSample = (time: Date(), bytes: Int64(0))
    var resultIndexes: [String: Int] = [:]
    var isOnWiFi = false
    var transientFailure = false
    var confirmedCount = 0
    var failedReceiptIDs = Set<String>()
    var runID = UUID()
    var videoWorker: String?
    var wifiAvailable = false
    var networkGeneration = 0
    var restoreFailed = false

    init() {
        restore(endpoint: CredentialStore.loadEndpoint())
    }

    func testConnection(endpoint: String, token: String) async {
        checkingStatus = true
        statusError = nil
        defer { checkingStatus = false }
        do {
            let client = try NASClient(endpoint: endpoint, token: token)
            let generation = queueGeneration
            let status = try await client.fetchStatus()
            guard generation == queueGeneration else { return }
            let scope = client.scope(for: status)
            serverStatus = status
            cachedCount = scope.stable ? try store.count(scope: scope.key) : 0
        } catch {
            serverStatus = nil
            statusError = error.localizedDescription
        }
    }

    func clearSyncCache() {
        guard !running else { return }
        do {
            guard let status = serverStatus else { throw TransferError.changedTarget }
            let scope = TransferScope(endpoint: queueEndpoint, serverId: status.serverId, targetId: status.targetId)
            guard scope.stable else { throw TransferError.changedTarget }
            try store.clear(scope: scope.key)
            results.removeAll(where: { $0.fromLocalCache && $0.scope == scope.key })
            rebuildIndexes()
            loadedHistoryOffset = 0
            cachedCount = 0
            message = "已清除此目标的本机增量缓存，下次将重新核验全部所选项目。"
        } catch {
            message = error.localizedDescription
        }
    }

    func refreshLibrary(requestAccess: Bool) async {
        loadingLibrary = true
        defer { loadingLibrary = false }
        let status: PHAuthorizationStatus
        if requestAccess {
            status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        } else {
            status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        }
        authStatus = status
        guard status == .authorized || status == .limited else {
            allLibraryCount = 0
            albums = []
            selectedAlbumIDs = []
            selectedAlbumsAssetCount = 0
            return
        }
        let kind = mediaKindFilter
        let range = dateRangeFilter
        let snapshot = await Task.detached(priority: .userInitiated) {
            Self.loadLibrarySnapshot(kind: kind, dateRange: range)
        }.value
        allLibraryCount = snapshot.totalCount
        albums = snapshot.albums
        let validIDs = Set(snapshot.albums.map(\.id))
        selectedAlbumIDs = selectedAlbumIDs.intersection(validIDs)
        await updateSelectedAlbumsCount()
    }

    func toggleAlbum(_ id: String) {
        if selectedAlbumIDs.contains(id) { selectedAlbumIDs.remove(id) }
        else { selectedAlbumIDs.insert(id) }
        Task { await updateSelectedAlbumsCount() }
    }

    func selectAllAlbums() {
        selectedAlbumIDs = Set(albums.map(\.id))
        Task { await updateSelectedAlbumsCount() }
    }

    func clearAlbumSelection() {
        selectedAlbumIDs = []
        selectedAlbumsAssetCount = 0
    }

    func updateSelectedAlbumsCount() async {
        let ids = Array(selectedAlbumIDs)
        guard !ids.isEmpty else { selectedAlbumsAssetCount = 0; return }
        let kind = mediaKindFilter
        let range = dateRangeFilter
        let count = await Task.detached(priority: .userInitiated) {
            Self.fetchAssetIDs(forAlbumIDs: ids, kind: kind, dateRange: range).count
        }.value
        if Set(ids) == selectedAlbumIDs {
            selectedAlbumsAssetCount = count
        }
    }

    func resolveAllLibraryTargets(includeHidden: Bool = false) async throws -> [AssetUploadTarget] {
        let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        authStatus = status
        guard status == .authorized || status == .limited else { throw TransferError.permission }
        let kind = mediaKindFilter
        let range = dateRangeFilter
        return await Task.detached(priority: .userInitiated) {
            Self.fetchAllLibraryAssetIDs(kind: kind, dateRange: range, includeHidden: includeHidden).map { AssetUploadTarget(id: $0, albumName: nil) }
        }.value
    }

    func resolveAlbumTargets(includeHidden: Bool = false) async throws -> [AssetUploadTarget] {
        let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        authStatus = status
        guard status == .authorized || status == .limited else { throw TransferError.permission }
        let ids = Array(selectedAlbumIDs)
        let kind = mediaKindFilter
        let range = dateRangeFilter
        return await Task.detached(priority: .userInitiated) {
            Self.fetchAssetTargets(forAlbumIDs: ids, kind: kind, dateRange: range, includeHidden: includeHidden)
        }.value
    }

    @discardableResult
    private static func recheckIngest(_ receipt: Receipt, client: NASClient, status: ServerStatus) async throws -> String {
        guard let id = receipt.receiptId else { throw TransferError.wrongReceipt }
        let fresh = try await client.fetchReceipt(id)
        let valid = status.exportEnabled == true
            ? ["imported", "duplicate"].contains(fresh.ingestStatus)
            : fresh.ingestStatus == "disabled"
        guard valid else { throw TransferError.ingestFailed }
        return fresh.ingestStatus
    }

    // Explicit, read-only promotion of history to a freshly verified local original.
    // Deletion still performs its own independent recheck and system confirmation.
    func inspectHistory(_ candidates: [Receipt], client: NASClient) async {
        guard !running, !preflighting, !preparingQueue, !candidates.isEmpty else { return }
        running = true
        defer { rebuildIndexes(); running = false }
        do {
            let status = try await client.fetchStatus()
            let scope = client.scope(for: status)
            guard !status.syntheticOnly, scope.stable, client.base.absoluteString == queueEndpoint,
                  candidates.allSatisfy({ $0.scope == scope.key && $0.fromLocalCache }) else { throw TransferError.changedTarget }
            var count = 0
            for (offset, old) in candidates.enumerated() {
                try Task.checkCancellation()
                message = "正在核对本机原件 \(offset + 1) / \(candidates.count)"
                do {
                    guard let i = resultIndexes[old.id], results[i].fromLocalCache,
                          !old.syntheticOnly, old.receiptId != nil else { continue }
                    let current = try Self.asset(old.id)
                    let staged = try await Self.stage(current, allowNetwork: false, requireExactCleanupPolicy: true)
                    defer { try? FileManager.default.removeItem(at: staged.dir) }
                    let parts = staged.items.map(\.part)
                    guard staged.cleanupAllowed, !parts.isEmpty, parts.count == old.parts.count,
                          zip(parts, old.parts).allSatisfy({ $0.0.sha256 == $0.1.sha256 && $0.0.bytes == $0.1.bytes && $0.0.role == $0.1.role }) else { continue }
                    let check = try await client.verify(parts)
                    guard check.complete, check.backupVerified, check.cleanupEligible, !check.syntheticOnly,
                          check.items.allSatisfy({ $0.present && $0.backed }) else { continue }
                    var fresh = old
                    fresh.ingestStatus = try await Self.recheckIngest(old, client: client, status: status)
                    let latest = try Self.asset(old.id)
                    guard let stamp = current.modificationDate, latest.modificationDate == stamp else { continue }
                    fresh.createdAt = latest.creationDate
                    fresh.fromLocalCache = false
                    fresh.serverEligible = true
                    fresh.cleanupAllowedByAsset = true
                    fresh.backupVerified = true
                    fresh.remoteChecked = true
                    fresh.lastVerified = Date()
                    try Task.checkCancellation()
                    results[i] = fresh
                    count += 1
                } catch let error as URLError { throw error }
                catch TransferError.rejected(let code) where code == 401 || code == 403 { throw TransferError.rejected(code) }
                catch { try Task.checkCancellation() }
            }
            message = "本次复核通过 \(count) / \(candidates.count) 项，未删除照片。"
        } catch { message = error.localizedDescription }
    }

    func remove(_ receipt: Receipt, client: NASClient) async {
        guard !running && !preflighting && !preparingQueue && receipt.verifiedBackup && receipt.cleanupAllowedByAsset && !receipt.fromLocalCache else { return }
        running = true
        defer { running = false; rebuildIndexes() }
        do {
            let status = try await client.fetchStatus()
            let scope = client.scope(for: status)
            guard !status.syntheticOnly, scope.stable, scope.key == receipt.scope else { throw TransferError.changedTarget }
            try await Self.recheckIngest(receipt, client: client, status: status)
            let current = try Self.asset(receipt.id)
            let staged = try await Self.stage(current, allowNetwork: false, requireExactCleanupPolicy: true)
            defer { try? FileManager.default.removeItem(at: staged.dir) }
            guard staged.cleanupAllowed else { throw TransferError.wrongReceipt }
            let parts = staged.items.map(\.part)
            guard parts.count == receipt.parts.count,
                  zip(parts, receipt.parts).allSatisfy({ $0.0.sha256 == $0.1.sha256 && $0.0.bytes == $0.1.bytes && $0.0.role == $0.1.role }) else {
                throw TransferError.wrongReceipt
            }
            let result = try await client.verify(parts)
            guard result.complete && result.backupVerified && result.cleanupEligible &&
                    !result.syntheticOnly && result.items.allSatisfy({ $0.present && $0.backed }) else {
                throw TransferError.wrongReceipt
            }
            try Task.checkCancellation()
            // Only after the user explicitly confirms one exact item and a fresh check.
            let last = try Self.asset(receipt.id)
            guard let stamp = current.modificationDate, last.modificationDate == stamp else { throw TransferError.wrongReceipt }
            _ = try Self.supportedResources(last, requireExactCleanupPolicy: true)
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetChangeRequest.deleteAssets([last] as NSArray)
            }
            results.removeAll { $0.id == receipt.id }
            message = "系统已确认从此设备的照片图库移除。NAS 没有改动。"
        } catch { message = error.localizedDescription }
    }

    func removeBatch(_ batch: [Receipt], client: NASClient) async -> Set<String> {
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        let eligible = batch.filter { $0.verifiedBackup && $0.cleanupAllowedByAsset && !$0.fromLocalCache }
        guard !running && !preflighting && !preparingQueue && !eligible.isEmpty else { return [] }
        running = true
        if keepScreenAwake { UIApplication.shared.isIdleTimerDisabled = true }
        progressDone = 0
        progressTotal = eligible.count
        defer {
            running = false
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            rebuildIndexes()
        }

        let status: ServerStatus
        do {
            status = try await client.fetchStatus()
            let scope = client.scope(for: status)
            guard !status.syntheticOnly, scope.stable, eligible.allSatisfy({ $0.scope == scope.key }) else { throw TransferError.changedTarget }
        } catch {
            message = error.localizedDescription
            return []
        }
        var verifiedAssets: [PHAsset] = []
        var verifiedIDs: [String] = []
        var rejectedCount = 0

        for (index, receipt) in eligible.enumerated() {
            if Task.isCancelled {
                message = "已取消批量清理复核，未删除任何照片。"
                return []
            }
            message = "批量清理前复核（\(index + 1) / \(eligible.count)）：\(receipt.label)"
            do {
                try await Self.recheckIngest(receipt, client: client, status: status)
                let current = try Self.asset(receipt.id)
                let staged = try await Self.stage(current, allowNetwork: false, requireExactCleanupPolicy: true)
                defer { try? FileManager.default.removeItem(at: staged.dir) }
                guard staged.cleanupAllowed else { throw TransferError.wrongReceipt }
                let parts = staged.items.map(\.part)
                guard parts.count == receipt.parts.count,
                      zip(parts, receipt.parts).allSatisfy({ $0.0.sha256 == $0.1.sha256 && $0.0.bytes == $0.1.bytes && $0.0.role == $0.1.role }) else {
                    throw TransferError.wrongReceipt
                }
                let verdict = try await client.verify(parts)
                guard verdict.complete && verdict.backupVerified && verdict.cleanupEligible &&
                        !verdict.syntheticOnly && verdict.items.allSatisfy({ $0.present && $0.backed }) else {
                    throw TransferError.wrongReceipt
                }
                let latest = try Self.asset(receipt.id)
                guard let stamp = current.modificationDate, latest.modificationDate == stamp else {
                    throw TransferError.wrongReceipt
                }
                _ = try Self.supportedResources(latest, requireExactCleanupPolicy: true)
                verifiedAssets.append(latest)
                verifiedIDs.append(receipt.id)
            } catch {
                rejectedCount += 1
            }
            progressDone = index + 1
        }

        guard !verifiedAssets.isEmpty else {
            message = "复核未通过（\(rejectedCount) 项状态已变化或未完成独立备份），未删除任何照片。"
            return []
        }

        do {
            // A previous asset could have been edited while the remaining originals were staged.
            try Task.checkCancellation()
            for original in verifiedAssets {
                let latest = try Self.asset(original.localIdentifier)
                guard let stamp = original.modificationDate, stamp == latest.modificationDate else {
                    throw TransferError.changedAsset
                }
                _ = try Self.supportedResources(latest, requireExactCleanupPolicy: true)
            }
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetChangeRequest.deleteAssets(verifiedAssets as NSArray)
            }
            let removedSet = Set(verifiedIDs)
            results.removeAll { removedSet.contains($0.id) }
            let skipHint = rejectedCount > 0 ? "；另有 \(rejectedCount) 项复核未通过已保留" : ""
            message = "系统已确认从本机移除 \(verifiedIDs.count) 项\(skipHint)。NAS 文件未改动。"
            return removedSet
        } catch {
            message = "批量清理已取消或未完成：\(error.localizedDescription)"
            return []
        }
    }

    nonisolated static func asset(_ id: String, omitHidden: Bool = true) throws -> PHAsset {
        let opts = PHFetchOptions()
        opts.includeHiddenAssets = !omitHidden
        opts.includeAllBurstAssets = true
        guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: opts).firstObject,
              !omitHidden || !a.isHidden else {
            throw TransferError.inaccessibleAsset
        }
        return a
    }

    nonisolated static func supportedResources(_ asset: PHAsset, requireExactCleanupPolicy: Bool) throws -> ([PHAssetResource], BackupPlan) {
        let all = PHAssetResource.assetResources(for: asset)
        let types = all.map { resource -> (PHAssetResourceType, UTType) in
            if #available(iOS 26.0, *) { return (resource.type, resource.contentType) }
            return (resource.type, UTType(resource.uniformTypeIdentifier) ?? .data)
        }
        if requireExactCleanupPolicy {
            guard let exact = resourcePlan(media: asset.mediaType, live: asset.mediaSubtypes.contains(.photoLive), resources: types) else {
                throw TransferError.unsupported
            }
            return (all, BackupPlan(entries: exact.map { PlannedResource(index: $0.0, role: $0.1) }, cleanupAllowed: true))
        }
        guard let plan = backupResourcePlan(media: asset.mediaType, live: asset.mediaSubtypes.contains(.photoLive), resources: types) else {
            throw TransferError.unsupported
        }
        return (all, plan)
    }

    static func resourceFilename(_ resource: PHAssetResource) -> String {
        if #available(iOS 27.0, *) { return resource.filename ?? "未命名项目" }
        return resource.originalFilename
    }

    static func stage(
        _ asset: PHAsset,
        allowNetwork: Bool,
        requireExactCleanupPolicy: Bool,
        hashOnly: Bool = false,
        omitHidden: Bool = true,
        onICloudProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> (label: String, dir: URL, cleanupAllowed: Bool, items: [(part: AssetPart, file: URL)]) {
        let (all, plan) = try Self.supportedResources(asset, requireExactCleanupPolicy: requireExactCleanupPolicy)
        let selected = plan.entries.map { (all[$0.index], $0.role) }
        let dir = FileManager.default.temporaryDirectory.appending(path: "lumina-stage-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        do {
            var out: [(AssetPart, URL)] = []
            let access = AssetReadCheck(id: asset.localIdentifier, omitHidden: omitHidden, modified: asset.modificationDate)
            for (index, item) in selected.enumerated() {
                try access.check()
                let dest = dir.appending(path: String(index))
                let opts = PHAssetResourceRequestOptions()
                opts.isNetworkAccessAllowed = allowNetwork
                if allowNetwork, let cb = onICloudProgress {
                    opts.progressHandler = { @Sendable progress in cb(progress) }
                }
                let part = try await ResourceStream().read(item.0, options: opts, destination: hashOnly ? nil : dest,
                                                           role: item.1, filename: resourceFilename(item.0))
                out.append((part, dest))
            }
            let label = resourceFilename(selected[0].0)
            return (label, dir, plan.cleanupAllowed, out)
        } catch {
            try? FileManager.default.removeItem(at: dir)
            throw error
        }
    }

    nonisolated static func mediaFetchOptions(kind: MediaKindFilter, dateRange: DateRangeFilter) -> PHFetchOptions {
        let opts = PHFetchOptions()
        var predicates: [NSPredicate] = []
        switch kind {
        case .all:
            predicates.append(NSPredicate(
                format: "mediaType == %d OR mediaType == %d",
                PHAssetMediaType.image.rawValue,
                PHAssetMediaType.video.rawValue
            ))
        case .photos:
            predicates.append(NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue))
        case .videos:
            predicates.append(NSPredicate(format: "mediaType == %d", PHAssetMediaType.video.rawValue))
        }
        if let cutoff = dateRange.cutoffDate() {
            predicates.append(NSPredicate(format: "creationDate >= %@", cutoff as NSDate))
        }
        opts.predicate = NSCompoundPredicate(andPredicateWithSubpredicates: predicates)
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        return opts
    }

    nonisolated static func loadLibrarySnapshot(kind: MediaKindFilter, dateRange: DateRangeFilter) -> (totalCount: Int, albums: [AlbumChoice]) {
        let opts = mediaFetchOptions(kind: kind, dateRange: dateRange)
        let totalCount = PHAsset.fetchAssets(with: opts).count
        var list: [AlbumChoice] = []
        var seen = Set<String>()
        func collect(_ fetch: PHFetchResult<PHAssetCollection>, isSmart: Bool) {
            fetch.enumerateObjects { collection, _, _ in
                if isSmart && collection.assetCollectionSubtype == .smartAlbumAllHidden { return }
                guard seen.insert(collection.localIdentifier).inserted else { return }
                let count = PHAsset.fetchAssets(in: collection, options: opts).count
                guard count > 0 else { return }
                let title = collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
                list.append(AlbumChoice(
                    id: collection.localIdentifier,
                    title: (title?.isEmpty == false ? title! : "未命名相册"),
                    count: count,
                    isSmartAlbum: isSmart
                ))
            }
        }
        collect(PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumUserLibrary, options: nil), isSmart: true)
        collect(PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil), isSmart: false)
        collect(PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .any, options: nil), isSmart: true)
        return (totalCount, list)
    }

    nonisolated static func fetchAllLibraryAssetIDs(kind: MediaKindFilter, dateRange: DateRangeFilter, includeHidden: Bool = false) -> [String] {
        let options = mediaFetchOptions(kind: kind, dateRange: dateRange)
        options.includeHiddenAssets = includeHidden
        let fetched = PHAsset.fetchAssets(with: options)
        var ids: [String] = []
        ids.reserveCapacity(fetched.count)
        fetched.enumerateObjects { asset, _, _ in ids.append(asset.localIdentifier) }
        return ids
    }

    nonisolated static func fetchAssetTargets(forAlbumIDs albumIDs: [String], kind: MediaKindFilter, dateRange: DateRangeFilter,
                                              includeHidden: Bool = false) -> [AssetUploadTarget] {
        guard !albumIDs.isEmpty else { return [] }
        let opts = mediaFetchOptions(kind: kind, dateRange: dateRange)
        opts.includeHiddenAssets = includeHidden
        let collections = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: albumIDs, options: nil)
        var list: [AssetUploadTarget] = []
        var seen = Set<String>()
        collections.enumerateObjects { collection, _, _ in
            let title = collection.assetCollectionType == .album
                ? collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
                : nil
            let albumName = (title?.isEmpty == false) ? title : nil
            let assets = PHAsset.fetchAssets(in: collection, options: opts)
            assets.enumerateObjects { asset, _, _ in
                if seen.insert(asset.localIdentifier).inserted {
                    list.append(AssetUploadTarget(id: asset.localIdentifier, albumName: albumName))
                }
            }
        }
        return list
    }

    // Compute a complete inverse membership map once per selection, including folders.
    nonisolated static func includingAlbums(_ targets: [AssetUploadTarget]) -> [AssetUploadTarget] {
        guard !targets.isEmpty else { return [] }
        let wanted = Set(targets.map(\.id))
        let options = PHFetchOptions()
        options.includeHiddenAssets = true
        var paths: [String: Set<String>] = [:]
        var visited = Set<String>()
        func collect(_ collection: PHCollection, parent: String) {
            guard !Task.isCancelled, visited.insert(collection.localIdentifier).inserted else { return }
            let raw = collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let title = raw.isEmpty ? "未命名相册" : raw.replacingOccurrences(of: "/", with: "／")
            let path = parent.isEmpty ? title : parent + "/" + title
            if let folder = collection as? PHCollectionList {
                PHCollection.fetchCollections(in: folder, options: nil).enumerateObjects { child, _, _ in
                    collect(child, parent: path)
                }
            } else if let album = collection as? PHAssetCollection, album.assetCollectionType == .album {
                PHAsset.fetchAssets(in: album, options: options).enumerateObjects { asset, _, stop in
                    if Task.isCancelled { stop.pointee = true; return }
                    if wanted.contains(asset.localIdentifier) {
                        paths[asset.localIdentifier, default: []].insert(path)
                    }
                }
            }
        }
        PHCollectionList.fetchTopLevelUserCollections(with: nil).enumerateObjects { collection, _, _ in
            collect(collection, parent: "")
        }
        return targets.map { target in
            let names = paths[target.id]?.sorted() ?? target.paths
            return AssetUploadTarget(id: target.id, albumName: names.first?.split(separator: "/").last.map(String.init),
                                     albumPaths: names, omitHidden: target.omitHidden)
        }
    }

    nonisolated private static func fetchAssetIDs(forAlbumIDs albumIDs: [String], kind: MediaKindFilter, dateRange: DateRangeFilter) -> [String] {
        fetchAssetTargets(forAlbumIDs: albumIDs, kind: kind, dateRange: dateRange).map(\.id)
    }

    nonisolated static func hash(_ file: URL, role: String, filename: String) throws -> AssetPart {
        let h = try FileHandle(forReadingFrom: file)
        defer { try? h.close() }
        var sha = SHA256()
        var n = 0
        while let bytes = try h.read(upToCount: 1024 * 1024), !bytes.isEmpty {
            try Task.checkCancellation()
            sha.update(data: bytes)
            n += bytes.count
        }
        return AssetPart(sha256: sha.finalize().map { String(format: "%02x", $0) }.joined(), bytes: n, role: role, filename: filename)
    }
}

// MARK: - Formatting & Thumbnail Cache Helper

func formatByteSize(_ bytes: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
}
