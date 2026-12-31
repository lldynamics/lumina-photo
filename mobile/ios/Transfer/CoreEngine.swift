import Foundation
import CryptoKit
import Photos
import UIKit

// PhotoKit delivers an asset in order on a serial queue. Hash those same bytes as
// they arrive. A preview never needs to write a second copy of a video.
// Each instance handles one read. delivery guards its file and digest until completion.
// lock protects the request ID and cancellation flag and is never held while waiting on delivery.
final class ResourceStream: @unchecked Sendable {
    private let lock = NSLock()
    private var request: PHAssetResourceDataRequestID?
    private var stopped = false
    // Serialize file and digest state with completion, independently of cancellation.
    private let delivery = NSLock()
    private var finished = false
    private var size = 0
    private var nextCapacityCheck = 0
    private var digest = SHA256()
    private var failure: Error?

    private func stop() {
        let id = lock.withLock { stopped = true; return request }
        if let id { PHAssetResourceManager.default().cancelDataRequest(id) }
    }

    private func consume(_ bytes: Data, file: FileHandle?, url: URL?) {
        delivery.lock()
        defer { delivery.unlock() }
        guard !finished, failure == nil, !lock.withLock({ stopped }) else { return }
        do {
            if let file, let url {
                if size + bytes.count >= nextCapacityCheck {
                    // NSURL caches resource values per instance. Check a fresh
                    // file URL each time and reserve through the next probe.
                    let current = URL(fileURLWithPath: url.path)
                    let values = try current.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey])
                    let free = values.volumeAvailableCapacityForImportantUsage ?? values.volumeAvailableCapacity.map(Int64.init)
                    let interval = 4 * 1024 * 1024
                    guard let free, free > Int64(512 * 1024 * 1024 + bytes.count + interval) else { throw TransferError.localStorage }
                    nextCapacityCheck = size + bytes.count + interval
                }
                try file.write(contentsOf: bytes)
            }
            digest.update(data: bytes)
            size += bytes.count
        } catch {
            failure = error
            DispatchQueue.global().async { self.stop() }
        }
    }

    // Keep PhotoKit resources on their caller's executor. The gallery matcher
    // hashes on a utility task, while share/export views can stay on MainActor.
    func read(_ resource: PHAssetResource, options: PHAssetResourceRequestOptions, destination: URL?,
              role: String, filename: String, isolation: isolated (any Actor)? = #isolation) async throws -> AssetPart {
        let handle: FileHandle?
        if let destination {
            guard FileManager.default.createFile(atPath: destination.path, contents: nil) else { throw TransferError.localStorage }
            handle = try FileHandle(forWritingTo: destination)
        } else {
            handle = nil
        }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let id = PHAssetResourceManager.default().requestData(for: resource, options: options) { @Sendable bytes in
                    self.consume(bytes, file: handle, url: destination)
                } completionHandler: { @Sendable error in
                    do {
                        self.delivery.lock()
                        defer { self.delivery.unlock() }
                        self.finished = true
                        try handle?.close()
                        if let failure = self.failure { throw failure }
                        if self.lock.withLock({ self.stopped }) { throw CancellationError() }
                        if let error { throw error }
                        guard self.size > 0 else { throw TransferError.unavailable }
                        let hash = self.digest.finalize().map { String(format: "%02x", $0) }.joined()
                        continuation.resume(returning: AssetPart(sha256: hash, bytes: self.size, role: role, filename: filename))
                    } catch { continuation.resume(throwing: error) }
                }
                if lock.withLock({ request = id; return stopped }) { stop() }
            }
        } onCancel: { self.stop() }
    }
}

// Coalesce simultaneous probes from the export and upload workers. Cleanup always
// uses its own fresh verification and never consults the coalescer.
actor VerificationHub {
    let client: NASClient
    let enabled: Bool
    private var pending: [(UUID, [AssetPart])] = []
    private var callbacks: [UUID: CheckedContinuation<Verdict, Error>] = [:]
    private var activeHashes = Set<String>()
    private var uploadedHashes = Set<String>()

    init(client: NASClient, enabled: Bool) {
        self.client = client
        self.enabled = enabled
    }

    // Identical originals in different albums may arrive on two workers. Only
    // one worker should write/reassemble a given content-addressed resource.
    func claim(_ hash: String) async throws -> Bool {
        while activeHashes.contains(hash) { try await Task.sleep(for: .milliseconds(150)) }
        try Task.checkCancellation()
        if uploadedHashes.contains(hash) { return false }
        activeHashes.insert(hash)
        return true
    }

    func release(_ hash: String, complete: Bool) {
        activeHashes.remove(hash)
        if complete { uploadedHashes.insert(hash) }
    }

    func check(_ parts: [AssetPart]) async throws -> Verdict {
        guard enabled else { return try await client.verify(parts) }
        try Task.checkCancellation()
        let id = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Verdict, Error>) in
                callbacks[id] = c
                pending.append((id, parts))
                if pending.count == 1 {
                    Task {
                        try? await Task.sleep(for: .milliseconds(20))
                        await flush()
                    }
                }
            }
        } onCancel: {
            Task { await self.cancel(id) }
        }
    }

    private func cancel(_ id: UUID) {
        callbacks.removeValue(forKey: id)?.resume(throwing: CancellationError())
    }

    private func flush() async {
        let batch = pending.filter { callbacks[$0.0] != nil }
        pending.removeAll()
        guard !batch.isEmpty else { return }
        do {
            let results = try await client.verifyBatch(batch.map(\.1), supported: true)
            for (item, result) in zip(batch, results) {
                callbacks.removeValue(forKey: item.0)?.resume(returning: result)
            }
        } catch {
            for item in batch { callbacks.removeValue(forKey: item.0)?.resume(throwing: error) }
        }
    }
}

extension UploadModel {
    func rebuildIndexes() {
        resultIndexes = [:]
        resultIndexes.reserveCapacity(results.count)
        failedReceiptIDs.removeAll()
        receiptCounts = ReceiptCounts()
        for (index, receipt) in results.enumerated() {
            resultIndexes[receipt.id] = index
            if receipt.ingestStatus == "failed" { failedReceiptIDs.insert(receipt.id) }
            receiptCounts.record(receipt)
        }
    }

    func updateFailures() {
        libraryGeneration &+= 1
        failures = queue.entries(matching: .failed).map { item in
            FailedItem(id: item.id, label: item.label, reason: item.reason ?? "未完成",
                       albumName: item.target.albumName)
        }
    }

    func restore(endpoint: String) {
        guard !running else { return }
        let trimmed = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = URL(string: trimmed)?.absoluteString ?? trimmed
        let generation = UUID()
        queueGeneration = generation
        restoreIssue = nil
        queueEndpoint = key
        activeEndpoint = nil
        inspectionTask?.cancel()
        preflight = nil
        serverStatus = nil
        statusError = nil
        results = []
        receiptCounts = ReceiptCounts()
        failedReceiptIDs.removeAll()
        failures = []
        resultIndexes = [:]
        cachedCount = 0
        historyCursor = nil
        queue = IndexedUploadQueue()
        libraryGeneration &+= 1
        history = []
        lastSuccess = nil
        progressDone = 0
        progressTotal = 0
        uploadedBytes = 0
        bytesPerSecond = 0
        skippedCacheCount = 0
        skippedRemoteCount = 0
        uploadedItemCount = 0
        paused = false
        message = ""
        preparingQueue = !key.isEmpty
        guard !key.isEmpty else { return }
        Task {
            defer { if queueGeneration == generation { preparingQueue = false } }
            do {
                let (pending, logs, historyUnavailable) = try await Task.detached(priority: .utility) { [store] in
                    let saved = try store.restoreState(endpoint: key)
                    return (IndexedUploadQueue(saved.entries), saved.history, saved.historyUnavailable)
                }.value
                guard queueGeneration == generation else { return }
                queue = pending
                history = logs
                lastSuccess = logs.first(where: { $0.completed && $0.failed == 0 })?.date
                if !running {
                    paused = !queue.isEmpty
                    if paused { message = "上次还有 \(queue.count) 项未完成，可继续上传。" }
                }
                if historyUnavailable { message += " 历史日志暂时无法读取，待上传任务已保留。" }
                updateFailures()
            } catch {
                guard queueGeneration == generation else { return }
                restoreIssue = error as? QueueStorageError ?? .unavailable
                message = restoreIssue?.localizedDescription ?? error.localizedDescription
            }
        }
    }

    func isolateQueueDamage(_ issue: QueueStorageError, generation: UUID) {
        guard !running, !preparingQueue, !preflighting, issue == restoreIssue, issue.canIsolate,
              generation == queueGeneration, !queueEndpoint.isEmpty else { return }
        let endpoint = queueEndpoint
        preparingQueue = true
        Task {
            do {
                try await Task.detached(priority: .utility) { [store] in
                    try store.isolateDamage(endpoint: endpoint, confirmed: issue)
                }.value
                guard generation == queueGeneration else { return }
                galleryChanges.invalidate()
                publishGalleryChanges()
                restore(endpoint: endpoint)
            } catch {
                guard generation == queueGeneration else { return }
                preparingQueue = false
                restoreIssue = error as? QueueStorageError ?? .unavailable
                message = error.localizedDescription
            }
        }
    }

    func prioritize(_ id: String) {
        guard !preparingQueue, let index = queue.position(of: id), queue[index].state == .waiting else { return }
        do {
            let row = queue[index]
            try store.update(row, endpoint: queueEndpoint, first: true)
            queue.prioritize(at: index)
        } catch { message = error.localizedDescription }
    }

    var width: Int {
        let thermal = ProcessInfo.processInfo.thermalState
        if thermal == .critical { return 0 }
        let lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        let base: Int
        if lowPower || thermal == .serious || (bytesPerSecond > 0 && bytesPerSecond < 400_000) {
            base = 1
        } else {
            base = min(3, max(1, transferConcurrency))
        }
        // Let photos continue flowing while a queued video waits on videoWorker.
        return min(4, base + (lowPower || thermal == .serious ? 0 : min(2, waitingVideos)))
    }

    private func recordUpload(_ delta: Int64, run: UUID) {
        guard running && run == runID else { return }
        uploadedBytes += delta
        let interval = Date().timeIntervalSince(speedSample.time)
        if interval >= 0.5 {
            let rate = Double(uploadedBytes - speedSample.bytes) / interval
            bytesPerSecond = bytesPerSecond > 0 ? 0.65 * bytesPerSecond + 0.35 * rate : rate
            speedSample = (Date(), uploadedBytes)
        }
    }

    func process(_ original: QueueEntry, client: NASClient, hub: VerificationHub,
                         scope: TransferScope, status: ServerStatus, useBackground: Bool) async {
        var entry = original
        let id = entry.id
        let endpoint = client.canonicalEndpoint
        do {
            try Task.checkCancellation()
            let omitHidden = entry.target.excludesHidden
            let asset = try Self.asset(id, omitHidden: omitHidden, selection: entry.target.selection)
            let access = AssetReadCheck(id: id, omitHidden: omitHidden, modified: asset.modificationDate)
            let stamp = asset.modificationDate?.timeIntervalSince1970
            let paths = entry.target.paths
            if scope.stable && incrementalOnly && !entry.forceReverify,
               var cached = try await Task.detached(priority: .utility, operation: { [store, scopeKey = scope.key] in
                   try store.cached(id, scope: scopeKey)
               }).value, let stamp,
               cached.modificationTime == stamp, cached.receipt.scope == scope.key,
               cached.isFromPairing(client.pairingOwner),
               let (_, currentPlan) = try? Self.supportedResources(asset, requireExactCleanupPolicy: false),
               cached.receipt.matchesResourceRoles(currentPlan.entries.map(\.role)) {
                var changed = false
                if cached.receipt.ingestStatus == "pending", let receiptId = cached.receipt.receiptId {
                    do {
                        cached.receipt.ingestStatus = try await client.fetchReceipt(receiptId).ingestStatus
                    } catch TransferError.rejected(404) {
                        cached.receipt.ingestStatus = "unknown"
                    }
                    changed = true
                }
                if cached.albumPaths != paths || cached.favorite != asset.isFavorite {
                    // Album-only changes can be submitted without exporting the original again.
                    // A missing original falls back to normal export + verification.
                    let parts = cached.receipt.parts
                    let valid = try await hub.check(parts)
                    if valid.complete && valid.items.allSatisfy(\.present) {
                        let date = asset.creationDate.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }
                        try access.check()
                        let receipt = try await client.commitItem(filename: cached.receipt.label,
                                                                  albumName: entry.target.albumName,
                                                                  mtimeMs: date, parts: parts, albumPaths: paths,
                                                                  favorite: asset.isFavorite)
                        galleryChanges.remoteChanged = true
                        try validateCommit(receipt, count: parts.count, scope: scope, status: status)
                        cached.receipt.receiptId = receipt.receiptId
                        cached.receipt.ingestStatus = receipt.ingestStatus
                        cached.receipt.releaseProofAt = nil
                        cached.receipt.serverEligible = false
                        cached.albumPaths = paths
                        cached.favorite = asset.isFavorite
                        changed = true
                    }
                }
                if cached.matches(time: stamp, paths: paths, favorite: asset.isFavorite, scope: scope.key) ||
                    (cached.receipt.ingestStatus == "pending" && paths == cached.albumPaths && cached.favorite == asset.isFavorite) {
                    try access.check()
                    if cached.receipt.automaticID != entry.automaticID || cached.receipt.omitHidden != omitHidden {
                        cached.receipt.automaticID = entry.automaticID
                        cached.receipt.omitHidden = omitHidden
                        changed = true
                    }
                    let recordToWrite = changed ? cached : nil
                    try await Task.detached(priority: .utility) { [store] in
                        try store.finish(id, endpoint: endpoint, record: recordToWrite)
                    }.value
                    if changed { galleryChanges.record(id, scope: scope.key) }
                    skippedCacheCount += 1
                    finish(cached.receipt.cachedCopy())
                    return
                }
            }

            // Reserve room for the next video only after the previous video is done.
            if asset.mediaType == .video {
                if videoWorker != nil {
                    waitingVideos += 1
                    defer { waitingVideos = max(0, waitingVideos - 1) }
                    while videoWorker != nil { try await Task.sleep(for: .milliseconds(200)) }
                }
                videoWorker = id
            }
            defer { if videoWorker == id { videoWorker = nil } }
            message = "正在导出并核验第 \(progressDone + 1) 项…"
            let run = runID
            try access.check()
            defer {
                if iCloudProgressByAsset.removeValue(forKey: id) != nil {
                    let values = iCloudProgressByAsset.values
                    iCloudDownloadProgress = values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
                }
            }
            let stage = try await Self.stage(asset, allowNetwork: allowICloudDownload && isOnWiFi,
                                             requireExactCleanupPolicy: false, omitHidden: omitHidden) { [weak self] value in
                Task { @MainActor in
                    guard let self, self.runID == run, self.workers[id] != nil else { return }
                    self.iCloudProgressByAsset[id] = value
                    let values = self.iCloudProgressByAsset.values
                    self.iCloudDownloadProgress = values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
                }
            }
            defer {
                let stageDir = stage.dir
                Task.detached(priority: .utility) { try? FileManager.default.removeItem(at: stageDir) }
            }
            try Task.checkCancellation()
            if iCloudProgressByAsset.removeValue(forKey: id) != nil {
                let values = iCloudProgressByAsset.values
                iCloudDownloadProgress = values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
            }
            entry.label = stage.label
            if let index = queue.position(of: id) { queue[index].label = stage.label }
            let parts = stage.items.map(\.part)
            if let maxBytes = status.maxResourceBytes, parts.contains(where: { Int64($0.bytes) > maxBytes }) {
                throw TransferError.unsupported
            }
            try access.check()
            var proofStarted = Date()
            let before = try await hub.check(parts)
            var uploaded = false
            for (index, resource) in stage.items.enumerated() where !before.items[index].present {
                try Task.checkCancellation()
                message = "上传 \(stage.label) · \(progressDone)/\(progressTotal)"
                let hash = resource.part.sha256
                if try await hub.claim(hash) {
                    do {
                        try await client.uploadSmart(resource.part, file: resource.file, stageDir: stage.dir,
                                                     useBackground: useBackground, supportsChunked: status.chunkedUploadSupported == true,
                                                     preferredChunkSize: status.chunkSizeBytes,
                                                     concurrency: width > 1 ? 2 : 1, access: access) { [weak self] bytes in
                            Task { @MainActor in self?.recordUpload(bytes, run: run) }
                        }
                        uploaded = true
                        await hub.release(hash, complete: true)
                    } catch {
                        await hub.release(hash, complete: false)
                        throw error
                    }
                }
            }
            if !before.complete { proofStarted = Date() }
            let verified = before.complete ? before : try await hub.check(parts)
            guard verified.complete && verified.items.allSatisfy(\.present) else { throw TransferError.wrongReceipt }
            try Task.checkCancellation()
            let current = try Self.asset(id, omitHidden: omitHidden)
            guard current.modificationDate == asset.modificationDate else { throw TransferError.changedAsset }
            let mtime = asset.creationDate.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }
            let commit = try await client.commitItem(filename: stage.label, albumName: entry.target.albumName,
                                                     mtimeMs: mtime, parts: parts, albumPaths: paths, favorite: current.isFavorite)
            galleryChanges.remoteChanged = true
            try validateCommit(commit, count: parts.count, scope: scope, status: status)
            try Task.checkCancellation()
            var receipt = Receipt(id: id, label: stage.label, parts: parts, totalBytes: parts.reduce(0) { $0 + $1.bytes },
                                  reused: !uploaded, fromLocalCache: false, cleanupAllowedByAsset: stage.cleanupAllowed,
                                  backupVerified: verified.backupVerified && verified.items.allSatisfy(\.backed),
                                  serverEligible: scope.stable && status.readyForRelease &&
                                      verified.confirmsCatalog(exportEnabled: status.exportEnabled) &&
                                      verified.cleanupEligible && verified.complete &&
                                      verified.backupVerified && stage.cleanupAllowed && !status.syntheticOnly &&
                                      !verified.syntheticOnly && status.backupMounted && commit.receiptId?.isEmpty == false,
                                  syntheticOnly: status.syntheticOnly || verified.syntheticOnly,
                                  ingestStatus: commit.ingestStatus, receiptId: commit.receiptId,
                                  createdAt: asset.creationDate, isVideo: asset.mediaType == .video, scope: scope.key,
                                  lastVerified: Date(), resourceCount: parts.count,
                                  automaticID: entry.automaticID, omitHidden: omitHidden, pairingOwner: client.pairingOwner)
            if receipt.verifiedBackup, let target = status.targetId,
               client.acceptsReceipt(receipt, target: target),
               status.exportEnabled.map({ Self.isValidIngest(commit.ingestStatus, exportEnabled: $0) }) == true {
                receipt.releaseProofAt = proofStarted
            }
            let record = CachedSyncRecord(modificationTime: stamp, albumPaths: paths, favorite: current.isFavorite,
                                          syncedAt: Date(), receipt: receipt)
            let savedRecord = scope.stable ? record : nil
            try await Task.detached(priority: .utility) { [store] in
                try store.finish(id, endpoint: endpoint, record: savedRecord)
            }.value
            if scope.stable { galleryChanges.record(id, scope: scope.key) }
            if uploaded { uploadedItemCount += 1 } else { skippedRemoteCount += 1 }
            finish(receipt)
        } catch {
            guard let index = queue.position(of: id) else { return }
            let error: Error = TransferRules.isOutOfSpace(error) ? TransferError.localStorage : error
            let manual = queue[index].state == .paused
            let cancelled = manual || Task.isCancelled || error is CancellationError || (!wifiAvailable && error is URLError)
            let temporary = Self.isTemporary(error)
            var blocking = temporary || error is QueueStorageError || error is URLError
            if let te = error as? TransferError {
                switch te {
                case .rateLimited, .insufficientStorage, .localStorage, .changedTarget, .changedUploadKey, .rejected(401), .rejected(403):
                    blocking = true
                default: break
                }
            }
            let nsErr = error as NSError
            let isCloudOnly = nsErr.domain == PHPhotosErrorDomain && nsErr.code == PHPhotosError.networkAccessRequired.rawValue
            let reasonText = isCloudOnly
                ? "此项目原件仅存于 iCloud，请开启「允许从 iCloud 拉取原件」并连接 Wi-Fi 后重试。"
                : TransferRules.connectionError(error)
            entry.state = manual ? .paused : (cancelled || blocking) ? .waiting : .failed
            entry.reason = cancelled ? nil : reasonText
            entry.forceReverify = true
            queue[index] = entry
            libraryGeneration &+= 1
            if entry.state == .failed {
                failures.append(FailedItem(id: id, label: entry.label, reason: reasonText, albumName: entry.target.albumName))
                progressDone += 1
            }
            let entryToSave = entry
            do {
                try await Task.detached(priority: .utility) { [store] in
                    try store.update(entryToSave, endpoint: endpoint)
                }.value
            }
            catch { message = TransferRules.pausedReasonPrefix + TransferRules.connectionError(error); pause(); return }
            if blocking && !cancelled && !paused {
                transientFailure = temporary
                message = TransferRules.pausedReasonPrefix + reasonText
                pause()
            }
        }
    }

    private func validateCommit(_ commit: CommitReceipt, count: Int, scope: TransferScope, status: ServerStatus) throws {
        if status.exportEnabled == true {
            guard commit.ingestStatus != "disabled",
                  commit.exportedPaths.count >= count || ["imported", "duplicate"].contains(commit.ingestStatus)
            else { throw TransferError.ingestFailed }
        }
        if scope.stable && (commit.receiptId?.isEmpty != false || commit.ingestStatus == "unknown") {
            throw TransferError.wrongReceipt
        }
    }

    // Track failures as receipts change so upload progress never scans the entire history.
    func recordReceipt(_ receipt: Receipt) {
        receiptCounts.record(receipt, replacing: resultIndexes[receipt.id].map { results[$0] })
        if receipt.ingestStatus == "failed" { failedReceiptIDs.insert(receipt.id) }
        else { failedReceiptIDs.remove(receipt.id) }
        if let index = resultIndexes[receipt.id] { results[index] = receipt }
        else {
            resultIndexes[receipt.id] = results.count
            results.append(receipt)
        }
    }

    private func finish(_ receipt: Receipt) {
        recordReceipt(receipt)
        if let index = queue.position(of: receipt.id) {
            queue.complete(at: index)
            libraryGeneration &+= 1
        }
        progressDone += 1
    }
}

extension UploadModel {
    func cancelInspection() {
        inspectionTask?.cancel()
    }

    // Do not show error.userInfo or localized descriptions here. PhotoKit and
    // file errors can include private paths, filenames or asset identifiers.
    private nonisolated static func inspectionReason(_ error: Error) -> String {
        if let issue = error as? BackupResourceIssue { return issue.reason }
        switch error {
        case TransferError.inaccessibleAsset: return String(localized: "项目已隐藏、移除或不在授权范围内")
        case TransferError.changedAsset: return String(localized: "选择后原件发生变化")
        case TransferError.unavailable: return String(localized: "未读到原件数据")
        case TransferError.permission: return String(localized: "没有照片读取权限")
        default:
            let ns = error as NSError
            if ns.domain == PHPhotosErrorDomain { return String(localized: "照片图库读取失败（PhotoKit \(ns.code)）") }
            return String(localized: "本机读取失败（错误码 \(ns.code)）")
        }
    }

    // Only value types leave the background task. Release each PhotoKit
    // fetch batch before waiting on the next main-actor progress update.
    private nonisolated static func estimate(
        targets: [AssetUploadTarget], store: TransferStore, scope: TransferScope, pairingOwner: String?,
        progress: @MainActor @Sendable (Int) -> Void
    ) async throws -> PreflightReport {
        var report = PreflightReport(total: targets.count, accurate: false)
        var lastUpdate = ContinuousClock.now
        for start in stride(from: 0, to: targets.count, by: 128) {
            try Task.checkCancellation()
            let end = min(start + 128, targets.count)
            try autoreleasepool {
                let batch = targets[start..<end]
                let ids = batch.map(\.id)
                let assets = Self.fetchAssets(ids: ids)
                let cached = scope.stable ? try store.cachedBatch(ids, scope: scope.key) : [:]
                for target in batch {
                    try Task.checkCancellation()
                    guard let asset = assets[target.id], !target.excludesHidden || !asset.isHidden else {
                        report.recordUnsupported(Self.inspectionReason(TransferError.inaccessibleAsset))
                        continue
                    }
                    let modified = asset.modificationDate?.timeIntervalSince1970
                    if let selection = target.selection, selection.modified != modified {
                        report.recordUnsupported(Self.inspectionReason(TransferError.changedAsset))
                        continue
                    }
                    if asset.mediaSubtypes.contains(.photoLive) { report.live += 1 }
                    let resources: [PHAssetResource], plan: BackupPlan
                    do {
                        (resources, plan) = try Self.supportedResources(asset, requireExactCleanupPolicy: false)
                    } catch {
                        report.recordUnsupported(Self.inspectionReason(error))
                        continue
                    }
                    var bytes: Int64?
                    if #available(iOS 27, *) {
                        bytes = PreflightReport.knownSize(plan.entries.map { resources[$0.index].dataSize })
                    }
                    let record = cached[target.id].flatMap { $0.isFromPairing(pairingOwner) ? $0 : nil }
                    report.estimate(record: record, modified: modified, roles: plan.entries.map(\.role), bytes: bytes)
                }
            }
            if end == targets.count || lastUpdate.duration(to: .now) >= .milliseconds(150) {
                await progress(end)
                lastUpdate = .now
            }
        }
        return report
    }

    func inspect(targets: [AssetUploadTarget], client: NASClient, accurate: Bool) async {
        guard !running, !preflighting, !preparingQueue, !checkingStatus else { return }
        preflighting = true
        preflight = nil
        message = String(localized: "正在验证接收端连接…")
        let generation = queueGeneration
        let task = Task {
            defer { preflighting = false; inspectionTask = nil }
            do {
                let status = try await fetchReceiverStatus(client)
                guard queueGeneration == generation else { return }
                let scope = client.scope(for: status)
                if !accurate {
                    let estimator = Task.detached(priority: .utility) { [store] in
                        try await Self.estimate(targets: targets, store: store, scope: scope, pairingOwner: client.pairingOwner) { completed in
                            if self.queueGeneration == generation && !Task.isCancelled {
                                self.message = "预检 \(completed)/\(targets.count)"
                            }
                        }
                    }
                    let result = try await withTaskCancellationHandler {
                        try await estimator.value
                    } onCancel: { estimator.cancel() }
                    try Task.checkCancellation()
                    guard generation == queueGeneration else { return }
                    preflight = result
                    message = "已按本机记录估算，实际上传以 NAS 核验结果为准。"
                    return
                }
                var report = PreflightReport(total: targets.count, accurate: true)
                var batch = [[AssetPart]]()
                for (idx, target) in targets.enumerated() {
                    try Task.checkCancellation()
                    if idx % 25 == 0 {
                        message = "预检 \(idx + 1)/\(targets.count)"
                        await Task.yield()
                    }
                    do {
                        let asset = try Self.asset(target.id, omitHidden: target.excludesHidden, selection: target.selection)
                        if asset.mediaSubtypes.contains(.photoLive) { report.live += 1 }
                        let stage = try await Self.stage(asset, allowNetwork: false, requireExactCleanupPolicy: false,
                                                         hashOnly: true, omitHidden: target.excludesHidden)
                        defer { try? FileManager.default.removeItem(at: stage.dir) }
                        batch.append(stage.items.map(\.part))
                    } catch is CancellationError { throw CancellationError() }
                    catch let error as QueueStorageError { throw error }
                    catch {
                        let ns = error as NSError
                        if ns.domain == PHPhotosErrorDomain && ns.code == PHPhotosError.Code.networkAccessRequired.rawValue {
                            report.cloud += 1
                        } else { report.recordUnsupported(Self.inspectionReason(error)) }
                    }
                    if !batch.isEmpty && (batch.count == 16 || idx == targets.count - 1) {
                        let verdicts: [Verdict]
                        do {
                            verdicts = try await client.verifyBatch(batch, supported: status.verifyBatchSupported == true)
                        } catch let error as URLError {
                            receiverFailed(error, endpoint: client.canonicalEndpoint, generation: generation)
                            throw error
                        }
                        for (parts, verdict) in zip(batch, verdicts) {
                            if parts.contains(where: { $0.role == "sidecar" }) { report.withEditAttachment += 1 }
                            let needed = zip(parts, verdict.items).filter { !$0.1.present }
                            if needed.isEmpty { report.existing += 1 }
                            else {
                                report.addPending(bytes: PreflightReport.knownSize(needed.map { $0.0.bytes }))
                            }
                        }
                        batch.removeAll()
                    }
                }
                try Task.checkCancellation()
                guard generation == queueGeneration else { return }
                preflight = report
                message = "已核对本机可读原件。iCloud 未下载项目未计入待传容量。"
            } catch {
                guard generation == queueGeneration else { return }
                let cancelled = Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled
                message = cancelled ? "预检已取消。" : TransferRules.connectionError(error)
            }
        }
        inspectionTask = task
        await withTaskCancellationHandler {
            await task.value
        } onCancel: { task.cancel() }
    }

    func loadSavedReceipts(client: NASClient) async {
        guard !running, !preparingQueue, !preflighting, !checkingStatus else { return }
        preparingQueue = true
        let generation = queueGeneration
        defer { if queueGeneration == generation { preparingQueue = false } }
        do {
            let status = try await fetchReceiverStatus(client)
            let scope = client.scope(for: status)
            guard generation == queueGeneration, scope.stable, client.canonicalEndpoint == queueEndpoint,
                  results.allSatisfy({ $0.scope == scope.key }) else { throw TransferError.changedTarget }
            let cursor = historyCursor
            let page = try await Task.detached(priority: .utility) { [store] in
                try store.historyPage(scope: scope.key, after: cursor)
            }.value
            guard generation == queueGeneration else { return }
            for receipt in page.receipts where resultIndexes[receipt.id] == nil {
                recordReceipt(receipt)
            }
            reconcileCachedCount(page.total)
            historyCursor = page.cursor
            let skipped = page.invalid > 0 ? " 跳过 \(page.invalid) 项异常记录，请重新核验。" : ""
            message = "本页读取 \(page.receipts.count) 项，共 \(page.total) 条历史回执。历史记录不能直接用于清理。" + skipped
        } catch {
            if generation == queueGeneration { message = TransferRules.connectionError(error) }
        }
    }

    func reviewReceipts(_ ids: Set<String>, client: NASClient) async {
        guard !ids.isEmpty, !running, !preparingQueue, !preflighting, !checkingStatus else { return }
        let generation = queueGeneration
        preparingQueue = true
        do {
            let status = try await fetchReceiverStatus(client)
            let scope = client.scope(for: status)
            guard generation == queueGeneration, scope.stable, client.canonicalEndpoint == queueEndpoint,
                  results.allSatisfy({ $0.scope == scope.key }) else { throw TransferError.changedTarget }
            let saved = try await Task.detached(priority: .utility) { [store] in
                try ids.compactMap { id in try store.cached(id, scope: scope.key)?.receipt.cachedCopy() }
            }.value
            guard generation == queueGeneration else { return }
            for receipt in saved where receipt.scope == scope.key && resultIndexes[receipt.id] == nil {
                recordReceipt(receipt)
            }
            preparingQueue = false
            await refreshReceipts(client: client, limitedTo: ids)
        } catch {
            if generation == queueGeneration {
                preparingQueue = false
                message = TransferRules.connectionError(error)
            }
        }
    }

    func refreshReceipts(client: NASClient, limitedTo: Set<String>? = nil) async {
        guard !running, !preparingQueue, !preflighting, !checkingStatus else { return }
        guard !restoreFailed else { message = QueueStorageError.unavailable.localizedDescription; return }
        let generation = queueGeneration
        running = true
        defer { running = false; publishGalleryChanges() }
        do {
            let status = try await fetchReceiverStatus(client)
            let scope = client.scope(for: status)
            let client = try client.boundForWriting(status)
            guard generation == queueGeneration, client.canonicalEndpoint == queueEndpoint,
                  results.allSatisfy({ $0.scope == scope.key }) else {
                throw TransferError.changedTarget
            }
            var count = 0
            let indexes = results.indices.filter { limitedTo?.contains(results[$0].id) ?? true }
            for start in stride(from: 0, to: indexes.count, by: 16) {
                try Task.checkCancellation()
                let window = indexes[start ..< min(start + 16, indexes.count)]
                let updated = try await Self.refreshReceiptWindow(window.map { results[$0] }, client: client, status: status)
                try Task.checkCancellation()
                guard generation == queueGeneration, !restoreFailed else { throw TransferError.changedTarget }
                for (index, receipt) in zip(window, updated) {
                    guard results[index].id == receipt.id else { throw TransferError.changedTarget }
                    recordReceipt(receipt)
                    if let record = try store.cached(receipt.id, scope: scope.key), record.receipt.parts == receipt.parts {
                        var updated = record
                        updated.receipt = receipt
                        try store.updateRecord(updated)
                        galleryChanges.record(receipt.id, scope: scope.key)
                    }
                    if receipt.ingestStatus == "failed", queue.position(of: receipt.id) == nil {
                        let target = AssetUploadTarget(id: receipt.id, albumName: nil, omitHidden: receipt.omitHidden)
                        let failed = QueueEntry(target: target, label: receipt.label, state: .failed,
                                                reason: TransferError.ingestFailed.localizedDescription,
                                                scope: scope.key, automaticID: receipt.automaticID, forceReverify: true)
                        try store.append(failed, endpoint: queueEndpoint)
                        queue.append(failed)
                        libraryGeneration &+= 1
                        failures.append(FailedItem(id: failed.id, label: failed.label,
                                                   reason: failed.reason ?? "未完成", albumName: failed.target.albumName))
                    }
                    count += 1
                }
                message = "已更新 \(count)/\(indexes.count) 项回执。"
            }
            statusError = nil
            if count == 0 { message = "本次没有需刷新的远端回执。" }
        } catch {
            guard generation == queueGeneration, !Task.isCancelled, !(error is CancellationError),
                  (error as? URLError)?.code != .cancelled else { return }
            if error is URLError {
                receiverFailed(error, endpoint: client.canonicalEndpoint, generation: generation)
            } else {
                statusError = TransferRules.connectionError(error)
            }
            message = TransferRules.connectionError(error)
        }
    }
}
