import Foundation
#if os(iOS)
import Photos
import UIKit
#endif

// Scheduled work and manual one-off jobs share the same main-actor coordinator.
extension TransferAutomation {
    nonisolated static func automaticTargets(
        for plan: BackupPlanSettings, matching include: (String) -> Bool
    ) -> [AssetUploadTarget] {
        guard plan.enabled,
              let kind = MediaKindFilter(rawValue: plan.kind.isEmpty ? MediaKindFilter.all.rawValue : plan.kind),
              let range = DateRangeFilter(rawValue: plan.range.isEmpty ? DateRangeFilter.all.rawValue : plan.range) else { return [] }
        let assets = plan.allLibrary
            ? UploadModel.fetchAllLibraryAssetIDs(kind: kind, dateRange: range, includeHidden: !plan.omitHidden)
                .filter(include).map { AssetUploadTarget(id: $0, albumName: nil) }
            : UploadModel.fetchAssetTargets(forAlbumIDs: plan.albumIDs, kind: kind, dateRange: range,
                                            includeHidden: !plan.omitHidden).filter { include($0.id) }
        return filtered(assets, plan: plan)
    }

    private func retryLater() {
        guard !Task.isCancelled, rules.suspended != true else { return }
        let delays = [15, 60, 300]
        guard retryAttempt < delays.count else {
            problem = "连接仍未恢复，请检查 NAS 后重试"
            return
        }
        let delay = delays[retryAttempt]
        retryAttempt += 1
        holdReason = "连接中断，\(delay) 秒后重试"
        let carry = retryAttempt == 1 ? automaticActivity : nil
        if carry != nil { automaticActivity = nil }
        enqueueAutomatic(delay: delay, carrying: carry)
    }

    func enqueueAutomatic(delay: Int, carrying activity: ChunkUploadActivity? = nil) {
        guard rules.automatic.enabled, rules.suspended != true else { activity?.end(); return }
        deferred?.cancel()
        deferred = Task { [weak self] in
            var pending = activity
            defer { pending?.end() }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard !Task.isCancelled, let self else { return }
            deferred = nil
            waitingForIdle = autoRunning || work.running || work.preparingQueue || work.preflighting || userPreparing || shareBusy
            if waitingForIdle { return }
            automaticActivity = pending ?? ChunkUploadActivity(name: "自动备份") { [weak self] in
                // A grant carried through a short retry may expire while
                // another system job is running. Only cancel its own run.
                guard let self, self.automaticActivity?.expired == true else { return }
                self.automaticJob?.cancel()
            }
            pending = nil
            defer {
                automaticActivity?.end()
                automaticActivity = nil
            }
            if automaticActivity?.expired != true { _ = await runAutomatic() }
        }
    }

    func runAutomatic(useBackgroundSession: Bool? = nil) async -> Bool {
        let plan = rules.automatic
        guard !userPreparing, plan.enabled, rules.suspended != true, plan.identity != nil, plan.endpoint == CredentialStore.loadEndpoint(), !work.running, !work.preflighting,
              !autoRunning, !shareBusy, !work.preparingQueue, !Task.isCancelled else { return false }
        guard [.authorized, .limited].contains(PHPhotoLibrary.authorizationStatus(for: .readWrite)) else {
            problem = "自动备份需要照片访问权限"
            return false
        }
        autoRunning = true
        let job = Task { await performAutomatic(plan: plan, useBackgroundSession: useBackgroundSession) }
        automaticJob = job
        defer {
            policyTimer?.cancel()
            policyTimer = nil
            automaticJob = nil
            autoRunning = false
            if interrupted { interrupted = false; conditionsChanged() }
        }
        return await withTaskCancellationHandler {
            await job.value
        } onCancel: { job.cancel() }
    }

    private func performAutomatic(plan: BackupPlanSettings, useBackgroundSession: Bool?) async -> Bool {
        guard !Task.isCancelled else { return false }
        if let reason = await checkNetwork(automatic: true) { holdReason = reason; return false }
        guard !Task.isCancelled, plan == rules.automatic, rules.suspended != true else { return false }
        problem = nil
        holdReason = nil
        let receiverGeneration = work.queueGeneration
        do {
            let (client, status) = try await NASClient.resolve(
                primary: plan.endpoint,
                alternate: rules.verifiedAlternates[plan.endpoint],
                token: CredentialStore.loadToken(),
                expectedScope: plan.scope
            )
            let scope = client.scope(for: status)
            guard scope.stable && scope.key == plan.scope else {
                problem = "NAS 或目标已变化，请重新设置自动备份"
                return false
            }
            guard !work.running, !work.preflighting, !Task.isCancelled, rules.automatic == plan,
                  receiverGeneration == work.queueGeneration else { return false }
            _ = try work.validateReceiver(client, status: status)
            work.receiverConnected(client, status: status, generation: receiverGeneration)
            guard !work.restoreFailed, work.queue.allSatisfy({
                $0.belongsToAutomaticPlan(plan.identity, scope: plan.scope) && $0.state != .active
            }) else {
                problem = "尚未检查新增照片，请先处理手动任务或其他计划的队列"
                return false
            }
            let generation = work.libraryGeneration
            let previous = work.queue
            let resuming = previous.count(.waiting) > 0
            let targets = try await TransferPreparation.perform {
                let existing = Set(previous.map(\.id))
                return Self.automaticTargets(for: plan) { !existing.contains($0) }
            }
            guard !Task.isCancelled, !work.running, !work.preflighting,
                  plan == rules.automatic, plan.endpoint == CredentialStore.loadEndpoint(),
                  await checkNetwork(automatic: true) == nil, rules.automatic == plan,
                  rules.suspended != true, !work.running, !work.preparingQueue, !userPreparing,
                  !work.preflighting, !shareBusy, generation == work.libraryGeneration,
                  !Task.isCancelled else { return false }
            guard [.authorized, .limited].contains(PHPhotoLibrary.authorizationStatus(for: .readWrite)) else {
                problem = "照片权限已变化，未能完成新增检查。"
                return false
            }
            if !resuming && targets.isEmpty {
                if !work.queue.isEmpty { problem = "已检查新增照片，另有 \(work.queue.count) 项失败或暂停，请单独处理。" }
                return work.queue.isEmpty
            }
            let prior = (work.incrementalOnly, work.allowICloudDownload, work.keepScreenAwake)
            defer { (work.incrementalOnly, work.allowICloudDownload, work.keepScreenAwake) = prior }
            work.incrementalOnly = true
            work.allowICloudDownload = plan.iCloud
            work.keepScreenAwake = rules.night == true
            work.transferConcurrency = rules.maxParallel
            interrupted = false
            connection = "正在自动备份"
            policyTimer = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(10)) } catch { return }
                    guard let self, autoRunning else { return }
                    if let reason = await checkNetwork(automatic: true), !Task.isCancelled {
                        holdReason = reason
                        interrupted = true
                        work.pause()
                        return
                    }
                }
            }
            await work.run(targets: targets, client: client, plan: plan, resume: resuming,
                           useBackgroundSession: useBackgroundSession)
            guard plan == rules.automatic, rules.suspended != true, !Task.isCancelled else { return false }
            if interrupted { return false }
            if work.transientFailure { retryLater(); return false }
            retryAttempt = 0
            guard !work.restoreFailed, work.queue.count(.waiting) == 0, work.queue.count(.active) == 0 else {
                problem = work.message
                return false
            }
            // Bound background work. Oldest checks first so large libraries rotate across passes.
            let snapshot = work.results
            let candidates = try await TransferPreparation.perform {
                snapshot.filter { !$0.independentlyBacked && !$0.syntheticOnly }
                    .sorted { ($0.lastVerified ?? .distantPast) < ($1.lastVerified ?? .distantPast) }
                    .prefix(64).map(\.id)
            }
            guard plan == rules.automatic, rules.suspended != true, !Task.isCancelled,
                  await checkNetwork(automatic: true) == nil else { return false }
            if !candidates.isEmpty {
                await work.refreshReceipts(client: client, limitedTo: Set(candidates))
            }
            if !work.queue.isEmpty {
                problem = "已检查新增照片，另有 \(work.queue.count) 项失败或暂停，请单独处理。"
            }
            return work.queue.isEmpty && work.statusError == nil && !Task.isCancelled
        } catch {
            guard plan == rules.automatic, !Task.isCancelled else { return false }
            if error is URLError {
                work.receiverFailed(error, endpoint: plan.endpoint, generation: receiverGeneration)
            }
            if UploadModel.isTemporary(error) { retryLater() }
            else { problem = TransferRules.connectionError(error) }
            return false
        }
    }

    nonisolated static func reviewPicker(_ identifiers: [String?], plan: BackupPlanSettings) -> SelectionReview {
        let raw = identifiers.compactMap { $0 }.filter { !$0.isEmpty }.map { AssetUploadTarget(id: $0, albumName: nil) }
        return review(raw, plan: plan, manual: true, missingIdentifiers: identifiers.count - raw.count)
    }

    nonisolated static func filtered(_ targets: [AssetUploadTarget], plan: BackupPlanSettings) -> [AssetUploadTarget] {
        review(targets, plan: plan, manual: false).targets
    }

    nonisolated static func review(_ targets: [AssetUploadTarget], plan: BackupPlanSettings,
                                   manual: Bool, missingIdentifiers: Int = 0) -> SelectionReview {
        var result = SelectionReview(unreadable: missingIdentifiers)
        let filter = BackupAssetFilter(plan)
        var seen = Set<String>()
        for start in stride(from: 0, to: targets.count, by: 500) {
            if Task.isCancelled { return SelectionReview(unreadable: targets.count + missingIdentifiers) }
            let batch = targets[start..<min(start + 500, targets.count)]
            let options = PHFetchOptions()
            // For explicit picker IDs only, distinguish readable but deliberately
            // excluded photos from IDs outside the current authorization.
            options.includeHiddenAssets = manual || !plan.omitHidden
            options.includeAllBurstAssets = true
            let assets = PHAsset.fetchAssets(withLocalIdentifiers: batch.map(\.id), options: options)
            var readable = Set<String>()
            var excluded = Set<String>()
            assets.enumerateObjects { asset, _, _ in
                readable.insert(asset.localIdentifier)
                if filter.excludes(asset.mediaSubtypes, hidden: asset.isHidden) {
                    excluded.insert(asset.localIdentifier)
                }
            }
            for var target in batch {
                guard readable.contains(target.id) else { result.unreadable += 1; continue }
                if excluded.contains(target.id) || (manual && !seen.insert(target.id).inserted) {
                    result.excluded += 1
                    continue
                }
                target.omitHidden = plan.omitHidden
                result.targets.append(target)
            }
        }
        return result
    }

    enum SingleBackupIssue: LocalizedError {
        case busy, queued, excluded
        var errorDescription: String? {
            switch self {
            case .busy: "有任务正在处理，请稍后再试。"
            case .queued: "已有未完成的备份任务，请先到任务页处理。"
            case .excluded: "此项目已被备份条件排除。可在上传页检查排除条件。"
            }
        }
    }

    // Share the picker’s visibility checks and the normal manual queue, without
    // changing the picker, album selection or the user's scheduled backup plan.
    func startSingleBackup(id: String, modified: TimeInterval?, endpoint: String) async throws {
        func checkQueue() throws {
            try Task.checkCancellation()
            guard !autoRunning, !shareBusy, !work.running, !work.preparingQueue,
                  !work.checkingStatus, !work.preflighting else { throw SingleBackupIssue.busy }
            guard !work.restoreFailed else { throw QueueStorageError.unavailable }
            guard work.queue.isEmpty else { throw SingleBackupIssue.queued }
            guard !endpoint.isEmpty, endpoint == work.queueEndpoint, endpoint == CredentialStore.loadEndpoint() else {
                throw TransferError.changedTarget
            }
        }
        try checkQueue()
        guard !userPreparing else { throw SingleBackupIssue.busy }
        guard !id.isEmpty else { throw TransferError.inaccessibleAsset }
        let token = try CredentialStore.readToken()
        let baseClient = try NASClient(endpoint: endpoint, token: token)
        let activeBase: String = {
            if let resolved = work.activeEndpoint,
               resolved == endpoint || resolved == rules.verifiedAlternates[endpoint]?.endpoint {
                return resolved
            }
            return endpoint
        }()
        let client = (try? NASClient(endpoint: activeBase, token: token, canonicalEndpoint: baseClient.canonicalEndpoint)) ?? baseClient
        let generation = work.queueGeneration
        let changes = work.libraryGeneration
        let plan = rules.automatic
        guard !plan.enabled || plan.endpoint == endpoint else { throw TransferError.changedTarget }
        let destination = work.serverStatus.map { client.scope(for: $0) }
        let knownScope = destination?.stable == true ? destination?.key : nil
        if plan.enabled, let knownScope, knownScope != plan.scope { throw TransferError.changedTarget }

        userPreparing = true
        defer { userPreparing = false }
        let target = try await TransferPreparation.perform(priority: .userInitiated) {
            var filters = plan.enabled ? plan : BackupPlanSettings()
            filters.omitHidden = true
            let review = Self.review([AssetUploadTarget(id: id, albumName: nil)], plan: filters, manual: true)
            guard review.unreadable == 0 else { throw TransferError.inaccessibleAsset }
            guard var target = review.targets.first else { throw SingleBackupIssue.excluded }
            target.selection = .init(modified: modified, scope: plan.enabled ? plan.scope : knownScope)
            _ = try UploadModel.asset(id, selection: target.selection)
            return target
        }
        try checkQueue()
        guard generation == work.queueGeneration, changes == work.libraryGeneration,
              plan == rules.automatic, try CredentialStore.readToken() == token else {
            throw TransferError.changedTarget
        }
        work.transferConcurrency = rules.maxParallel
        work.start(targets: [target], client: client)
    }
}
