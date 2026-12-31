import Foundation
import CryptoKit
import SQLite3

enum QueueStorageError: LocalizedError, Equatable, Sendable {
    case unavailable, invalidQueue, corruptDatabase, incompleteRecovery

    static func sqlite(_ code: Int32) -> Self {
        switch code & 0xff {
        case SQLITE_CORRUPT, SQLITE_NOTADB: .corruptDatabase
        default: .unavailable
        }
    }

    var canIsolate: Bool { self == .invalidQueue || self == .corruptDatabase }

    var errorDescription: String? {
        switch self {
        case .unavailable: String(localized: "本机上传记录暂时不可用。请解锁设备、检查空间后重试，原件与任务已保留。")
        case .invalidQueue: String(localized: "当前目标有无法读取的任务，可隔离异常任务后重试。")
        case .corruptDatabase: String(localized: "本机上传数据库损坏。请先重试，仍无法读取时可隔离整个数据库。")
        case .incompleteRecovery: String(localized: "隔离未能完整回退，已停止写入。请保留本机记录并检查存储。")
        }
    }
}

// Each operation owns the database lock for the complete transaction. Large enqueues and
// restores run off the UI thread. The old host-only JSON cache cannot identify the NAS or
// target and is deliberately never used to skip an upload.
// The SQLite handle is confined to transact while locked and never escapes its closure.
final class TransferStore: @unchecked Sendable {
    private let lock = NSLock()
    private var connection: OpaquePointer?
    private let customURL: URL?
    private var storeID = UUID()
    private var recoveryBlocked = false

    init(url: URL? = nil) { customURL = url }

    deinit { if let connection { sqlite3_close_v2(connection) } }

    private func transact<T>(write: Bool = false, _ operation: (OpaquePointer) throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        if recoveryBlocked { throw QueueStorageError.incompleteRecovery }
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
            if FileManager.default.fileExists(atPath: file.appendingPathExtension("isolating").path) {
                throw QueueStorageError.incompleteRecovery
            }
            var handle: OpaquePointer?
            let result = sqlite3_open(file.path, &handle)
            guard result == SQLITE_OK, let db = handle else {
                if let handle { sqlite3_close_v2(handle) }
                throw QueueStorageError.sqlite(result)
            }
            sqlite3_busy_timeout(db, 2000)
            do {
                try exec(db, """
                    PRAGMA journal_mode=WAL;
                    PRAGMA synchronous=NORMAL;
                    CREATE TABLE IF NOT EXISTS queue(
                        endpoint TEXT NOT NULL, asset TEXT NOT NULL, position INTEGER NOT NULL,
                        payload TEXT NOT NULL, PRIMARY KEY(endpoint,asset));
                    CREATE INDEX IF NOT EXISTS ordered_queue ON queue(endpoint,position);
                    CREATE TABLE IF NOT EXISTS records(
                        scope TEXT NOT NULL, asset TEXT NOT NULL, payload TEXT NOT NULL,
                        PRIMARY KEY(scope,asset));
                    CREATE INDEX IF NOT EXISTS receipt_history ON records(scope);
                    CREATE TABLE IF NOT EXISTS recovery_receipts(
                        scope TEXT NOT NULL, handle TEXT NOT NULL, payload TEXT NOT NULL,
                        PRIMARY KEY(scope,handle));
                    CREATE INDEX IF NOT EXISTS recovery_history ON recovery_receipts(scope);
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
        let code = sqlite3_exec(db, sql, nil, nil, nil)
        guard code == SQLITE_OK else { throw QueueStorageError.sqlite(code) }
    }

    private func statement<T>(_ db: OpaquePointer, _ sql: String, _ operation: (OpaquePointer) throws -> T) throws -> T {
        var value: OpaquePointer?
        let code = sqlite3_prepare_v2(db, sql, -1, &value, nil)
        guard code == SQLITE_OK, let stmt = value else {
            throw QueueStorageError.sqlite(code)
        }
        defer { sqlite3_finalize(stmt) }
        return try operation(stmt)
    }

    private func run(_ stmt: OpaquePointer, _ parameters: [String], row: ((Data) throws -> Void)? = nil) throws {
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
            guard result == SQLITE_ROW, let text = sqlite3_column_text(stmt, 0) else { throw QueueStorageError.sqlite(result) }
            // A C string can turn a corrupt row into a valid JSON prefix.
            try row?(Data(bytes: text, count: Int(sqlite3_column_bytes(stmt, 0))))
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
                try run(stmt, args) { result.append(try decoder.decode(type, from: $0)) }
                return result
            }
        }
    }

    func saveQueue(_ rows: [QueueEntry], endpoint: String) throws {
        let encoder = JSONEncoder()
        try transact(write: true) { db in
            try Task.checkCancellation()
            try statement(db, "DELETE FROM queue WHERE endpoint=?") { try run($0, [endpoint]) }
            try statement(db, "INSERT INTO queue(endpoint,asset,position,payload) VALUES (?,?,?,?)") { stmt in
                for (index, row) in rows.enumerated() {
                    try Task.checkCancellation()
                    let payload = String(decoding: try encoder.encode(row), as: UTF8.self)
                    try run(stmt, [endpoint, row.id, String(index), payload])
                }
            }
            try Task.checkCancellation()
        }
    }

    func updatePayloads(_ rows: [QueueEntry], endpoint: String) throws {
        guard !rows.isEmpty else { return }
        let encoder = JSONEncoder()
        try transact(write: true) { db in
            try statement(db, "UPDATE queue SET payload=? WHERE endpoint=? AND asset=?") { stmt in
                for row in rows {
                    try Task.checkCancellation()
                    let payload = String(decoding: try encoder.encode(row), as: UTF8.self)
                    try run(stmt, [payload, endpoint, row.id])
                }
            }
            try Task.checkCancellation()
        }
    }

    private func queueRows(_ db: OpaquePointer, endpoint: String) throws -> (rows: [QueueEntry], damaged: [Int64]) {
        try statement(db, "SELECT payload,asset,rowid FROM queue WHERE endpoint=? ORDER BY position") { stmt in
            var rows = [QueueEntry]()
            var damaged = [Int64]()
            let decoder = JSONDecoder()
            try run(stmt, [endpoint]) { payload in
                guard let key = self.recordKey(stmt), let row = try? decoder.decode(QueueEntry.self, from: payload),
                      row.id.utf8.elementsEqual(key.utf8) else {
                    damaged.append(sqlite3_column_int64(stmt, 2))
                    return
                }
                rows.append(row.recoverable)
            }
            return (rows, damaged)
        }
    }

    func loadQueue(endpoint: String) throws -> [QueueEntry] {
        try transact { db in
            let loaded = try queueRows(db, endpoint: endpoint)
            guard loaded.damaged.isEmpty else { throw QueueStorageError.invalidQueue }
            return loaded.rows
        }
    }

    struct RestoredQueue: Sendable {
        let entries: [QueueEntry]
        let history: [TransferHistory]
        let historyUnavailable: Bool
    }

    func restoreState(endpoint: String) throws -> RestoredQueue {
        let entries = try loadQueue(endpoint: endpoint)
        do {
            let logs = try history(endpoint: endpoint)
            return RestoredQueue(entries: entries, history: logs, historyUnavailable: false)
        } catch QueueStorageError.corruptDatabase {
            throw QueueStorageError.corruptDatabase
        } catch {
            // A bad log does not invalidate pending uploads or permit their removal.
            return RestoredQueue(entries: entries, history: [], historyUnavailable: true)
        }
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
        guard let row = try recordRows(scope: scope, sql: "SELECT payload,asset,rowid FROM records WHERE scope=? AND asset=?",
                                       arguments: [scope, id]).first else { return nil }
        guard let record = row.record else { throw QueueStorageError.unavailable }
        return record
    }

    // The database key, not the decoded payload, owns pagination. One damaged
    // record must not hide unrelated badges or authorize any cleanup.
    struct GalleryReceiptRow: Sendable {
        let asset: String
        let record: CachedSyncRecord?
        let rowID: Int64
    }

    func galleryRecords(scope: String, after: String) throws -> [GalleryReceiptRow] {
        try recordRows(scope: scope, sql: """
            SELECT payload,asset,rowid FROM records WHERE scope=? AND asset>? ORDER BY asset LIMIT 512
            """, arguments: [scope, after])
    }

    private func recordKey(_ stmt: OpaquePointer) -> String? {
        guard let bytes = sqlite3_column_text(stmt, 1) else { return nil }
        let key = UnsafeBufferPointer(start: bytes, count: Int(sqlite3_column_bytes(stmt, 1)))
        guard !key.isEmpty, !key.contains(0) else { return nil }
        return String(bytes: key, encoding: .utf8)
    }

    private func recordRows(scope: String, sql: String, arguments: [String]) throws -> [GalleryReceiptRow] {
        try transact { db in try recordRows(db: db, scope: scope, sql: sql, arguments: arguments) }
    }

    private func recordRows(db: OpaquePointer, scope: String, sql: String, arguments: [String]) throws -> [GalleryReceiptRow] {
        try statement(db, sql) { stmt in
            let decoder = JSONDecoder()
            var rows = [GalleryReceiptRow]()
            try run(stmt, arguments) { payload in
                guard let asset = self.recordKey(stmt) else { throw QueueStorageError.unavailable }
                let value = try? decoder.decode(CachedSyncRecord.self, from: payload)
                let valid = value.map {
                    $0.receipt.id.utf8.elementsEqual(asset.utf8) && $0.receipt.scope.utf8.elementsEqual(scope.utf8) &&
                    $0.receipt.hasValidParts
                } ?? false
                rows.append(GalleryReceiptRow(asset: asset, record: valid ? value : nil, rowID: sqlite3_column_int64(stmt, 2)))
            }
            return rows
        }
    }

    struct HistoryCursor: Sendable {
        fileprivate let owner: UUID
        fileprivate let scope: String
        fileprivate let before: Int64?
        let hasMore: Bool
    }

    struct HistoryPage: Sendable {
        let receipts: [Receipt]
        let cursor: HistoryCursor
        let invalid: Int
        let total: Int
    }

    // The last database key remains a valid boundary even when already displayed
    // records are deleted. Never infer a cursor from the UI row count.
    func historyPage(scope: String, after cursor: HistoryCursor?, limit: Int = 100) throws -> HistoryPage {
        try transact { db in
            if let cursor, cursor.owner != storeID || cursor.scope != scope { throw ReleaseReadError.changed }
            let size = max(1, min(100, limit))
            let clause = cursor?.before == nil ? "" : " AND rowid < ?"
            var arguments = [scope]
            if let before = cursor?.before { arguments.append(String(before)) }
            arguments.append(String(size + 1))
            let rows = try recordRows(db: db, scope: scope, sql:
                "SELECT payload,asset,rowid FROM records WHERE scope=?" + clause + " ORDER BY rowid DESC LIMIT ?",
                arguments: arguments)
            let page = rows.prefix(size)
            let receipts = page.compactMap { $0.record?.receipt.cachedCopy() }
            let next = HistoryCursor(owner: storeID, scope: scope, before: page.last?.rowID ?? cursor?.before,
                                     hasMore: rows.count > size)
            return HistoryPage(receipts: receipts, cursor: next, invalid: page.count - receipts.count,
                               total: try count(scope: scope, in: db))
        }
    }

    // Bound the SQLite statement and the lifetime of decoded snapshots, even
    // when the selection contains an entire PhotoKit library.
    func cachedBatch(_ ids: [String], scope: String) throws -> [String: CachedSyncRecord] {
        guard !ids.isEmpty else { return [:] }
        guard ids.count <= 256 else { throw QueueStorageError.unavailable }
        let keys = Array(repeating: "?", count: ids.count).joined(separator: ",")
        let rows = try recordRows(scope: scope, sql:
            "SELECT payload,asset,rowid FROM records WHERE scope=? AND asset IN (" + keys + ")", arguments: [scope] + ids)
        var cache: [String: CachedSyncRecord] = [:]
        for row in rows {
            // A malformed cache entry is a miss, never proof of a backup.
            // Valid entries from the same preflight batch remain usable.
            if let record = row.record { cache[row.asset] = record }
        }
        return cache
    }

    // Release scans walk the existing (scope, asset) primary key. The regular
    // receipt screen retains its separate, newest-first history ordering.
    struct ReleaseCursor: Sendable {
        let total: Int
        fileprivate let owner: UUID
        fileprivate let scope: String
        fileprivate let revision: (writes: Int64, external: Int64)
        fileprivate var after = ""
        fileprivate var consumed = 0
    }

    enum ReleaseReadError: LocalizedError {
        case changed, invalid
        var errorDescription: String? {
            switch self {
            case .changed: "扫描期间备份记录已变化，请重新扫描。"
            case .invalid: "本机备份回执不完整或与照片不匹配，请重新核验备份后再扫描。"
            }
        }
    }

    // data_version tracks commits by other connections. total_changes covers
    // this connection, including same-count replacements between pages.
    private func releaseRevision(_ db: OpaquePointer) throws -> (writes: Int64, external: Int64) {
        try statement(db, "PRAGMA data_version") { stmt in
            guard sqlite3_step(stmt) == SQLITE_ROW else { throw QueueStorageError.unavailable }
            return (sqlite3_total_changes64(db), sqlite3_column_int64(stmt, 0))
        }
    }

    func releaseCursor(scope: String) throws -> ReleaseCursor {
        try transact { db in
            let revision = try releaseRevision(db)
            let total = try count(scope: scope, in: db)
            guard try revision == releaseRevision(db) else { throw ReleaseReadError.changed }
            return ReleaseCursor(total: total, owner: storeID, scope: scope, revision: revision)
        }
    }

    func releasePage(_ cursor: ReleaseCursor) throws -> (records: [CachedSyncRecord], cursor: ReleaseCursor) {
        try transact { db in
            guard cursor.owner == storeID else { throw ReleaseReadError.changed }
            var next = cursor
            var page = [CachedSyncRecord]()
            let decoder = JSONDecoder()
            try statement(db, """
                SELECT payload,asset FROM records WHERE scope=? AND asset>? ORDER BY asset LIMIT 100
                """) { stmt in
                try run(stmt, [cursor.scope, cursor.after]) { payload in
                    guard let asset = self.recordKey(stmt),
                          next.after.utf8.lexicographicallyPrecedes(asset.utf8),
                          var record = try? decoder.decode(CachedSyncRecord.self, from: payload),
                          record.receipt.scope.utf8.elementsEqual(cursor.scope.utf8), record.receipt.id.utf8.elementsEqual(asset.utf8) else {
                        throw ReleaseReadError.invalid
                    }
                    record.receipt = record.receipt.cachedCopy()
                    page.append(record)
                    next.after = asset
                }
            }
            guard try cursor.revision == releaseRevision(db),
                  page.count == min(100, cursor.total - cursor.consumed) else { throw ReleaseReadError.changed }
            next.consumed += page.count
            return (page, next)
        }
    }

    func validateReleaseCursor(_ cursor: ReleaseCursor) throws {
        try transact { db in
            guard cursor.owner == storeID, cursor.total == cursor.consumed,
                  try cursor.revision == releaseRevision(db) else { throw ReleaseReadError.changed }
        }
    }

    private func count(scope: String, in db: OpaquePointer) throws -> Int {
        try statement(db, "SELECT COUNT(*) FROM records WHERE scope=?") { stmt in
            var count: Int?
            try run(stmt, [scope]) { value in count = Int(String(decoding: value, as: UTF8.self)) }
            guard let count else { throw QueueStorageError.unavailable }
            return count
        }
    }

    func count(scope: String) throws -> Int {
        try transact { db in try count(scope: scope, in: db) }
    }

    func clear(scope: String) throws {
        try transact { db in
            try statement(db, "DELETE FROM records WHERE scope=?") { try run($0, [scope]) }
        }
    }

    func removeRecords(_ ids: [String], scope: String) throws {
        guard !ids.isEmpty else { return }
        try transact(write: true) { db in
            try statement(db, "DELETE FROM records WHERE scope=? AND asset=?") { stmt in
                for id in ids { try run(stmt, [scope, id]) }
            }
        }
    }

    // A new pairing to the same destination does not inherit the previous
    // pairing's filenames. Never persist a device identifier or a credential.
    struct RecoveryScope: Sendable {
        let receiver: String
        fileprivate let key: String

        init(receiver: String, device: String, token: String) throws {
            guard AssetPart.hasDigestFormat(receiver), !device.isEmpty, !token.isEmpty else {
                throw ReleaseReadError.invalid
            }
            self.receiver = receiver
            let context = Data("recovery-v1:\(receiver):\(device)".utf8)
            key = HMAC<SHA256>.authenticationCode(for: context, using: SymmetricKey(data: Data(token.utf8)))
                .map { String(format: "%02x", $0) }.joined()
        }
    }

    // Commit a read-back manifest before asking Photos to remove anything.
    // Even a cancellation or a process exit at the system prompt can leave a
    // valid sample here. Its presence makes no assertion about local deletion.
    // This table is never joined to the incremental cache or release scans.
    func preserveForSampling(_ receipts: [Receipt], scope: RecoveryScope) throws {
        try transact(write: true) { db in
            try statement(db, "INSERT OR REPLACE INTO recovery_receipts(scope,handle,payload) VALUES (?,?,?)") { stmt in
                for receipt in receipts {
                    try Task.checkCancellation()
                    guard receipt.scope == scope.receiver, !receipt.id.isEmpty, receipt.hasCompleteInventory,
                          receipt.cleanupAllowedByAsset, !receipt.syntheticOnly, !receipt.hasEditAttachment,
                          let id = receipt.receiptId, AssetPart.hasDigestFormat(id) else { throw ReleaseReadError.invalid }
                    var sample = receipt.cachedCopy()
                    // Distinguish multiple versions and identical files with different names.
                    // Do not retain the PhotoKit identifier, album paths or automatic plan.
                    sample.id = SHA256.hash(data: Data((scope.key + id + receipt.id).utf8))
                        .map { String(format: "%02x", $0) }.joined()
                    sample.automaticID = nil
                    sample.omitHidden = nil
                    sample.resourceCount = sample.parts.count
                    sample.cleanupAllowedByAsset = false
                    try run(stmt, [scope.key, sample.id, try json(sample)])
                    guard sqlite3_changes(db) == 1 else { throw QueueStorageError.unavailable }
                }
            }
        }
    }

    func forgetSamples(_ handles: Set<String>, scope: RecoveryScope) throws {
        guard !handles.isEmpty, handles.allSatisfy(AssetPart.hasDigestFormat) else { throw ReleaseReadError.invalid }
        try transact(write: true) { db in
            try statement(db, "DELETE FROM recovery_receipts WHERE scope=? AND handle=?") { stmt in
                for handle in handles {
                    try run(stmt, [scope.key, handle])
                    guard sqlite3_changes(db) == 1 else { throw ReleaseReadError.changed }
                }
            }
        }
    }

    struct RecoveryCursor: Sendable {
        fileprivate let owner: UUID
        fileprivate let scope: String
        fileprivate let before: Int64
    }

    struct RecoveryPage: Sendable {
        let receipts: [Receipt]
        let cursor: RecoveryCursor?
        let invalid: Int
    }

    func recoveryPage(scope: RecoveryScope, after cursor: RecoveryCursor?) throws -> RecoveryPage {
        try transact { db in
            if let cursor, cursor.owner != storeID || cursor.scope != scope.key { throw ReleaseReadError.changed }
            let clause = cursor == nil ? "" : " AND rowid < ?"
            let args = [scope.key] + (cursor.map { [String($0.before)] } ?? [])
            let sql = "SELECT payload,handle,rowid FROM recovery_receipts WHERE scope=?" + clause + " ORDER BY rowid DESC LIMIT 101"
            return try statement(db, sql) { stmt in
                var receipts = [Receipt]()
                var invalid = 0
                var boundary: Int64?
                var next: RecoveryCursor?
                let decoder = JSONDecoder()
                try run(stmt, args) { data in
                    if receipts.count + invalid == 100, let boundary {
                        next = RecoveryCursor(owner: self.storeID, scope: scope.key, before: boundary)
                        return
                    }
                    boundary = sqlite3_column_int64(stmt, 2)
                    guard let key = self.recordKey(stmt), AssetPart.hasDigestFormat(key),
                          let row = try? decoder.decode(Receipt.self, from: data),
                          row.scope == scope.receiver, row.id == key, row.receiptId.map(AssetPart.hasDigestFormat) == true,
                          row.hasCompleteInventory, !row.syntheticOnly, !row.cleanupAllowedByAsset else {
                        invalid += 1
                        return
                    }
                    receipts.append(row.cachedCopy())
                }
                return RecoveryPage(receipts: receipts, cursor: next, invalid: invalid)
            }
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

extension TransferStore {
    // A confirmation grants only the reviewed scope. Re-read while holding the
    // transaction lock so a repaired row or a transient error can never cause a reset.
    func isolateDamage(endpoint: String, confirmed: QueueStorageError) throws {
        guard !endpoint.isEmpty else { throw QueueStorageError.unavailable }
        switch confirmed {
        case .invalidQueue:
            try transact(write: true) { db in
                let damaged = try queueRows(db, endpoint: endpoint).damaged
                guard !damaged.isEmpty else { return }
                try exec(db, """
                    CREATE TABLE IF NOT EXISTS isolated_tasks(
                        endpoint TEXT NOT NULL, asset TEXT NOT NULL, position INTEGER NOT NULL,
                        payload TEXT NOT NULL, isolated_at INTEGER NOT NULL);
                    """)
                for id in damaged {
                    let key = [endpoint, String(id)]
                    try statement(db, """
                        INSERT INTO isolated_tasks SELECT endpoint,asset,position,payload,unixepoch()
                        FROM queue WHERE endpoint=? AND rowid=?
                        """) { try run($0, key) }
                    guard sqlite3_changes(db) == 1 else { throw QueueStorageError.unavailable }
                    try statement(db, "DELETE FROM queue WHERE endpoint=? AND rowid=?") { try run($0, key) }
                }
            }
        case .corruptDatabase:
            try isolateDatabase()
        default: throw confirmed
        }
    }

    private func confirmedCorruption(_ file: URL) throws -> Bool {
        var handle: OpaquePointer?
        let code = sqlite3_open_v2(file.path, &handle, SQLITE_OPEN_READONLY, nil)
        defer { if let handle { sqlite3_close_v2(handle) } }
        guard code == SQLITE_OK, let db = handle else { throw QueueStorageError.sqlite(code) }
        do {
            return try statement(db, "PRAGMA integrity_check(1)") { stmt in
                let status = sqlite3_step(stmt)
                guard status == SQLITE_ROW, let result = sqlite3_column_text(stmt, 0) else {
                    throw QueueStorageError.sqlite(status)
                }
                return String(cString: result) != "ok"
            }
        } catch QueueStorageError.corruptDatabase { return true }
    }

    private func isolateDatabase() throws {
        lock.lock()
        defer { lock.unlock() }
        guard !recoveryBlocked else { throw QueueStorageError.incompleteRecovery }
        let files = FileManager.default
        let file: URL
        if let customURL { file = customURL }
        else {
            file = try files.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                 appropriateFor: nil, create: false)
                .appendingPathComponent("LuminaTransfer/transfer-v2.sqlite")
        }
        if let db = connection {
            guard sqlite3_close(db) == SQLITE_OK else { throw QueueStorageError.unavailable }
            connection = nil
        }
        guard try confirmedCorruption(file) else { throw QueueStorageError.unavailable }
        let directory = file.deletingLastPathComponent()
        let quarantine = directory.appendingPathComponent("damaged-" + UUID().uuidString, isDirectory: true)
        let marker = file.appendingPathExtension("isolating")
        try files.createDirectory(at: quarantine, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        try Data(quarantine.lastPathComponent.utf8).write(to: marker, options: .withoutOverwriting)
        var moved = [(URL, URL)]()
        do {
            // Publish the absence of the main database last. A crash or partial
            // rollback leaves the marker in place and blocks creation on reopen.
            for suffix in ["-wal", "-shm", "-journal", ""] {
                let source = directory.appendingPathComponent(file.lastPathComponent + suffix)
                if !suffix.isEmpty && !files.fileExists(atPath: source.path) { continue }
                let attributes = try files.attributesOfItem(atPath: source.path)
                guard attributes[.type] as? FileAttributeType == .typeRegular else { throw QueueStorageError.unavailable }
                let destination = quarantine.appendingPathComponent(source.lastPathComponent)
                try files.moveItem(at: source, to: destination)
                moved.append((source, destination))
            }
            try files.removeItem(at: marker)
            storeID = UUID()
        } catch {
            let failure = error
            do {
                for (source, saved) in moved.reversed() { try files.moveItem(at: saved, to: source) }
                try files.removeItem(at: marker)
            } catch {
                recoveryBlocked = true
                throw QueueStorageError.incompleteRecovery
            }
            throw failure
        }
    }
}
