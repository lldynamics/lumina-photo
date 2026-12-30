import Foundation
#if os(iOS)
import Photos
import UIKit
#endif

extension NASClient {
    // Only an explicitly entered secondary address may reach this binding step.
    // Probe the primary first and require the same stable server and target on both routes.
    func verifyAlternate(_ endpoint: String) async throws -> VerifiedAlternate {
        let primaryScope = scope(for: try await fetchStatus())
        guard primaryScope.stable else { throw TransferError.changedTarget }
        try Task.checkCancellation()
        let other = try NASClient(endpoint: endpoint, token: token, canonicalEndpoint: canonicalEndpoint)
        let alternateScope = other.scope(for: try await other.fetchStatus())
        guard alternateScope.stable && alternateScope.key == primaryScope.key else { throw TransferError.changedTarget }
        return VerifiedAlternate(endpoint: other.base.absoluteString, scope: primaryScope.key)
    }

    static func resolve(
        primary: String,
        alternate: VerifiedAlternate?,
        token: String,
        expectedScope: String? = nil
    ) async throws -> (client: NASClient, status: ServerStatus) {
        let primaryClient = try NASClient(endpoint: primary, token: token)
        let expected = expectedScope ?? alternate?.scope
        let candidates = TransferRules.preferredEndpoints(
            primary: primaryClient.canonicalEndpoint,
            alternate: alternate?.scope == expected ? alternate?.endpoint : nil
        )
        if candidates.count <= 1 && expected == nil {
            let status = try await primaryClient.fetchStatus()
            return (primaryClient, status)
        }
        var lastError: Error = TransferError.unavailable
        for candidate in candidates {
            try Task.checkCancellation()
            do {
                let candidateClient = try NASClient(endpoint: candidate, token: token,
                                                    canonicalEndpoint: primaryClient.canonicalEndpoint)
                let probeTimeout: TimeInterval = TransferRules.isLocalDestination(candidateClient.base) ? 3.5 : 15
                let status = try await candidateClient.fetchStatus(timeout: probeTimeout)
                if let expected {
                    let resolvedScope = candidateClient.scope(for: status)
                    guard resolvedScope.stable && resolvedScope.key == expected else {
                        lastError = TransferError.changedTarget
                        continue
                    }
                }
                return (candidateClient, status)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                lastError = error
            }
        }
        throw lastError
    }
}

// A background URLSession owns the requests already submitted. Keep the
// coordinator alive briefly to enqueue subsequent chunks and finish assembly.
@MainActor
final class ChunkUploadActivity {
    private var identifier: UIBackgroundTaskIdentifier = .invalid

    init(name: String, allowBackground: Bool = false, onExpire: (@MainActor () -> Void)? = nil) {
        guard allowBackground || UIApplication.shared.applicationState != .background else { return }
        identifier = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            onExpire?()
            self?.end()
        }
    }

    static func run(_ operation: @Sendable () async throws -> Void) async throws {
        let activity = ChunkUploadActivity(name: "照片分片上传")
        defer { activity.end() }
        try Task.checkCancellation()
        try await operation()
    }

    func end() {
        guard identifier != .invalid else { return }
        let active = identifier
        identifier = .invalid
        UIApplication.shared.endBackgroundTask(active)
    }
}

struct AssetReadCheck: Sendable {
    let id: String
    let omitHidden: Bool
    let modified: Date?

    func check() throws {
        try Task.checkCancellation()
        let latest = try UploadModel.asset(id, omitHidden: omitHidden)
        guard latest.modificationDate == modified else { throw TransferError.changedAsset }
    }
}

extension UploadModel {
    // The account and backup screens read the same receiver state. Only the
    // current pairing may publish a result, including after a re-pair to the same URL.
    func receiverConnected(_ client: NASClient, status: ServerStatus, generation: UUID) {
        guard generation == queueGeneration, client.canonicalEndpoint == queueEndpoint, !Task.isCancelled else { return }
        activeEndpoint = client.base.absoluteString
        serverStatus = status
        statusError = nil
    }

    func receiverFailed(_ error: Error, endpoint: String, generation: UUID) {
        guard generation == queueGeneration, endpoint == queueEndpoint,
              !Task.isCancelled, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
        activeEndpoint = nil
        serverStatus = nil
        statusError = TransferRules.connectionError(error)
    }

    func fetchReceiverStatus(_ client: NASClient) async throws -> ServerStatus {
        guard !checkingStatus, client.canonicalEndpoint == queueEndpoint else { throw TransferError.changedTarget }
        let generation = queueGeneration
        checkingStatus = true
        defer { checkingStatus = false }
        do {
            let status = try await client.fetchStatus()
            try Task.checkCancellation()
            guard generation == queueGeneration, client.canonicalEndpoint == queueEndpoint else { throw TransferError.changedTarget }
            receiverConnected(client, status: status, generation: generation)
            return status
        } catch {
            receiverFailed(error, endpoint: client.canonicalEndpoint, generation: generation)
            throw error
        }
    }

    func publishGalleryChanges() {
        if !galleryChanges.isEmpty { galleryRevision &+= 1 }
    }

    // A count learned outside a transfer can expose an external DB change.
    // A normal upload already records the exact IDs, including replacements.
    func reconcileCachedCount(_ total: Int) {
        if total != cachedCount && !running {
            historyCursor = nil
            galleryChanges.invalidate()
            publishGalleryChanges()
        }
        cachedCount = total
    }

    nonisolated static func asset(_ id: String, omitHidden: Bool = true,
                                  selection: AssetUploadTarget.Selection? = nil) throws -> PHAsset {
        let opts = PHFetchOptions()
        opts.includeHiddenAssets = !omitHidden
        opts.includeAllBurstAssets = true
        guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: opts).firstObject,
              !omitHidden || !a.isHidden else {
            throw TransferError.inaccessibleAsset
        }
        if let selection, a.modificationDate?.timeIntervalSince1970 != selection.modified {
            throw TransferError.changedAsset
        }
        return a
    }

    func start(targets: [AssetUploadTarget], client: NASClient, forceReverify: Bool = false) {
        launch(targets: targets, client: client, retry: forceReverify)
    }

    func retryFailed(client: NASClient) {
        let targets = queue.entries(matching: .failed).map(\.target)
        if !targets.isEmpty { launch(targets: targets, client: client, retry: true) }
    }

    func retryOne(_ id: String, client: NASClient) {
        guard let index = queue.position(of: id), queue[index].state == .failed else { return }
        launch(targets: [queue[index].target], client: client, retry: true)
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
        let generation = queueGeneration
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
                if attempt == networkGeneration {
                    receiverFailed(error, endpoint: client.canonicalEndpoint, generation: generation)
                    throw error
                }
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
        guard client.canonicalEndpoint == queueEndpoint else {
            message = TransferError.changedTarget.localizedDescription
            return
        }
        launch(targets: [], client: client, retry: false, resume: true)
    }

    func run(targets: [AssetUploadTarget], client: NASClient, forceReverify: Bool = false,
             plan: BackupPlanSettings? = nil, resume: Bool = false, useBackgroundSession: Bool? = nil) async {
        guard let task = launch(targets: targets, client: client, retry: forceReverify, resume: resume,
                                plan: plan, sessionOverride: useBackgroundSession) else { return }
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    @discardableResult
    private func launch(targets: [AssetUploadTarget], client: NASClient, retry: Bool,
                        resume: Bool = false, plan: BackupPlanSettings? = nil, sessionOverride: Bool? = nil) -> Task<Void, Never>? {
        guard !running, !preflighting, !preparingQueue else { return nil }
        guard resume || !targets.isEmpty else {
            message = "当前筛选条件下没有可上传的照片或视频。"
            return nil
        }
        if queueEndpoint != client.canonicalEndpoint {
            guard !retry && !resume else { message = TransferError.changedTarget.localizedDescription; return nil }
            restore(endpoint: client.canonicalEndpoint)
        }
        running = true
        paused = false
        transientFailure = false
        runID = UUID()
        let task = Task {
            while preparingQueue && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(30)) }
            await execute(targets: targets, client: client, retry: retry, resume: resume, plan: plan,
                          useBackground: sessionOverride ?? useBackgroundSession)
        }
        activeTask = task
        return task
    }

    private func execute(targets: [AssetUploadTarget], client: NASClient, retry: Bool, resume: Bool,
                         plan: BackupPlanSettings?, useBackground: Bool) async {
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        if keepScreenAwake { UIApplication.shared.isIdleTimerDisabled = true }
        defer {
            activeTask = nil
            preparingQueue = false
            iCloudDownloadProgress = nil
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            updateFailures()
            paused = queue.count(.waiting) > 0 || queue.count(.paused) > 0
            running = false
            publishGalleryChanges()
        }
        historyCursor = nil
        if !retry && !resume {
            results = []
            receiptCounts = ReceiptCounts()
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
        let endpoint = client.canonicalEndpoint
        let generation = queueGeneration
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
            let previous = queue
            let batchTask = Task.detached(priority: .userInitiated) { [store] in
                let waiting = plan != nil || resume ? previous.entries(matching: .waiting).map(\.target) : []
                // A plan can resume waiting rows and discover new IDs in the same pass.
                // Paused and failed rows remain untouched, even if the scan finds them again.
                let requested = plan != nil ? waiting + targets : (resume ? waiting : targets)
                var seen = Set<String>()
                let expanded = Self.includingAlbums(requested.filter { seen.insert($0.id).inserted })
                var active = [QueueEntry]()
                var other = [QueueEntry]()
                for (index, candidate) in expanded.enumerated() {
                    var target = candidate
                    let old = previous.position(of: target.id).map { previous[$0] }
                    if let old {
                        if plan != nil && old.state != .waiting { continue }
                        if old.state == .paused && !retry { continue }
                        if retry || resume || plan != nil { target.omitHidden = old.target.omitHidden }
                    } else if let plan { target.omitHidden = plan.omitHidden }
                    active.append(QueueEntry(target: target, label: old?.label ?? "第 \(index + 1) 项",
                                             scope: old?.scope ?? plan?.scope ?? target.selection?.scope,
                                             automaticID: plan?.identity ?? (resume || retry ? old?.automaticID : nil),
                                             forceReverify: retry || old?.forceReverify == true))
                }
                let selected = Set(active.map(\.id))
                for entry in previous where !selected.contains(entry.id) { other.append(entry) }
                let merged = active + other
                try store.saveQueue(merged, endpoint: endpoint)
                return (IndexedUploadQueue(merged), selected)
            }
            let rows = try await batchTask.value
            queue = rows.0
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
            receiverConnected(client, status: status, generation: generation)
            let scope = client.scope(for: status)
            guard queue.allSatisfy({ !ids.contains($0.id) || $0.scope == nil || $0.scope == scope.key }) else {
                throw TransferError.changedTarget
            }
            // Bind every selected job before the first write, including jobs that have not started yet.
            if queue.contains(where: { ids.contains($0.id) && $0.scope == nil }) {
                preparingQueue = true
                let pending = queue
                queue = try await Task.detached { [store] in
                    var updated = [QueueEntry]()
                    let pinned = pending.map { item -> QueueEntry in
                        var item = item
                        if ids.contains(item.id) && item.scope == nil {
                            item.scope = scope.key
                            updated.append(item)
                        }
                        return item
                    }
                    try store.updatePayloads(updated, endpoint: endpoint)
                    return IndexedUploadQueue(pinned)
                }.value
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
                            receiverConnected(client, status: fresh, generation: generation)
                        } catch {
                            transientFailure = Self.isTemporary(error)
                            message = "已暂停，" + error.localizedDescription
                            pause()
                            break
                        }
                    }
                    while workers.count < width && !Task.isCancelled && !paused,
                          let index = queue.nextWaiting(in: ids) {
                        var item = queue[index]
                        item.state = .active
                        do { try store.update(item, endpoint: endpoint) }
                        catch { message = error.localizedDescription; pause(); break }
                        queue[index] = item
                        libraryGeneration &+= 1
                        let id = item.id
                        let worker = Task { [item] in
                            await self.process(item, client: client, hub: hub, scope: scope, status: status, useBackground: useBackground)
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
            let failed = queue.entries(matching: .failed).lazy.filter { ids.contains($0.id) }.count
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
}
