import Foundation
import CryptoKit
#if os(iOS)
import UIKit
import Photos
#endif

// MARK: - Photo space release

enum SpaceReleaseRetention: Int, CaseIterable, Identifiable, Codable, Sendable {
    case days7 = 7
    case days14 = 14
    case days30 = 30
    case days60 = 60
    case days90 = 90
    case days180 = 180
    case days365 = 365
    case unlimited = 0

    var id: Int { rawValue }

    var title: String {
        switch self {
        case .days7: "最近 7 天"
        case .days14: "最近 14 天"
        case .days30: "最近 30 天"
        case .days60: "最近 60 天"
        case .days90: "最近 90 天"
        case .days180: "最近 180 天"
        case .days365: "最近 1 年"
        case .unlimited: "不限制"
        }
    }

    func cutoff(now: Date = Date()) -> Date? {
        guard rawValue > 0 else { return nil }
        return Calendar.current.date(byAdding: .day, value: -rawValue, to: now) ?? now
    }
}

enum SpaceReleaseMediaFilter: String, CaseIterable, Identifiable, Codable, Sendable {
    case all = "全部"
    case photos = "仅照片与实况"
    case videos = "仅视频"
    var id: String { rawValue }
}

enum SpaceReleaseSizeFilter: Int64, CaseIterable, Identifiable, Codable, Sendable {
    case any = 0
    case mb50 = 50_000_000
    case mb100 = 100_000_000
    case mb500 = 500_000_000
    case gb1 = 1_000_000_000

    var id: Int64 { rawValue }

    var title: String {
        switch self {
        case .any: "不限"
        case .mb50: "≥ 50 MB"
        case .mb100: "≥ 100 MB"
        case .mb500: "≥ 500 MB"
        case .gb1: "≥ 1 GB"
        }
    }
}

enum SpaceReleaseSort: String, CaseIterable, Identifiable, Codable, Sendable {
    case largestFirst = "体积从大到小"
    case oldestFirst = "拍摄从旧到新"
    case newestFirst = "拍摄从新到旧"
    var id: String { rawValue }
}

struct SpaceReleaseFilter: Equatable, Sendable {
    var retention: SpaceReleaseRetention = .days30
    var keepFavorites: Bool = true
    var media: SpaceReleaseMediaFilter = .all
    var minBytes: SpaceReleaseSizeFilter = .any
    var year: Int? = nil
    var sort: SpaceReleaseSort = .largestFirst

    static func largeVideosPreset(
        retention: SpaceReleaseRetention = .days30,
        minBytes: SpaceReleaseSizeFilter = .mb100,
        sort: SpaceReleaseSort = .largestFirst
    ) -> Self {
        Self(retention: retention, keepFavorites: true, media: .videos, minBytes: minBytes, year: nil, sort: sort)
    }

    func sortCandidates(_ items: [SpaceReleaseCandidate]) -> [SpaceReleaseCandidate] {
        items.sorted { a, b in
            switch sort {
            case .largestFirst:
                if a.bytes != b.bytes { return a.bytes > b.bytes }
                let ad = a.createdAt ?? .distantPast, bd = b.createdAt ?? .distantPast
                if ad != bd { return ad < bd }
                return a.id < b.id
            case .oldestFirst:
                let ad = a.createdAt ?? .distantFuture, bd = b.createdAt ?? .distantFuture
                if ad != bd { return ad < bd }
                if a.bytes != b.bytes { return a.bytes > b.bytes }
                return a.id < b.id
            case .newestFirst:
                let ad = a.createdAt ?? .distantPast, bd = b.createdAt ?? .distantPast
                if ad != bd { return ad > bd }
                if a.bytes != b.bytes { return a.bytes > b.bytes }
                return a.id < b.id
            }
        }
    }
}

enum SpaceReleasePreferences {
    static let storageKey = "lumina.spaceRelease.prefs.v1"

    private struct Stored: Codable {
        var retentionDays: Int?
        var sort: SpaceReleaseSort?
    }

    static func record(_ filter: SpaceReleaseFilter, defaults: UserDefaults = .standard) {
        var current = defaults.data(forKey: storageKey)
            .flatMap { try? JSONDecoder().decode(Stored.self, from: $0) } ?? Stored()
        if filter.retention != .unlimited {
            current.retentionDays = filter.retention.rawValue
        }
        current.sort = filter.sort
        if let data = try? JSONEncoder().encode(current) {
            defaults.set(data, forKey: storageKey)
        }
    }

    static func loadDefaultFilter(preset: SpaceReleaseFilter? = nil, defaults: UserDefaults = .standard) -> SpaceReleaseFilter {
        let stored = defaults.data(forKey: storageKey)
            .flatMap { try? JSONDecoder().decode(Stored.self, from: $0) }
        let savedRetention = stored?.retentionDays
            .flatMap(SpaceReleaseRetention.init(rawValue:))
            .flatMap { $0 == .unlimited ? nil : $0 } ?? .days30
        let savedSort = stored?.sort ?? .largestFirst
        var filter = SpaceReleaseFilter(
            retention: savedRetention,
            keepFavorites: true,
            media: .all,
            minBytes: .any,
            year: nil,
            sort: savedSort
        )
        if let preset {
            filter.media = preset.media
            filter.minBytes = preset.minBytes
            filter.year = preset.year
            if preset.retention != .days30 && preset.retention != .unlimited {
                filter.retention = preset.retention
            }
        }
        return filter
    }
}

enum SpaceReleaseMediaKind: String, Codable, Sendable {
    case photo
    case livePhoto
    case video
}

enum SpaceReleaseSkipGroup: String, CaseIterable, Identifiable, Sendable {
    case protection = "保护规则与筛选"
    case backup = "备份未就绪"
    case policy = "不支持清理的类型"
    case local = "本机状态异常"
    var id: String { rawValue }
}

enum SpaceReleaseSkipReason: String, CaseIterable, Identifiable, Codable, Sendable {
    case withinRetention
    case unknownDate
    case favorite
    case filteredOut
    case editedOrRaw
    case burst
    case hidden
    case sharedOrReadOnly
    case pendingIndependentBackup
    case ingestPendingOrFailed
    case nasOriginalMissing
    case incompleteOrLegacyReceipt
    case syntheticReceipt
    case inUploadQueue
    case localMissingOrChanged
    case iCloudOnly
    case hashMismatch

    var id: String { rawValue }

    var group: SpaceReleaseSkipGroup {
        switch self {
        case .withinRetention, .unknownDate, .favorite, .filteredOut: .protection
        case .pendingIndependentBackup, .ingestPendingOrFailed, .nasOriginalMissing,
             .incompleteOrLegacyReceipt, .syntheticReceipt, .inUploadQueue: .backup
        case .editedOrRaw, .burst, .hidden, .sharedOrReadOnly: .policy
        case .localMissingOrChanged, .iCloudOnly, .hashMismatch: .local
        }
    }

    var title: String {
        switch self {
        case .withinRetention: "保留期内"
        case .unknownDate: "拍摄日期不明（已保护）"
        case .favorite: "已收藏（已保护）"
        case .filteredOut: "不符合当前筛选条件"
        case .editedOrRaw: "已编辑、RAW 或特殊格式"
        case .burst: "连拍照片"
        case .hidden: "隐藏项目"
        case .sharedOrReadOnly: "共享图库或不可删除"
        case .pendingIndependentBackup: "尚未同步到独立备份盘"
        case .ingestPendingOrFailed: "网页入库处理中或失败"
        case .nasOriginalMissing: "NAS 主存储原件缺失或大小不符"
        case .incompleteOrLegacyReceipt: "旧版或不完整回执"
        case .syntheticReceipt: "测试回执（不可清理）"
        case .inUploadQueue: "正在上传队列中"
        case .localMissingOrChanged: "本机已删除、修改或无权访问"
        case .iCloudOnly: "仅存于 iCloud（未下载原件）"
        case .hashMismatch: "本机原件指纹与回执不一致"
        }
    }

    var detail: String {
        switch self {
        case .withinRetention: "拍摄时间在当前保留天数内，可调短保留期后再释放。"
        case .unknownDate: "开启保留期时自动保护无拍摄日期的原件，防止误删。"
        case .favorite: "已开启「保留收藏项目」，可在下方关闭保护开关。"
        case .filteredOut: "因媒体类型、最小体积或拍摄年份筛选未纳入。"
        case .editedOrRaw: "仅支持备份，不支持自动释放，以免丢失编辑历史或 RAW 组合。"
        case .burst: "连拍组不参与自动释放，请在相册中挑选后再处理。"
        case .hidden: "系统隐藏相簿中的项目默认不参与释放。"
        case .sharedOrReadOnly: "非本机个人图库或系统不允许移除的项目。"
        case .pendingIndependentBackup: "主存储已有文件，但独立备份盘尚未同步完成，请等待备份任务完成。"
        case .ingestPendingOrFailed: "收件箱尚未完成入库或入库失败，请在「回执与高级核验」检查。"
        case .nasOriginalMissing: "NAS 主存储未找到对应大小原件，请重新备份后再释放。"
        case .incompleteOrLegacyReceipt: "缺少完整资源清单或非本设备回执，需重新备份。"
        case .syntheticReceipt: "测试接收器生成的回执永不授予清理资格。"
        case .inUploadQueue: "当前正在排队或上传中，等待完成后再释放。"
        case .localMissingOrChanged: "系统相册中已移除、被编辑过或未授予访问权限。"
        case .iCloudOnly: "未下载到本地，不会为清理主动拉取 iCloud 原件。"
        case .hashMismatch: "本机实时校验摘要与备份回执不符，已安全跳过。"
        }
    }

    var sortOrder: Int {
        switch self {
        case .pendingIndependentBackup: 1
        case .ingestPendingOrFailed: 2
        case .nasOriginalMissing: 3
        case .withinRetention: 4
        case .favorite: 5
        case .filteredOut: 6
        case .unknownDate: 7
        case .iCloudOnly: 8
        case .editedOrRaw: 9
        case .burst: 10
        case .hidden: 11
        case .sharedOrReadOnly: 12
        case .incompleteOrLegacyReceipt: 13
        case .inUploadQueue: 14
        case .localMissingOrChanged: 15
        case .hashMismatch: 16
        case .syntheticReceipt: 17
        }
    }
}

struct SpaceReleaseSkipBucket: Identifiable, Equatable, Sendable {
    let reason: SpaceReleaseSkipReason
    var count: Int
    var bytes: Int64
    var id: SpaceReleaseSkipReason { reason }
}

struct SpaceReleaseCandidate: Identifiable, Equatable, Sendable {
    let record: CachedSyncRecord
    let mediaKind: SpaceReleaseMediaKind
    let duration: Double
    let favorite: Bool
    let createdAt: Date?
    let precheckVerified: Bool

    var id: String { record.receipt.id }
    var bytes: Int64 { Int64(record.receipt.totalBytes) }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id &&
        lhs.mediaKind == rhs.mediaKind &&
        lhs.duration == rhs.duration &&
        lhs.favorite == rhs.favorite &&
        lhs.createdAt == rhs.createdAt &&
        lhs.precheckVerified == rhs.precheckVerified &&
        lhs.record.modificationTime == rhs.record.modificationTime &&
        lhs.record.receipt.totalBytes == rhs.record.receipt.totalBytes &&
        lhs.record.receipt.parts == rhs.record.receipt.parts
    }
}

/// Only the active scan can supply IDs for verification. Keep manual exclusions
/// for the lifetime of this release screen, even while a filter hides them.
struct SpaceReleaseSelection {
    private var excluded = Set<String>()
    private(set) var selected = Set<String>()

    mutating func refresh(_ candidates: [SpaceReleaseCandidate]) {
        selected = Set(candidates.lazy.map(\.id)).subtracting(excluded)
    }

    mutating func toggle(_ id: String) {
        if selected.remove(id) != nil {
            excluded.insert(id)
        } else {
            excluded.remove(id)
            selected.insert(id)
        }
    }

    mutating func select(_ ids: Set<String>, in candidates: [SpaceReleaseCandidate]) {
        let visible = Set(candidates.map(\.id))
        selected = ids.intersection(visible)
        excluded.formUnion(visible)
        excluded.subtract(selected)
    }
}

struct SpaceReleaseScanResult: Sendable {
    let generation: UUID
    let scope: String
    let targetId: String
    let exportEnabled: Bool
    let precheckUsed: Bool
    let filter: SpaceReleaseFilter
    let cutoff: Date?
    let scanned: Int
    let candidates: [SpaceReleaseCandidate]
    let availableYears: [Int]
    let skipBuckets: [SpaceReleaseSkipBucket]

    var totalSkipped: Int { skipBuckets.reduce(0) { $0 + $1.count } }
}

struct SpaceReleaseVerifyProgress: Sendable {
    let done: Int
    let total: Int
    let passed: Int
    let passedBytes: Int64
    let skipped: Int
    let currentLabel: String
}

struct SpaceReleaseVerifyResult: Sendable {
    let generation: UUID
    let scope: String
    let exportEnabled: Bool
    let cutoff: Date?
    let keepFavorites: Bool
    let requestedCount: Int
    let passed: [SpaceReleaseCandidate]
    let skippedBuckets: [SpaceReleaseSkipBucket]
    let stoppedEarly: Bool
    let pausedByBackground: Bool
    var remainingIDs: [String]

    var allPassed: Bool { !stoppedEarly && skippedBuckets.isEmpty && requestedCount > 0 && passed.count == requestedCount }
    var skippedCount: Int { skippedBuckets.reduce(0) { $0 + $1.count } }
    var passedBytes: Int64 { passed.reduce(0) { $0 + $1.bytes } }
    var photoCount: Int { passed.filter { $0.mediaKind == .photo }.count }
    var liveCount: Int { passed.filter { $0.mediaKind == .livePhoto }.count }
    var videoCount: Int { passed.filter { $0.mediaKind == .video }.count }
}

struct PhotoReleasePlan: Sendable {
    let scanned: Int
    let items: [CachedSyncRecord]
    let photoCount: Int
    let liveCount: Int
    let videoCount: Int
    let skipBuckets: [SpaceReleaseSkipBucket]

    var bytes: Int64 { items.reduce(0) { $0 + Int64($1.receipt.totalBytes) } }

    // Same identity as nas/receipts.mjs. A valid receipt for a different upload
    // must never supply the ingest proof for these resources.
    static func receiptID(target: String, device: String, parts: [AssetPart]) throws -> String {
        let keys = parts.map { $0.role + ":" + $0.sha256 }.sorted()
        let data = try JSONSerialization.data(withJSONObject: [target, device, keys] as [Any], options: .withoutEscapingSlashes)
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

enum PhotoReleaseError: LocalizedError {
    case expired
    case unavailable, changed, busy, background
    var errorDescription: String? {
        switch self {
        case .unavailable: "需要连接正式 NAS，并确认独立备份盘已挂载。"
        case .changed: "照片、备份目标或授权已变化，请重新检查。"
        case .expired: "本批核验时间过长，请减少选择数量后重新核验。"
        case .busy: "正在处理其他任务，请稍后重新检查。"
        case .background: "请回到前台重新检查。"
        }
    }
}

@MainActor private final class ReleaseForeground {
    private var interrupted = false
    private var observer: NSObjectProtocol?
    init() {
        #if os(iOS)
        observer = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification,
                                                           object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.interrupted = true }
        }
        #endif
    }
    func check() throws {
        guard !interrupted, UIApplication.shared.applicationState == .active else { throw PhotoReleaseError.background }
    }
    func stop() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }
}

extension UploadModel {
    @discardableResult
    static func recheckIngest(_ receipt: Receipt, client: NASClient, status: ServerStatus) async throws -> String {
        guard let id = receipt.receiptId else { throw TransferError.wrongReceipt }
        let fresh = try await client.fetchReceipt(id)
        let valid = status.exportEnabled == true
            ? ["imported", "duplicate"].contains(fresh.ingestStatus)
            : fresh.ingestStatus == "disabled"
        guard valid else { throw TransferError.ingestFailed }
        return fresh.ingestStatus
    }


    static let largeVideoSerialThresholdBytes: Int64 = 100 * 1024 * 1024
    static let verifySliceMaxCount = 16
    static let verifySliceMaxBytes: Int64 = 256 * 1024 * 1024

    static func verificationSlices<T>(_ items: [T], bytesOf: (T) -> Int64) -> [[T]] {
        var slices: [[T]] = []
        var current: [T] = []
        var currentBytes: Int64 = 0
        for item in items {
            let size = max(0, bytesOf(item))
            if size >= largeVideoSerialThresholdBytes {
                if !current.isEmpty {
                    slices.append(current)
                    current = []
                    currentBytes = 0
                }
                slices.append([item])
                continue
            }
            if !current.isEmpty && (current.count >= verifySliceMaxCount || currentBytes + size > verifySliceMaxBytes) {
                slices.append(current)
                current = []
                currentBytes = 0
            }
            current.append(item)
            currentBytes += size
        }
        if !current.isEmpty { slices.append(current) }
        return slices
    }

    private static func mediaKind(for receipt: Receipt) -> SpaceReleaseMediaKind? {
        let roles = receipt.parts.map(\.role)
        if receipt.isVideo {
            return roles == ["video"] ? .video : nil
        }
        if roles == ["photo"] { return .photo }
        if roles == ["live-photo", "live-video"] { return .livePhoto }
        return nil
    }

    private static func isValidIngest(_ ingestStatus: String?, exportEnabled: Bool) -> Bool {
        guard let ingestStatus else { return false }
        return exportEnabled ? ["imported", "duplicate"].contains(ingestStatus) : ingestStatus == "disabled"
    }

    private static func sortedSkipBuckets(from counts: [SpaceReleaseSkipReason: (count: Int, bytes: Int64)]) -> [SpaceReleaseSkipBucket] {
        counts.compactMap { reason, stat in
            stat.count > 0 ? SpaceReleaseSkipBucket(reason: reason, count: stat.count, bytes: stat.bytes) : nil
        }.sorted { a, b in
            if a.reason.sortOrder != b.reason.sortOrder { return a.reason.sortOrder < b.reason.sortOrder }
            return a.count > b.count
        }
    }

    private static func isHexSHA256(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }

    private func releaseTarget(_ client: NASClient, generation: UUID, scope: String?) async throws -> ServerStatus {
        try Task.checkCancellation()
        let status = try await client.fetchStatus()
        let current = client.scope(for: status)
        guard status.ok, !status.syntheticOnly, status.backupMounted, status.exportEnabled != nil, current.stable else {
            throw PhotoReleaseError.unavailable
        }
        guard scope == nil || scope == current.key, generation == queueGeneration,
              client.base.absoluteString == queueEndpoint, queueEndpoint == CredentialStore.loadEndpoint(),
              client.token == CredentialStore.loadToken() else { throw PhotoReleaseError.changed }
        guard [.authorized, .limited].contains(PHPhotoLibrary.authorizationStatus(for: .readWrite)) else {
            throw TransferError.permission
        }
        return status
    }

    private func releaseAsset(_ record: CachedSyncRecord, cutoff: Date?, keepFavorites: Bool = false) throws -> PHAsset {
        let receipt = record.receipt
        let asset = try Self.asset(receipt.id)
        guard let kind = Self.mediaKind(for: receipt) else { throw PhotoReleaseError.changed }
        let mediaMatches: Bool
        switch kind {
        case .video:
            mediaMatches = asset.mediaType == .video
        case .livePhoto:
            mediaMatches = asset.mediaType == .image && asset.mediaSubtypes.contains(.photoLive)
        case .photo:
            mediaMatches = asset.mediaType == .image && !asset.mediaSubtypes.contains(.photoLive)
        }
        guard mediaMatches, asset.sourceType == .typeUserLibrary,
              !asset.isHidden, asset.burstIdentifier == nil, asset.canPerform(.delete),
              (!keepFavorites || !asset.isFavorite),
              let stamp = record.modificationTime, asset.modificationDate?.timeIntervalSince1970 == stamp,
              asset.creationDate == receipt.createdAt, cutoff.map({ !receipt.retainedForSafety(since: $0) }) ?? true,
              libraryQueue[receipt.id] == nil, workers[receipt.id] == nil else { throw PhotoReleaseError.changed }
        return asset
    }

    // The receipt screen must use the same exact local version and commit guards
    // as the space manager. Resolve only the explicitly confirmed asset IDs.
    func releaseReceipts(_ receipts: [Receipt], client: NASClient, keepRecent: Bool,
                         progress: (SpaceReleaseVerifyProgress) -> Void = { _ in }) async throws -> PhotoReleasePlan {
        let ids = Set(receipts.map(\.id))
        guard !ids.isEmpty, ids.count == receipts.count, receipts.allSatisfy(\.verifiedBackup),
              let scope = receipts.first?.scope else { throw PhotoReleaseError.changed }
        let generation = queueGeneration
        let status = try await releaseTarget(client, generation: generation, scope: scope)
        guard let target = status.targetId, let exports = status.exportEnabled else { throw PhotoReleaseError.changed }
        let filter = SpaceReleaseFilter(retention: keepRecent ? .days30 : .unlimited)
        let candidates = try receipts.map { receipt -> SpaceReleaseCandidate in
            guard receipt.scope == scope, let kind = Self.mediaKind(for: receipt),
                  let cached = try store.cached(receipt.id, scope: scope),
                  cached.receipt.receiptId == receipt.receiptId, cached.receipt.parts == receipt.parts,
                  cached.receipt.createdAt == receipt.createdAt,
                  libraryQueue[receipt.id] == nil, workers[receipt.id] == nil else { throw PhotoReleaseError.changed }
            return SpaceReleaseCandidate(record: cached, mediaKind: kind, duration: 0,
                                         favorite: cached.favorite, createdAt: receipt.createdAt, precheckVerified: false)
        }
        let scan = SpaceReleaseScanResult(generation: generation, scope: scope, targetId: target,
            exportEnabled: exports, precheckUsed: false, filter: filter, cutoff: filter.retention.cutoff(now: Date()),
            scanned: ids.count, candidates: candidates, availableYears: [], skipBuckets: [])
        let result = try await verifySpaceRelease(client: client, scan: scan, selectedIDs: ids, progress: progress)
        guard result.allPassed else { throw PhotoReleaseError.changed }
        return try await commitSpaceRelease(client: client, result: result)
    }

    // Stage 1: Fast read-only preview scan (local SQLite + PhotoKit metadata pre-filter
    // + optional NAS lightweight stat precheck & batch receipt check). Zero byte hashing.
    func scanSpaceRelease(
        client: NASClient,
        filter: SpaceReleaseFilter,
        now: Date = Date(),
        progress: (Int, Int) -> Void = { _, _ in }
    ) async throws -> SpaceReleaseScanResult {
        guard !running, !preflighting, !preparingQueue, !restoreFailed else { throw PhotoReleaseError.busy }
        let generation = queueGeneration
        guard queueEndpoint == client.base.absoluteString,
              queueEndpoint == CredentialStore.loadEndpoint(),
              client.token == CredentialStore.loadToken() else { throw PhotoReleaseError.changed }
        running = true
        defer { running = false }

        let status = try await releaseTarget(client, generation: generation, scope: nil)
        guard let targetId = status.targetId, let exportEnabled = status.exportEnabled else {
            throw PhotoReleaseError.unavailable
        }
        let scope = client.scope(for: status).key
        let cutoff = filter.retention.cutoff(now: now)
        let count = try store.count(scope: scope)

        var checked = 0
        var seen = Set<String>()
        var years = Set<Int>()
        var skipCounts: [SpaceReleaseSkipReason: (count: Int, bytes: Int64)] = [:]
        var localCandidates: [SpaceReleaseCandidate] = []
        let calendar = Calendar.current

        func recordSkip(_ reason: SpaceReleaseSkipReason, bytes: Int64) {
            var cur = skipCounts[reason] ?? (0, 0)
            cur.count += 1
            cur.bytes += max(0, bytes)
            skipCounts[reason] = cur
        }

        progress(0, count)
        while checked < count {
            try Task.checkCancellation()
            let offset = checked
            let page = try await Task.detached(priority: .utility) { [store] in
                try store.historyPage(scope: scope, offset: offset)
            }.value
            guard !page.isEmpty, page.count <= count - offset else { throw PhotoReleaseError.changed }
            let assetMap = Self.fetchAssets(ids: page.map(\.receipt.id))
            for record in page {
                try Task.checkCancellation()
                let receipt = record.receipt
                let bytes = Int64(receipt.totalBytes)
                guard seen.insert(receipt.id).inserted else { throw PhotoReleaseError.changed }
                if let createdAt = receipt.createdAt {
                    years.insert(calendar.component(.year, from: createdAt))
                }

                if receipt.syntheticOnly {
                    recordSkip(.syntheticReceipt, bytes: bytes)
                } else if libraryQueue[receipt.id] != nil || workers[receipt.id] != nil {
                    recordSkip(.inUploadQueue, bytes: bytes)
                } else if !receipt.hasCompleteInventory || receipt.scope != scope ||
                            (receipt.receiptId?.isEmpty ?? true) ||
                            !receipt.parts.allSatisfy({ Self.isHexSHA256($0.sha256) && $0.bytes > 0 }) {
                    recordSkip(.incompleteOrLegacyReceipt, bytes: bytes)
                } else if let rid = receipt.receiptId,
                          (try? PhotoReleasePlan.receiptID(target: targetId, device: NASClient.deviceId, parts: receipt.parts)) != rid {
                    recordSkip(.incompleteOrLegacyReceipt, bytes: bytes)
                } else if !receipt.cleanupAllowedByAsset {
                    recordSkip(.editedOrRaw, bytes: bytes)
                } else if let kind = Self.mediaKind(for: receipt) {
                    if let asset = assetMap[receipt.id] {
                        let mediaMatches: Bool
                        switch kind {
                        case .video: mediaMatches = asset.mediaType == .video
                        case .livePhoto: mediaMatches = asset.mediaType == .image && asset.mediaSubtypes.contains(.photoLive)
                        case .photo: mediaMatches = asset.mediaType == .image && !asset.mediaSubtypes.contains(.photoLive)
                        }
                        if asset.isHidden {
                            recordSkip(.hidden, bytes: bytes)
                        } else if asset.burstIdentifier != nil {
                            recordSkip(.burst, bytes: bytes)
                        } else if asset.sourceType != .typeUserLibrary || !asset.canPerform(.delete) {
                            recordSkip(.sharedOrReadOnly, bytes: bytes)
                        } else if !mediaMatches || record.modificationTime == nil ||
                                    asset.modificationDate?.timeIntervalSince1970 != record.modificationTime ||
                                    asset.creationDate != receipt.createdAt {
                            recordSkip(.localMissingOrChanged, bytes: bytes)
                        } else if (try? Self.supportedResources(asset, requireExactCleanupPolicy: true)) == nil {
                            recordSkip(.editedOrRaw, bytes: bytes)
                        } else if let cutoff {
                            if receipt.createdAt == nil {
                                recordSkip(.unknownDate, bytes: bytes)
                            } else if receipt.retainedForSafety(since: cutoff) {
                                recordSkip(.withinRetention, bytes: bytes)
                            } else if filter.keepFavorites && asset.isFavorite {
                                recordSkip(.favorite, bytes: bytes)
                            } else if !matchesFilter(kind: kind, bytes: bytes, createdAt: receipt.createdAt, filter: filter, calendar: calendar) {
                                recordSkip(.filteredOut, bytes: bytes)
                            } else {
                                localCandidates.append(SpaceReleaseCandidate(
                                    record: record, mediaKind: kind, duration: asset.duration,
                                    favorite: asset.isFavorite, createdAt: receipt.createdAt, precheckVerified: false
                                ))
                            }
                        } else if filter.keepFavorites && asset.isFavorite {
                            recordSkip(.favorite, bytes: bytes)
                        } else if !matchesFilter(kind: kind, bytes: bytes, createdAt: receipt.createdAt, filter: filter, calendar: calendar) {
                            recordSkip(.filteredOut, bytes: bytes)
                        } else {
                            localCandidates.append(SpaceReleaseCandidate(
                                record: record, mediaKind: kind, duration: asset.duration,
                                favorite: asset.isFavorite, createdAt: receipt.createdAt, precheckVerified: false
                            ))
                        }
                    } else {
                        recordSkip(.localMissingOrChanged, bytes: bytes)
                    }
                } else {
                    recordSkip(.editedOrRaw, bytes: bytes)
                }

                checked += 1
                progress(checked, count)
            }
            await Task.yield()
        }

        var finalCandidates: [SpaceReleaseCandidate] = []
        var precheckUsed = false
        if !localCandidates.isEmpty, status.precheckSupported == true,
           let prechecks = try await client.precheckBatch(localCandidates.map { $0.record.receipt.parts }, supported: true) {
            precheckUsed = true
            let receiptIDs = localCandidates.compactMap { $0.record.receipt.receiptId }
            let statuses = try await client.fetchReceiptStatuses(receiptIDs, supported: status.receiptBatchSupported == true)
            for (candidate, verdict) in zip(localCandidates, prechecks) {
                let bytes = candidate.bytes
                if verdict.syntheticOnly {
                    recordSkip(.syntheticReceipt, bytes: bytes)
                } else if !verdict.complete || !verdict.items.allSatisfy(\.present) {
                    recordSkip(.nasOriginalMissing, bytes: bytes)
                } else if !verdict.backupPresent || !verdict.items.allSatisfy(\.backed) {
                    recordSkip(.pendingIndependentBackup, bytes: bytes)
                } else if !verdict.cleanupRoleEligible {
                    recordSkip(.editedOrRaw, bytes: bytes)
                } else {
                    let rid = candidate.record.receipt.receiptId
                    let ingest = rid.flatMap { statuses[$0] }
                    if !Self.isValidIngest(ingest, exportEnabled: exportEnabled) {
                        recordSkip(.ingestPendingOrFailed, bytes: bytes)
                    } else {
                        finalCandidates.append(SpaceReleaseCandidate(
                            record: candidate.record,
                            mediaKind: candidate.mediaKind,
                            duration: candidate.duration,
                            favorite: candidate.favorite,
                            createdAt: candidate.createdAt,
                            precheckVerified: true
                        ))
                    }
                }
            }
        } else {
            finalCandidates = localCandidates
        }

        let latest = try await releaseTarget(client, generation: generation, scope: scope)
        guard latest.exportEnabled == status.exportEnabled else { throw PhotoReleaseError.changed }

        let sortedCandidates = filter.sortCandidates(finalCandidates)
        return SpaceReleaseScanResult(
            generation: generation,
            scope: scope,
            targetId: targetId,
            exportEnabled: exportEnabled,
            precheckUsed: precheckUsed,
            filter: filter,
            cutoff: cutoff,
            scanned: checked,
            candidates: sortedCandidates,
            availableYears: years.sorted(by: >),
            skipBuckets: Self.sortedSkipBuckets(from: skipCounts)
        )
    }

    private func matchesFilter(
        kind: SpaceReleaseMediaKind,
        bytes: Int64,
        createdAt: Date?,
        filter: SpaceReleaseFilter,
        calendar: Calendar
    ) -> Bool {
        switch filter.media {
        case .all: break
        case .photos: if kind == .video { return false }
        case .videos: if kind != .video { return false }
        }
        if filter.minBytes.rawValue > 0 && bytes < filter.minBytes.rawValue { return false }
        if let targetYear = filter.year {
            guard let createdAt, calendar.component(.year, from: createdAt) == targetYear else { return false }
        }
        return true
    }

    private enum LocalHashOutcome: Sendable {
        case matched([AssetPart])
        case skipped(SpaceReleaseSkipReason)
    }

    private func hashCandidateLocally(
        _ candidate: SpaceReleaseCandidate,
        cutoff: Date?,
        keepFavorites: Bool
    ) async throws -> LocalHashOutcome {
        let record = candidate.record
        let receipt = record.receipt
        guard let asset = try? releaseAsset(record, cutoff: cutoff, keepFavorites: keepFavorites) else {
            return .skipped(.localMissingOrChanged)
        }
        let parts: [AssetPart]
        do {
            let staged = try await Self.stage(asset, allowNetwork: false, requireExactCleanupPolicy: true, hashOnly: true)
            defer { try? FileManager.default.removeItem(at: staged.dir) }
            guard staged.cleanupAllowed else { return .skipped(.editedOrRaw) }
            parts = staged.items.map(\.part)
        } catch is CancellationError {
            throw CancellationError()
        } catch TransferError.unsupported {
            return .skipped(.editedOrRaw)
        } catch TransferError.inaccessibleAsset, TransferError.changedAsset {
            return .skipped(.localMissingOrChanged)
        } catch {
            try Task.checkCancellation()
            return .skipped(.iCloudOnly)
        }
        guard parts.count == receipt.parts.count, !parts.isEmpty,
              zip(parts, receipt.parts).allSatisfy({ $0.role == $1.role && $0.bytes > 0 &&
                  $0.bytes == $1.bytes && $0.sha256 == $1.sha256 }),
              parts.reduce(0, { $0 + $1.bytes }) == receipt.totalBytes else {
            return .skipped(.hashMismatch)
        }
        return .matched(parts)
    }

    // Stage 2: Full end-to-end cryptographic verification (local streaming SHA-256 + NAS
    // dual-disk SHA-256 batch verify + receipt ingest recheck). Supports early stop & resume.
    func verifySpaceRelease(
        client: NASClient,
        scan: SpaceReleaseScanResult,
        selectedIDs: Set<String>,
        priorPassed: [SpaceReleaseCandidate] = [],
        priorSkipped: [SpaceReleaseSkipBucket] = [],
        priorRemainingIDs: [String]? = nil,
        sort: SpaceReleaseSort? = nil,
        shouldPause: @MainActor () -> (pause: Bool, background: Bool) = { (false, false) },
        progress: (SpaceReleaseVerifyProgress) -> Void = { _ in }
    ) async throws -> SpaceReleaseVerifyResult {
        guard !running, !preflighting, !preparingQueue, !restoreFailed else { throw PhotoReleaseError.busy }
        let generation = scan.generation
        guard generation == queueGeneration, queueEndpoint == client.base.absoluteString,
              queueEndpoint == CredentialStore.loadEndpoint(), client.token == CredentialStore.loadToken()
        else { throw PhotoReleaseError.changed }

        running = true
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        if keepScreenAwake { UIApplication.shared.isIdleTimerDisabled = true }
        defer {
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            running = false
        }

        let status = try await releaseTarget(client, generation: generation, scope: scan.scope)
        guard let targetId = status.targetId, targetId == scan.targetId,
              let exportEnabled = status.exportEnabled, exportEnabled == scan.exportEnabled else {
            throw PhotoReleaseError.changed
        }

        let orderedSelection = SpaceReleaseFilter(sort: sort ?? scan.filter.sort)
            .sortCandidates(scan.candidates.filter { selectedIDs.contains($0.id) })
        let alreadyPassedIDs = Set(priorPassed.map(\.id))
        // A paused verification is only valid for the same selected candidates.
        // Never carry a previous pass across an exclusion or a changed revision.
        if !priorPassed.isEmpty {
            let current = orderedSelection.filter { alreadyPassedIDs.contains($0.id) }
            let byID = Dictionary(current.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            guard alreadyPassedIDs.count == priorPassed.count, current.count == priorPassed.count,
                  priorPassed.allSatisfy({ byID[$0.id] == $0 }) else { throw PhotoReleaseError.changed }
        }
        let todo: [SpaceReleaseCandidate]
        if let priorRemainingIDs {
            let remainingSet = Set(priorRemainingIDs)
            todo = orderedSelection.filter { remainingSet.contains($0.id) && !alreadyPassedIDs.contains($0.id) }
        } else {
            todo = orderedSelection.filter { !alreadyPassedIDs.contains($0.id) }
        }
        let totalRequested = orderedSelection.count

        var passed = priorPassed
        var passedBytes = priorPassed.reduce(Int64(0)) { $0 + $1.bytes }
        var skipCounts: [SpaceReleaseSkipReason: (count: Int, bytes: Int64)] = [:]
        for bucket in priorSkipped {
            skipCounts[bucket.reason] = (bucket.count, bucket.bytes)
        }
        var skippedTotal = priorSkipped.reduce(0) { $0 + $1.count }
        var doneCount = priorPassed.count + skippedTotal

        func recordSkip(_ reason: SpaceReleaseSkipReason, bytes: Int64) {
            var cur = skipCounts[reason] ?? (0, 0)
            cur.count += 1
            cur.bytes += max(0, bytes)
            skipCounts[reason] = cur
            skippedTotal += 1
        }

        progress(SpaceReleaseVerifyProgress(
            done: doneCount, total: totalRequested, passed: passed.count,
            passedBytes: passedBytes, skipped: skippedTotal, currentLabel: ""
        ))

        let slices = Self.verificationSlices(todo, bytesOf: \.bytes)
        var processedFromTodo = 0

        for slice in slices {
            try Task.checkCancellation()
            let pauseState = shouldPause()
            if pauseState.pause {
                let remaining = Array(todo.dropFirst(processedFromTodo).map(\.id))
                return SpaceReleaseVerifyResult(
                    generation: generation, scope: scan.scope, exportEnabled: exportEnabled,
                    cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites,
                    requestedCount: totalRequested, passed: passed,
                    skippedBuckets: Self.sortedSkipBuckets(from: skipCounts),
                    stoppedEarly: true, pausedByBackground: pauseState.background, remainingIDs: remaining
                )
            }

            var locallyVerified: [(candidate: SpaceReleaseCandidate, parts: [AssetPart])] = []
            if slice.count == 1 {
                let candidate = slice[0]
                progress(SpaceReleaseVerifyProgress(
                    done: doneCount, total: totalRequested, passed: passed.count,
                    passedBytes: passedBytes, skipped: skippedTotal, currentLabel: candidate.record.receipt.label
                ))
                switch try await hashCandidateLocally(candidate, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites) {
                case .matched(let parts):
                    locallyVerified.append((candidate, parts))
                case .skipped(let reason):
                    recordSkip(reason, bytes: candidate.bytes)
                    doneCount += 1
                }
            } else {
                // Overlap PhotoKit I/O in pairs on @MainActor (safe for Swift 6 non-Sendable PHAsset).
                var idx = 0
                while idx < slice.count {
                    try Task.checkCancellation()
                    let first = slice[idx]
                    let second = idx + 1 < slice.count ? slice[idx + 1] : nil
                    progress(SpaceReleaseVerifyProgress(
                        done: doneCount, total: totalRequested, passed: passed.count,
                        passedBytes: passedBytes, skipped: skippedTotal, currentLabel: first.record.receipt.label
                    ))
                    async let firstResult = hashCandidateLocally(first, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites)
                    let r2: LocalHashOutcome?
                    if let second {
                        r2 = try await hashCandidateLocally(second, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites)
                    } else { r2 = nil }
                    let r1 = try await firstResult
                    switch r1 {
                    case .matched(let parts): locallyVerified.append((first, parts))
                    case .skipped(let reason): recordSkip(reason, bytes: first.bytes); doneCount += 1
                    }
                    if let second, let r2 {
                        switch r2 {
                        case .matched(let parts): locallyVerified.append((second, parts))
                        case .skipped(let reason): recordSkip(reason, bytes: second.bytes); doneCount += 1
                        }
                    }
                    idx += second == nil ? 1 : 2
                }
            }

            if !locallyVerified.isEmpty {
                try Task.checkCancellation()
                let receiptIDs = locallyVerified.compactMap { $0.candidate.record.receipt.receiptId }
                let remoteStatuses = try await client.fetchReceiptStatuses(
                    receiptIDs,
                    supported: status.receiptBatchSupported == true
                )
                let verdicts = try await client.verifyBatch(
                    locallyVerified.map(\.parts),
                    supported: status.verifyBatchSupported == true
                )
                guard verdicts.count == locallyVerified.count else { throw TransferError.wrongReceipt }

                for (entry, verdict) in zip(locallyVerified, verdicts) {
                    let candidate = entry.candidate
                    let receipt = candidate.record.receipt
                    let bytes = candidate.bytes
                    let rid = receipt.receiptId ?? ""
                    let expectedRID = try? PhotoReleasePlan.receiptID(
                        target: targetId, device: NASClient.deviceId, parts: receipt.parts
                    )
                    if expectedRID != rid {
                        recordSkip(.incompleteOrLegacyReceipt, bytes: bytes)
                    } else if verdict.syntheticOnly {
                        recordSkip(.syntheticReceipt, bytes: bytes)
                    } else if !verdict.complete || verdict.items.count != entry.parts.count || !verdict.items.allSatisfy(\.present) {
                        recordSkip(.nasOriginalMissing, bytes: bytes)
                    } else if !verdict.backupVerified || !verdict.items.allSatisfy(\.backed) {
                        recordSkip(.pendingIndependentBackup, bytes: bytes)
                    } else if !verdict.cleanupEligible {
                        recordSkip(.editedOrRaw, bytes: bytes)
                    } else if !Self.isValidIngest(remoteStatuses[rid], exportEnabled: exportEnabled) {
                        recordSkip(.ingestPendingOrFailed, bytes: bytes)
                    } else if (try? releaseAsset(candidate.record, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites)) == nil {
                        recordSkip(.localMissingOrChanged, bytes: bytes)
                    } else {
                        passed.append(candidate)
                        passedBytes += bytes
                    }
                    doneCount += 1
                }
            }

            processedFromTodo += slice.count
            progress(SpaceReleaseVerifyProgress(
                done: doneCount, total: totalRequested, passed: passed.count,
                passedBytes: passedBytes, skipped: skippedTotal, currentLabel: ""
            ))
            await Task.yield()
        }

        let latest = try await releaseTarget(client, generation: generation, scope: scan.scope)
        guard latest.exportEnabled == status.exportEnabled else { throw PhotoReleaseError.changed }

        return SpaceReleaseVerifyResult(
            generation: generation, scope: scan.scope, exportEnabled: exportEnabled,
            cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites,
            requestedCount: totalRequested, passed: passed,
            skippedBuckets: Self.sortedSkipBuckets(from: skipCounts),
            stoppedEarly: false, pausedByBackground: false, remainingIDs: []
        )
    }

    // Final Commit: Re-validates foreground, NAS target mount, and every local revision
    // before issuing one exact SystemPhotoRemoval.delete call.
    func commitSpaceRelease(client: NASClient, result: SpaceReleaseVerifyResult) async throws -> PhotoReleasePlan {
        guard !running, !preflighting, !preparingQueue, !restoreFailed else { throw PhotoReleaseError.busy }
        guard !result.passed.isEmpty else {
            return PhotoReleasePlan(
                scanned: result.requestedCount, items: [], photoCount: 0, liveCount: 0, videoCount: 0,
                skipBuckets: result.skippedBuckets
            )
        }
        guard UIApplication.shared.applicationState == .active else { throw PhotoReleaseError.background }

        running = true
        defer { running = false }

        let foreground = ReleaseForeground()
        defer { foreground.stop() }
        let latest = try await releaseTarget(client, generation: result.generation, scope: result.scope)
        guard let target = latest.targetId, latest.exportEnabled == result.exportEnabled,
              Set(result.passed.map(\.id)).count == result.passed.count else { throw PhotoReleaseError.changed }

        // A paused/resumed review may span days. Never reuse its remote proofs.
        // Bound the age of the oldest *new* proof, not the end of the whole job.
        var oldestProof: ContinuousClock.Instant?
        for slice in Self.verificationSlices(result.passed, bytesOf: \.bytes) {
            try Task.checkCancellation()
            try foreground.check()
            let ids = try slice.map { candidate -> String in
                let receipt = candidate.record.receipt
                guard receipt.hasCompleteInventory, receipt.cleanupAllowedByAsset, !receipt.syntheticOnly,
                      receipt.scope == result.scope, let id = receipt.receiptId,
                      id == (try PhotoReleasePlan.receiptID(target: target, device: NASClient.deviceId, parts: receipt.parts))
                else { throw PhotoReleaseError.changed }
                return id
            }
            let proofs = try await client.verifyBatch(slice.map(\.record.receipt.parts), supported: latest.verifyBatchSupported == true)
            if oldestProof == nil { oldestProof = .now }
            let states = try await client.fetchReceiptStatuses(ids, supported: latest.receiptBatchSupported == true)
            guard proofs.count == slice.count else { throw PhotoReleaseError.changed }
            for (index, proof) in proofs.enumerated() {
                let parts = slice[index].record.receipt.parts
                guard !proof.syntheticOnly, proof.complete, proof.backupVerified, proof.cleanupEligible,
                      proof.items.count == parts.count,
                      zip(proof.items, parts).allSatisfy({ $0.present && $0.backed && $0.sha256 == $1.sha256 && $0.role == $1.role }),
                      Self.isValidIngest(states[ids[index]], exportEnabled: result.exportEnabled)
                else { throw PhotoReleaseError.changed }
            }
        }
        let final = try await releaseTarget(client, generation: result.generation, scope: result.scope)
        guard final.exportEnabled == result.exportEnabled, final.targetId == target else { throw PhotoReleaseError.changed }

        var local: [LocalPhoto] = []
        local.reserveCapacity(result.passed.count)
        for candidate in result.passed {
            let record = candidate.record
            guard libraryQueue[candidate.id] == nil, workers[candidate.id] == nil else { throw PhotoReleaseError.changed }
            let asset = try releaseAsset(record, cutoff: result.cutoff, keepFavorites: result.keepFavorites)
            _ = try Self.supportedResources(asset, requireExactCleanupPolicy: true)
            local.append(LocalPhoto(
                id: record.receipt.id,
                date: asset.creationDate ?? .distantPast,
                modified: record.modificationTime,
                video: asset.mediaType == .video,
                live: asset.mediaSubtypes.contains(.photoLive),
                duration: asset.duration,
                favorite: asset.isFavorite
            ))
        }

        try Task.checkCancellation()
        guard UIApplication.shared.applicationState == .active else { throw PhotoReleaseError.background }
        try foreground.check()
        guard let oldestProof, oldestProof.duration(to: .now) < .seconds(600) else { throw PhotoReleaseError.expired }
        try await SystemPhotoRemoval.delete(local)

        let removed = Set(local.map(\.id))
        results.removeAll { removed.contains($0.id) }
        rebuildIndexes()

        let photoCount = result.photoCount
        let liveCount = result.liveCount
        let videoCount = result.videoCount
        var parts: [String] = []
        if photoCount > 0 { parts.append("\(photoCount) 张照片") }
        if liveCount > 0 { parts.append("\(liveCount) 张实况") }
        if videoCount > 0 { parts.append("\(videoCount) 段视频") }
        let detail = parts.isEmpty ? "\(removed.count) 项" : parts.joined(separator: "、")
        message = "已从系统照片移除 \(detail)，NAS 原件已保留。"
        await refreshLibrary(requestAccess: false)

        return PhotoReleasePlan(
            scanned: result.requestedCount,
            items: result.passed.map(\.record),
            photoCount: photoCount,
            liveCount: liveCount,
            videoCount: videoCount,
            skipBuckets: result.skippedBuckets
        )
    }
}

struct PhotoSpaceSummary: Sendable {
    enum Stage: Sendable { case preview, finished }

    let stage: Stage
    let count: Int
    let totalMatchedCount: Int
    let skipped: Int
    let estimatedBytes: Int64
    let photoCount: Int
    let liveCount: Int
    let videoCount: Int
    let skipBuckets: [SpaceReleaseSkipBucket]
    let precheckUsed: Bool
    let stoppedEarly: Bool

    init(_ plan: PhotoReleasePlan, stage: Stage, precheckUsed: Bool = true, stoppedEarly: Bool = false) {
        self.stage = stage
        count = plan.items.count
        totalMatchedCount = plan.items.count
        skipped = max(0, plan.scanned - count)
        estimatedBytes = plan.bytes
        photoCount = plan.photoCount
        liveCount = plan.liveCount
        videoCount = plan.videoCount
        skipBuckets = plan.skipBuckets
        self.precheckUsed = precheckUsed
        self.stoppedEarly = stoppedEarly
    }

    init(scan: SpaceReleaseScanResult, selectedIDs: Set<String>) {
        stage = .preview
        let chosen = scan.candidates.filter { selectedIDs.contains($0.id) }
        count = chosen.count
        totalMatchedCount = scan.candidates.count
        skipped = scan.totalSkipped
        estimatedBytes = chosen.reduce(0) { $0 + $1.bytes }
        photoCount = chosen.filter { $0.mediaKind == .photo }.count
        liveCount = chosen.filter { $0.mediaKind == .livePhoto }.count
        videoCount = chosen.filter { $0.mediaKind == .video }.count
        skipBuckets = scan.skipBuckets
        precheckUsed = scan.precheckUsed
        stoppedEarly = false
    }

    var moved: Bool { stage == .finished && count > 0 }

    private var subjectUnit: String {
        if videoCount > 0 && photoCount == 0 && liveCount == 0 { return "\(count) 段视频" }
        if videoCount == 0 && liveCount == 0 && photoCount > 0 { return "\(count) 张照片" }
        return "\(count) 项原件"
    }

    var title: String {
        if moved { return "已将 \(subjectUnit)移入「最近删除」" }
        if stage == .finished { return "复核后没有符合条件的原件" }
        if totalMatchedCount == 0 { return "暂无可释放的原件" }
        if count == 0 { return "已取消全部勾选（共 \(totalMatchedCount) 项可释放）" }
        return precheckUsed ? "可释放 \(subjectUnit)" : "已预筛 \(subjectUnit)（待完整核验）"
    }

    // Device-wide free space changes independently of this batch.
    var actualStatus: String {
        if moved { return "无法单独测量" }
        return count == 0 ? "未移除原件" : "尚未移除"
    }

    var detail: String {
        if stage == .finished {
            let extra = stoppedEarly ? "（已按中途已核验结果执行）" : ""
            return "本次复核跳过 \(skipped) 项\(extra)。NAS 原件已保留。"
        }
        if count < totalMatchedCount {
            return "已选 \(count) / \(totalMatchedCount) 项 · 跳过 \(skipped) 条记录。"
        }
        return "已检查 \(totalMatchedCount + skipped) 条备份记录，跳过 \(skipped) 条。"
    }
}
