import SwiftUI
import Combine
import Observation
import os
import PhotosUI
import Photos
import CryptoKit
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

// MARK: - Protocol Models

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

enum SelectionMode: String, CaseIterable, Identifiable {
    case allLibrary = "全部照片"
    case albums = "按相册"
    case manual = "手动选片"
    var id: String { rawValue }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
}

enum MediaKindFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部"
    case photos = "仅照片"
    case videos = "仅视频"
    var id: String { rawValue }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
}

enum DateRangeFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部时间"
    case days7 = "近 7 天"
    case days30 = "近 30 天"
    case days90 = "近 90 天"
    case thisYear = "今年"
    var id: String { rawValue }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }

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
    case pairingRequired
    case receiverUpdateRequired
    case changedTarget, localStorage, ingestFailed, changedAsset, inaccessibleAsset
    case invalidServer, permission, unavailable, unsupported, rateLimited, insufficientStorage, rejected(Int), wrongReceipt
    var errorDescription: String? {
        switch self {
        case .pairingRequired: return String(localized: "尚未确认目标图库。请在备份设置中核对地址，点“保存并测试连接”后重试。")
        case .receiverUpdateRequired: return String(localized: "当前 NAS 接收端不支持上传目标核对。请更新接收端后重试，原任务已保留。")
        case .changedTarget: return String(localized: "接收端或目标图库已变化，未传任务已保留。请恢复原目标。若确需更换图库，请解除配对后重新配对，并重新选择照片。")
        case .localStorage: return String(localized: "手机临时空间不足，已保留任务。请释放空间后继续。")
        case .ingestFailed: return String(localized: "NAS 原件已核验，收件箱入库尚未成功。请检查 NAS 后重试。")
        case .inaccessibleAsset: return String(localized: "该项目已不可读，可能已隐藏、移除或访问范围有变。已停止传输，请检查照片权限和排除条件。")
        case .changedAsset: return String(localized: "原件在传输期间发生变化，请重新核验。")
        case .invalidServer: return String(localized: "请提供受信任的 HTTPS 服务地址及至少 32 位访问令牌。")
        case .permission: return String(localized: "未获得访问所选照片的权限。")
        case .unavailable: return String(localized: "读不到原件。照片可能在 iCloud（可开启「允许从 iCloud 拉取」），或已不在本机图库。")
        case .unsupported: return String(localized: "该项目的资源结构不完整或不受支持，已跳过。")
        case .rateLimited: return String(localized: "鉴权失败次数过多，NAS 已临时限流，请稍后再试。")
        case .insufficientStorage: return TransferRules.nasStorageError
        case .rejected(let code): return String(localized: "NAS 没有确认这次操作（HTTP \(code)）。")
        case .wrongReceipt: return String(localized: "NAS 的文件核验结果不完整，未标记为可清理。")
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
        (try? readToken(account: account)) ?? ""
    }

    static func readToken(account: String = CredentialStore.account) throws -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return "" }
        guard status == errSecSuccess, let data = item as? Data, let str = String(data: data, encoding: .utf8) else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
        return str
    }

    static func saveToken(_ value: String, account: String = CredentialStore.account) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return deleteToken(account: account)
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
            return SecItemAdd(addQuery as CFDictionary, nil) == errSecSuccess
        }
        return updateStatus == errSecSuccess
    }

    @discardableResult
    static func deleteToken(account: String = CredentialStore.account) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let result = SecItemDelete(query as CFDictionary)
        return result == errSecSuccess || result == errSecItemNotFound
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

struct NASClient: Sendable {
    static let chunkSizeBytes = 4 * 1024 * 1024
    static let chunkThresholdBytes = 16 * 1024 * 1024

    var base: URL
    /// Canonical primary endpoint used to anchor `TransferScope`, incremental SQLite receipts and Space Release
    /// even when traffic fails over between LAN and WAN addresses of the same NAS.
    var canonicalEndpoint: String
    var token: String
    private var writeBinding: ReceiverWriteBinding?

    init(endpoint: String, token: String, canonicalEndpoint: String? = nil) throws {
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", url.host != nil, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, cleanToken.count >= 32 else { throw TransferError.invalidServer }
        base = url
        self.canonicalEndpoint = canonicalEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? canonicalEndpoint!.trimmingCharacters(in: .whitespacesAndNewlines)
            : url.absoluteString
        self.token = cleanToken
    }

    func boundForWriting(_ status: ServerStatus) throws -> NASClient {
        guard status.boundWritesSupported == true else { throw TransferError.receiverUpdateRequired }
        guard status.ok, let binding = ReceiverWriteBinding(serverID: status.serverId, targetID: status.targetId),
              writeBinding == nil || writeBinding == binding else { throw TransferError.changedTarget }
        var client = self
        client.writeBinding = binding
        return client
    }

    private func request(_ path: String, method: String, timeout: TimeInterval = 180) -> URLRequest {
        // Verification and status reads on a writer must see the same target too.
        var r = writeBinding?.request(base: base, path: path, timeout: timeout)
            ?? URLRequest(url: base.appending(path: "v1/" + path), timeoutInterval: timeout)
        r.httpMethod = method
        if method == "GET" { r.cachePolicy = .reloadIgnoringLocalCacheData }
        r.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        let allowCellular: Bool
        if let cached = UserDefaults.standard.object(forKey: "lumina.backup.allowCellular.v1") as? Bool {
            allowCellular = cached
        } else {
            let policy = UserDefaults.standard.data(forKey: TransferRules.settingsKey)
                .flatMap { try? JSONDecoder().decode(TransferRules.self, from: $0) }
            allowCellular = policy?.useMobile == true && (policy?.ssid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true)
        }
        r.allowsCellularAccess = allowCellular && canonicalEndpoint == CredentialStore.loadEndpoint()
        return r
    }

    private func validate(_ response: URLResponse, chunkReply: Data? = nil) throws {
        guard let http = response as? HTTPURLResponse else { throw TransferError.wrongReceipt }
        let code = http.statusCode
        if let writeBinding {
            if code == 412 { throw TransferError.changedTarget }
            if (200..<300).contains(code) || code == 404 {
                guard writeBinding.confirms(http) else { throw TransferError.changedTarget }
            }
        }
        if let chunkReply, let conflict = ChunkOwnerConflict(statusCode: code, reply: chunkReply) { throw conflict }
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
        guard let network = error as? URLError else { return false }
        return [.timedOut, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost,
                .dnsLookupFailed, .notConnectedToInternet].contains(network.code)
    }

    private func send(_ req: URLRequest, chunkRequest: Bool = false) async throws -> Data {
        for attempt in 0...2 {
            try Task.checkCancellation()
            do {
                let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
                if let http = response as? HTTPURLResponse, http.statusCode == 429, attempt < 2,
                   let raw = http.value(forHTTPHeaderField: "Retry-After"),
                   let wait = TimeInterval(raw.trimmingCharacters(in: .whitespaces)),
                   wait > 0, wait <= 10 {
                    try await Task.sleep(for: .seconds(wait))
                    continue
                }
                try validate(response, chunkReply: chunkRequest ? data : nil)
                return data
            } catch {
                if !Self.isRetryable(error) || attempt == 2 { throw error }
                try await Task.sleep(for: .seconds(1 << attempt))
            }
        }
        throw TransferError.wrongReceipt
    }

    func scope(for status: ServerStatus) -> TransferScope {
        TransferScope(endpoint: canonicalEndpoint, serverId: status.serverId, targetId: status.targetId)
    }

    func registeredDevices() async throws -> BackupDeviceList {
        let data = try await send(request("devices", method: "GET", timeout: 15))
        return try JSONDecoder().decode(BackupDeviceList.self, from: data)
    }

    func revokeDevice(_ id: String) async throws {
        guard writeBinding != nil else { throw TransferError.changedTarget }
        var req = request("devices/revoke", method: "POST", timeout: 15)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(["id": id])
        _ = try await send(req)
    }

    func fetchStatus(timeout: TimeInterval = 15) async throws -> ServerStatus {
        let r = request("status", method: "GET", timeout: timeout)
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
        var r = request("verify", method: "POST", timeout: 1800)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONEncoder().encode(Probe(parts))
        let v = try JSONDecoder().decode(Verdict.self, from: await send(r))
        try validateVerdict(v, parts)
        return v
    }

    func verifyBatch(_ groups: [[AssetPart]], supported: Bool) async throws -> [Verdict] {
        var remaining = 16 * 1024 * 1024 * 1024
        let exceedsBudget = groups.joined().contains { part in
            guard part.bytes > 0, part.bytes <= 256 * 1024 * 1024, part.bytes <= remaining else { return true }
            remaining -= part.bytes
            return false
        }
        if groups.count < 2 || !supported || exceedsBudget {
            var results: [Verdict] = []
            for group in groups { results.append(try await verify(group)) }
            return results
        }
        struct Batch: Encodable { var items: [Probe] }
        struct Results: Decodable { var items: [Verdict] }
        guard groups.count <= 16 else { throw TransferError.wrongReceipt }
        var r = request("verify/batch", method: "POST", timeout: 1800)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONEncoder().encode(Batch(items: groups.map(Probe.init)))
        let results = try JSONDecoder().decode(Results.self, from: await send(r)).items
        guard groups.count == results.count else { throw TransferError.wrongReceipt }
        for (verdict, group) in zip(results, groups) { try validateVerdict(verdict, group) }
        return results
    }

    typealias BatchProgress = @MainActor @Sendable (_ done: Int, _ total: Int) -> Void

    func precheckBatch(_ groups: [[AssetPart]], supported: Bool,
                       progress: BatchProgress? = nil) async throws -> [PrecheckVerdict]? {
        guard supported else { return nil }
        guard !groups.isEmpty else { return [] }
        struct Batch: Encodable { var items: [Probe] }
        struct Results: Decodable { var previewOnly: Bool; var items: [PrecheckVerdict] }
        var output: [PrecheckVerdict] = []
        output.reserveCapacity(groups.count)
        await progress?(0, groups.count)
        for start in stride(from: 0, to: groups.count, by: 80) {
            try Task.checkCancellation()
            let slice = Array(groups[start..<min(start + 80, groups.count)])
            var r = request("verify/precheck", method: "POST", timeout: 60)
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try JSONEncoder().encode(Batch(items: slice.map(Probe.init)))
            let decoded = try JSONDecoder().decode(Results.self, from: await send(r))
            guard decoded.previewOnly, decoded.items.count == slice.count else { throw TransferError.wrongReceipt }
            for (verdict, group) in zip(decoded.items, slice) {
                guard !group.isEmpty, verdict.items.count == group.count, zip(verdict.items, group).allSatisfy({
                    $0.0.role == $0.1.role && $0.0.sha256 == $0.1.sha256
                }) else { throw TransferError.wrongReceipt }
            }
            output.append(contentsOf: decoded.items)
            await progress?(output.count, groups.count)
        }
        return output
    }

    // Foreground sessions can refuse every redirect. iOS may redirect a
    // background PUT without consulting the app. Probe the bound receiver
    // again using a redirect-refusing session before each such submission.
    private func shouldUseBackground(_ permitted: Bool) async throws -> Bool {
        guard permitted, await MainActor.run(body: { UIApplication.shared.applicationState == .background })
        else { return false }
        guard let writeBinding else { throw TransferError.changedTarget }
        let status = try await fetchStatus()
        try Task.checkCancellation()
        guard status.boundWritesSupported == true,
              writeBinding == ReceiverWriteBinding(serverID: status.serverId, targetID: status.targetId) else {
            throw TransferError.changedTarget
        }
        return await MainActor.run { UIApplication.shared.applicationState == .background }
    }

    func upload(_ part: AssetPart, file: URL, useBackground: Bool = false, access: AssetReadCheck? = nil,
                onProgress: (@Sendable (Int64) -> Void)? = nil) async throws {
        guard writeBinding != nil else { throw TransferError.changedTarget }
        var r = request("objects/" + part.sha256, method: "PUT", timeout: 600)
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        r.setValue(String(part.bytes), forHTTPHeaderField: "Content-Length")
        var lastErr: Error?
        for attempt in 0..<3 {
            try Task.checkCancellation()
            do {
                let background = try await shouldUseBackground(useBackground)
                try access?.check()
                let (_, response) = try await BackgroundUploadRunner.shared.uploadFile(
                    file,
                    request: r,
                    useBackground: background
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
        var r = request("uploads/\(id)/\(idx)", method: "PUT", timeout: 300)
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        r.setValue(String(length), forHTTPHeaderField: "Content-Length")
        r.setValue(digest, forHTTPHeaderField: "X-Chunk-SHA256")
        for attempt in 0...2 {
            try Task.checkCancellation()
            do {
                let submitInBackground = try await shouldUseBackground(background)
                try access?.check()
                let (data, response) = try await BackgroundUploadRunner.shared.uploadFile(chunk, request: r, useBackground: submitInBackground)
                try validate(response, chunkReply: data)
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
        preferredChunkSize: Int? = nil,
        concurrency: Int = 2,
        access: AssetReadCheck? = nil,
        onChunkDelta: (@Sendable (Int64) -> Void)? = nil
    ) async throws {
        struct InitBody: Encodable { var sha256: String; var bytes: Int; var chunkSize: Int }
        let minRequired = (part.bytes + 4095) / 4096
        let baseChunk = preferredChunkSize.map { min(16 * 1024 * 1024, max(64 * 1024, $0)) } ?? Self.chunkSizeBytes
        let requestedChunk = min(16 * 1024 * 1024, max(baseChunk, minRequired))
        guard writeBinding != nil else { throw TransferError.changedTarget }
        var initReq = request("uploads", method: "POST", timeout: 1200)
        initReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        initReq.httpBody = try JSONEncoder().encode(InitBody(sha256: part.sha256, bytes: part.bytes, chunkSize: requestedChunk))
        try access?.check()
        let session = try JSONDecoder().decode(ChunkInitResponse.self, from: await send(initReq, chunkRequest: true))
        if session.alreadyPresent == true || session.stored == true { return }
        guard let uploadId = session.uploadId, Self.validUploadID(uploadId),
              let chunkSize = session.chunkSize, (64 * 1024 ... 16 * 1024 * 1024).contains(chunkSize),
              let totalChunks = session.totalChunks, totalChunks > 0, totalChunks <= 4096,
              totalChunks == (part.bytes - 1) / chunkSize + 1 else {
            throw TransferError.wrongReceipt
        }
        let uploaded = Set(session.uploadedChunks ?? [])
        var todo = (0..<totalChunks).filter { !uploaded.contains($0) }.makeIterator()
        do {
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
            let req = request("uploads/\(uploadId)/complete", method: "POST", timeout: 1200)
            _ = try await send(req, chunkRequest: true)
        } catch {
            // Release server-side chunk slot immediately on permanent non-resumable asset errors.
            if let te = error as? TransferError,
               case .changedAsset = te {
                await abortUpload(uploadId)
            } else if let te = error as? TransferError,
                      case .inaccessibleAsset = te {
                await abortUpload(uploadId)
            }
            throw error
        }
    }

    func uploadSmart(
        _ part: AssetPart,
        file: URL,
        stageDir: URL,
        useBackground: Bool,
        supportsChunked: Bool,
        preferredChunkSize: Int? = nil,
        concurrency: Int = 2,
        access: AssetReadCheck? = nil,
        onBytesDelta: (@Sendable (Int64) -> Void)? = nil
    ) async throws {
        let shouldChunk = supportsChunked && (part.bytes >= Self.chunkThresholdBytes || (part.role == "video" && part.bytes > Self.chunkSizeBytes))
        if shouldChunk {
            let transfer: @Sendable () async throws -> Void = {
                try await uploadChunked(part, file: file, stageDir: stageDir, useBackground: useBackground,
                                        preferredChunkSize: preferredChunkSize,
                                        concurrency: concurrency, access: access, onChunkDelta: onBytesDelta)
            }
            if useBackground { try await ChunkUploadActivity.run(transfer) }
            else { try await transfer() }
        } else {
            let sentTracker = OSAllocatedUnfairLock(initialState: Int64(0))
            try await upload(part, file: file, useBackground: useBackground, access: access) { totalSent in
                let delta = sentTracker.withLock { prev -> Int64 in
                    let diff = max(0, totalSent - prev)
                    prev = max(prev, totalSent)
                    return diff
                }
                if delta > 0 { onBytesDelta?(delta) }
            }
            let remaining = sentTracker.withLock { Int64(part.bytes) - $0 }
            if remaining > 0 { onBytesDelta?(remaining) }
        }
    }

    @MainActor static let deviceId: String = {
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
        guard let writeBinding else { throw TransferError.changedTarget }
        var r = request("items/commit", method: "POST", timeout: 1800)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body = await CommitBody(filename: filename, albumName: albumName, mtimeMs: mtimeMs, resources: parts,
                                    albumPaths: albumPaths.isEmpty ? [albumName].compactMap { $0 } : albumPaths, favorite: favorite,
                                    deviceId: Self.deviceId, deviceName: UIDevice.current.model)
        r.httpBody = try JSONEncoder().encode(body)
        let receipt = try JSONDecoder().decode(CommitReceipt.self, from: await send(r))
        guard PhotoReleasePlan.accepts(receipt.receiptId, target: writeBinding.targetID, device: body.deviceId,
                                       parts: parts, owner: pairingOwner) else { throw TransferError.wrongReceipt }
        guard receipt.ingestStatus != "failed" else { throw TransferError.ingestFailed }
        return receipt
    }

    static func restoreSample(_ receipt: Receipt, endpoint: String, token: String) async throws -> String {
        let (client, status) = try await TransferAutomation.shared.resolveReceiver(
            endpoint: endpoint, token: token, scope: receipt.scope
        )
        let scope = client.scope(for: status)
        guard scope.stable, scope.key == receipt.scope, status.syntheticOnly == receipt.syntheticOnly,
              let serverId = status.serverId, let targetId = status.targetId else { throw TransferError.changedTarget }
        guard status.restoreSampleSupported == true else { throw BackupSample.Issue.receiver }
        return try await BackupSample.restore(receipt, serverId: serverId, targetId: targetId, deviceId: Self.deviceId,
            request: client.request("restore/sample", method: "POST", timeout: 1800), session: GalleryTransport.shared)
    }

    private static func validUploadID(_ value: String) -> Bool {
        !value.isEmpty && value.allSatisfy { $0.isASCII && ($0.isHexDigit || $0 == "-") }
    }

    func abortUpload(_ uploadId: String) async {
        guard writeBinding != nil, Self.validUploadID(uploadId) else { return }
        let req = request("uploads/\(uploadId)", method: "DELETE", timeout: 30)
        _ = try? await send(req)
    }

    func fetchReceipt(_ id: String) async throws -> CommitReceipt {
        guard Self.isHexSHA256(id) else { throw TransferError.wrongReceipt }
        let r = request("receipts/" + id, method: "GET", timeout: 30)
        let receipt = try JSONDecoder().decode(CommitReceipt.self, from: await send(r))
        guard receipt.receiptId == id else { throw TransferError.wrongReceipt }
        return receipt
    }

    nonisolated static func isHexSHA256(_ value: String) -> Bool {
        AssetPart.hasDigestFormat(value)
    }

    func fetchReceiptsBatch(_ ids: [String], supported: Bool,
                            progress: BatchProgress? = nil) async throws -> [String: CommitReceipt] {
        var unique: [String] = []
        var seen = Set<String>()
        for id in ids where Self.isHexSHA256(id) {
            if seen.insert(id).inserted { unique.append(id) }
        }
        guard !unique.isEmpty else { return [:] }
        await progress?(0, unique.count)
        if supported {
            struct Batch: Encodable { var ids: [String] }
            struct Results: Decodable { var receipts: [String: CommitReceipt?] }
            var output: [String: CommitReceipt] = [:]
            for start in stride(from: 0, to: unique.count, by: 100) {
                try Task.checkCancellation()
                let slice = Array(unique[start..<min(start + 100, unique.count)])
                var r = request("receipts/batch", method: "POST", timeout: 30)
                r.setValue("application/json", forHTTPHeaderField: "Content-Type")
                r.httpBody = try JSONEncoder().encode(Batch(ids: slice))
                let decoded = try JSONDecoder().decode(Results.self, from: await send(r))
                for id in slice {
                    if let receipt = decoded.receipts[id] ?? nil {
                        guard receipt.receiptId == id else { throw TransferError.wrongReceipt }
                        output[id] = receipt
                    }
                }
                // A missing receipt is also a completed lookup.
                await progress?(start + slice.count, unique.count)
            }
            return output
        }
        var output: [String: CommitReceipt] = [:]
        var next = 0
        try await withThrowingTaskGroup(of: (String, CommitReceipt?).self) { group in
            let width = min(4, unique.count)
            for _ in 0..<width {
                let id = unique[next]
                next += 1
                group.addTask {
                    do { return (id, try await self.fetchReceipt(id)) }
                    catch TransferError.rejected(404) { return (id, nil) }
                }
            }
            var finished = 0
            while let (id, receipt) = try await group.next() {
                try Task.checkCancellation()
                if let receipt { output[id] = receipt }
                finished += 1
                if finished.isMultiple(of: width) || finished == unique.count {
                    await progress?(finished, unique.count)
                }
                if next < unique.count {
                    let nextID = unique[next]
                    next += 1
                    group.addTask {
                        do { return (nextID, try await self.fetchReceipt(nextID)) }
                        catch TransferError.rejected(404) { return (nextID, nil) }
                    }
                }
            }
        }
        return output
    }

    func fetchReceiptStatuses(_ ids: [String], supported: Bool,
                              progress: BatchProgress? = nil) async throws -> [String: String] {
        try await fetchReceiptsBatch(ids, supported: supported, progress: progress).mapValues(\.ingestStatus)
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
