import Foundation
import CryptoKit
import Observation
import Photos
#if os(iOS)
import UIKit
#endif

@MainActor private final class ReleaseForeground {
    private var interrupted = false
    private var observer: NSObjectProtocol?
    init() {
        #if os(iOS)
        observer = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification,
                                                           object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.interrupted = true }
        }
        #endif
    }
    func check() throws {
        guard !interrupted, UIApplication.shared.applicationState == .active else { throw PhotoReleaseError.background }
    }
    func stop() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }
}

extension UploadModel {
    // Stage 1: Fast read-only preview scan (local SQLite + PhotoKit metadata pre-filter
    // + optional NAS lightweight stat precheck & batch receipt check). Zero byte hashing.
    func scanSpaceRelease(
        client: NASClient,
        filter: SpaceReleaseFilter,
        expectedScope: String? = nil,
        now: Date = Date(),
        progress: @escaping @MainActor @Sendable (SpaceReleaseScanProgress) -> Void = { _ in }
    ) async throws -> SpaceReleaseScanResult {
        guard !running, !preflighting, !preparingQueue, !restoreFailed else { throw PhotoReleaseError.busy }
        let generation = queueGeneration
        guard queueEndpoint == client.canonicalEndpoint,
              queueEndpoint == CredentialStore.loadEndpoint(),
              client.token == CredentialStore.loadToken() else { throw PhotoReleaseError.changed }
        running = true
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        if keepScreenAwake { UIApplication.shared.isIdleTimerDisabled = true }
        defer {
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            running = false
        }

        progress(.connecting)
        let status = try await releaseTarget(client, generation: generation, scope: expectedScope)
        guard let targetId = status.targetId, let exportEnabled = status.exportEnabled else {
            throw PhotoReleaseError.unavailable
        }
        let scope = client.scope(for: status).key
        let cutoff = filter.retention.cutoff(now: now)
        var cursor = try await Task.detached(priority: .utility) { [store] in
            try store.releaseCursor(scope: scope)
        }.value
        let count = cursor.total

        var checked = 0
        var scannedBytes: Int64 = 0
        var seen = Set<String>()
        var years = Set<Int>()
        var skipCounts: [SpaceReleaseSkipReason: (count: Int, bytes: Int64)] = [:]
        var localCandidates: [SpaceReleaseCandidate] = []
        let calendar = Calendar.current

        func recordSkip(_ reason: SpaceReleaseSkipReason, bytes: Int64) {
            var cur = skipCounts[reason] ?? (0, 0)
            cur.count += 1
            cur.bytes += max(0, bytes)
            skipCounts[reason] = cur
        }

        progress(.local(read: 0, checked: 0, total: count, eligible: 0))
        while checked < count {
            try Task.checkCancellation()
            let batch = try await Task.detached(priority: .utility) { [store, cursor] in
                try store.releasePage(cursor)
            }.value
            try Task.checkCancellation()
            let page = batch.records
            cursor = batch.cursor
            guard !page.isEmpty, page.count <= count - checked else { throw PhotoReleaseError.changed }
            progress(.local(read: checked + page.count, checked: checked, total: count, eligible: localCandidates.count))
            let assetMap = Self.fetchAssets(ids: page.map(\.receipt.id))
            for record in page {
                try Task.checkCancellation()
                let receipt = record.receipt
                let bytes = receipt.hasConsistentSizes ? Int64(receipt.totalBytes) : 0
                guard bytes <= Int64.max - scannedBytes, seen.insert(receipt.id).inserted else { throw PhotoReleaseError.changed }
                scannedBytes += bytes
                if let createdAt = receipt.createdAt {
                    years.insert(calendar.component(.year, from: createdAt))
                }

                if receipt.syntheticOnly {
                    recordSkip(.syntheticReceipt, bytes: bytes)
                } else if libraryQueue[receipt.id] != nil || workers[receipt.id] != nil {
                    recordSkip(.inUploadQueue, bytes: bytes)
                } else if !receipt.hasCompleteInventory || receipt.scope != scope ||
                            (receipt.receiptId?.isEmpty ?? true) {
                    recordSkip(.incompleteOrLegacyReceipt, bytes: bytes)
                } else if let rid = receipt.receiptId,
                          (try? PhotoReleasePlan.receiptID(target: targetId, device: NASClient.deviceId, parts: receipt.parts)) != rid {
                    recordSkip(.incompleteOrLegacyReceipt, bytes: bytes)
                } else if !receipt.cleanupAllowedByAsset {
                    recordSkip(.editedOrRaw, bytes: bytes)
                } else if let kind = Self.mediaKind(for: receipt) {
                    if let asset = assetMap[receipt.id] {
                        let mediaMatches: Bool
                        switch kind {
                        case .video: mediaMatches = asset.mediaType == .video
                        case .livePhoto: mediaMatches = asset.mediaType == .image && asset.mediaSubtypes.contains(.photoLive)
                        case .photo: mediaMatches = asset.mediaType == .image && !asset.mediaSubtypes.contains(.photoLive)
                        }
                        if asset.isHidden {
                            recordSkip(.hidden, bytes: bytes)
                        } else if asset.burstIdentifier != nil {
                            recordSkip(.burst, bytes: bytes)
                        } else if asset.sourceType != .typeUserLibrary || !asset.canPerform(.delete) {
                            recordSkip(.sharedOrReadOnly, bytes: bytes)
                        } else if !mediaMatches || record.modificationTime == nil ||
                                    asset.modificationDate?.timeIntervalSince1970 != record.modificationTime ||
                                    asset.creationDate != receipt.createdAt {
                            recordSkip(.localMissingOrChanged, bytes: bytes)
                        } else if (try? Self.supportedResources(asset, requireExactCleanupPolicy: true)) == nil {
                            recordSkip(.editedOrRaw, bytes: bytes)
                        } else if let cutoff {
                            if receipt.createdAt == nil {
                                recordSkip(.unknownDate, bytes: bytes)
                            } else if receipt.retainedForSafety(since: cutoff) {
                                recordSkip(.withinRetention, bytes: bytes)
                            } else if filter.keepFavorites && asset.isFavorite {
                                recordSkip(.favorite, bytes: bytes)
                            } else if !matchesFilter(kind: kind, bytes: bytes, createdAt: receipt.createdAt, filter: filter, calendar: calendar) {
                                recordSkip(.filteredOut, bytes: bytes)
                            } else {
                                localCandidates.append(SpaceReleaseCandidate(
                                    record: record, mediaKind: kind, duration: asset.duration,
                                    favorite: asset.isFavorite, createdAt: receipt.createdAt, precheckVerified: false
                                ))
                            }
                        } else if filter.keepFavorites && asset.isFavorite {
                            recordSkip(.favorite, bytes: bytes)
                        } else if !matchesFilter(kind: kind, bytes: bytes, createdAt: receipt.createdAt, filter: filter, calendar: calendar) {
                            recordSkip(.filteredOut, bytes: bytes)
                        } else {
                            localCandidates.append(SpaceReleaseCandidate(
                                record: record, mediaKind: kind, duration: asset.duration,
                                favorite: asset.isFavorite, createdAt: receipt.createdAt, precheckVerified: false
                            ))
                        }
                    } else {
                        recordSkip(.localMissingOrChanged, bytes: bytes)
                    }
                } else {
                    recordSkip(.editedOrRaw, bytes: bytes)
                }

                checked += 1
            }
            progress(.local(read: checked, checked: checked, total: count, eligible: localCandidates.count))
            await Task.yield()
        }

        var finalCandidates: [SpaceReleaseCandidate] = []
        var precheckUsed = false
        try Task.checkCancellation()
        if !localCandidates.isEmpty, status.precheckSupported == true,
           let prechecks = try await client.precheckBatch(
               localCandidates.map { $0.record.receipt.parts }, supported: true,
               progress: { progress(.precheck(done: $0, total: $1)) }
           ) {
            try Task.checkCancellation()
            guard prechecks.count == localCandidates.count else { throw TransferError.wrongReceipt }
            precheckUsed = true
            let receiptIDs = localCandidates.compactMap { $0.record.receipt.receiptId }
            let statuses = try await client.fetchReceiptStatuses(
                receiptIDs, supported: status.receiptBatchSupported == true,
                progress: { progress(.receipts(done: $0, total: $1)) }
            )
            for (candidate, verdict) in zip(localCandidates, prechecks) {
                try Task.checkCancellation()
                let bytes = candidate.bytes
                if verdict.syntheticOnly {
                    recordSkip(.syntheticReceipt, bytes: bytes)
                } else if !verdict.complete || !verdict.items.allSatisfy(\.present) {
                    recordSkip(.nasOriginalMissing, bytes: bytes)
                } else if !verdict.backupPresent || !verdict.items.allSatisfy(\.backed) {
                    recordSkip(.pendingIndependentBackup, bytes: bytes)
                } else if !verdict.cleanupRoleEligible {
                    recordSkip(.editedOrRaw, bytes: bytes)
                } else {
                    let rid = candidate.record.receipt.receiptId
                    let ingest = rid.flatMap { statuses[$0] }
                    if !Self.isValidIngest(ingest, exportEnabled: exportEnabled) {
                        recordSkip(.ingestPendingOrFailed, bytes: bytes)
                    } else {
                        finalCandidates.append(SpaceReleaseCandidate(
                            record: candidate.record,
                            mediaKind: candidate.mediaKind,
                            duration: candidate.duration,
                            favorite: candidate.favorite,
                            createdAt: candidate.createdAt,
                            precheckVerified: true
                        ))
                    }
                }
            }
        } else {
            finalCandidates = localCandidates
        }

        try Task.checkCancellation()
        progress(.finishing)
        let sortedCandidates = await Task.detached(priority: .userInitiated) { [finalCandidates] in
            filter.sortCandidates(finalCandidates)
        }.value
        let latest = try await releaseTarget(client, generation: generation, scope: scope)
        guard latest.exportEnabled == status.exportEnabled else { throw PhotoReleaseError.changed }
        try store.validateReleaseCursor(cursor)
        try Task.checkCancellation()
        return SpaceReleaseScanResult(
            generation: generation,
            scope: scope,
            targetId: targetId,
            exportEnabled: exportEnabled,
            precheckUsed: precheckUsed,
            filter: filter,
            cutoff: cutoff,
            scanned: checked,
            candidates: sortedCandidates,
            availableYears: years.sorted(by: >),
            skipBuckets: Self.sortedSkipBuckets(from: skipCounts)
        )
    }

    private func matchesFilter(
        kind: SpaceReleaseMediaKind,
        bytes: Int64,
        createdAt: Date?,
        filter: SpaceReleaseFilter,
        calendar: Calendar
    ) -> Bool {
        switch filter.media {
        case .all: break
        case .photos: if kind == .video { return false }
        case .videos: if kind != .video { return false }
        }
        if filter.minBytes.rawValue > 0 && bytes < filter.minBytes.rawValue { return false }
        if let targetYear = filter.year {
            guard let createdAt, calendar.component(.year, from: createdAt) == targetYear else { return false }
        }
        return true
    }

    private enum LocalHashOutcome: Sendable {
        case matched([AssetPart])
        case skipped(SpaceReleaseSkipReason)
    }

    private func hashCandidateLocally(
        _ candidate: SpaceReleaseCandidate,
        cutoff: Date?,
        keepFavorites: Bool
    ) async throws -> LocalHashOutcome {
        let record = candidate.record
        let receipt = record.receipt
        guard let asset = try? releaseAsset(record, cutoff: cutoff, keepFavorites: keepFavorites) else {
            return .skipped(.localMissingOrChanged)
        }
        let parts: [AssetPart]
        do {
            let staged = try await Self.stage(asset, allowNetwork: false, requireExactCleanupPolicy: true, hashOnly: true)
            defer { try? FileManager.default.removeItem(at: staged.dir) }
            guard staged.cleanupAllowed else { return .skipped(.editedOrRaw) }
            parts = staged.items.map(\.part)
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as CocoaError where error.code == .fileWriteOutOfSpace {
            throw error
        } catch TransferError.unsupported {
            return .skipped(.editedOrRaw)
        } catch TransferError.inaccessibleAsset, TransferError.changedAsset {
            return .skipped(.localMissingOrChanged)
        } catch {
            try Task.checkCancellation()
            let cause = error as NSError
            if cause.domain == PHPhotosErrorDomain && cause.code == PHPhotosError.Code.networkAccessRequired.rawValue {
                return .skipped(.iCloudOnly)
            }
            return .skipped(.localReadFailed)
        }
        guard parts.count == receipt.parts.count, !parts.isEmpty,
              zip(parts, receipt.parts).allSatisfy({ $0.role == $1.role && $0.bytes > 0 &&
                  $0.bytes == $1.bytes && $0.sha256 == $1.sha256 }),
              parts.reduce(0, { $0 + $1.bytes }) == receipt.totalBytes else {
            return .skipped(.hashMismatch)
        }
        return .matched(parts)
    }

    // Stage 2: Full end-to-end cryptographic verification (local streaming SHA-256 + NAS
    // dual-disk SHA-256 batch verify + receipt ingest recheck). Supports early stop & resume.
    func verifySpaceRelease(
        client: NASClient,
        scan: SpaceReleaseScanResult,
        selectedIDs: Set<String>,
        resuming prior: SpaceReleaseVerifyResult? = nil,
        sort: SpaceReleaseSort? = nil,
        shouldPause: @MainActor () -> (pause: Bool, background: Bool) = { (false, false) },
        progress: (SpaceReleaseVerifyProgress) -> Void = { _ in }
    ) async throws -> SpaceReleaseVerifyResult {
        guard !running, !preflighting, !preparingQueue, !restoreFailed else { throw PhotoReleaseError.busy }
        // Skips carry counts only. Bind them and the unprocessed tail to the
        // exact review, even after a replacement that leaves the count unchanged.
        if let prior {
            guard prior.stoppedEarly, prior.reviewID == scan.reviewID, prior.requestedIDs == selectedIDs
            else { throw PhotoReleaseError.changed }
        }
        let priorPassed = prior?.passed ?? []
        let priorSkipped = prior?.skippedBuckets ?? []
        let generation = scan.generation
        guard generation == queueGeneration, queueEndpoint == client.canonicalEndpoint,
              queueEndpoint == CredentialStore.loadEndpoint(), client.token == CredentialStore.loadToken()
        else { throw PhotoReleaseError.changed }

        running = true
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        if keepScreenAwake { UIApplication.shared.isIdleTimerDisabled = true }
        defer {
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            running = false
        }

        let status = try await releaseTarget(client, generation: generation, scope: scan.scope)
        guard let targetId = status.targetId, targetId == scan.targetId,
              let exportEnabled = status.exportEnabled, exportEnabled == scan.exportEnabled else {
            throw PhotoReleaseError.changed
        }

        let orderedSelection = SpaceReleaseFilter(sort: sort ?? scan.filter.sort)
            .sortCandidates(scan.candidates.filter { selectedIDs.contains($0.id) })
        guard orderedSelection.count == selectedIDs.count, Set(orderedSelection.map(\.id)) == selectedIDs
        else { throw PhotoReleaseError.changed }
        let alreadyPassedIDs = Set(priorPassed.map(\.id))
        // A paused verification is only valid for the same selected candidates.
        // Never carry a previous pass across an exclusion or a changed revision.
        if !priorPassed.isEmpty {
            let current = orderedSelection.filter { alreadyPassedIDs.contains($0.id) }
            let byID = Dictionary(current.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            guard alreadyPassedIDs.count == priorPassed.count, current.count == priorPassed.count,
                  priorPassed.allSatisfy({ byID[$0.id] == $0 }) else { throw PhotoReleaseError.changed }
        }
        let todo: [SpaceReleaseCandidate]
        if let prior {
            let remainingSet = Set(prior.remainingIDs)
            todo = orderedSelection.filter { remainingSet.contains($0.id) && !alreadyPassedIDs.contains($0.id) }
            guard remainingSet.count == prior.remainingIDs.count, todo.count == remainingSet.count,
                  priorPassed.count + prior.skippedCount + todo.count == selectedIDs.count
            else { throw PhotoReleaseError.changed }
        } else {
            todo = orderedSelection.filter { !alreadyPassedIDs.contains($0.id) }
        }
        let totalRequested = orderedSelection.count

        var passed = priorPassed
        var passedBytes = priorPassed.reduce(Int64(0)) { $0 + $1.bytes }
        var skipCounts: [SpaceReleaseSkipReason: (count: Int, bytes: Int64)] = [:]
        for bucket in priorSkipped {
            skipCounts[bucket.reason] = (bucket.count, bucket.bytes)
        }
        var skippedTotal = priorSkipped.reduce(0) { $0 + $1.count }
        var doneCount = priorPassed.count + skippedTotal
        let startedAt = ContinuousClock.now
        let previouslyVerified = passedBytes
        var remainingBytes = todo.reduce(0.0) { $0 + Double($1.bytes) }

        func report(_ label: String = "") {
            progress(SpaceReleaseVerifyProgress(
                done: doneCount, total: totalRequested, passed: passed.count,
                passedBytes: passedBytes, skipped: skippedTotal, currentLabel: label,
                startedAt: startedAt, verifiedThisRun: passedBytes - previouslyVerified,
                remainingBytes: max(0, remainingBytes)
            ))
        }

        func recordSkip(_ reason: SpaceReleaseSkipReason, bytes: Int64) {
            var cur = skipCounts[reason] ?? (0, 0)
            cur.count += 1
            cur.bytes += max(0, bytes)
            skipCounts[reason] = cur
            skippedTotal += 1
            remainingBytes -= Double(bytes)
        }

        report()

        let slices = Self.verificationSlices(todo, bytesOf: \.bytes)
        var processedFromTodo = 0

        for slice in slices {
            try Task.checkCancellation()
            let pauseState = shouldPause()
            if pauseState.pause {
                let remaining = Array(todo.dropFirst(processedFromTodo).map(\.id))
                return SpaceReleaseVerifyResult(
                    generation: generation, scope: scan.scope, exportEnabled: exportEnabled,
                    cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites,
                    reviewID: scan.reviewID, requestedIDs: selectedIDs, passed: passed,
                    skippedBuckets: Self.sortedSkipBuckets(from: skipCounts),
                    stoppedEarly: true, pausedByBackground: pauseState.background, remainingIDs: remaining
                )
            }

            var locallyVerified: [(candidate: SpaceReleaseCandidate, parts: [AssetPart])] = []
            if slice.count == 1 {
                let candidate = slice[0]
                report(candidate.record.receipt.label)
                switch try await hashCandidateLocally(candidate, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites) {
                case .matched(let parts):
                    locallyVerified.append((candidate, parts))
                case .skipped(let reason):
                    recordSkip(reason, bytes: candidate.bytes)
                    doneCount += 1
                }
            } else {
                // Overlap PhotoKit I/O in pairs on @MainActor (safe for Swift 6 non-Sendable PHAsset).
                var idx = 0
                while idx < slice.count {
                    try Task.checkCancellation()
                    let first = slice[idx]
                    let second = idx + 1 < slice.count ? slice[idx + 1] : nil
                    report(first.record.receipt.label)
                    async let firstResult = hashCandidateLocally(first, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites)
                    let r2: LocalHashOutcome?
                    if let second {
                        r2 = try await hashCandidateLocally(second, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites)
                    } else { r2 = nil }
                    let r1 = try await firstResult
                    switch r1 {
                    case .matched(let parts): locallyVerified.append((first, parts))
                    case .skipped(let reason): recordSkip(reason, bytes: first.bytes); doneCount += 1
                    }
                    if let second, let r2 {
                        switch r2 {
                        case .matched(let parts): locallyVerified.append((second, parts))
                        case .skipped(let reason): recordSkip(reason, bytes: second.bytes); doneCount += 1
                        }
                    }
                    idx += second == nil ? 1 : 2
                }
            }

            if !locallyVerified.isEmpty {
                try Task.checkCancellation()
                let receiptIDs = locallyVerified.compactMap { $0.candidate.record.receipt.receiptId }
                let remoteStatuses = try await client.fetchReceiptStatuses(
                    receiptIDs,
                    supported: status.receiptBatchSupported == true
                )
                let verdicts = try await client.verifyBatch(
                    locallyVerified.map(\.parts),
                    supported: status.verifyBatchSupported == true
                )
                guard verdicts.count == locallyVerified.count else { throw TransferError.wrongReceipt }

                for (entry, verdict) in zip(locallyVerified, verdicts) {
                    let candidate = entry.candidate
                    let receipt = candidate.record.receipt
                    let bytes = candidate.bytes
                    let rid = receipt.receiptId ?? ""
                    let expectedRID = try? PhotoReleasePlan.receiptID(
                        target: targetId, device: NASClient.deviceId, parts: receipt.parts
                    )
                    if expectedRID != rid {
                        recordSkip(.incompleteOrLegacyReceipt, bytes: bytes)
                    } else if verdict.syntheticOnly {
                        recordSkip(.syntheticReceipt, bytes: bytes)
                    } else if !verdict.complete || verdict.items.count != entry.parts.count || !verdict.items.allSatisfy(\.present) {
                        recordSkip(.nasOriginalMissing, bytes: bytes)
                    } else if !verdict.backupVerified || !verdict.items.allSatisfy(\.backed) {
                        recordSkip(.pendingIndependentBackup, bytes: bytes)
                    } else if !verdict.cleanupEligible {
                        recordSkip(verdict.catalogVerified == false ? .ingestPendingOrFailed : .editedOrRaw, bytes: bytes)
                    } else if !Self.isValidIngest(remoteStatuses[rid], exportEnabled: exportEnabled) {
                        recordSkip(.ingestPendingOrFailed, bytes: bytes)
                    } else if (try? releaseAsset(candidate.record, cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites)) == nil {
                        recordSkip(.localMissingOrChanged, bytes: bytes)
                    } else {
                        passed.append(candidate)
                        passedBytes += bytes
                        remainingBytes -= Double(bytes)
                    }
                    doneCount += 1
                }
            }

            processedFromTodo += slice.count
            report()
            await Task.yield()
        }

        let latest = try await releaseTarget(client, generation: generation, scope: scan.scope)
        guard latest.exportEnabled == status.exportEnabled else { throw PhotoReleaseError.changed }
        try Task.checkCancellation()
        // A stop during the last batch must also prevent automatic confirmation.
        let pauseState = shouldPause()

        return SpaceReleaseVerifyResult(
            generation: generation, scope: scan.scope, exportEnabled: exportEnabled,
            cutoff: scan.cutoff, keepFavorites: scan.filter.keepFavorites,
            reviewID: scan.reviewID, requestedIDs: selectedIDs, passed: passed,
            skippedBuckets: Self.sortedSkipBuckets(from: skipCounts),
            stoppedEarly: pauseState.pause, pausedByBackground: pauseState.background, remainingIDs: []
        )
    }

    // Final Commit: Re-validates foreground, NAS target mount, and every local revision
    // before issuing one exact SystemPhotoRemoval.delete call.
    func commitSpaceRelease(
        client: NASClient, result: SpaceReleaseVerifyResult,
        progress: (SpaceReleaseCommitProgress) -> Void = { _ in },
        now: () -> ContinuousClock.Instant = { .now }
    ) async throws -> PhotoReleasePlan {
        guard !running, !preflighting, !preparingQueue, !restoreFailed else { throw PhotoReleaseError.busy }
        guard !result.passed.isEmpty else {
            return PhotoReleasePlan(
                scanned: result.requestedCount, items: [], photoCount: 0, liveCount: 0, videoCount: 0,
                skipBuckets: result.skippedBuckets
            )
        }
        guard UIApplication.shared.applicationState == .active else { throw PhotoReleaseError.background }

        running = true
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        if keepScreenAwake { UIApplication.shared.isIdleTimerDisabled = true }
        defer {
            UIApplication.shared.isIdleTimerDisabled = previousIdle
            running = false
        }

        let foreground = ReleaseForeground()
        defer { foreground.stop() }
        progress(.checkingTarget)
        let latest = try await releaseTarget(client, generation: result.generation, scope: result.scope)
        guard let target = latest.targetId, latest.exportEnabled == result.exportEnabled,
              Set(result.passed.map(\.id)).count == result.passed.count else { throw PhotoReleaseError.changed }

        // A paused/resumed review may span days. Never reuse its remote proofs.
        // Bound the age of the oldest *new* proof, not the end of the whole job.
        var oldestProof: ContinuousClock.Instant?
        let slices = Self.verificationSlices(result.passed, bytesOf: \.bytes)
        var verified = 0
        for (index, slice) in slices.enumerated() {
            try Task.checkCancellation()
            try foreground.check()
            progress(.verifying(batch: index + 1, batches: slices.count, done: verified, total: result.passed.count))
            let ids = try slice.map { candidate -> String in
                let receipt = candidate.record.receipt
                guard receipt.hasCompleteInventory, receipt.cleanupAllowedByAsset, !receipt.syntheticOnly,
                      receipt.scope == result.scope, let id = receipt.receiptId,
                      id == (try PhotoReleasePlan.receiptID(target: target, device: NASClient.deviceId, parts: receipt.parts))
                else { throw PhotoReleaseError.changed }
                return id
            }
            // The first request may verify several items serially on older receivers.
            if oldestProof == nil { oldestProof = now() }
            let proofs = try await client.verifyBatch(slice.map(\.record.receipt.parts), supported: latest.verifyBatchSupported == true)
            let states = try await client.fetchReceiptStatuses(ids, supported: latest.receiptBatchSupported == true)
            guard proofs.count == slice.count else { throw PhotoReleaseError.changed }
            for (index, proof) in proofs.enumerated() {
                let parts = slice[index].record.receipt.parts
                guard !proof.syntheticOnly, proof.complete, proof.backupVerified, proof.cleanupEligible,
                      proof.items.count == parts.count,
                      zip(proof.items, parts).allSatisfy({ $0.present && $0.backed && $0.sha256 == $1.sha256 && $0.role == $1.role }),
                      Self.isValidIngest(states[ids[index]], exportEnabled: result.exportEnabled)
                else { throw PhotoReleaseError.changed }
            }
            verified += slice.count
            if let oldestProof, oldestProof.duration(to: now()) >= .seconds(600) {
                throw PhotoReleaseError.expired
            }
        }
        progress(.checkingOriginals(count: verified))
        let final = try await releaseTarget(client, generation: result.generation, scope: result.scope)
        guard final.exportEnabled == result.exportEnabled, final.targetId == target else { throw PhotoReleaseError.changed }

        var local: [LocalPhoto] = []
        local.reserveCapacity(result.passed.count)
        for candidate in result.passed {
            let record = candidate.record
            guard libraryQueue[candidate.id] == nil, workers[candidate.id] == nil else { throw PhotoReleaseError.changed }
            let asset = try releaseAsset(record, cutoff: result.cutoff, keepFavorites: result.keepFavorites)
            _ = try Self.supportedResources(asset, requireExactCleanupPolicy: true)
            local.append(LocalPhoto(
                id: record.receipt.id,
                date: asset.creationDate ?? .distantPast,
                modified: record.modificationTime,
                video: asset.mediaType == .video,
                live: asset.mediaSubtypes.contains(.photoLive),
                duration: asset.duration,
                favorite: asset.isFavorite
            ))
        }

        // Preserve sample access even if the app exits between the system
        // confirmation and the active-cache update. Fail closed on a full disk.
        try Task.checkCancellation()
        try foreground.check()
        let recoveryScope = try TransferStore.RecoveryScope(receiver: result.scope, device: NASClient.deviceId, token: client.token)
        let save = Task.detached(priority: .userInitiated) { [store] in
            try store.preserveForSampling(result.passed.map(\.record.receipt), scope: recoveryScope)
        }
        try await withTaskCancellationHandler { try await save.value } onCancel: { save.cancel() }
        try Task.checkCancellation()
        guard result.generation == queueGeneration, queueEndpoint == client.canonicalEndpoint,
              queueEndpoint == CredentialStore.loadEndpoint(), client.token == CredentialStore.loadToken()
        else { throw PhotoReleaseError.changed }
        guard UIApplication.shared.applicationState == .active else { throw PhotoReleaseError.background }
        try foreground.check()
        guard let oldestProof, oldestProof.duration(to: now()) < .seconds(600) else { throw PhotoReleaseError.expired }
        progress(.systemConfirmation(count: local.count))
        try await SystemPhotoRemoval.delete(local)

        progress(.refreshing)
        let removed = Set(local.map(\.id))
        var cacheRefreshFailed = false
        do {
            cachedCount = try await Task.detached(priority: .utility) { [store] in
                try store.removeRecords(Array(removed), scope: result.scope)
                return try store.count(scope: result.scope)
            }.value
        } catch {
            // Photos already removed the originals. Report the actual outcome
            // and retain the separate manifests even if cache maintenance fails.
            cacheRefreshFailed = true
        }
        results.removeAll { removed.contains($0.id) }
        rebuildIndexes()
        galleryChanges.invalidate()
        publishGalleryChanges()

        let photoCount = result.photoCount
        let liveCount = result.liveCount
        let videoCount = result.videoCount
        var parts: [String] = []
        if photoCount > 0 { parts.append(String(localized: "\(photoCount) 张照片")) }
        if liveCount > 0 { parts.append(String(localized: "\(liveCount) 张实况")) }
        if videoCount > 0 { parts.append(String(localized: "\(videoCount) 段视频")) }
        let detail = parts.isEmpty ? String(localized: "\(removed.count) 项") : parts.joined(separator: String(localized: "、"))
        message = String(localized: "已从系统照片移除 \(detail)，NAS 原件已保留。") +
            PhotoSpaceSummary.recoveryNotice(cacheRefreshFailed: cacheRefreshFailed)
        await refreshLibrary(requestAccess: false)

        return PhotoReleasePlan(
            scanned: result.requestedCount,
            items: result.passed.map(\.record),
            photoCount: photoCount,
            liveCount: liveCount,
            videoCount: videoCount,
            skipBuckets: result.skippedBuckets, cacheRefreshFailed: cacheRefreshFailed
        )
    }
}

struct PhotoSpaceSummary: Sendable {
    enum Stage: Sendable { case preview, finished }

    let stage: Stage
    let count: Int
    let totalMatchedCount: Int
    let skipped: Int
    let estimatedBytes: Int64
    let photoCount: Int
    let liveCount: Int
    let videoCount: Int
    let skipBuckets: [SpaceReleaseSkipBucket]
    let precheckUsed: Bool
    let stoppedEarly: Bool
    private let cacheRefreshFailed: Bool

    init(_ plan: PhotoReleasePlan, stage: Stage, precheckUsed: Bool = true, stoppedEarly: Bool = false) {
        self.stage = stage
        count = plan.items.count
        totalMatchedCount = plan.items.count
        skipped = max(0, plan.scanned - count)
        estimatedBytes = plan.bytes
        photoCount = plan.photoCount
        liveCount = plan.liveCount
        videoCount = plan.videoCount
        skipBuckets = plan.skipBuckets
        self.precheckUsed = precheckUsed
        self.stoppedEarly = stoppedEarly
        cacheRefreshFailed = plan.cacheRefreshFailed
    }

    init(scan: SpaceReleaseScanResult, totals: SpaceReleaseTotals) {
        stage = .preview
        count = totals.count
        totalMatchedCount = scan.candidates.count
        skipped = scan.totalSkipped
        estimatedBytes = totals.bytes
        photoCount = totals.photos
        liveCount = totals.live
        videoCount = totals.videos
        skipBuckets = scan.skipBuckets
        precheckUsed = scan.precheckUsed
        stoppedEarly = false
        cacheRefreshFailed = false
    }

    var moved: Bool { stage == .finished && count > 0 }

    private var subjectUnit: String {
        if videoCount > 0 && photoCount == 0 && liveCount == 0 { return String(localized: "\(count) 段视频") }
        if videoCount == 0 && liveCount == 0 && photoCount > 0 { return String(localized: "\(count) 张照片") }
        return String(localized: "\(count) 项原件")
    }

    var title: String {
        if moved { return String(localized: "已将 \(subjectUnit)移入「最近删除」") }
        if stage == .finished { return String(localized: "复核后没有符合条件的原件") }
        if totalMatchedCount == 0 { return String(localized: "暂无可释放的原件") }
        if count == 0 { return String(localized: "已取消全部勾选（共 \(totalMatchedCount) 项可释放）") }
        return precheckUsed ? String(localized: "可释放 \(subjectUnit)") : String(localized: "已预筛 \(subjectUnit)（待完整核验）")
    }

    // Device-wide free space changes independently of this batch.
    var actualStatus: String {
        if moved { return String(localized: "无法单独测量") }
        return count == 0 ? String(localized: "未移除原件") : String(localized: "尚未移除")
    }

    static func recoveryNotice(cacheRefreshFailed: Bool) -> String {
        cacheRefreshFailed
            ? String(localized: "已保存恢复回执，但增量缓存未能刷新，请检查本机存储后重新连接。")
            : String(localized: "可在「回执与高级核验」中抽样检查释放前的备份。")
    }

    var detail: String {
        if stage == .finished {
            let extra = stoppedEarly ? String(localized: "（已按中途已核验结果执行）") : ""
            return String(localized: "本次复核跳过 \(skipped) 项\(extra)。NAS 原件已保留。") +
                (moved ? Self.recoveryNotice(cacheRefreshFailed: cacheRefreshFailed) : "")
        }
        if count < totalMatchedCount {
            return String(localized: "已选 \(count) / \(totalMatchedCount) 项 · 跳过 \(skipped) 条记录。")
        }
        return String(localized: "已检查 \(totalMatchedCount + skipped) 条备份记录，跳过 \(skipped) 条。")
    }
}
