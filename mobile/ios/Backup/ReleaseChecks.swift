import Foundation
import CryptoKit
import Observation
import Photos

extension UploadModel {
    static func refreshReceiptWindow(_ rows: [Receipt], client: NASClient, status: ServerStatus) async throws -> [Receipt] {
        let client = try client.boundForWriting(status)
        let scope = client.scope(for: status)
        guard scope.stable, rows.allSatisfy({ $0.scope == scope.key }) else { throw TransferError.wrongReceipt }
        let proofStarted = Date()
        let verdicts = try await client.verifyBatch(rows.map(\.parts), supported: status.verifyBatchSupported == true)
        guard verdicts.count == rows.count else { throw TransferError.wrongReceipt }
        let states = try await client.fetchReceiptStatuses(rows.compactMap(\.receiptId), supported: status.receiptBatchSupported == true)
        return zip(rows, verdicts).map { original, verdict in
            var receipt = original
            let present = verdict.complete && verdict.items.allSatisfy(\.present)
            receipt.backupVerified = present && verdict.backupVerified && verdict.items.allSatisfy(\.backed)
            receipt.syntheticOnly = status.syntheticOnly || verdict.syntheticOnly
            receipt.ingestStatus = present ? (receipt.receiptId.flatMap { states[$0] } ?? "unknown") : "failed"
            let matchesID = status.targetId.map { client.acceptsReceipt(receipt, target: $0) } == true
            receipt.serverEligible = status.readyForRelease && verdict.confirmsCatalog(exportEnabled: status.exportEnabled) &&
                verdict.cleanupEligible &&
                receipt.backupVerified && receipt.cleanupAllowedByAsset && receipt.hasCompleteInventory &&
                status.backupMounted && !receipt.syntheticOnly && matchesID &&
                status.exportEnabled.map { isValidIngest(receipt.ingestStatus, exportEnabled: $0) } == true
            receipt.remoteChecked = true
            receipt.lastVerified = Date()
            receipt.releaseProofAt = receipt.verifiedBackup ? proofStarted : nil
            return receipt
        }
    }

    @discardableResult
    static func recheckIngest(_ receipt: Receipt, client: NASClient, status: ServerStatus) async throws -> String {
        guard let id = receipt.receiptId else { throw TransferError.wrongReceipt }
        let fresh = try await client.fetchReceipt(id)
        let valid = status.exportEnabled == true
            ? ["imported", "duplicate"].contains(fresh.ingestStatus)
            : fresh.ingestStatus == "disabled"
        guard valid else { throw TransferError.ingestFailed }
        return fresh.ingestStatus
    }


    static let largeVideoSerialThresholdBytes: Int64 = 100 * 1024 * 1024
    static let verifySliceMaxCount = 16
    static let verifySliceMaxBytes: Int64 = 256 * 1024 * 1024

    static func verificationSlices<T>(_ items: [T], bytesOf: (T) -> Int64) -> [[T]] {
        var slices: [[T]] = []
        var current: [T] = []
        var currentBytes: Int64 = 0
        for item in items {
            let size = max(0, bytesOf(item))
            if size >= largeVideoSerialThresholdBytes {
                if !current.isEmpty {
                    slices.append(current)
                    current = []
                    currentBytes = 0
                }
                slices.append([item])
                continue
            }
            if !current.isEmpty && (current.count >= verifySliceMaxCount || currentBytes + size > verifySliceMaxBytes) {
                slices.append(current)
                current = []
                currentBytes = 0
            }
            current.append(item)
            currentBytes += size
        }
        if !current.isEmpty { slices.append(current) }
        return slices
    }

    static func mediaKind(for receipt: Receipt) -> SpaceReleaseMediaKind? {
        let roles = receipt.parts.map(\.role)
        if receipt.isVideo {
            return roles == ["video"] ? .video : nil
        }
        if roles == ["photo"] { return .photo }
        if roles == ["live-photo", "live-video"] { return .livePhoto }
        return nil
    }

    static func isValidIngest(_ ingestStatus: String?, exportEnabled: Bool) -> Bool {
        guard let ingestStatus else { return false }
        return exportEnabled ? ["imported", "duplicate"].contains(ingestStatus) : ingestStatus == "disabled"
    }

    static func sortedSkipBuckets(from counts: [SpaceReleaseSkipReason: (count: Int, bytes: Int64)]) -> [SpaceReleaseSkipBucket] {
        counts.compactMap { reason, stat in
            stat.count > 0 ? SpaceReleaseSkipBucket(reason: reason, count: stat.count, bytes: stat.bytes) : nil
        }.sorted { a, b in
            if a.reason.sortOrder != b.reason.sortOrder { return a.reason.sortOrder < b.reason.sortOrder }
            return a.count > b.count
        }
    }

    func releaseTarget(_ client: NASClient, generation: UUID, scope: String?) async throws -> (ServerStatus, NASClient) {
        try Task.checkCancellation()
        let status = try await client.fetchStatus()
        let current = client.scope(for: status)
        guard status.readyForRelease, current.stable else {
            throw PhotoReleaseError.unavailable
        }
        guard scope == nil || scope == current.key, generation == queueGeneration,
              client.canonicalEndpoint == queueEndpoint, queueEndpoint == CredentialStore.loadEndpoint(),
              client.token == CredentialStore.loadToken() else { throw PhotoReleaseError.changed }
        guard [.authorized, .limited].contains(PHPhotoLibrary.authorizationStatus(for: .readWrite)) else {
            throw TransferError.permission
        }
        return (status, try client.boundForWriting(status))
    }

    func releaseAsset(_ record: CachedSyncRecord, cutoff: Date?, keepFavorites: Bool = false) throws -> PHAsset {
        let receipt = record.receipt
        let asset = try Self.asset(receipt.id)
        guard let kind = Self.mediaKind(for: receipt) else { throw PhotoReleaseError.changed }
        let mediaMatches: Bool
        switch kind {
        case .video:
            mediaMatches = asset.mediaType == .video
        case .livePhoto:
            mediaMatches = asset.mediaType == .image && asset.mediaSubtypes.contains(.photoLive)
        case .photo:
            mediaMatches = asset.mediaType == .image && !asset.mediaSubtypes.contains(.photoLive)
        }
        guard mediaMatches, asset.sourceType == .typeUserLibrary,
              !asset.isHidden, asset.burstIdentifier == nil, asset.canPerform(.delete),
              (!keepFavorites || !asset.isFavorite),
              let stamp = record.modificationTime, asset.modificationDate?.timeIntervalSince1970 == stamp,
              asset.creationDate == receipt.createdAt, cutoff.map({ !receipt.retainedForSafety(since: $0) }) ?? true,
              libraryQueue[receipt.id] == nil, workers[receipt.id] == nil else { throw PhotoReleaseError.changed }
        return asset
    }

    // The receipt screen must use the same exact local version and commit guards
    // as the space manager. Resolve only the explicitly confirmed asset IDs.
    func releaseReceipts(_ receipts: [Receipt], client: NASClient, keepRecent: Bool,
                         progress: (SpaceReleaseVerifyProgress) -> Void = { _ in }) async throws -> PhotoReleasePlan {
        let ids = Set(receipts.map(\.id))
        guard !ids.isEmpty, ids.count == receipts.count, receipts.allSatisfy(\.verifiedBackup),
              let scope = receipts.first?.scope else { throw PhotoReleaseError.changed }
        let generation = queueGeneration
        let (status, client) = try await releaseTarget(client, generation: generation, scope: scope)
        guard let target = status.targetId, let exports = status.exportEnabled else { throw PhotoReleaseError.changed }
        let filter = SpaceReleaseFilter(retention: keepRecent ? .days30 : .unlimited)
        let candidates = try receipts.map { receipt -> SpaceReleaseCandidate in
            guard receipt.scope == scope, let kind = Self.mediaKind(for: receipt),
                  let cached = try store.cached(receipt.id, scope: scope),
                  cached.receipt.receiptId == receipt.receiptId, cached.receipt.parts == receipt.parts,
                  cached.receipt.createdAt == receipt.createdAt,
                  libraryQueue[receipt.id] == nil, workers[receipt.id] == nil else { throw PhotoReleaseError.changed }
            return SpaceReleaseCandidate(record: cached, mediaKind: kind, duration: 0,
                                         favorite: cached.favorite, createdAt: receipt.createdAt, precheckVerified: false)
        }
        let scan = SpaceReleaseScanResult(generation: generation, scope: scope, targetId: target,
            exportEnabled: exports, precheckUsed: false, filter: filter, cutoff: filter.retention.cutoff(now: Date()),
            scanned: ids.count, candidates: candidates, availableYears: [], skipBuckets: [])
        let result = try await verifySpaceRelease(client: client, scan: scan, selectedIDs: ids, progress: progress)
        guard result.allPassed else { throw PhotoReleaseError.changed }
        return try await commitSpaceRelease(client: client, result: result)
    }
}
