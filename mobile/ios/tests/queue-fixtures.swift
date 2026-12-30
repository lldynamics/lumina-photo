import Foundation
import SQLite3

@main
struct QueueFixtures {
    private static func checkIndexedQueue(_ receipts: [Receipt]) {
        let states: [QueueState] = [.waiting, .active, .paused, .failed]
        func row(_ i: Int) -> QueueEntry {
            QueueEntry(target: AssetUploadTarget(id: "job-\(i)", albumName: nil),
                       label: "Image \(i)", state: states[i % states.count])
        }
        var reference = (0..<160).map(row)
        var jobs = IndexedUploadQueue(reference)
        var records = [Receipt](), counts = ReceiptCounts()
        let selected = Set(reference.enumerated().compactMap { $0.offset % 7 == 0 ? $0.element.id : nil })
        func check() {
            precondition(jobs.map(\.id) == reference.map(\.id))
            precondition(jobs.states.count == reference.count)
            for (n, item) in reference.enumerated() {
                precondition(jobs.position(of: item.id) == jobs.startIndex + n && jobs.states[item.id] == item.state)
            }
            let next = reference.first { $0.state == .waiting && selected.contains($0.id) }
            precondition(jobs.nextWaiting(in: selected).map { jobs[$0].id } == next?.id)
            for filter in QueueFilter.allCases {
                let matches = reference.filter(filter.matches)
                precondition(jobs.count(filter) == matches.count)
                for limit in [0, 1, 60, 120, 500] {
                    precondition(jobs.page(filter, limit: limit).map(\.id) == matches.prefix(limit).map(\.id))
                }
            }
            let old = BackupCounts(queue: reference, results: records)
            let live = BackupCounts(queue: jobs, counts: counts)
            precondition(old.tasks == live.tasks && old.receipts == live.receipts)
            precondition(live.receipts[.verified, default: 0] == records.filter(\.independentlyBacked).count)
        }
        check()
        for step in 0..<240 {
            let n = (step * 37) % reference.count, i = jobs.startIndex + n
            switch step % 6 {
            case 0, 1:
                let state = states[(step / 3) % states.count]
                jobs[i].state = state
                reference[n].state = state
            case 2:
                jobs.complete(at: i)
                reference.swapAt(0, n)
                let removed = reference.removeFirst()
                precondition(jobs.position(of: removed.id) == nil)
            case 3:
                jobs.prioritize(at: i)
                reference.insert(reference.remove(at: n), at: 0)
            case 4:
                jobs.discard(at: i)
                let removed = reference.remove(at: n)
                precondition(jobs.position(of: removed.id) == nil)
            default:
                jobs.append(row(200 + step))
                reference.append(row(200 + step))
            }
            let item = receipts[step % receipts.count]
            if records.count < 3 {
                records.append(item)
                counts.record(item)
            } else {
                counts.record(item, replacing: records[step % 3])
                records[step % 3] = item
            }
            check()
        }
        while let first = jobs.first {
            jobs.complete(at: jobs.startIndex)
            precondition(jobs.states[first.id] == nil)
        }
        reference.removeAll()
        check()
        jobs.append(row(500))
        reference.append(row(500))
        check()

        let sparse = IndexedUploadQueue((0..<100_000).map { i in
            var item = row(i)
            item.state = i >= 99_870 ? .failed : .waiting
            return item
        })
        precondition(sparse.count(.failed) == 130 && sparse.count(.waiting) == 99_870)
        precondition(sparse.page(.all, limit: 60).last?.id == "job-59")
        precondition(sparse.page(.failed, limit: 60).last?.id == "job-99929")
        precondition(sparse.page(.failed, limit: 120).last?.id == "job-99989")
        precondition(sparse.page(.failed, limit: 180).last?.id == "job-99999")
        print("Indexed queue: 100k sparse jobs, paging, 240 mutations and incremental receipt counts passed")
    }

    static func main() throws {
        precondition(!SpaceWarning.phone(nil) && !SpaceWarning.phone(1_000_000_000) && SpaceWarning.phone(999_999_999))
        precondition(!SpaceWarning.nas(primary: nil, backup: nil, reserve: 200))
        precondition(SpaceWarning.nas(primary: 500, backup: 200, reserve: 200))
        precondition(!SpaceWarning.nas(primary: 500, backup: 201, reserve: 200))
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("lumina-queue-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let storeURL = folder.appendingPathComponent("test.sqlite")
        let endpoint = "https://nas.test:1111/one"
        let other = "https://nas.test:2222/two"
        let scope = TransferScope(endpoint: endpoint, serverId: "server", targetId: "album")
        let keys = [
            scope.key,
            TransferScope(endpoint: other, serverId: "server", targetId: "album").key,
            TransferScope(endpoint: endpoint, serverId: "new", targetId: "album").key,
            TransferScope(endpoint: endpoint, serverId: "server", targetId: "new").key
        ]
        precondition(Set(keys).count == keys.count && scope.stable)
        precondition(!TransferScope(endpoint: endpoint, serverId: nil, targetId: "dest").stable)
        precondition(!TransferScope(endpoint: endpoint, serverId: "server", targetId: "").stable)
        let target = AssetUploadTarget(id: "aaa'中文", albumName: "照片",
                                       albumPaths: ["家庭/旅行", "家庭/旅行", "夏天/照片"])
        precondition(target.paths == ["家庭/旅行", "夏天/照片"].sorted())
        let first = QueueEntry(target: target, label: "it's a file.jpg", state: .active, scope: scope.key, automaticID: "plan-1")
        let second = QueueEntry(target: AssetUploadTarget(id: "b", albumName: nil, omitHidden: false), label: "资源.mov", state: .paused)
        let third = QueueEntry(target: AssetUploadTarget(id: "c", albumName: nil), label: "c.jpg")
        var failed = third
        failed.state = .failed
        failed.reason = "未入库"
        do {
            let store = TransferStore(url: storeURL)
            try store.saveQueue([first, second], endpoint: endpoint)
            try store.saveQueue([failed], endpoint: other)
            try store.append(third, endpoint: endpoint)
            try store.update(third, endpoint: endpoint, first: true)
            // An interrupted/invalid transaction must not discard the original queue.
            do {
                try store.saveQueue([first, first], endpoint: endpoint)
                preconditionFailure("Expected duplicate identity rejection")
            } catch is QueueStorageError {}
        }
        let store = TransferStore(url: storeURL)
        let restored = try store.loadQueue(endpoint: endpoint)
        precondition(restored.map(\.id) == [third.id, first.id, second.id])
        precondition(restored[1].state == .waiting && restored[1].forceReverify && restored[1].scope == scope.key)
        precondition(restored[2].state == .paused)
        precondition(restored[1].target.omitHidden == nil && restored[1].target.excludesHidden)
        precondition(restored[2].target.omitHidden == false && !restored[2].target.excludesHidden)
        precondition(restored[1].automaticID == "plan-1" && restored[2].automaticID == nil)
        precondition(restored[1].belongsToAutomaticPlan("plan-1", scope: scope.key))
        precondition(!restored[1].belongsToAutomaticPlan("plan-2", scope: scope.key))
        precondition(!restored[1].belongsToAutomaticPlan("plan-1", scope: keys[1]))
        precondition(!restored[2].belongsToAutomaticPlan(nil, scope: scope.key))
        precondition(!restored.allSatisfy { $0.belongsToAutomaticPlan("plan-1", scope: scope.key) })
        let separate = try store.loadQueue(endpoint: other)
        precondition(separate.count == 1 && separate.first?.reason == "未入库")
        let part = AssetPart(sha256: String(repeating: "a", count: 64), bytes: 10 * 1024 * 1024 * 1024,
                             role: "video", filename: "movie.mov")
        var receipt = Receipt(id: first.id, label: first.label, parts: [part], totalBytes: part.bytes,
                              reused: false, fromLocalCache: false, cleanupAllowedByAsset: true,
                              backupVerified: true, serverEligible: true, syntheticOnly: false, ingestStatus: "imported",
                              receiptId: "xyz", createdAt: Date(), isVideo: true, scope: scope.key)
        var waitingForIngest = receipt, waiting = receipt, ingestFailure = receipt
        waitingForIngest.ingestStatus = "pending"
        waiting.backupVerified = false
        ingestFailure.ingestStatus = "failed"
        let jobs = [first, second, third, failed]
        let mixedRecords = [waitingForIngest, waiting, receipt, ingestFailure, receipt.cachedCopy()]
        checkIndexedQueue(mixedRecords)
        let counts = BackupCounts(queue: jobs, results: mixedRecords)
        for state in QueueFilter.allCases.dropFirst() {
            precondition(counts.tasks[state] == 1 && jobs.filter(state.matches).count == 1)
        }
        for state in ReceiptStage.allCases {
            precondition(counts.receipts[state] == 1 && mixedRecords.filter { ReceiptStage.category($0) == state }.count == 1)
        }
        precondition(receipt.verifiedBackup && !receipt.cachedCopy().verifiedBackup)
        precondition(!receipt.cachedCopy().backupVerified)
        let cutoff = Date(timeIntervalSince1970: 100)
        precondition(receipt.releaseStatus(retainingSince: nil) == "可申请释放，仍需复核")
        precondition(receipt.releaseStatus(retainingSince: cutoff) == "按保留规则跳过")
        precondition(receipt.cachedCopy().releaseStatus(retainingSince: nil) == "先复核本机原件")
        for row in [waitingForIngest, waiting, ingestFailure] {
            precondition(row.releaseStatus(retainingSince: nil) == "保留本机原件")
        }
        var test = receipt
        for time in [nil, cutoff, cutoff.addingTimeInterval(1)] {
            test.createdAt = time
            precondition(test.retainedForSafety(since: cutoff))
        }
        test.createdAt = cutoff.addingTimeInterval(-1)
        precondition(!test.retainedForSafety(since: cutoff))
        test = receipt.cachedCopy()
        test.backupVerified = true
        precondition(!test.independentlyBacked)
        test.remoteChecked = true
        precondition(test.independentlyBacked && !test.verifiedBackup)
        for status in ["failed", "unknown", "pending"] {
            receipt.ingestStatus = status
            precondition(!receipt.verifiedBackup && !receipt.independentlyBacked)
        }
        receipt.ingestStatus = "disabled"
        receipt.syntheticOnly = true
        precondition(receipt.releaseStatus(retainingSince: nil) == "测试回执，不可清理")
        precondition(!receipt.verifiedBackup)
        receipt.syntheticOnly = false
        receipt.cleanupAllowedByAsset = false
        precondition(!receipt.verifiedBackup && receipt.backupVerified)
        let legacy = try JSONDecoder().decode(Receipt.self, from: JSONEncoder().encode(receipt))
        precondition(!legacy.independentlyBacked && !legacy.hasCompleteInventory && legacy.resourceSummary.contains("可能不完整"))
        precondition(legacy.originalStatus == "资源完整性未确认")
        let partial = CachedSyncRecord(modificationTime: 123, albumPaths: target.paths, favorite: true, syncedAt: Date(), receipt: legacy)
        precondition(!partial.matches(time: 123, paths: target.paths, favorite: true, scope: scope.key))
        receipt.resourceCount = 2
        precondition(!receipt.independentlyBacked)
        precondition(receipt.originalStatus != "已核验" && receipt.resourceSummary.contains("1 / 2"))
        receipt.resourceCount = 1
        precondition(receipt.originalStatus == "已核验" && receipt.cachedCopy().originalStatus == "仅有历史记录")
        precondition(receipt.independentlyBacked && !receipt.verifiedBackup)
        receipt.cleanupAllowedByAsset = true
        receipt.backupVerified = false
        precondition(!receipt.verifiedBackup)
        let record = CachedSyncRecord(modificationTime: 123, albumPaths: target.paths, favorite: true, syncedAt: Date(), receipt: receipt)
        precondition(record.matches(time: 123, paths: target.paths, favorite: true, scope: scope.key))
        precondition(!record.matches(time: nil, paths: target.paths, favorite: true, scope: scope.key))
        precondition(!record.matches(time: 123, paths: [], favorite: true, scope: scope.key))
        precondition(!record.matches(time: 123, paths: target.paths, favorite: false, scope: scope.key))
        precondition(!record.matches(time: 123, paths: target.paths, favorite: true, scope: keys[1]))
        try store.finish(first.id, endpoint: endpoint, record: record)
        let saved = try store.cached(first.id, scope: scope.key)
        let absent = try store.cached(first.id, scope: keys[1])
        precondition(saved?.receipt.parts == [part] && absent == nil)
        let historyStore = TransferStore(url: storeURL)
        let firstPage = try historyStore.historyPage(scope: scope.key, after: nil)
        let savedPage = firstPage.receipts
        let emptyPage = try historyStore.historyPage(scope: scope.key, after: firstPage.cursor).receipts
        let wrongTarget = try historyStore.historyPage(scope: keys[3], after: nil).receipts
        precondition(savedPage.map(\.id) == [first.id] && emptyPage.isEmpty && wrongTarget.isEmpty)
        let gallery = try historyStore.galleryRecords(scope: scope.key, after: "")
        let galleryEnd = try historyStore.galleryRecords(scope: scope.key, after: first.id)
        let galleryOther = try historyStore.galleryRecords(scope: keys[3], after: "")
        precondition(gallery.map(\.asset) == [first.id] && gallery.map { $0.record?.receipt.id } == [first.id])
        precondition(galleryEnd.isEmpty && galleryOther.isEmpty)
        var old = savedPage[0]
        precondition(old.fromLocalCache && old.remoteChecked == false && !old.backupVerified)
        old.remoteChecked = true
        old.backupVerified = true
        old.serverEligible = true
        precondition(!old.verifiedBackup)
        let remaining = try store.loadQueue(endpoint: endpoint)
        precondition(remaining.map(\.id) == [third.id, second.id])
        try store.finish(second.id, endpoint: endpoint, record: nil)
        let history = TransferHistory(total: 1, uploaded: 1, skipped: 0, failed: 0, bytes: Int64(part.bytes),
                                      endpoint: endpoint, completed: true)
        try store.save(history)
        let logs = try store.history(endpoint: endpoint)
        precondition(logs.first?.bytes == Int64(part.bytes))
        try store.clear(scope: scope.key)
        let count = try store.count(scope: scope.key)
        let pending = try store.loadQueue(endpoint: endpoint)
        precondition(count == 0 && pending.map(\.id) == [third.id])
        try checkHistoryPaging(folder: folder, template: record)
        try checkRecoveryManifests(folder: folder, template: record.receipt)
        try checkRecovery(folder: folder, entries: [first, second], endpoint: endpoint, other: other)
        print("SQLite recovery, atomicity, isolation, album, history and cleanup-gate checks passed")
        if CommandLine.arguments.contains("--benchmark") {
            for size in [10_000, 100_000] {
                let jobs = (0..<size).map { i in
                    QueueEntry(target: AssetUploadTarget(id: "id-\(i)", albumName: "测试"), label: "图片\(i).heic")
                }
                let started = Date()
                try store.saveQueue(jobs, endpoint: endpoint)
                let written = Date()
                let read = try store.loadQueue(endpoint: endpoint)
                let finished = Date()
                precondition(read.count == size && read.last?.id == jobs.last?.id)
                print("Synthetic jobs \(size): save \(written.timeIntervalSince(started))s, open \(finished.timeIntervalSince(written))s")
            }
        }
    }
}

extension QueueFixtures {
    private static func checkRecoveryManifests(folder: URL, template: Receipt) throws {
        let url = folder.appendingPathComponent("manifests.sqlite")
        let store = TransferStore(url: url)
        let scope = template.scope
        let owner = try TransferStore.RecoveryScope(receiver: scope, device: "phone", token: "original")
        let newPairing = try TransferStore.RecoveryScope(receiver: scope, device: "phone", token: "new")
        let newDevice = try TransferStore.RecoveryScope(receiver: scope, device: "tablet", token: "original")
        var seed = template
        seed.receiptId = String(repeating: "a", count: 64)
        seed.automaticID = "sensitive-plan"
        seed.resourceCount = nil
        var rejected = seed
        rejected.scope = String(repeating: "b", count: 64)
        let otherTarget = try TransferStore.RecoveryScope(receiver: rejected.scope, device: "phone", token: "original")
        do {
            try store.preserveForSampling([seed, rejected], scope: owner)
            preconditionFailure("mixed-scope recovery batch accepted")
        } catch TransferStore.ReleaseReadError.invalid {}
        let empty = try store.recoveryPage(scope: owner, after: nil)
        precondition(empty.receipts.isEmpty && empty.cursor == nil)
        let rows = (0..<137).map { i in
            var receipt = seed
            receipt.id = "device-id-\(i)"
            receipt.label = "movie-\(i)"
            return receipt
        }
        try store.preserveForSampling(rows, scope: owner)
        try store.preserveForSampling(rows, scope: owner)
        try store.clear(scope: scope)
        let reopened = TransferStore(url: url)
        let first = try reopened.recoveryPage(scope: owner, after: nil)
        precondition(first.receipts.count == 100 && first.invalid == 0 && first.cursor != nil)
        precondition(first.receipts.allSatisfy {
            $0.resourceCount == 1 && $0.hasCompleteInventory && $0.fromLocalCache && !$0.cleanupAllowedByAsset &&
                !$0.serverEligible && !$0.verifiedBackup && !$0.backupVerified && $0.remoteChecked == false &&
                $0.scope == scope && $0.parts == seed.parts && $0.automaticID == nil && !$0.id.contains("device-id")
        })
        do {
            _ = try reopened.recoveryPage(scope: otherTarget, after: first.cursor)
            preconditionFailure("cross-scope recovery cursor accepted")
        } catch TransferStore.ReleaseReadError.changed {}
        do {
            _ = try store.recoveryPage(scope: owner, after: first.cursor)
            preconditionFailure("cross-store recovery cursor accepted")
        } catch TransferStore.ReleaseReadError.changed {}
        let active = try reopened.releaseCursor(scope: scope)
        let gallery = try reopened.galleryRecords(scope: scope, after: "")
        let incremental = try reopened.cachedBatch(rows.map(\.id), scope: scope)
        let other = try reopened.recoveryPage(scope: otherTarget, after: nil)
        precondition(active.total == 0 && gallery.isEmpty && incremental.isEmpty && other.receipts.isEmpty)
        for other in [newPairing, newDevice] {
            let privateRows = try reopened.recoveryPage(scope: other, after: nil)
            precondition(privateRows.receipts.isEmpty && privateRows.invalid == 0)
            do {
                _ = try reopened.recoveryPage(scope: other, after: first.cursor)
                preconditionFailure("different pairing resumed a private page")
            } catch TransferStore.ReleaseReadError.changed {}
        }
        var replacement = rows[0]
        replacement.receiptId = String(repeating: "c", count: 64)
        replacement.parts[0].sha256 = String(repeating: "d", count: 64)
        try reopened.preserveForSampling([replacement], scope: owner)
        let second = try reopened.recoveryPage(scope: owner, after: first.cursor)
        precondition(second.cursor == nil && second.invalid == 0 && second.receipts.count == 37)
        precondition((first.receipts + second.receipts).map(\.label) == Array(rows.reversed().map(\.label)))
        let latest = try reopened.recoveryPage(scope: owner, after: nil)
        precondition(latest.receipts.first?.parts == replacement.parts && latest.receipts.first?.id != second.receipts.last?.id)
        var handle: OpaquePointer?
        precondition(sqlite3_open(url.path, &handle) == SQLITE_OK)
        defer { sqlite3_close(handle) }
        let damage = "UPDATE recovery_receipts SET payload='bad' WHERE rowid=(SELECT MIN(rowid) FROM recovery_receipts)"
        precondition(sqlite3_exec(handle, damage, nil, nil, nil) == SQLITE_OK)
        let damaged = try reopened.recoveryPage(scope: owner, after: first.cursor)
        precondition(damaged.receipts.count == 36 && damaged.invalid == 1 && damaged.cursor == nil)
        try reopened.preserveForSampling([replacement], scope: newPairing)
        let separate = try reopened.recoveryPage(scope: newPairing, after: nil)
        precondition(separate.receipts.count == 1 && separate.receipts[0].id != latest.receipts[0].id)
        do {
            try reopened.forgetSamples([latest.receipts[0].id, separate.receipts[0].id], scope: owner)
            preconditionFailure("mixed pairing erasure succeeded")
        } catch TransferStore.ReleaseReadError.changed {}
        let intact = try reopened.recoveryPage(scope: owner, after: nil)
        precondition(intact.receipts.first?.id == latest.receipts[0].id)
        try reopened.forgetSamples([latest.receipts[0].id], scope: owner)
        let forgotten = try TransferStore(url: url).recoveryPage(scope: owner, after: nil)
        let retained = try reopened.recoveryPage(scope: newPairing, after: nil)
        precondition(forgotten.receipts.first?.id == first.receipts[0].id && retained.receipts.count == 1)
        print("PASS recovery-only manifests: pairing, selective removal, rollback, reopen, paging, versions, scope isolation, damage and no cleanup eligibility")
    }

    private static func checkHistoryPaging(folder: URL, template: CachedSyncRecord) throws {
        let url = folder.appendingPathComponent("history.sqlite")
        let store = TransferStore(url: url)
        let scope = template.receipt.scope
        for index in 0..<150 {
            var entry = template
            entry.receipt.id = "item-\(index)"
            try store.finish(entry.receipt.id, endpoint: "test", record: entry)
        }
        let first = try store.historyPage(scope: scope, after: nil)
        precondition(first.total == 150 && first.cursor.hasMore && first.receipts.count == 100)
        let removed = Set(first.receipts.suffix(10).map(\.id))
        try store.removeRecords(Array(removed), scope: scope)
        let more = try store.historyPage(scope: scope, after: first.cursor)
        let remaining = first.receipts.filter { !removed.contains($0.id) } + more.receipts
        precondition(more.total == 140 && more.receipts.count == 50 && !more.cursor.hasMore)
        precondition(Set(remaining.map(\.id)).count == 140 && remaining.last?.id == "item-0")
        precondition(remaining.allSatisfy { $0.fromLocalCache && !$0.verifiedBackup })
        let ids = remaining.map(\.id)
        let all = try store.cachedBatch(ids, scope: scope)
        let none = try store.cachedBatch(ids, scope: "other")
        precondition(all.count == 140 && none.isEmpty)
        do {
            _ = try store.historyPage(scope: "other", after: first.cursor)
            preconditionFailure("A cursor from another target must not be accepted")
        } catch TransferStore.ReleaseReadError.changed {}
        var inserted = template
        inserted.receipt.id = "new"
        try store.finish("new", endpoint: "test", record: inserted)
        let repeated = try store.historyPage(scope: scope, after: first.cursor)
        precondition(repeated.receipts.map(\.id) == more.receipts.map(\.id))
        var database: OpaquePointer?
        precondition(sqlite3_open(url.path, &database) == SQLITE_OK)
        defer { sqlite3_close(database) }
        precondition(sqlite3_exec(database, "UPDATE records SET payload='bad' WHERE asset='item-25'", nil, nil, nil) == SQLITE_OK)
        let withDamage = try store.historyPage(scope: scope, after: first.cursor)
        precondition(withDamage.invalid == 1 && withDamage.receipts.count == 49 && !withDamage.cursor.hasMore)
        let valid = try store.cachedBatch(["item-25", "item-26"], scope: scope)
        precondition(valid.count == 1 && valid["item-26"] != nil)
        print("History cursor: deleting the boundary and nine newer records leaves all 140 receipts visible")
    }

    private static func checkRecovery(folder: URL, entries: [QueueEntry], endpoint: String, other: String) throws {
        for code in [SQLITE_BUSY, SQLITE_LOCKED, SQLITE_FULL, SQLITE_READONLY, SQLITE_IOERR, SQLITE_CANTOPEN] {
            precondition(!QueueStorageError.sqlite(code).canIsolate)
        }
        let url = folder.appendingPathComponent("repair.sqlite")
        let store = TransferStore(url: url)
        try store.saveQueue(entries, endpoint: endpoint)
        try store.saveQueue(entries, endpoint: other)
        var handle: OpaquePointer?
        precondition(sqlite3_open(url.path, &handle) == SQLITE_OK)
        defer { sqlite3_close(handle) }
        func sql(_ text: String) {
            precondition(sqlite3_exec(handle, text, nil, nil, nil) == SQLITE_OK)
        }
        sql("INSERT INTO history VALUES ('\(endpoint)','invalid')")
        let restored = try store.restoreState(endpoint: endpoint)
        precondition(restored.entries.count == entries.count && restored.historyUnavailable)
        do {
            try store.isolateDamage(endpoint: endpoint, confirmed: .corruptDatabase)
            preconditionFailure("An intact store must never be moved")
        } catch QueueStorageError.unavailable {}
        sql("UPDATE queue SET payload='bad' WHERE endpoint='\(endpoint)' AND position=0")
        do {
            _ = try store.loadQueue(endpoint: endpoint)
            preconditionFailure("A damaged payload must be isolated explicitly")
        } catch QueueStorageError.invalidQueue {}
        sql("BEGIN IMMEDIATE")
        do {
            try store.isolateDamage(endpoint: endpoint, confirmed: .invalidQueue)
            preconditionFailure("SQLite busy must keep every endpoint intact")
        } catch QueueStorageError.unavailable {}
        sql("ROLLBACK")
        try store.isolateDamage(endpoint: endpoint, confirmed: .invalidQueue)
        let current = try store.restoreState(endpoint: endpoint)
        let untouched = try store.loadQueue(endpoint: other)
        precondition(current.entries.map(\.id) == [entries[1].id] && current.historyUnavailable)
        precondition(untouched.map(\.id) == entries.map(\.id))
        var query: OpaquePointer?
        precondition(sqlite3_prepare_v2(handle, "SELECT COUNT(*) FROM isolated_tasks WHERE payload='bad'", -1, &query, nil) == SQLITE_OK)
        precondition(sqlite3_step(query) == SQLITE_ROW && sqlite3_column_int(query, 0) == 1)
        sqlite3_finalize(query)
        let bad = folder.appendingPathComponent("broken.sqlite")
        let bytes = Data(repeating: 0x42, count: 8192)
        try bytes.write(to: bad)
        let broken = TransferStore(url: bad)
        do {
            _ = try broken.loadQueue(endpoint: endpoint)
            preconditionFailure("Not a database")
        } catch QueueStorageError.corruptDatabase {}
        try broken.isolateDamage(endpoint: endpoint, confirmed: .corruptDatabase)
        let dirs = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        let archive = dirs.first { $0.lastPathComponent.hasPrefix("damaged-") }!
        let saved = try Data(contentsOf: archive.appendingPathComponent(bad.lastPathComponent))
        let empty = try broken.loadQueue(endpoint: endpoint)
        precondition(bytes == saved && empty.isEmpty)
        let interrupted = folder.appendingPathComponent("interrupted.sqlite")
        try Data().write(to: interrupted.appendingPathExtension("isolating"))
        do {
            _ = try TransferStore(url: interrupted).loadQueue(endpoint: endpoint)
            preconditionFailure("An interrupted move must never allow a silent empty replacement")
        } catch QueueStorageError.incompleteRecovery {}
        precondition(!FileManager.default.fileExists(atPath: interrupted.path))
        print("Queue isolation: busy, malformed log, one broken row, intact second target, quarantine and interrupted move passed")
    }
}
