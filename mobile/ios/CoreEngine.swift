import Foundation
import CryptoKit
import Photos
import UIKit

// PhotoKit delivers an asset in order on a serial queue. Hash those same bytes as
// they arrive. A preview never needs to write a second copy of a video.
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
                    let disk = try FileManager.default.attributesOfFileSystem(forPath: url.path)
                    guard let free = (disk[.systemFreeSize] as? NSNumber)?.int64Value,
                          free > Int64(512 * 1024 * 1024 + bytes.count) else { throw TransferError.localStorage }
                    nextCapacityCheck = size + bytes.count + 4 * 1024 * 1024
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

    @MainActor
    func read(_ resource: PHAssetResource, options: PHAssetResourceRequestOptions, destination: URL?,
              role: String, filename: String) async throws -> AssetPart {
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
        resultIndexes = Dictionary(uniqueKeysWithValues: results.enumerated().map { ($0.element.id, $0.offset) })
        confirmedCount = results.lazy.filter(\.independentlyBacked).count
        failedReceiptIDs = Set(results.lazy.filter { $0.ingestStatus == "failed" }.map(\.id))
    }

    private func updateFailures() {
        libraryQueue = Dictionary(queue.map { ($0.id, $0.state) }, uniquingKeysWith: { _, latest in latest })
        libraryGeneration &+= 1
        failures = queue.compactMap { item in
            guard item.state == .failed else { return nil }
            return FailedItem(id: item.id, label: item.label, reason: item.reason ?? "未完成",
                              albumName: item.target.albumName)
        }
    }

    func restore(endpoint: String) {
        guard !running else { return }
        let trimmed = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = URL(string: trimmed)?.absoluteString ?? trimmed
        let generation = UUID()
        queueGeneration = generation
        restoreFailed = false
        queueEndpoint = key
        inspectionTask?.cancel()
        preflight = nil
        serverStatus = nil
        statusError = nil
        results = []
        confirmedCount = 0
        failedReceiptIDs.removeAll()
        failures = []
        resultIndexes = [:]
        cachedCount = 0
        loadedHistoryOffset = 0
        queue = []
        libraryQueue.removeAll()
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
                let (pending, logs) = try await Task.detached(priority: .utility) { [store] in
                    (try store.loadQueue(endpoint: key), try store.history(endpoint: key))
                }.value
                guard queueGeneration == generation else { return }
                queue = pending[...]
                history = logs
                lastSuccess = logs.first(where: { $0.completed && $0.failed == 0 })?.date
                paused = !queue.isEmpty
                updateFailures()
                if paused { message = "上次还有 \(queue.count) 项未完成，可继续上传。" }
            } catch {
                if queueGeneration == generation { restoreFailed = true; message = error.localizedDescription }
            }
        }
    }

    func togglePause(_ id: String) {
        guard !preparingQueue, let index = queue.firstIndex(where: { $0.id == id }) else { return }
        var row = queue[index]
        guard row.state != .failed else { return }
        if row.state == .paused {
            guard workers[id] == nil else { return }
            row.state = .waiting
        } else {
            row.state = .paused
            workers[id]?.cancel()
        }
        do {
            try store.update(row, endpoint: queueEndpoint)
            queue[index] = row
            libraryQueue[row.id] = row.state
            libraryGeneration &+= 1
            if !running { paused = true }
        } catch { message = error.localizedDescription }
    }

    func prioritize(_ id: String) {
        guard !preparingQueue, let index = queue.firstIndex(where: { $0.id == id && $0.state == .waiting }) else { return }
        do {
            let row = queue[index]
            try store.update(row, endpoint: queueEndpoint, first: true)
            queue.remove(at: index)
            queue.insert(row, at: queue.startIndex)
        } catch { message = error.localizedDescription }
    }

    func discard(_ id: String) {
        guard !preparingQueue, workers[id] == nil, let index = queue.firstIndex(where: { $0.id == id }) else { return }
        do {
            try store.finish(id, endpoint: queueEndpoint, record: nil)
            queue.remove(at: index)
            updateFailures()
            if queue.isEmpty { paused = false }
        } catch { message = error.localizedDescription }
    }

    func start(targets: [AssetUploadTarget], client: NASClient, forceReverify: Bool = false) {
        launch(targets: targets, client: client, retry: forceReverify)
    }

    func retryFailed(client: NASClient) {
        let targets = queue.filter { $0.state == .failed }.map(\.target)
        if !targets.isEmpty { launch(targets: targets, client: client, retry: true) }
    }

    func retryOne(_ id: String, client: NASClient) {
        guard let entry = queue.first(where: { $0.id == id && $0.state == .failed }) else { return }
        launch(targets: [entry.target], client: client, retry: true)
    }

    // Keep the active batch and its selection intact while waiting for Wi-Fi.
    // A user pause cancels the parent task, so a later path change cannot undo it.
    func updateWiFi(_ available: Bool) {
        guard wifiAvailable != available else { return }
        wifiAvailable = available
        if !available {
            networkGeneration &+= 1
            for worker in workers.values { worker.cancel() }
        }
    }

    private func connectedStatus(_ client: NASClient) async throws -> ServerStatus {
        while true {
            if !wifiAvailable {
                message = "正在等待可用网络，连接后将自动核对 NAS 并继续。"
                let idleSetting = UIApplication.shared.isIdleTimerDisabled
                UIApplication.shared.isIdleTimerDisabled = false
                defer { UIApplication.shared.isIdleTimerDisabled = idleSetting }
                while !wifiAvailable { try await Task.sleep(for: .seconds(1)) }
            }
            try Task.checkCancellation()
            let attempt = networkGeneration
            do {
                let current = try await client.fetchStatus()
                if attempt == networkGeneration { return current }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                if attempt == networkGeneration { throw error }
            }
        }
    }

    func pause() {
        guard activeTask != nil else { return }
        paused = true
        activeTask?.cancel()
        for worker in workers.values { worker.cancel() }
    }

    func resume(client: NASClient) {
        guard client.base.absoluteString == queueEndpoint else {
            message = TransferError.changedTarget.localizedDescription
            return
        }
        launch(targets: [], client: client, retry: false, resume: true)
    }

    func run(targets: [AssetUploadTarget], client: NASClient, forceReverify: Bool = false,
             plan: BackupPlanSettings? = nil, resume: Bool = false) async {
        guard let task = launch(targets: targets, client: client, retry: forceReverify, resume: resume, plan: plan) else { return }
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    @discardableResult
    private func launch(targets: [AssetUploadTarget], client: NASClient, retry: Bool,
                        resume: Bool = false, plan: BackupPlanSettings? = nil) -> Task<Void, Never>? {
        guard !running, !preflighting, !preparingQueue else { return nil }
        guard resume || !targets.isEmpty else {
            message = "当前筛选条件下没有可上传的照片或视频。"
            return nil
        }
        if queueEndpoint != client.base.absoluteString {
            guard !retry && !resume else { message = TransferError.changedTarget.localizedDescription; return nil }
            restore(endpoint: client.base.absoluteString)
        }
        running = true
        paused = false
        transientFailure = false
        runID = UUID()
        let task = Task {
            while preparingQueue && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(30)) }
            await execute(targets: targets, client: client, retry: retry, resume: resume, plan: plan)
        }
        activeTask = task
        return task
    }

    private func execute(targets: [AssetUploadTarget], client: NASClient, retry: Bool, resume: Bool, plan: BackupPlanSettings?) async {
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        if keepScreenAwake { UIApplication.shared.isIdleTimerDisabled = true }
        defer {
            activeTask = nil
            preparingQueue = false
            iCloudDownloadProgress = nil
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            updateFailures()
            paused = queue.contains { $0.state == .waiting || $0.state == .paused }
            running = false
        }
        loadedHistoryOffset = 0
        if !retry && !resume {
            results = []
            confirmedCount = 0
            failedReceiptIDs.removeAll()
            resultIndexes = [:]
        }
        uploadedItemCount = 0
        skippedRemoteCount = 0
        skippedCacheCount = 0
        progressDone = 0
        progressTotal = 0
        bytesPerSecond = 0
        uploadedBytes = 0
        speedSample = (Date(), 0)
        let endpoint = client.base.absoluteString
        do {
            try Task.checkCancellation()
            guard !restoreFailed else { throw QueueStorageError.unavailable }
            authStatus = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
            guard authStatus == .authorized || authStatus == .limited else { throw TransferError.permission }
            try Task.checkCancellation()
            if let plan, !queue.allSatisfy({ $0.belongsToAutomaticPlan(plan.identity, scope: plan.scope) && $0.state != .active }) {
                throw TransferError.changedTarget
            }
            preparingQueue = true
            message = "正在准备任务并整理相册层级…"
            let previous = Array(queue)
            let batchTask = Task.detached(priority: .userInitiated) { [store] in
                let waiting = previous.filter { $0.state == .waiting }.map(\.target)
                // A plan can resume waiting rows and discover new IDs in the same pass.
                // Paused and failed rows remain untouched, even if the scan finds them again.
                let requested = plan != nil ? waiting + targets : (resume ? waiting : targets)
                var seen = Set<String>()
                let expanded = Self.includingAlbums(requested.filter { seen.insert($0.id).inserted })
                var active = [QueueEntry]()
                var other = [QueueEntry]()
                let oldByID = Dictionary(uniqueKeysWithValues: previous.map { ($0.id, $0) })
                for (index, candidate) in expanded.enumerated() {
                    var target = candidate
                    if let old = oldByID[target.id] {
                        if plan != nil && old.state != .waiting { continue }
                        if old.state == .paused && !retry { continue }
                        if retry || resume || plan != nil { target.omitHidden = old.target.omitHidden }
                    } else if let plan { target.omitHidden = plan.omitHidden }
                    active.append(QueueEntry(target: target, label: oldByID[target.id]?.label ?? "第 \(index + 1) 项",
                                             scope: oldByID[target.id]?.scope ?? plan?.scope ?? target.selection?.scope,
                                             automaticID: plan?.identity ?? (resume || retry ? oldByID[target.id]?.automaticID : nil),
                                             forceReverify: retry || oldByID[target.id]?.forceReverify == true))
                }
                let selected = Set(active.map(\.id))
                for entry in previous where !selected.contains(entry.id) { other.append(entry) }
                let merged = active + other
                try store.saveQueue(merged, endpoint: endpoint)
                return (merged, selected)
            }
            let rows = try await batchTask.value
            queue = rows.0[...]
            let ids = rows.1
            progressTotal = ids.count
            preparingQueue = false
            updateFailures()
            try Task.checkCancellation()
            guard !ids.isEmpty else {
                message = "没有等待中的任务，请先恢复已单独暂停的项目，或重试失败项。"
                return
            }
            message = "正在连接 NAS 并核对目标图库…"
            let status = try await connectedStatus(client)
            var verifiedNetwork = networkGeneration
            serverStatus = status
            statusError = nil
            let scope = client.scope(for: status)
            guard queue.allSatisfy({ !ids.contains($0.id) || $0.scope == nil || $0.scope == scope.key }) else {
                throw TransferError.changedTarget
            }
            // Bind every selected job before the first write, including jobs that have not started yet.
            if queue.contains(where: { ids.contains($0.id) && $0.scope == nil }) {
                preparingQueue = true
                let pinned = queue.map { item in
                    var item = item
                    if ids.contains(item.id) { item.scope = scope.key }
                    return item
                }
                try await Task.detached { [store] in try store.saveQueue(pinned, endpoint: endpoint) }.value
                queue = pinned[...]
                preparingQueue = false
            }
            let hub = VerificationHub(client: client, enabled: status.verifyBatchSupported == true)
            await withTaskGroup(of: String.self) { group in
                while !Task.isCancelled && !paused {
                    if !wifiAvailable || verifiedNetwork != networkGeneration {
                        do {
                            let fresh = try await connectedStatus(client)
                            guard scope.stable, client.scope(for: fresh).key == scope.key else {
                                throw TransferError.changedTarget
                            }
                            verifiedNetwork = networkGeneration
                            serverStatus = fresh
                        } catch {
                            transientFailure = Self.isTemporary(error)
                            message = "已暂停，" + error.localizedDescription
                            pause()
                            break
                        }
                    }
                    while workers.count < width && !Task.isCancelled && !paused,
                          let index = queue.firstIndex(where: { $0.state == .waiting && ids.contains($0.id) }) {
                        var item = queue[index]
                        item.state = .active
                        do { try store.update(item, endpoint: endpoint) }
                        catch { message = error.localizedDescription; pause(); break }
                        queue[index] = item
                        libraryQueue[item.id] = item.state
                        libraryGeneration &+= 1
                        let id = item.id
                        let worker = Task { [item] in
                            await self.process(item, client: client, hub: hub, scope: scope, status: status)
                        }
                        workers[id] = worker
                        group.addTask {
                            await withTaskCancellationHandler {
                                await worker.value
                            } onCancel: { worker.cancel() }
                            return id
                        }
                    }
                    guard let id = await group.next() else { break }
                    workers[id] = nil
                }
                group.cancelAll()
                for await id in group { workers[id] = nil }
            }
            workers = [:]
            cachedCount = scope.stable ? try store.count(scope: scope.key) : 0
            let failed = queue.filter { ids.contains($0.id) && $0.state == .failed }.count
            let completed = !Task.isCancelled && !paused && progressDone == progressTotal
            let log = TransferHistory(total: progressTotal, uploaded: uploadedItemCount,
                                      skipped: skippedRemoteCount + skippedCacheCount, failed: failed,
                                      bytes: uploadedBytes, endpoint: endpoint, completed: completed)
            try store.save(log)
            history = try store.history(endpoint: endpoint)
            if completed {
                if failed == 0 { lastSuccess = log.date }
                message = "核验结束：新传 \(uploadedItemCount) 项 · 已有 \(skippedRemoteCount) 项 · 缓存 \(skippedCacheCount) 项 · 失败 \(failed) 项。未删除照片。"
            } else if !paused || !message.hasPrefix("已暂停") {
                message = "已暂停，完成 \(progressDone)/\(progressTotal) 项，未完成任务已保存。"
            }
        } catch {
            if !Task.isCancelled { transientFailure = Self.isTemporary(error) }
            if Task.isCancelled { message = "已暂停，未删除照片。" }
            else { message = error.localizedDescription }
        }
    }

    static func isTemporary(_ error: Error) -> Bool {
        if let url = error as? URLError {
            return [.timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
                    .dnsLookupFailed, .notConnectedToInternet].contains(url.code)
        }
        return error is TransferError && NASClient.isRetryable(error)
    }

    private var width: Int {
        if ProcessInfo.processInfo.isLowPowerModeEnabled || ProcessInfo.processInfo.thermalState.rawValue >= 2 { return 1 }
        if bytesPerSecond > 0 && bytesPerSecond < 400_000 { return 1 }
        return min(3, max(1, transferConcurrency))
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

    private func process(_ original: QueueEntry, client: NASClient, hub: VerificationHub,
                         scope: TransferScope, status: ServerStatus) async {
        var entry = original
        let id = entry.id
        let endpoint = client.base.absoluteString
        do {
            try Task.checkCancellation()
            let omitHidden = entry.target.excludesHidden
            let asset = try Self.asset(id, omitHidden: omitHidden, selection: entry.target.selection)
            let access = AssetReadCheck(id: id, omitHidden: omitHidden, modified: asset.modificationDate)
            let stamp = asset.modificationDate?.timeIntervalSince1970
            let paths = entry.target.paths
            if scope.stable && incrementalOnly && !entry.forceReverify,
               var cached = try store.cached(id, scope: scope.key), let stamp,
               cached.modificationTime == stamp, cached.receipt.scope == scope.key, cached.receipt.hasCompleteInventory {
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
                        try validateCommit(receipt, count: parts.count, scope: scope, status: status)
                        cached.receipt.receiptId = receipt.receiptId
                        cached.receipt.ingestStatus = receipt.ingestStatus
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
                    try store.finish(id, endpoint: endpoint, record: changed ? cached : nil)
                    skippedCacheCount += 1
                    finish(cached.receipt.cachedCopy())
                    return
                }
            }

            // Reserve room for the next video only after the previous video is done.
            if asset.mediaType == .video {
                while videoWorker != nil { try await Task.sleep(for: .milliseconds(200)) }
                videoWorker = id
            }
            defer { if videoWorker == id { videoWorker = nil } }
            message = "正在导出并核验第 \(progressDone + 1) 项…"
            let run = runID
            try access.check()
            let stage = try await Self.stage(asset, allowNetwork: allowICloudDownload && isOnWiFi,
                                             requireExactCleanupPolicy: false, omitHidden: omitHidden) { [weak self] value in
                Task { @MainActor in
                    guard let self, self.runID == run, self.workers[id] != nil else { return }
                    self.iCloudDownloadProgress = value
                }
            }
            defer { try? FileManager.default.removeItem(at: stage.dir) }
            try Task.checkCancellation()
            iCloudDownloadProgress = nil
            entry.label = stage.label
            if let index = queue.firstIndex(where: { $0.id == id }) { queue[index].label = stage.label }
            let parts = stage.items.map(\.part)
            if let maxBytes = status.maxResourceBytes, parts.contains(where: { Int64($0.bytes) > maxBytes }) {
                throw TransferError.unsupported
            }
            try access.check()
            let before = try await hub.check(parts)
            var uploaded = false
            for (index, resource) in stage.items.enumerated() where !before.items[index].present {
                try Task.checkCancellation()
                message = "上传 \(stage.label) · \(progressDone)/\(progressTotal)"
                let hash = resource.part.sha256
                if try await hub.claim(hash) {
                    do {
                        try await client.uploadSmart(resource.part, file: resource.file, stageDir: stage.dir,
                                                     useBackground: useBackgroundSession, supportsChunked: status.chunkedUploadSupported == true,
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
            let verified = before.complete ? before : try await hub.check(parts)
            guard verified.complete && verified.items.allSatisfy(\.present) else { throw TransferError.wrongReceipt }
            try Task.checkCancellation()
            let current = try Self.asset(id, omitHidden: omitHidden)
            guard current.modificationDate == asset.modificationDate else { throw TransferError.changedAsset }
            let mtime = asset.creationDate.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }
            let commit = try await client.commitItem(filename: stage.label, albumName: entry.target.albumName,
                                                     mtimeMs: mtime, parts: parts, albumPaths: paths, favorite: current.isFavorite)
            try validateCommit(commit, count: parts.count, scope: scope, status: status)
            try Task.checkCancellation()
            let receipt = Receipt(id: id, label: stage.label, parts: parts, totalBytes: parts.reduce(0) { $0 + $1.bytes },
                                  reused: !uploaded, fromLocalCache: false, cleanupAllowedByAsset: stage.cleanupAllowed,
                                  backupVerified: verified.backupVerified && verified.items.allSatisfy(\.backed),
                                  serverEligible: scope.stable && verified.cleanupEligible && verified.complete &&
                                      verified.backupVerified && stage.cleanupAllowed && !status.syntheticOnly &&
                                      !verified.syntheticOnly && status.backupMounted && commit.receiptId?.isEmpty == false,
                                  syntheticOnly: status.syntheticOnly || verified.syntheticOnly,
                                  ingestStatus: commit.ingestStatus, receiptId: commit.receiptId,
                                  createdAt: asset.creationDate, isVideo: asset.mediaType == .video, scope: scope.key,
                                  lastVerified: Date(), resourceCount: parts.count,
                                  automaticID: entry.automaticID, omitHidden: omitHidden)
            let record = CachedSyncRecord(modificationTime: stamp, albumPaths: paths, favorite: current.isFavorite,
                                          syncedAt: Date(), receipt: receipt)
            try store.finish(id, endpoint: endpoint, record: scope.stable ? record : nil)
            if uploaded { uploadedItemCount += 1 } else { skippedRemoteCount += 1 }
            finish(receipt)
        } catch {
            guard let index = queue.firstIndex(where: { $0.id == id }) else { return }
            let manual = queue[index].state == .paused
            let cancelled = manual || Task.isCancelled || error is CancellationError || (!wifiAvailable && error is URLError)
            let temporary = Self.isTemporary(error)
            var blocking = temporary || error is QueueStorageError || error is URLError
            if let te = error as? TransferError {
                switch te {
                case .rateLimited, .insufficientStorage, .localStorage, .changedTarget, .rejected(401), .rejected(403):
                    blocking = true
                default: break
                }
            }
            entry.state = manual ? .paused : (cancelled || blocking) ? .waiting : .failed
            entry.reason = cancelled ? nil : error.localizedDescription
            entry.forceReverify = true
            queue[index] = entry
            libraryQueue[entry.id] = entry.state
            libraryGeneration &+= 1
            if entry.state == .failed {
                failures.append(FailedItem(id: id, label: entry.label, reason: error.localizedDescription, albumName: entry.target.albumName))
                progressDone += 1
            }
            do { try store.update(entry, endpoint: endpoint) }
            catch { message = "已暂停，" + error.localizedDescription; pause(); return }
            if blocking && !cancelled && !paused {
                transientFailure = temporary
                message = "已暂停，" + error.localizedDescription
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
    private func recordReceipt(_ receipt: Receipt) {
        if let index = resultIndexes[receipt.id], results[index].independentlyBacked { confirmedCount -= 1 }
        if receipt.independentlyBacked { confirmedCount += 1 }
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
        if let index = queue.firstIndex(where: { $0.id == receipt.id }) {
            // Only active workers precede this item in the normal case. Avoid O(n²)
            // shifts of a large waiting queue for in-order and nearly in-order completions.
            queue.swapAt(queue.startIndex, index)
            queue.removeFirst()
            libraryQueue[receipt.id] = nil
            libraryGeneration &+= 1
        }
        progressDone += 1
    }
}

extension UploadModel {
    func cancelInspection() {
        inspectionTask?.cancel()
    }

    func inspect(targets: [AssetUploadTarget], client: NASClient, accurate: Bool) async {
        guard !running, !preflighting, !preparingQueue else { return }
        preflighting = true
        preflight = nil
        let generation = queueGeneration
        let task = Task {
            defer { preflighting = false; inspectionTask = nil }
            do {
                let status = try await client.fetchStatus()
                guard queueGeneration == generation else { return }
                serverStatus = status
                let scope = client.scope(for: status)
                var report = PreflightReport(total: targets.count, accurate: accurate)
                var batch = [[AssetPart]]()
                for (idx, target) in targets.enumerated() {
                    try Task.checkCancellation()
                    if idx % 25 == 0 {
                        message = "预检 \(idx + 1)/\(targets.count)"
                        await Task.yield()
                    }
                    do {
                        let asset = try Self.asset(target.id, omitHidden: target.excludesHidden)
                        if asset.mediaSubtypes.contains(.photoLive) { report.live += 1 }
                        if accurate {
                            let stage = try await Self.stage(asset, allowNetwork: false, requireExactCleanupPolicy: false,
                                                             hashOnly: true, omitHidden: target.excludesHidden)
                            defer { try? FileManager.default.removeItem(at: stage.dir) }
                            batch.append(stage.items.map(\.part))
                        } else {
                            let (all, plan) = try Self.supportedResources(asset, requireExactCleanupPolicy: false)
                            if scope.stable, let time = asset.modificationDate?.timeIntervalSince1970,
                               let record = try store.cached(target.id, scope: scope.key), record.modificationTime == time,
                               record.receipt.hasCompleteInventory, record.receipt.parts.count == all.count {
                                report.existing += 1
                            } else {
                                report.newCount += 1
                                if #available(iOS 27, *) {
                                    let sizes = plan.entries.compactMap { all[$0.index].dataSize }
                                    if sizes.count == plan.entries.count {
                                        report.bytes += Int64(sizes.reduce(0, +))
                                    } else { report.unknownSize += 1 }
                                } else { report.unknownSize += 1 }
                            }
                        }
                    } catch is CancellationError { throw CancellationError() }
                    catch let error as QueueStorageError { throw error }
                    catch {
                        let ns = error as NSError
                        if ns.domain == PHPhotosErrorDomain && ns.code == PHPhotosError.Code.networkAccessRequired.rawValue {
                            report.cloud += 1
                        } else { report.unsupported += 1 }
                    }
                    if !batch.isEmpty && (batch.count == 16 || idx == targets.count - 1) {
                        let verdicts = try await client.verifyBatch(batch, supported: status.verifyBatchSupported == true)
                        for (parts, verdict) in zip(batch, verdicts) {
                            let needed = zip(parts, verdict.items).filter { !$0.1.present }
                            if needed.isEmpty { report.existing += 1 }
                            else {
                                report.newCount += 1
                                report.bytes += needed.reduce(Int64(0)) { $0 + Int64($1.0.bytes) }
                            }
                        }
                        batch.removeAll()
                    }
                }
                try Task.checkCancellation()
                guard generation == queueGeneration else { return }
                preflight = report
                message = accurate ? "已核对本机可读原件。iCloud 未下载项目未计入待传容量。" : "已按本机记录估算，实际上传以 NAS 核验结果为准。"
            } catch {
                guard generation == queueGeneration else { return }
                message = Task.isCancelled ? "预检已取消。" : error.localizedDescription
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
            let status = try await client.fetchStatus()
            let scope = client.scope(for: status)
            guard generation == queueGeneration, scope.stable, client.base.absoluteString == queueEndpoint,
                  results.allSatisfy({ $0.scope == scope.key }) else { throw TransferError.changedTarget }
            let offset = loadedHistoryOffset
            let (page, total) = try await Task.detached(priority: .utility) { [store] in
                (try store.receiptPage(scope: scope.key, offset: offset), try store.count(scope: scope.key))
            }.value
            guard generation == queueGeneration else { return }
            for receipt in page where resultIndexes[receipt.id] == nil {
                recordReceipt(receipt)
            }
            loadedHistoryOffset = offset + page.count
            cachedCount = total
            serverStatus = status
            message = "已读取历史回执 \(loadedHistoryOffset)/\(total) 项。请刷新远端状态，历史记录不能直接用于清理。"
        } catch {
            if generation == queueGeneration { message = error.localizedDescription }
        }
    }

    func reviewReceipts(_ ids: Set<String>, client: NASClient) async {
        guard !ids.isEmpty, !running, !preparingQueue, !preflighting, !checkingStatus else { return }
        let generation = queueGeneration
        preparingQueue = true
        do {
            let status = try await client.fetchStatus()
            let scope = client.scope(for: status)
            guard generation == queueGeneration, scope.stable, client.base.absoluteString == queueEndpoint,
                  results.allSatisfy({ $0.scope == scope.key }) else { throw TransferError.changedTarget }
            let saved = try await Task.detached(priority: .utility) { [store] in
                try ids.compactMap { id in try store.cached(id, scope: scope.key)?.receipt.cachedCopy() }
            }.value
            guard generation == queueGeneration else { return }
            for receipt in saved where receipt.scope == scope.key && resultIndexes[receipt.id] == nil {
                recordReceipt(receipt)
            }
            serverStatus = status
            preparingQueue = false
            await refreshReceipts(client: client, limitedTo: ids)
        } catch {
            if generation == queueGeneration {
                preparingQueue = false
                message = error.localizedDescription
            }
        }
    }

    func refreshReceipts(client: NASClient, limitedTo: Set<String>? = nil) async {
        guard !running, !preparingQueue, !preflighting else { return }
        running = true
        defer { running = false }
        do {
            let status = try await client.fetchStatus()
            serverStatus = status
            let scope = client.scope(for: status)
            guard client.base.absoluteString == queueEndpoint && results.allSatisfy({ $0.scope == scope.key }) else {
                throw TransferError.changedTarget
            }
            var count = 0
            let indexes = results.indices.filter { limitedTo?.contains(results[$0].id) ?? true }
            for start in stride(from: 0, to: indexes.count, by: 16) {
                try Task.checkCancellation()
                let window = indexes[start ..< min(start + 16, indexes.count)]
                let verdicts = try await client.verifyBatch(window.map { results[$0].parts },
                                                             supported: status.verifyBatchSupported == true)
                for (index, verdict) in zip(window, verdicts) {
                    var receipt = results[index]
                    receipt.backupVerified = verdict.complete && verdict.backupVerified &&
                        verdict.items.allSatisfy { $0.present && $0.backed }
                    let expectedID = try status.targetId.map {
                        try PhotoReleasePlan.receiptID(target: $0, device: NASClient.deviceId, parts: receipt.parts)
                    }
                    receipt.serverEligible = scope.stable && verdict.cleanupEligible && receipt.backupVerified &&
                        receipt.cleanupAllowedByAsset && receipt.hasCompleteInventory && status.backupMounted &&
                        !status.syntheticOnly && !verdict.syntheticOnly && expectedID != nil && expectedID == receipt.receiptId
                    receipt.syntheticOnly = status.syntheticOnly || verdict.syntheticOnly
                    if let id = receipt.receiptId, NASClient.isHexSHA256(id) {
                        do { receipt.ingestStatus = try await client.fetchReceipt(id).ingestStatus }
                        catch TransferError.rejected(404) { receipt.ingestStatus = "unknown" }
                    }
                    receipt.remoteChecked = true
                    receipt.lastVerified = Date()
                    if !verdict.complete || !verdict.items.allSatisfy(\.present) { receipt.ingestStatus = "failed" }
                    recordReceipt(receipt)
                    if let record = try store.cached(receipt.id, scope: scope.key), record.receipt.parts == receipt.parts {
                        var updated = record
                        updated.receipt = receipt
                        try store.updateRecord(updated)
                    }
                    if receipt.ingestStatus == "failed", !queue.contains(where: { $0.id == receipt.id }) {
                        let target = AssetUploadTarget(id: receipt.id, albumName: nil, omitHidden: receipt.omitHidden)
                        let failed = QueueEntry(target: target, label: receipt.label, state: .failed,
                                                reason: TransferError.ingestFailed.localizedDescription,
                                                scope: scope.key, automaticID: receipt.automaticID, forceReverify: true)
                        try store.append(failed, endpoint: queueEndpoint)
                        queue.append(failed)
                        updateFailures()
                    }
                    count += 1
                }
                message = "已更新 \(count)/\(indexes.count) 项回执。"
            }
            statusError = nil
            if count == 0 { message = "本次没有需刷新的远端回执。" }
        } catch {
            if !Task.isCancelled { statusError = error.localizedDescription }
            message = error.localizedDescription
        }
    }
}
