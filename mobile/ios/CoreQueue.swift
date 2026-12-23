import Foundation
import CryptoKit
import SQLite3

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
        "已选 \(selected) 项 · 无法读取 \(unreadable) 项 · 按条件排除 \(excluded) 项 · 可上传 \(targets.count) 项"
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
    var hasCompleteInventory: Bool {
        !parts.isEmpty && (resourceCount.map { $0 == parts.count } ?? cleanupAllowedByAsset)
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
                     "adjustment-base-paired-video": "实况编辑基底视频", "adjustment-data": "编辑参数",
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
        hasCompleteInventory && !fromLocalCache && !syntheticOnly && cleanupAllowedByAsset && backupVerified && serverEligible &&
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
        return value
    }
}

struct CachedSyncRecord: Codable, Sendable {
    var modificationTime: TimeInterval?
    var albumPaths: [String]
    var favorite: Bool
    var syncedAt: Date
    var receipt: Receipt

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

enum ReceiptStage: String, CaseIterable, Identifiable {
    case ingest = "等待入库", pendingBackup = "待独立备份", verified = "已独立备份"
    case ingestFailed = "入库或核验失败", unconfirmed = "待核验"
    var id: String { rawValue }

    static func category(_ item: Receipt) -> Self {
        if item.ingestStatus == "failed" { return .ingestFailed }
        guard !item.syntheticOnly, !item.fromLocalCache || item.remoteChecked == true,
              item.hasCompleteInventory else { return .unconfirmed }
        if item.ingestStatus == "pending" { return .ingest }
        guard ["disabled", "imported", "duplicate"].contains(item.ingestStatus) else { return .unconfirmed }
        return item.independentlyBacked ? .verified : .pendingBackup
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

struct BackupCounts {
    var tasks = [QueueFilter: Int]()
    var receipts = [ReceiptStage: Int]()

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
    var unsupported = 0
    var unknownSize = 0
    var accurate: Bool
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

enum QueueStorageError: LocalizedError {
    case unavailable
    var errorDescription: String? { "无法保存上传进度，请检查本机空间后重试。原件未删除。" }
}

// Each operation owns the database lock for the complete transaction. Large enqueues and
// restores run off the UI thread. The old host-only JSON cache cannot identify the NAS or
// target and is deliberately never used to skip an upload.
final class TransferStore: @unchecked Sendable {
    private let lock = NSLock()
    private var connection: OpaquePointer?
    private let customURL: URL?

    init(url: URL? = nil) { customURL = url }

    deinit { if let connection { sqlite3_close_v2(connection) } }

    private func transact<T>(write: Bool = false, _ operation: (OpaquePointer) throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        if connection == nil {
            let file: URL
            if let customURL {
                file = customURL
            } else {
                let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                      appropriateFor: nil, create: true)
                var dir = root.appendingPathComponent("LuminaTransfer", isDirectory: true)
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                var flags = URLResourceValues()
                flags.isExcludedFromBackup = true
                try dir.setResourceValues(flags)
                #if os(iOS)
                let protection = [FileAttributeKey.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
                try FileManager.default.setAttributes(protection, ofItemAtPath: dir.path)
                for name in ["transfer-v2.sqlite", "transfer-v2.sqlite-wal", "transfer-v2.sqlite-shm"] {
                    let path = dir.appendingPathComponent(name).path
                    if FileManager.default.fileExists(atPath: path) {
                        try FileManager.default.setAttributes(protection, ofItemAtPath: path)
                    }
                }
                #endif
                file = dir.appendingPathComponent("transfer-v2.sqlite")
            }
            var handle: OpaquePointer?
            guard sqlite3_open(file.path, &handle) == SQLITE_OK, let db = handle else {
                if let handle { sqlite3_close_v2(handle) }
                throw QueueStorageError.unavailable
            }
            sqlite3_busy_timeout(db, 2000)
            do {
                try exec(db, """
                    PRAGMA journal_mode=WAL;
                    PRAGMA synchronous=FULL;
                    CREATE TABLE IF NOT EXISTS queue(
                        endpoint TEXT NOT NULL, asset TEXT NOT NULL, position INTEGER NOT NULL,
                        payload TEXT NOT NULL, PRIMARY KEY(endpoint,asset));
                    CREATE INDEX IF NOT EXISTS ordered_queue ON queue(endpoint,position);
                    CREATE TABLE IF NOT EXISTS records(
                        scope TEXT NOT NULL, asset TEXT NOT NULL, payload TEXT NOT NULL,
                        PRIMARY KEY(scope,asset));
                    CREATE TABLE IF NOT EXISTS history(
                        endpoint TEXT NOT NULL, payload TEXT NOT NULL);
                    CREATE INDEX IF NOT EXISTS endpoint_history ON history(endpoint);
                    """)
                connection = db
            } catch {
                sqlite3_close_v2(db)
                throw error
            }
        }
        guard let db = connection else { throw QueueStorageError.unavailable }
        if write { try exec(db, "BEGIN IMMEDIATE") }
        do {
            let result = try operation(db)
            if write { try exec(db, "COMMIT") }
            return result
        } catch {
            if write { try? exec(db, "ROLLBACK") }
            throw error
        }
    }

    private func exec(_ db: OpaquePointer, _ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw QueueStorageError.unavailable }
    }

    private func statement<T>(_ db: OpaquePointer, _ sql: String, _ operation: (OpaquePointer) throws -> T) throws -> T {
        var value: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &value, nil) == SQLITE_OK, let stmt = value else {
            throw QueueStorageError.unavailable
        }
        defer { sqlite3_finalize(stmt) }
        return try operation(stmt)
    }

    private func run(_ stmt: OpaquePointer, _ parameters: [String], row: ((String) throws -> Void)? = nil) throws {
        defer { sqlite3_reset(stmt); sqlite3_clear_bindings(stmt) }
        for (index, parameter) in parameters.enumerated() {
            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            guard sqlite3_bind_text(stmt, Int32(index + 1), parameter, -1, transient) == SQLITE_OK else {
                throw QueueStorageError.unavailable
            }
        }
        while true {
            let result = sqlite3_step(stmt)
            if result == SQLITE_DONE { break }
            guard result == SQLITE_ROW, let text = sqlite3_column_text(stmt, 0) else { throw QueueStorageError.unavailable }
            try row?(String(cString: text))
        }
    }

    private func json<T: Encodable>(_ item: T) throws -> String {
        String(decoding: try JSONEncoder().encode(item), as: UTF8.self)
    }

    private func read<T: Decodable>(_ type: T.Type, from sql: String, _ args: [String]) throws -> [T] {
        try transact { db in
            try statement(db, sql) { stmt in
                var result: [T] = []
                let decoder = JSONDecoder()
                try run(stmt, args) { result.append(try decoder.decode(type, from: Data($0.utf8))) }
                return result
            }
        }
    }

    func saveQueue(_ rows: [QueueEntry], endpoint: String) throws {
        try transact(write: true) { db in
            try statement(db, "DELETE FROM queue WHERE endpoint=?") { try run($0, [endpoint]) }
            try statement(db, "INSERT INTO queue(endpoint,asset,position,payload) VALUES (?,?,?,?)") { stmt in
                for (index, row) in rows.enumerated() {
                    try run(stmt, [endpoint, row.id, String(index), try json(row)])
                }
            }
        }
    }

    func loadQueue(endpoint: String) throws -> [QueueEntry] {
        try read(QueueEntry.self, from: "SELECT payload FROM queue WHERE endpoint=? ORDER BY position", [endpoint])
            .map(\.recoverable)
    }

    func update(_ item: QueueEntry, endpoint: String, first: Bool = false) throws {
        try transact { db in
            if first {
                try statement(db, """
                    UPDATE queue SET payload=?,position=(SELECT COALESCE(MIN(position),0)-1 FROM queue WHERE endpoint=?)
                    WHERE endpoint=? AND asset=?
                    """) { try run($0, [try json(item), endpoint, endpoint, item.id]) }
            } else {
                try statement(db, "UPDATE queue SET payload=? WHERE endpoint=? AND asset=?") {
                    try run($0, [try json(item), endpoint, item.id])
                }
            }
        }
    }

    func finish(_ id: String, endpoint: String, record: CachedSyncRecord?) throws {
        try transact(write: true) { db in
            if let record {
                try statement(db, "INSERT OR REPLACE INTO records(scope,asset,payload) VALUES (?,?,?)") {
                    try run($0, [record.receipt.scope, id, try json(record)])
                }
            }
            try statement(db, "DELETE FROM queue WHERE endpoint=? AND asset=?") { try run($0, [endpoint, id]) }
        }
    }

    func cached(_ id: String, scope: String) throws -> CachedSyncRecord? {
        try read(CachedSyncRecord.self, from: "SELECT payload FROM records WHERE scope=? AND asset=?", [scope, id]).first
    }

    // Read-only batches for gallery badges. Never feed these back into the cleanup flow.
    func galleryRecords(scope: String, after: String) throws -> [CachedSyncRecord] {
        try read(CachedSyncRecord.self, from: """
            SELECT payload FROM records WHERE scope=? AND asset>? ORDER BY asset LIMIT 512
            """, [scope, after])
    }

    func receiptPage(scope: String, offset: Int, limit: Int = 100) throws -> [Receipt] {
        try historyPage(scope: scope, offset: offset, limit: limit).map(\.receipt)
    }

    // Keep the backed-up PhotoKit revision, but strip all cached cleanup authority.
    func historyPage(scope: String, offset: Int, limit: Int = 100) throws -> [CachedSyncRecord] {
        try read(CachedSyncRecord.self, from: """
            SELECT payload FROM records WHERE scope=? ORDER BY rowid DESC LIMIT ? OFFSET ?
            """, [scope, String(max(1, min(100, limit))), String(max(0, offset))])
            .map { record in
                var copy = record
                copy.receipt = record.receipt.cachedCopy()
                return copy
            }
    }

    func count(scope: String) throws -> Int {
        try read(Int.self, from: "SELECT COUNT(*) FROM records WHERE scope=?", [scope]).first ?? 0
    }

    func clear(scope: String) throws {
        try transact { db in
            try statement(db, "DELETE FROM records WHERE scope=?") { try run($0, [scope]) }
        }
    }

    func history(endpoint: String) throws -> [TransferHistory] {
        try read(TransferHistory.self, from: "SELECT payload FROM history WHERE endpoint=? ORDER BY rowid DESC LIMIT 200", [endpoint])
    }

    func save(_ entry: TransferHistory) throws {
        try transact(write: true) { db in
            try statement(db, "INSERT INTO history(endpoint,payload) VALUES (?,?)") { try run($0, [entry.endpoint, try json(entry)]) }
            try statement(db, """
                DELETE FROM history WHERE endpoint=? AND rowid NOT IN
                  (SELECT rowid FROM history WHERE endpoint=? ORDER BY rowid DESC LIMIT 200)
                """) { try run($0, [entry.endpoint, entry.endpoint]) }
        }
    }
}

extension TransferStore {
    func updateRecord(_ record: CachedSyncRecord) throws {
        try transact { db in
            try statement(db, "UPDATE records SET payload=? WHERE scope=? AND asset=?") {
                try run($0, [try json(record), record.receipt.scope, record.receipt.id])
            }
        }
    }

    func append(_ entry: QueueEntry, endpoint: String) throws {
        try transact { db in
            try statement(db, """
                INSERT INTO queue(endpoint,asset,position,payload)
                VALUES (?,?,(SELECT COALESCE(MAX(position),0)+1 FROM queue WHERE endpoint=?),?)
                """) { try run($0, [endpoint, entry.id, endpoint, try json(entry)]) }
        }
    }
}
