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
                // A fallback that cannot connect has no newer information
                // about the pairing. Still prefer a successful bound route.
                if let network = error as? URLError,
                   [.networkConnectionLost, .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost,
                    .dnsLookupFailed, .timedOut].contains(network.code),
                   case TransferError.rejected(let code) = lastError, code == 401 || code == 403 {
                    continue
                }
                lastError = error
            }
        }
        throw lastError
    }
}

extension TransferAutomation {
    // Re-resolve at each operation boundary. A reachable alternate can replace
    // the network address, never the paired server, destination or credentials.
    func resolveReceiver(endpoint: String, token: String, scope: String? = nil) async throws
        -> (client: NASClient, status: ServerStatus) {
        guard let expected = rules.expectedScope(for: endpoint), !expected.isEmpty else {
            throw TransferError.pairingRequired
        }
        let generation = work.queueGeneration
        let alternate = rules.verifiedAlternates[endpoint]
        func checkPairing() throws {
            try Task.checkCancellation()
            guard scope == nil || scope == expected, generation == work.queueGeneration,
                  endpoint == work.queueEndpoint, endpoint == CredentialStore.loadEndpoint(),
                  rules.expectedScope(for: endpoint) == expected, rules.verifiedAlternates[endpoint] == alternate,
                  !token.isEmpty, try CredentialStore.readToken() == token else { throw TransferError.changedTarget }
        }
        try checkPairing()
        let resolved = try await NASClient.resolve(primary: endpoint, alternate: alternate, token: token, expectedScope: expected)
        try checkPairing()
        _ = try work.validateReceiver(resolved.client, status: resolved.status)
        work.receiverConnected(resolved.client, status: resolved.status, generation: generation)
        return resolved
    }
}

// A background URLSession owns the requests already submitted. Keep the
// coordinator alive briefly to enqueue subsequent chunks and finish assembly.
@MainActor
final class ChunkUploadActivity {
    private var identifier: UIBackgroundTaskIdentifier = .invalid
    private var ended = false
    private(set) var expired = false

    init(name: String, allowBackground: Bool = false, onExpire: (@MainActor () -> Void)? = nil) {
        guard allowBackground || UIApplication.shared.applicationState != .background else { return }
        // UIKit invokes expiry on the main actor. End synchronously before the
        // callback can release the owner's last reference or start another task.
        let grant = UIApplication.shared.beginBackgroundTask(withName: name) { [self] in
            guard !ended else { return }
            expired = true
            end()
            onExpire?()
        }
        if ended, grant != .invalid { UIApplication.shared.endBackgroundTask(grant) }
        else { identifier = grant }
    }

    static func run(_ operation: @Sendable () async throws -> Void) async throws {
        let activity = ChunkUploadActivity(name: "照片分片上传")
        defer { activity.end() }
        try Task.checkCancellation()
        try await operation()
    }

    func end() {
        ended = true
        guard identifier != .invalid else { return }
        let active = identifier
        identifier = .invalid
        UIApplication.shared.endBackgroundTask(active)
    }
}

// Detached PhotoKit enumeration and SQLite transactions must observe a
// suspension request. If a transaction already committed, return its result so
// the coordinator can mirror that state before it observes cancellation.
enum TransferPreparation {
    static func perform<T: Sendable>(priority: TaskPriority = .utility,
                                     _ operation: @escaping @Sendable () throws -> T) async throws -> T {
        try Task.checkCancellation()
        let task = Task.detached(priority: priority) {
            try Task.checkCancellation()
            return try operation()
        }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: { task.cancel() }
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
    // Capture the reviewed destination before a network request can replace
    // serverStatus or a new batch can clear the previous receipts.
    func expectedUploadScope(_ client: NASClient) throws -> String? {
        let key = client.canonicalEndpoint
        guard key == queueEndpoint else { throw TransferError.changedTarget }
        let rules = transferRules
        let pins = [
            rules.expectedScope(for: key),
            rules.automatic.enabled && rules.automatic.endpoint == key ? rules.automatic.scope : nil,
            rules.verifiedAlternates[key]?.scope,
            serverStatus.map { client.scope(for: $0).key },
            results.first?.scope
        ].compactMap { $0 }
        guard let expected = pins.first else {
            // An old pairing with no server identity requires an explicit
            // "Save and test" before sending any bytes to the current URL.
            if rules.endpoints.contains(key) || !history.isEmpty { throw TransferError.pairingRequired }
            return nil
        }
        guard !expected.isEmpty, pins.allSatisfy({ $0 == expected }) else { throw TransferError.changedTarget }
        return expected
    }

    func validateReceiver(_ client: NASClient, status: ServerStatus) throws -> TransferScope {
        let scope = client.scope(for: status)
        let expected = try expectedUploadScope(client)
        guard scope.stable, expected == nil || expected == scope.key else { throw TransferError.changedTarget }
        if transferRules.receiverScopes[client.canonicalEndpoint] == nil {
            transferRules.receiverScopes[client.canonicalEndpoint] = scope.key
        }
        return scope
    }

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
            _ = try validateReceiver(client, status: status)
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

    func discard(_ id: String) {
        guard !preparingQueue, workers[id] == nil, let index = queue.position(of: id) else { return }
        do {
            try store.finish(id, endpoint: queueEndpoint, record: nil)
            // Failed entries already contributed to progressDone.
            if queue[index].state != .failed, activeBatchIDs.remove(id) != nil {
                progressTotal = activeBatchIDs.count
            }
            queue.discard(at: index)
            updateFailures()
            if queue.isEmpty { paused = false }
        } catch { message = error.localizedDescription }
    }

    // An automatic item paused mid-batch can only return through a fresh
    // album and filter check. A manual item can still rejoin the current run.
    func canTogglePause(_ row: QueueEntry) -> Bool {
        guard !preparingQueue, row.state != .failed else { return false }
        return row.state != .paused || (workers[row.id] == nil && (!running || row.automaticID == nil))
    }

    func togglePause(_ id: String) {
        guard let index = queue.position(of: id), canTogglePause(queue[index]) else { return }
        var row = queue[index]
        if row.state == .paused {
            row.state = .waiting
            row.reason = nil
        } else {
            row.state = .paused
        }
        do {
            try store.update(row, endpoint: queueEndpoint)
            queue[index] = row
            if row.state == .paused { workers[id]?.cancel() }
            libraryGeneration &+= 1
            if !running { paused = true }
        } catch { message = error.localizedDescription }
    }

    // A critical temperature can be reported after dispatch persisted .active
    // but before the worker starts. Restore that reservation in this process.
    private func pauseForHeat(reservedID: String? = nil) {
        message = TransferRules.pausedReasonPrefix + String(localized: "设备温度过高，降温后可继续。")
        pause()
        guard let reservedID, let index = queue.position(of: reservedID), queue[index].state == .active else { return }
        let waiting = queue[index].recoverable
        queue[index] = waiting
        libraryGeneration &+= 1
        do { try store.update(waiting, endpoint: queueEndpoint) }
        catch { message = TransferRules.pausedReasonPrefix + TransferRules.connectionError(error) }
    }

    func resume(client: NASClient) {
        guard client.canonicalEndpoint == queueEndpoint else {
            message = TransferError.changedTarget.localizedDescription
            return
        }
        launch(targets: [], client: client, retry: false, resume: true)
    }

    // A waiting item proves intent at enqueue time only. Re-read album membership,
    // date/type filters and exclusions before resuming, including manual retries
    // and reconnects within an active batch. Keep rejected rows visible.
    private func recheckAutomaticRows(_ ids: Set<String>) async throws -> Set<String> {
        var pending = queue.entries(matching: .waiting).filter { ids.contains($0.id) && $0.automaticID != nil }
        // A user may have paused a selected item while the connection was down.
        // Remove it from this batch as well if it no longer belongs to the plan.
        pending += queue.entries(matching: .paused).filter { ids.contains($0.id) && $0.automaticID != nil }
        guard !pending.isEmpty else { return [] }
        let plan = transferRules.automatic
        let endpoint = queueEndpoint
        let requested = Set(pending.map(\.id))
        preparingQueue = true
        defer { preparingQueue = false }
        let allowed = try await TransferPreparation.perform {
            guard plan.endpoint == endpoint else { return Set<String>() }
            let current = TransferAutomation.automaticTargets(for: plan) { requested.contains($0) }
            return Set(current.map(\.id))
        }
        try Task.checkCancellation()
        guard transferRules.automatic == plan else { throw TransferError.changedTarget }
        let rejected = pending.compactMap { row -> QueueEntry? in
            if allowed.contains(row.id), row.belongsToAutomaticPlan(plan.identity, scope: plan.scope) { return nil }
            var item = row
            item.state = .paused
            item.reason = String(localized: "已不在当前自动备份范围内。请检查相册、筛选条件和照片权限，或移出队列。")
            return item
        }
        guard !rejected.isEmpty else { return [] }
        try await TransferPreparation.perform { [store] in
            try store.updatePayloads(rejected, endpoint: endpoint)
        }
        for row in rejected {
            if let index = queue.position(of: row.id) { queue[index] = row }
        }
        libraryGeneration &+= 1
        return Set(rejected.map(\.id))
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
            activeBatchIDs = []
            preparingQueue = false
            iCloudDownloadProgress = nil
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            updateFailures()
            paused = queue.count(.waiting) > 0 || queue.count(.paused) > 0
            running = false
            publishGalleryChanges()
        }
        historyCursor = nil
        let expected: String?
        do { expected = try expectedUploadScope(client) }
        catch { message = error.localizedDescription; return }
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
            let rows = try await TransferPreparation.perform(priority: .userInitiated) { [store] in
                let waiting = plan != nil || resume ? previous.entries(matching: .waiting).map(\.target) : []
                // A plan can resume waiting rows and discover new IDs in the same pass.
                // Paused and failed rows remain untouched, even if the scan finds them again.
                let requested = plan != nil ? waiting + targets : (resume ? waiting : targets)
                var seen = Set<String>()
                let expanded = Self.includingAlbums(requested.filter { seen.insert($0.id).inserted })
                var active = [QueueEntry]()
                var other = [QueueEntry]()
                for (index, candidate) in expanded.enumerated() {
                    try Task.checkCancellation()
                    var target = candidate
                    let old = previous.position(of: target.id).map { previous[$0] }
                    if let old {
                        if plan != nil && old.state != .waiting { continue }
                        if old.state == .paused && !retry { continue }
                        // Never silently attach an interrupted legacy task with
                        // no recorded identity to a newly paired destination.
                        if (retry || resume) && old.scope == nil && old.target.selection?.scope == nil {
                            throw TransferError.changedTarget
                        }
                        if retry || resume || plan != nil { target.omitHidden = old.target.omitHidden }
                    } else if let plan { target.omitHidden = plan.omitHidden }
                    active.append(QueueEntry(target: target, label: old?.label ?? "第 \(index + 1) 项",
                                             scope: old?.scope ?? plan?.scope ?? target.selection?.scope ?? expected,
                                             automaticID: plan?.identity ?? (resume || retry ? old?.automaticID : nil),
                                             forceReverify: retry || old?.forceReverify == true))
                }
                let selected = Set(active.map(\.id))
                for entry in previous where !selected.contains(entry.id) { other.append(entry) }
                let merged = active + other
                try Task.checkCancellation()
                try store.saveQueue(merged, endpoint: endpoint)
                return (IndexedUploadQueue(merged), selected)
            }
            queue = rows.0
            activeBatchIDs = rows.1
            var excluded = 0
            progressTotal = activeBatchIDs.count
            preparingQueue = false
            updateFailures()
            try Task.checkCancellation()
            guard !activeBatchIDs.isEmpty else {
                message = "没有等待中的任务，请先恢复已单独暂停的项目，或重试失败项。"
                return
            }
            message = "正在连接 NAS 并核对目标图库…"
            let beganOffline = !wifiAvailable
            let initialNetwork = networkGeneration
            var status = try await connectedStatus(client)
            var verifiedNetwork = networkGeneration
            let scope = client.scope(for: status)
            guard generation == queueGeneration, scope.stable, expected == nil || expected == scope.key,
                  queue.allSatisfy({ !activeBatchIDs.contains($0.id) || $0.scope == nil || $0.scope == scope.key }) else {
                receiverFailed(TransferError.changedTarget, endpoint: endpoint, generation: generation)
                throw TransferError.changedTarget
            }
            _ = try validateReceiver(client, status: status)
            receiverConnected(client, status: status, generation: generation)
            if resume || retry || beganOffline || verifiedNetwork != initialNetwork {
                let rejected = try await recheckAutomaticRows(activeBatchIDs)
                activeBatchIDs.subtract(rejected)
                excluded += rejected.count
                progressTotal = activeBatchIDs.count
                guard !activeBatchIDs.isEmpty else {
                    message = String(localized: "这些项目已不在当前自动备份范围内，任务已暂停。")
                    return
                }
            }
            // Bind every selected job before the first write, including jobs that have not started yet.
            if queue.contains(where: { activeBatchIDs.contains($0.id) && $0.scope == nil }) {
                preparingQueue = true
                let pending = queue
                queue = try await TransferPreparation.perform { [store, ids = activeBatchIDs] in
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
                }
                preparingQueue = false
            }
            var writer = try client.boundForWriting(status)
            var hub = VerificationHub(client: writer, enabled: status.verifyBatchSupported == true)
            await withTaskGroup(of: String.self) { group in
                while !Task.isCancelled && !paused {
                    if !wifiAvailable || verifiedNetwork != networkGeneration {
                        // The cancelled workers must first write their final waiting state.
                        if !workers.isEmpty, let finished = await group.next() {
                            workers[finished] = nil
                            continue
                        }
                        do {
                            let fresh = try await connectedStatus(client)
                            guard scope.stable, client.scope(for: fresh).key == scope.key else {
                                throw TransferError.changedTarget
                            }
                            writer = try client.boundForWriting(fresh)
                            status = fresh
                            hub = VerificationHub(client: writer, enabled: fresh.verifyBatchSupported == true)
                            verifiedNetwork = networkGeneration
                            receiverConnected(client, status: fresh, generation: generation)
                            let rejected = try await recheckAutomaticRows(activeBatchIDs)
                            activeBatchIDs.subtract(rejected)
                            excluded += rejected.count
                            progressTotal = activeBatchIDs.count
                            if !wifiAvailable || verifiedNetwork != networkGeneration { continue }
                        } catch {
                            transientFailure = Self.isTemporary(error)
                            message = TransferRules.pausedReasonPrefix + TransferRules.connectionError(error)
                            pause()
                            break
                        }
                    }
                    let capacity = width
                    guard capacity > 0 else {
                        if !workers.isEmpty || queue.nextWaiting(in: activeBatchIDs) != nil { pauseForHeat() }
                        break
                    }
                    while workers.count < capacity && !Task.isCancelled && !paused,
                          let index = queue.nextWaiting(in: activeBatchIDs) {
                        var item = queue[index]
                        item.state = .active
                        do { try store.update(item, endpoint: endpoint) }
                        catch { message = TransferRules.pausedReasonPrefix + TransferRules.connectionError(error); pause(); break }
                        queue[index] = item
                        libraryGeneration &+= 1
                        let id = item.id
                        let worker = Task { [item, writer, hub, status] in
                            guard self.width > 0 else { self.pauseForHeat(reservedID: id); return }
                            await self.process(item, client: writer, hub: hub, scope: scope, status: status, useBackground: useBackground)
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
            let failed = queue.entries(matching: .failed).lazy.filter { self.activeBatchIDs.contains($0.id) }.count
            let completed = !Task.isCancelled && !paused && progressDone == progressTotal && excluded == 0
            let log = TransferHistory(total: progressTotal, uploaded: uploadedItemCount,
                                      skipped: skippedRemoteCount + skippedCacheCount, failed: failed,
                                      bytes: uploadedBytes, endpoint: endpoint, completed: completed)
            try store.save(log)
            history = try store.history(endpoint: endpoint)
            if completed {
                if failed == 0 { lastSuccess = log.date }
                message = "核验结束：新传 \(uploadedItemCount) 项 · 已有 \(skippedRemoteCount) 项 · 缓存 \(skippedCacheCount) 项 · 失败 \(failed) 项。未删除照片。"
            } else if excluded > 0 && !paused && !Task.isCancelled {
                message = String(localized: "完成 \(progressDone) 项。另有 \(excluded) 项已不在自动备份范围内，已暂停。")
            } else if !paused || !message.hasPrefix(TransferRules.pausedReasonPrefix) {
                message = "已暂停，完成 \(progressDone)/\(progressTotal) 项，未完成任务已保存。"
            }
        } catch {
            if Task.isCancelled {
                // Logging may fail after a storage error has already paused the queue.
                if !message.hasPrefix(TransferRules.pausedReasonPrefix) { message = "已暂停，未删除照片。" }
            } else {
                transientFailure = Self.isTemporary(error)
                message = TransferRules.connectionError(error)
            }
        }
    }

    static func isTemporary(_ error: Error) -> Bool {
        // A ticket was already renewed once. Defer to the scheduler instead
        // of starting another round of immediate retries for the same file.
        if case TransferError.expiredUploadTicket = error { return true }
        if let url = error as? URLError {
            return [.timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
                    .dnsLookupFailed, .notConnectedToInternet].contains(url.code)
        }
        return error is TransferError && NASClient.isRetryable(error)
    }
}
