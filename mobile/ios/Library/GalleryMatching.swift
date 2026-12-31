import Foundation
import Observation
import UIKit
import Photos

extension GalleryStore {
    // The timeline can arrive before lazy hashing. A verified local image from
    // this exact scan can back a preview, but cannot authorize an export.
    func offlinePreview(_ photo: RemotePhoto) -> RemotePhoto? {
        guard api?.session.isLocked == false, photo.deletedAt == nil,
              let saved = savedOriginals[photo.id], saved.deletedAt == nil else { return nil }
        if saved.canRepresent(photo) { return saved }
        guard photo.contentKey == nil, photo.sourceVersion?.isEmpty == false, photo.acceptsVerification(saved)
        else { return nil }
        return saved
    }

    func hasOfflineCopy(_ photo: RemotePhoto?) -> Bool {
        guard let photo else { return false }
        return offlinePreview(photo) != nil
    }

    func reloadOffline() async {
        guard let source = api else { return }
        let scope = source.session.scope
        do {
            let result = try await OfflineFiles.shared.catalog(scope)
            guard source.matchesAccess(api), OfflineFiles.privacyReview(scope) == nil else { return }
            savedOriginals = result
            offlineGeneration &+= 1
        } catch { if visibleScope == scope { downloads.issue = error.localizedDescription } }
    }

    func remember(_ items: [GalleryItem], editing: Bool = false) {
        guard !hasUnlockedFolders, UserDefaults.standard.object(forKey: "explore.remember") as? Bool != false else { return }
        let scope = visibleScope
        let refs = items.lazy.filter { $0.local != nil || ($0.remote?.isMissing != true && scope != nil) }
            .prefix(24).map(StudioReference.init)
        guard !refs.isEmpty else { return }
        let values = Array(refs)
        let screenshots = items.prefix(24).compactMap { $0.local?.screenshot == true ? $0.local?.id : nil }
        Task {
            do {
                try await StudioArchive.shared.record(values, editing: editing, scope: scope, screenshots: screenshots)
                if scope == visibleScope { studioGeneration += 1 }
            } catch { if scope == visibleScope { studioIssue = "暂时无法保存最近记录。" } }
        }
    }

    func clearAnalysis() async {
        analysis.stop(pause: false)
        matchTask?.cancel()
        localVersion += 1
        loadingLocal = false
        localGeneration += 1
        analysis.ready = localGeneration
        matchResult = nil
        matchProgress = 0
        matchTotal = 0
        matchSkipped = 0
        matchFailed = 0
        var photos = local
        for i in photos.indices where keys[photos[i].id]?.fromReceipt != true {
            photos[i].identity = nil
            if !photos[i].uploaded { photos[i].originalBytes = nil }
        }
        local = photos
        keys = keys.filter { $0.value.fromReceipt == true }
        revision += 1
        await persistFingerprints()
        await insights.clear()
    }

    func matchLocal() {
        if matching != nil || analysis.request == .match { analysis.stop(pause: false); matchTask?.cancel() }
        else { analysis.start(.match) }
    }

    func matchForAnalysis() async {
        if let running = matchTask { running.cancel(); await running.value }
        guard !Task.isCancelled, canRead else { return }
        beginMatch()
        if let job = matchTask {
            await withTaskCancellationHandler { await job.value } onCancel: { job.cancel() }
        }
    }

    private nonisolated static func fingerprintsForBatch(_ ids: [String]) async -> [String: LocalFingerprint] {
        let assets = UploadModel.fetchAssets(ids: ids)
        var updates = [String: LocalFingerprint]()
        for id in ids {
            if Task.isCancelled { return [:] }
            guard let asset = assets[id], !asset.isHidden, let stamp = asset.modificationDate?.timeIntervalSince1970,
                  let staged = try? await UploadModel.stage(asset, allowNetwork: false, requireExactCleanupPolicy: false, hashOnly: true),
                  let key = PhotoIdentity.key(video: asset.mediaType == .video, live: asset.mediaSubtypes.contains(.photoLive),
                                              parts: staged.items.map(\.part)),
                  let primary = staged.items.first?.part else { continue }
            updates[id] = LocalFingerprint(modified: stamp, key: key, primaryBytes: Int64(primary.bytes))
        }
        guard !Task.isCancelled, !updates.isEmpty else { return [:] }
        let latest = UploadModel.fetchAssets(ids: Array(updates.keys))
        return updates.filter { id, value in
            guard let asset = latest[id], !asset.isHidden else { return false }
            return asset.modificationDate?.timeIntervalSince1970 == value.modified
        }
    }

    private func beginMatch() {
        if let task = matchTask { task.cancel(); return }
        let session = api?.session.scope
        let candidates = local.compactMap { $0.identity == nil && $0.modified != nil ? $0.id : nil }
        matchProgress = 0
        matchTotal = candidates.count
        matchSkipped = 0
        matchFailed = 0
        matching = "正在比对本机原件"
        matchResult = nil
        matchTask = Task {
            defer { matching = nil; matchTask = nil }
            var count = 0
            var checkpoints = FingerprintCheckpoints()
            for start in stride(from: 0, to: candidates.count, by: 64) {
                guard !Task.isCancelled, visibleScope == session, canRead else { break }
                let batch = Array(candidates[start..<min(start + 64, candidates.count)])
                matching = "本机匹配 \(start + 1) / \(candidates.count)"
                let job = Task.detached(priority: .utility) { await Self.fingerprintsForBatch(batch) }
                let updates = await withTaskCancellationHandler { await job.value } onCancel: { job.cancel() }
                guard !Task.isCancelled, canRead, PHPhotoLibrary.authorizationStatus(for: .readWrite) == status,
                      visibleScope == session else { break }
                let offsets = localOffsets ?? Dictionary(uniqueKeysWithValues: local.enumerated().map { ($1.id, $0) })
                let merged = LocalFingerprint.merge(updates, into: &local, offsets: offsets, keys: &keys)
                matchSkipped += batch.count - merged
                matchProgress = start + batch.count
                count += merged
                if merged > 0 { revision += 1 }
                if checkpoints.record(merged, total: keys.count) { await persistFingerprints() }
            }
            guard visibleScope == session, canRead, PHPhotoLibrary.authorizationStatus(for: .readWrite) == status else { return }
            // An explicit stop still saves completed batches. Never reapply
            // captured entries after a concurrent clear or permission change.
            if checkpoints.pending > 0 || fingerprintIssue != nil { await persistFingerprints() }
            guard visibleScope == session, canRead else { return }
            if Task.isCancelled {
                if matchTotal > 0 { matchResult = "已停止，新增 \(count) 项本机指纹。" }
                return
            }
            let verified = await matchScannedPhotos(scope: session)
            let matched = await Task.detached { [local, remote] in
                GalleryItem.merged(local: local, remote: remote).filter { $0.local != nil && $0.remote != nil }.count
            }.value
            guard visibleScope == session, canRead, !Task.isCancelled else { return }
            matchResult = "新增 \(count) 项本机指纹，补验 \(verified) 项 NAS 原件。已加载照片中有 \(matched) 项匹配。"
        }
    }

    private func matchScannedPhotos(scope: UUID?) async -> Int {
        guard let api, api.session.scope == scope, !offline, !Task.isCancelled else { return 0 }
        // Length narrows the candidate list only. Merging always requires a full digest.
        let sizes = Set(keys.values.compactMap(\.primaryBytes))
        let pending = remote.filter { $0.contentKey == nil && $0.isMissing != true && sizes.contains($0.fileSize) }
        let current = version
        matchTotal += pending.count
        var confirmed = [Int: RemotePhoto]()
        for (i, photo) in pending.enumerated() {
            guard !Task.isCancelled, current == version, api.matchesAccess(self.api) else { break }
            matching = "NAS 原件核验 \(i + 1) / \(pending.count)"
            do {
                if let checked = try await api.verifyIdentity(photo) {
                    confirmed[photo.id] = checked
                } else { matchSkipped += 1 }
                matchProgress += 1
            } catch {
                await handle(error, scope: api.session.scope)
                if !Task.isCancelled && current == version { matchFailed += 1; message = error.localizedDescription }
                break
            }
        }
        guard current == version, api.matchesAccess(self.api), !confirmed.isEmpty else { return 0 }
        return await applyScannedIdentities(confirmed)
    }

    // A restored original is marked as local only after reading its actual PhotoKit resources.
    func indexRestored(_ id: String, expected: RemotePhoto) async {
        guard let key = expected.identity, canRead else { return }
        let generation = localVersion
        let job = Task.detached(priority: .utility) { await Self.fingerprintsForBatch([id])[id] }
        let entry = await withTaskCancellationHandler { await job.value } onCancel: { job.cancel() }
        guard !Task.isCancelled, generation == localVersion, canRead,
              PHPhotoLibrary.authorizationStatus(for: .readWrite) == status,
              let entry, entry.key == key else { return }
        keys[id] = entry
        await persistFingerprints()
        scheduleRefresh(work: TransferAutomation.shared.work)
    }
}

final class PhotoLibraryObserver: NSObject, PHPhotoLibraryChangeObserver {
    let changed: @MainActor @Sendable (PHChange) -> Void
    init(changed: @escaping @MainActor @Sendable (PHChange) -> Void) {
        self.changed = changed
        super.init()
        PHPhotoLibrary.shared().register(self)
    }
    deinit { PHPhotoLibrary.shared().unregisterChangeObserver(self) }
    func photoLibraryDidChange(_ changeInstance: PHChange) {
        Task { @MainActor [changed] in changed(changeInstance) }
    }
}
