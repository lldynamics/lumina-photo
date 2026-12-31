import Foundation
import CryptoKit
import Observation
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
        case .days7: String(localized: "最近 7 天")
        case .days14: String(localized: "最近 14 天")
        case .days30: String(localized: "最近 30 天")
        case .days60: String(localized: "最近 60 天")
        case .days90: String(localized: "最近 90 天")
        case .days180: String(localized: "最近 180 天")
        case .days365: String(localized: "最近 1 年")
        case .unlimited: String(localized: "不限制")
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
        case .any: String(localized: "不限")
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
    case localReadFailed
    case hashMismatch

    var id: String { rawValue }

    var group: SpaceReleaseSkipGroup {
        switch self {
        case .withinRetention, .unknownDate, .favorite, .filteredOut: .protection
        case .pendingIndependentBackup, .ingestPendingOrFailed, .nasOriginalMissing,
             .incompleteOrLegacyReceipt, .syntheticReceipt, .inUploadQueue: .backup
        case .editedOrRaw, .burst, .hidden, .sharedOrReadOnly: .policy
        case .localMissingOrChanged, .iCloudOnly, .localReadFailed, .hashMismatch: .local
        }
    }

    var title: String {
        switch self {
        case .withinRetention: String(localized: "保留期内")
        case .unknownDate: String(localized: "拍摄日期不明（已保护）")
        case .favorite: String(localized: "已收藏（已保护）")
        case .filteredOut: String(localized: "不符合当前筛选条件")
        case .editedOrRaw: String(localized: "已编辑、RAW 或特殊格式")
        case .burst: String(localized: "连拍照片")
        case .hidden: String(localized: "隐藏项目")
        case .sharedOrReadOnly: String(localized: "共享图库或不可删除")
        case .pendingIndependentBackup: String(localized: "尚未同步到独立备份盘")
        case .ingestPendingOrFailed: String(localized: "网页入库处理中或失败")
        case .nasOriginalMissing: String(localized: "NAS 主存储原件缺失或大小不符")
        case .incompleteOrLegacyReceipt: String(localized: "旧版或不完整回执")
        case .syntheticReceipt: String(localized: "测试回执（不可清理）")
        case .inUploadQueue: String(localized: "正在上传队列中")
        case .localMissingOrChanged: String(localized: "本机已删除、修改或无权访问")
        case .localReadFailed: String(localized: "本机原件读取失败")
        case .iCloudOnly: String(localized: "仅存于 iCloud（未下载原件）")
        case .hashMismatch: String(localized: "本机原件指纹与回执不一致")
        }
    }

    var detail: String {
        switch self {
        case .withinRetention: String(localized: "拍摄时间在当前保留天数内，可调短保留期后再释放。")
        case .unknownDate: String(localized: "开启保留期时自动保护无拍摄日期的原件，防止误删。")
        case .favorite: String(localized: "已开启「保留收藏项目」，可在下方关闭保护开关。")
        case .filteredOut: String(localized: "因媒体类型、最小体积或拍摄年份筛选未纳入。")
        case .editedOrRaw: String(localized: "仅支持备份，不支持自动释放，以免丢失编辑历史或 RAW 组合。")
        case .burst: String(localized: "连拍组不参与自动释放，请在相册中挑选后再处理。")
        case .hidden: String(localized: "系统隐藏相簿中的项目默认不参与释放。")
        case .sharedOrReadOnly: String(localized: "非本机个人图库或系统不允许移除的项目。")
        case .pendingIndependentBackup: String(localized: "主存储已有文件，但独立备份盘尚未同步完成，请等待备份任务完成。")
        case .ingestPendingOrFailed: String(localized: "收件箱尚未完成入库或入库失败，请在「回执与高级核验」检查。")
        case .nasOriginalMissing: String(localized: "NAS 主存储未找到对应大小原件，请重新备份后再释放。")
        case .incompleteOrLegacyReceipt: String(localized: "缺少完整资源清单或非本设备回执，需重新备份。")
        case .syntheticReceipt: String(localized: "测试接收器生成的回执永不授予清理资格。")
        case .inUploadQueue: String(localized: "当前正在排队或上传中，等待完成后再释放。")
        case .localMissingOrChanged: String(localized: "系统相册中已移除、被编辑过或未授予访问权限。")
        case .localReadFailed: String(localized: "无法读取本机原件，已跳过。请在系统相册中检查文件后重试。")
        case .iCloudOnly: String(localized: "未下载到本地，不会为清理主动拉取 iCloud 原件。")
        case .hashMismatch: String(localized: "本机实时校验摘要与备份回执不符，已安全跳过。")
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
        case .localReadFailed: 18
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

struct SpaceReleaseTotals: Equatable, Sendable {
    private(set) var bytes: Int64 = 0
    private(set) var photos = 0
    private(set) var live = 0
    private(set) var videos = 0
    var count: Int { photos + live + videos }

    fileprivate mutating func update(_ item: SpaceReleaseCandidate, adding: Bool) {
        let change = adding ? 1 : -1
        bytes += Int64(change) * item.bytes
        switch item.mediaKind {
        case .photo: photos += change
        case .livePhoto: live += change
        case .video: videos += change
        }
    }
}

/// Only the active scan can supply IDs for verification. Keep manual exclusions
/// for the lifetime of this release screen, even while a filter hides them.
@MainActor @Observable final class SpaceReleaseSelection {
    private struct ListIndex: Sendable {
        let items: [SpaceReleaseCandidate]
        let order: SpaceReleaseSort
        var positions = [String: Int]()
        var videos = Set<String>()

        init(_ items: [SpaceReleaseCandidate], order: SpaceReleaseSort) {
            self.items = items
            self.order = order
            positions.reserveCapacity(items.count)
            for (index, item) in items.enumerated() {
                positions[item.id] = index
                if item.mediaKind == .video { videos.insert(item.id) }
            }
        }
    }

    @ObservationIgnored private var excluded = Set<String>()
    @ObservationIgnored private var revision = UUID()
    @ObservationIgnored private var sortTicket = 0
    private var list = ListIndex([], order: .largestFirst)
    private(set) var selected = Set<String>()
    private(set) var totals = SpaceReleaseTotals()
    var ordered: [SpaceReleaseCandidate] { list.items }
    var videoIDs: Set<String> { list.videos }
    func index(of id: String) -> Int? { list.positions[id] }

    private nonisolated static func prepare(_ candidates: [SpaceReleaseCandidate], order: SpaceReleaseSort,
                                            excluding: Set<String>) -> (ListIndex, Set<String>, SpaceReleaseTotals) {
        let list = ListIndex(candidates, order: order)
        var ids = Set<String>()
        ids.reserveCapacity(candidates.count)
        var totals = SpaceReleaseTotals()
        for item in candidates where !excluding.contains(item.id) && ids.insert(item.id).inserted {
            totals.update(item, adding: true)
        }
        return (list, ids, totals)
    }

    func refresh(_ candidates: [SpaceReleaseCandidate], order: SpaceReleaseSort = .largestFirst) {
        revision = UUID()
        (list, selected, totals) = Self.prepare(candidates, order: order, excluding: excluded)
    }

    func load(_ scan: SpaceReleaseScanResult) async {
        let token = UUID()
        revision = token
        let next = await Task.detached(priority: .userInitiated) { [excluded] in
            Self.prepare(scan.candidates, order: scan.filter.sort, excluding: excluded)
        }.value
        guard !Task.isCancelled, revision == token else { return }
        // A sort that started during preparation still holds the old items.
        sortTicket &+= 1
        (list, selected, totals) = next
    }

    // A late sort cannot replace a newer scan, and selection may change while
    // sorting. Only the order and position lookup are replaced here.
    func reorder(_ order: SpaceReleaseSort) async {
        sortTicket &+= 1
        let ticket = sortTicket
        guard order != list.order else { return }
        let token = revision
        let result = await Task.detached(priority: .userInitiated) { [items = list.items] in
            ListIndex(SpaceReleaseFilter(sort: order).sortCandidates(items), order: order)
        }.value
        guard !Task.isCancelled, revision == token, ticket == sortTicket else { return }
        list = result
    }

    func toggle(_ id: String) {
        guard let index = list.positions[id] else { return }
        let adding = selected.remove(id) == nil
        if adding {
            excluded.remove(id)
            selected.insert(id)
        } else {
            excluded.insert(id)
        }
        totals.update(list.items[index], adding: adding)
    }

    func select(_ ids: Set<String>) {
        var next = Set<String>()
        var summary = SpaceReleaseTotals()
        for item in list.items {
            if ids.contains(item.id) {
                excluded.remove(item.id)
                if next.insert(item.id).inserted { summary.update(item, adding: true) }
            } else {
                excluded.insert(item.id)
            }
        }
        selected = next
        totals = summary
    }
}

struct SpaceReleaseScanResult: Sendable {
    let reviewID = UUID()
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

enum SpaceReleaseScanProgress: Equatable, Sendable {
    case connecting
    // Reading and checking alternate for each page. Keep both counters cumulative.
    case local(read: Int, checked: Int, total: Int, eligible: Int)
    case precheck(done: Int, total: Int)
    case receipts(done: Int, total: Int)
    case finishing
}

struct SpaceReleaseVerifyProgress: Sendable {
    let done: Int
    let total: Int
    let passed: Int
    let passedBytes: Int64
    let skipped: Int
    let currentLabel: String
    let startedAt: ContinuousClock.Instant
    let verifiedThisRun: Int64
    let remainingBytes: Double

    // Measure only newly passed bytes, never skips or previous sessions. A
    // large video should contribute more to the estimate than a thumbnail.
    func estimate(at now: ContinuousClock.Instant = .now) -> (bytesPerSecond: Double, seconds: Int)? {
        let time = startedAt.duration(to: now).components
        let elapsed = Double(time.seconds) + Double(time.attoseconds) / 1e18
        guard elapsed >= 1, verifiedThisRun > 0, done < total, remainingBytes > 0 else { return nil }
        let rate = Double(verifiedThisRun) / elapsed
        guard let seconds = Int(exactly: (remainingBytes / rate).rounded(.up)) else { return nil }
        return (rate, seconds)
    }
}

enum SpaceReleaseCommitProgress: Equatable, Sendable {
    case checkingTarget
    case verifying(batch: Int, batches: Int, done: Int, total: Int)
    case checkingOriginals(count: Int)
    case systemConfirmation(count: Int)
    case refreshing
}

struct SpaceReleaseVerifyResult: Sendable {
    let generation: UUID
    let scope: String
    let exportEnabled: Bool
    let cutoff: Date?
    let keepFavorites: Bool
    let reviewID: UUID
    let requestedIDs: Set<String>
    let passed: [SpaceReleaseCandidate]
    let skippedBuckets: [SpaceReleaseSkipBucket]
    let stoppedEarly: Bool
    let pausedByBackground: Bool
    let remainingIDs: [String]

    var requestedCount: Int { requestedIDs.count }
    var allPassed: Bool {
        !stoppedEarly && skippedBuckets.isEmpty && remainingIDs.isEmpty && requestedCount > 0 &&
        passed.count == requestedCount && Set(passed.map(\.id)) == requestedIDs
    }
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
    var cacheRefreshFailed = false

    var bytes: Int64 { items.reduce(0) { $0 + Int64($1.receipt.totalBytes) } }

    // Same identity as nas/receipts.mjs. A valid receipt for a different upload
    // must never supply the ingest proof for these resources.
    static func receiptID(target: String, device: String, parts: [AssetPart], owner: String? = nil) throws -> String {
        let keys = parts.map { $0.role + ":" + $0.sha256 }.sorted()
        var identity: [Any] = [target, device, keys]
        if let owner { identity.append(owner) }
        let data = try JSONSerialization.data(withJSONObject: identity, options: .withoutEscapingSlashes)
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    // A new pairing can collide with an earlier receipt for the same local
    // device. Only the current credential can supply the fourth identity field.
    static func accepts(_ id: String?, target: String, device: String, parts: [AssetPart], owner: String?) -> Bool {
        guard let id else { return false }
        if id == (try? receiptID(target: target, device: device, parts: parts)) { return true }
        guard let owner else { return false }
        return id == (try? receiptID(target: target, device: device, parts: parts, owner: owner))
    }
}

extension NASClient {
    // Authentication, expiry and receipt access are enforced by the receiver.
    // An opaque master token has no device-specific identity.
    var pairingOwner: String? {
        let fields = token.split(separator: ".", maxSplits: 4, omittingEmptySubsequences: false)
        guard (fields.count == 4 && fields[0] == "lb1") ||
              (fields.count == 5 && fields[0] == "lb2" && fields[3].utf8.count == 13 &&
               fields[3].utf8.allSatisfy({ (48...57).contains($0) })),
              fields[2] == "iPhone" || fields[2] == "iPad",
              fields[1].utf8.count == 32,
              fields[1].utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let signature = fields.last, AssetPart.hasDigestFormat(String(signature)) else { return nil }
        return String(fields[1])
    }

    @MainActor func acceptsReceipt(_ receipt: Receipt, target: String) -> Bool {
        PhotoReleasePlan.accepts(receipt.receiptId, target: target, device: Self.deviceId, parts: receipt.parts, owner: pairingOwner)
    }
}

enum PhotoReleaseError: LocalizedError {
    case expired
    case unavailable, changed, busy, background
    var errorDescription: String? {
        switch self {
        case .unavailable: String(localized: "需要连接正式 NAS，并确认独立备份盘已挂载。")
        case .changed: String(localized: "照片、备份目标或授权已变化，请重新检查。")
        case .expired: String(localized: "本批核验时间过长，请减少选择数量后重新核验。")
        case .busy: String(localized: "正在处理其他任务，请稍后重新检查。")
        case .background: String(localized: "请回到前台重新检查。")
        }
    }
}
