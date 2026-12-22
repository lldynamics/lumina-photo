import Foundation

@main
struct QueueFixtures {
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
        let savedPage = try historyStore.receiptPage(scope: scope.key, offset: 0)
        let emptyPage = try historyStore.receiptPage(scope: scope.key, offset: 1)
        let wrongTarget = try historyStore.receiptPage(scope: keys[3], offset: 0)
        precondition(savedPage.map(\.id) == [first.id] && emptyPage.isEmpty && wrongTarget.isEmpty)
        let gallery = try historyStore.galleryRecords(scope: scope.key, after: "")
        let galleryEnd = try historyStore.galleryRecords(scope: scope.key, after: first.id)
        let galleryOther = try historyStore.galleryRecords(scope: keys[3], after: "")
        precondition(gallery.map(\.receipt.id) == [first.id] && galleryEnd.isEmpty && galleryOther.isEmpty)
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
