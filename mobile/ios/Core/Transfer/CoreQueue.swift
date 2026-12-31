import Foundation
import CryptoKit

struct AssetPart: Codable, Equatable, Sendable {
    var sha256: String
    var bytes: Int
    var role: String
    var filename: String?

    nonisolated static func hasDigestFormat(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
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

struct AssetUploadTarget: Codable, Sendable {
    var id: String
    var albumName: String?
    var albumPaths: [String] = []
    // Legacy queues never captured this choice. Default to excluding hidden assets.
    var omitHidden: Bool?
    // Direct backup must still refer to the displayed version after a queue restart.
    struct Selection: Codable, Sendable {
        let modified: TimeInterval?
        let scope: String?
    }
    var selection: Selection?
    var excludesHidden: Bool { omitHidden ?? true }

    var paths: [String] {
        Array(Set(albumPaths.isEmpty ? [albumName].compactMap { $0 } : albumPaths)).sorted()
    }
}

struct SelectionReview: Sendable {
    var targets: [AssetUploadTarget] = []
    var unreadable = 0
    var excluded = 0
    var selected: Int { targets.count + excluded + unreadable }
    var eligible: Bool { unreadable == 0 && !targets.isEmpty }

    func needsConfirmation(approved: [String]?) -> Bool {
        guard eligible else { return false }
        if let approved { return approved != targets.map(\.id) }
        return excluded > 0
    }

    var summary: String {
        String(localized: "已选 \(selected) 项 · 无法读取 \(unreadable) 项 · 按条件排除 \(excluded) 项 · 可上传 \(targets.count) 项")
    }
}

struct Receipt: Identifiable, Codable, Sendable {
    var id: String
    var label: String
    var parts: [AssetPart]
    var totalBytes: Int
    var reused: Bool
    var fromLocalCache: Bool
    var cleanupAllowedByAsset: Bool
    var backupVerified: Bool
    var serverEligible: Bool
    var syntheticOnly: Bool
    var ingestStatus: String
    var receiptId: String?
    var createdAt: Date?
    var isVideo: Bool
    var scope: String
    var remoteChecked: Bool?
    var lastVerified: Date?

    // Old backup-only receipts could omit editing bases. Only exact cleanup sets
    // from that version were guaranteed to include every PhotoKit resource.
    var resourceCount: Int?
    var automaticID: String?
    var omitHidden: Bool?
    // Older receipts have no proof of a bound, export-aware verification.
    var releaseProofAt: Date?
    // Public device ID from the pairing. Never store its credential or signature.
    var pairingOwner: String?
    // Subtract from the declared total so a damaged row cannot overflow a sum.
    var hasConsistentSizes: Bool {
        guard totalBytes > 0 else { return false }
        var remaining = totalBytes
        for part in parts {
            guard part.bytes > 0, part.bytes <= remaining else { return false }
            remaining -= part.bytes
        }
        return remaining == 0
    }

    var hasValidParts: Bool {
        hasConsistentSizes && parts.allSatisfy { part in
            part.sha256.utf8.count == 64 && part.sha256.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        }
    }

    var hasEditAttachment: Bool { parts.contains { $0.role == "sidecar" } }

    var hasCompleteInventory: Bool {
        guard hasValidParts else { return false }
        if hasEditAttachment {
            return resourceCount == 4 && parts.count == 4 &&
                Set(parts.map(\.role)) == ["photo", "adjusted-photo", "adjustment-data", "sidecar"]
        }
        return resourceCount.map { $0 == parts.count } ?? cleanupAllowedByAsset
    }

    // A cached receipt can have the right count but a different editing resource.
    func matchesResourceRoles(_ roles: [String]) -> Bool {
        parts.count == roles.count && hasCompleteInventory && parts.map(\.role).sorted() == roles.sorted()
    }

    var originalStatus: String {
        if ingestStatus == "failed" { return "需要重新核对" }
        if !hasCompleteInventory { return "资源完整性未确认" }
        if fromLocalCache && remoteChecked != true { return "仅有历史记录" }
        return "已核验"
    }

    var resourceSummary: String {
        guard hasCompleteInventory else {
            if let resourceCount { return "已记录 \(parts.count) / \(resourceCount) 个资源，清单不完整。请重新备份。" }
            return "旧回执仅记录了 \(parts.count) 个资源，可能不完整。请重新备份。"
        }
        let names = ["adjustment-base-photo": "编辑基底照片", "adjustment-base-video": "编辑基底视频",
                     "adjustment-base-paired-video": "实况编辑基底视频", "adjustment-data": "编辑参数", "sidecar": "编辑附件",
                     "adjusted-photo": "编辑后照片", "adjusted-video": "编辑后视频", "raw-photo": "备用原片",
                     "live-photo": "实况原片", "live-video": "实况视频", "photo": "原片", "video": "原视频"]
        return "\(parts.count) 个资源 · " + parts.map { names[$0.role] ?? $0.role }.joined(separator: "、")
    }

    var independentlyBacked: Bool {
        hasCompleteInventory && backupVerified && !syntheticOnly && (!fromLocalCache || remoteChecked == true) &&
            ["disabled", "imported", "duplicate"].contains(ingestStatus)
    }

    func retainedForSafety(since cutoff: Date) -> Bool {
        guard let createdAt else { return true }
        return createdAt >= cutoff
    }

    var verifiedBackup: Bool {
        hasCompleteInventory && !hasEditAttachment && !fromLocalCache && !syntheticOnly && cleanupAllowedByAsset && backupVerified && serverEligible &&
            ["disabled", "imported", "duplicate"].contains(ingestStatus)
    }

    func releaseStatus(retainingSince cutoff: Date?) -> String {
        if syntheticOnly { return "测试回执，不可清理" }
        if fromLocalCache { return "先复核本机原件" }
        guard verifiedBackup else { return "保留本机原件" }
        if let cutoff, retainedForSafety(since: cutoff) { return "按保留规则跳过" }
        return "可申请释放，仍需复核"
    }

    func cachedCopy() -> Receipt {
        var value = self
        value.fromLocalCache = true
        value.remoteChecked = false
        value.reused = true
        value.backupVerified = false
        value.serverEligible = false
        value.releaseProofAt = nil
        return value
    }
}

struct CachedSyncRecord: Codable, Sendable {
    var modificationTime: TimeInterval?
    var albumPaths: [String]
    var favorite: Bool
    var syncedAt: Date
    var receipt: Receipt

    // The same receiver and target can outlive a pairing. A device credential
    // must recheck legacy rows that predate ownership tracking.
    func isFromPairing(_ owner: String?) -> Bool { receipt.pairingOwner == owner }

    func matches(time: TimeInterval?, paths: [String], favorite: Bool, scope: String) -> Bool {
        guard let time, modificationTime == time, self.favorite == favorite,
              albumPaths == paths, receipt.scope == scope, receipt.hasCompleteInventory else { return false }
        return ["disabled", "imported", "duplicate"].contains(receipt.ingestStatus)
    }
}

enum QueueState: String, Codable, Sendable {
    case waiting, active, paused, failed
}

struct QueueEntry: Identifiable, Codable, Sendable {
    var target: AssetUploadTarget
    var label: String
    var state: QueueState = .waiting
    var reason: String?
    var scope: String?
    var automaticID: String?
    var forceReverify = false
    var id: String { target.id }

    func belongsToAutomaticPlan(_ identity: String?, scope expected: String) -> Bool {
        guard let identity, !identity.isEmpty, !expected.isEmpty else { return false }
        return automaticID == identity && scope == expected
    }

    var recoverable: QueueEntry {
        var item = self
        // An in-flight item from a previous process must re-check server state.
        if state == .active {
            item.state = .waiting
            item.forceReverify = true
        }
        return item
    }
}

enum QueueFilter: String, CaseIterable, Identifiable {
    case all = "全部", waiting = "等待上传", active = "上传中", paused = "已暂停", failed = "上传失败"
    var id: String { rawValue }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }

    static func category(_ item: QueueEntry) -> Self {
        switch item.state {
        case .waiting: .waiting
        case .active: .active
        case .paused: .paused
        case .failed: .failed
        }
    }

    func matches(_ item: QueueEntry) -> Bool { self == .all || self == Self.category(item) }
}

// The slice's absolute indices stay valid when a worker completes at the
// front. Keep category positions in queue order, even for very sparse states.
struct IndexedUploadQueue: RandomAccessCollection, Sendable {
    private var rows: ArraySlice<QueueEntry>
    private var positions = [QueueFilter: IndexSet]()
    private var offsets = [String: Int]()
    private(set) var states = [String: QueueState]()
    var startIndex: Int { rows.startIndex }
    var endIndex: Int { rows.endIndex }

    init(_ entries: [QueueEntry] = []) {
        rows = entries[...]
        offsets.reserveCapacity(entries.count)
        states.reserveCapacity(entries.count)
        for i in rows.indices { addIndex(at: i) }
    }

    subscript(index: Int) -> QueueEntry {
        get { rows[index] }
        set {
            let old = rows[index]
            precondition(newValue.id == old.id)
            rows[index] = newValue
            if newValue.state != old.state {
                positions[.category(old)]?.remove(index)
                positions[.category(newValue), default: []].insert(index)
                states[newValue.id] = newValue.state
            }
        }
    }

    func position(of id: String) -> Int? { offsets[id] }

    func count(_ filter: QueueFilter) -> Int {
        filter == .all ? count : positions[filter]?.count ?? 0
    }

    // Non-UI consumers (scheduler, retry and failure summary) transform just
    // their category without materializing a second array of large entries.
    func entries(matching filter: QueueFilter) -> some Collection<QueueEntry> {
        let indices = filter == .all ? IndexSet(integersIn: rows.indices) : positions[filter] ?? []
        return indices.lazy.map { [rows] in rows[$0] }
    }

    func page(_ filter: QueueFilter, limit: Int) -> [QueueEntry] {
        guard limit > 0 else { return [] }
        if filter == .all { return Array(rows.prefix(limit)) }
        return Array(entries(matching: filter).prefix(limit))
    }

    func nextWaiting(in ids: Set<String>) -> Int? {
        positions[.waiting]?.first { ids.contains(rows[$0].id) }
    }

    private mutating func addIndex(at i: Int) {
        let item = rows[i]
        positions[.category(item), default: []].insert(i)
        offsets[item.id] = i
        states[item.id] = item.state
    }

    mutating func append(_ item: QueueEntry) {
        rows.append(item)
        addIndex(at: rows.endIndex - 1)
    }

    // Match the scheduler's swap-and-pop removal without shifting every row.
    // Periodically compact the ArraySlice so completed prefixes do not retain
    // tens of thousands of entries in RAM on large libraries.
    mutating func complete(at index: Int) {
        let first = rows.startIndex, item = rows[index]
        positions[.category(item)]?.remove(index)
        offsets[item.id] = nil
        states[item.id] = nil
        if index != first {
            let moved = rows[first]
            positions[.category(moved)]?.remove(first)
            rows.swapAt(first, index)
            addIndex(at: index)
        }
        rows.removeFirst()
        if rows.startIndex >= 512 && rows.startIndex > rows.count {
            let compacted = Array(rows)
            rows = ArraySlice(compacted)
            offsets.removeAll(keepingCapacity: true)
            positions.removeAll(keepingCapacity: true)
            for i in rows.indices { addIndex(at: i) }
        }
    }

    // User-initiated moves and removals preserve the relative order of every
    // other job. Only positions in the shifted range need adjustment.
    mutating func prioritize(at index: Int) {
        let first = rows.startIndex
        guard index != first else { return }
        let item = rows.remove(at: index)
        rows.insert(item, at: first)
        positions[.category(item)]?.remove(index)
        for key in QueueFilter.allCases where key != .all {
            positions[key]?.shift(startingAt: index + 1, by: -1)
            positions[key]?.shift(startingAt: first, by: 1)
        }
        positions[.category(item), default: []].insert(first)
        for i in first...index { offsets[rows[i].id] = i }
    }

    mutating func discard(at index: Int) {
        if index == rows.startIndex { complete(at: index); return }
        let item = rows.remove(at: index)
        offsets[item.id] = nil
        states[item.id] = nil
        positions[.category(item)]?.remove(index)
        for key in QueueFilter.allCases where key != .all {
            positions[key]?.shift(startingAt: index + 1, by: -1)
        }
        for i in index..<rows.endIndex { offsets[rows[i].id] = i }
    }
}

enum ReceiptStage: String, CaseIterable, Identifiable, Sendable {
    case ingest = "等待入库", pendingBackup = "待独立备份", verified = "已独立备份"
    case ingestFailed = "入库或核验失败", unconfirmed = "待核验"
    var id: String { rawValue }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }

    static func category(_ item: Receipt) -> Self {
        if item.ingestStatus == "failed" { return .ingestFailed }
        guard !item.syntheticOnly, !item.fromLocalCache || item.remoteChecked == true,
              item.hasCompleteInventory else { return .unconfirmed }
        if item.ingestStatus == "pending" { return .ingest }
        guard ["disabled", "imported", "duplicate"].contains(item.ingestStatus) else { return .unconfirmed }
        return item.independentlyBacked ? .verified : .pendingBackup
    }
}

enum ReceiptFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部"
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
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
}

struct ReceiptQuery: Equatable, Sendable {
    var filter: ReceiptFilter = .all
    var videosOnly = false
    var minSize = 0
    var shotYear = 0
    var reviewIDs: Set<String>?
    var revision = 0
    var calendar = Calendar.current
}

// Retain only indexes, so a SwiftUI screen doesn't pin a second copy of the
// entire mutable receipt collection. Its query revision guards every lookup.
struct ReceiptProjection: Sendable {
    var scope = [Int]()
    var historical = [Int]()
    var filtered = [Int]()
    var years = [Int]()
    var verified = 0
    var verifiedBytes: Int64? = 0
    var pending = 0
    var pendingBytes: Int64? = 0

    private static func adding(_ bytes: Int, to sum: Int64?) -> Int64? {
        guard let sum, bytes >= 0 else { return nil }
        let result = sum.addingReportingOverflow(Int64(bytes))
        return result.overflow ? nil : result.partialValue
    }

    static func make(_ receipts: [Receipt], query: ReceiptQuery) throws -> Self {
        var output = Self()
        var years = Set<Int>()
        for (index, item) in receipts.enumerated() {
            if index.isMultiple(of: 128) { try Task.checkCancellation() }
            let year = item.createdAt.map { query.calendar.component(.year, from: $0) }
            if let year { years.insert(year) }
            guard query.reviewIDs?.contains(item.id) ?? true, !query.videosOnly || item.isVideo,
                  item.totalBytes >= query.minSize * 1_048_576,
                  query.shotYear == 0 || year == query.shotYear else { continue }
            output.scope.append(index)
            if item.fromLocalCache && !item.syntheticOnly && item.receiptId != nil { output.historical.append(index) }
            let stage = ReceiptStage.category(item)
            if stage == .verified {
                output.verified += 1
                output.verifiedBytes = adding(item.totalBytes, to: output.verifiedBytes)
            } else if stage == .pendingBackup {
                output.pending += 1
                output.pendingBytes = adding(item.totalBytes, to: output.pendingBytes)
            }
            if query.filter == .all || query.filter == .forStage(stage) ||
                (query.filter == .skipped && (item.reused || item.fromLocalCache)) {
                output.filtered.append(index)
            }
        }
        output.years = years.sorted(by: >)
        return output
    }
}

enum SpaceWarning {
    // This is an advisory threshold only. Transfer eligibility still uses the
    // server's own reserve and the size of the actual selected originals.
    static func phone(_ available: Int64?) -> Bool {
        guard let available else { return false }
        return available >= 0 && available < 1_000_000_000
    }
    static func nas(primary: Int64?, backup: Int64?, reserve: Int64?) -> Bool {
        guard let reserve, reserve >= 0 else { return false }
        return [primary, backup].compactMap { $0 }.contains { $0 >= 0 && $0 <= reserve }
    }
}

struct ReceiptCounts: Sendable {
    private(set) var stages = [ReceiptStage: Int]()

    mutating func record(_ receipt: Receipt, replacing old: Receipt? = nil) {
        let stage = ReceiptStage.category(receipt)
        if let old {
            let prior = ReceiptStage.category(old)
            guard prior != stage else { return }
            if stages[prior] == 1 { stages[prior] = nil }
            else { stages[prior, default: 0] -= 1 }
        }
        stages[stage, default: 0] += 1
    }
}

struct BackupCounts {
    var tasks = [QueueFilter: Int]()
    var receipts = [ReceiptStage: Int]()

    init(queue: IndexedUploadQueue, counts: ReceiptCounts) {
        for filter in QueueFilter.allCases where filter != .all {
            let count = queue.count(filter)
            if count > 0 { tasks[filter] = count }
        }
        receipts = counts.stages
    }

    init(queue: some Sequence<QueueEntry>, results: some Sequence<Receipt>) {
        for item in queue { tasks[.category(item), default: 0] += 1 }
        for record in results { receipts[.category(record), default: 0] += 1 }
    }
}

struct TransferHistory: Identifiable, Codable, Sendable {
    var id = UUID().uuidString
    var date = Date()
    var total: Int
    var uploaded: Int
    var skipped: Int
    var failed: Int
    var bytes: Int64
    var endpoint: String
    var completed: Bool
}

struct PreflightReport: Sendable {
    var total: Int
    var existing = 0
    var newCount = 0
    var bytes: Int64 = 0
    var cloud = 0
    var live = 0
    var withEditAttachment = 0
    private(set) var unsupportedReasons: [String: Int] = [:]
    var unsupported: Int { unsupportedReasons.values.reduce(0, +) }
    var unknownSize = 0
    var accurate: Bool

    mutating func recordUnsupported(_ reason: String) {
        unsupportedReasons[reason, default: 0] += 1
    }

    // Only publish a sum when every resource size is known and representable.
    static func knownSize(_ sizes: [Int?]) -> Int64? {
        guard !sizes.isEmpty else { return nil }
        var total: Int64 = 0
        for size in sizes {
            guard let size, size > 0 else { return nil }
            let sum = total.addingReportingOverflow(Int64(size))
            guard !sum.overflow else { return nil }
            total = sum.partialValue
        }
        return total
    }

    mutating func addPending(bytes size: Int64?) {
        newCount += 1
        guard let size, size > 0 else { unknownSize += 1; return }
        let sum = bytes.addingReportingOverflow(size)
        if sum.overflow { unknownSize += 1 } else { bytes = sum.partialValue }
    }

    mutating func estimate(record: CachedSyncRecord?, modified: TimeInterval?, roles: [String], bytes: Int64?) {
        if roles.contains("sidecar") { withEditAttachment += 1 }
        if let modified, let record, record.modificationTime == modified, record.receipt.matchesResourceRoles(roles) {
            existing += 1
        } else {
            addPending(bytes: bytes)
        }
    }
}

struct TransferScope: Sendable {
    let key: String
    let stable: Bool

    init(endpoint: String, serverId: String?, targetId: String?) {
        let fields = [endpoint, serverId ?? "", targetId ?? ""]
        stable = !fields[1].isEmpty && !fields[2].isEmpty
        let data = Data(fields.map { "\($0.utf8.count):\($0)" }.joined().utf8)
        key = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

/// The selected receiver can change behind an unchanged URL between requests.
/// Carry the same identity through retries and require the receiver to confirm it.
struct ReceiverWriteBinding: Equatable, Sendable {
    private static let serverHeader = "X-Lumina-Server-ID"
    private static let targetHeader = "X-Lumina-Target-ID"
    let serverID: String
    let targetID: String

    init?(serverID: String?, targetID: String?) {
        guard let serverID, UUID(uuidString: serverID) != nil,
              let targetID, AssetPart.hasDigestFormat(targetID) else { return nil }
        self.serverID = serverID
        self.targetID = targetID
    }

    func request(base: URL, path: String, timeout: TimeInterval) -> URLRequest {
        var request = URLRequest(url: base.appending(path: "v1/bound/" + path), timeoutInterval: timeout)
        request.setValue(serverID, forHTTPHeaderField: Self.serverHeader)
        request.setValue(targetID, forHTTPHeaderField: Self.targetHeader)
        return request
    }

    func confirms(_ response: HTTPURLResponse) -> Bool {
        response.value(forHTTPHeaderField: Self.serverHeader) == serverID &&
        response.value(forHTTPHeaderField: Self.targetHeader) == targetID
    }
}

// Accumulate committed writes until the gallery consumes them. A busy flag,
// count comparison, or the last run's upload count cannot identify a change.
struct TransferGalleryChanges: Equatable, Sendable {
    static let incrementalLimit = 4096
    private(set) var scope: String?
    private(set) var receiptIDs = Set<String>()
    private(set) var reloadReceipts = false
    var remoteChanged = false
    var hasReceipts: Bool { reloadReceipts || !receiptIDs.isEmpty }
    var isEmpty: Bool { !hasReceipts && !remoteChanged }

    mutating func invalidate() {
        scope = nil
        receiptIDs.removeAll()
        reloadReceipts = true
    }

    mutating func record(_ id: String, scope target: String) {
        guard !reloadReceipts else { return }
        guard !target.isEmpty, !id.isEmpty, scope == nil || scope == target else { invalidate(); return }
        scope = target
        receiptIDs.insert(id)
        if receiptIDs.count > Self.incrementalLimit { invalidate() }
    }

    mutating func merge(_ other: Self) {
        remoteChanged = remoteChanged || other.remoteChanged
        if other.reloadReceipts { invalidate() }
        else if let target = other.scope {
            for id in other.receiptIDs { record(id, scope: target) }
        }
    }

    mutating func take() -> Self {
        defer { self = Self() }
        return self
    }
}
