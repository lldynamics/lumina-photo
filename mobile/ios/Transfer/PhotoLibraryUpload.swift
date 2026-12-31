import SwiftUI
import Combine
import Observation
import os
import PhotosUI
import Photos
import CryptoKit
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

struct UploadCountFilter: Equatable, Sendable {
    let kind: MediaKindFilter
    let range: DateRangeFilter
    let assets: BackupAssetFilter
}

extension UploadModel {
    func testConnection(endpoint: String, token: String) async {
        guard !checkingStatus, !preflighting, !running, endpoint == queueEndpoint, endpoint == CredentialStore.loadEndpoint(),
              token == CredentialStore.loadToken() else { return }
        let generation = queueGeneration
        checkingStatus = true
        defer { checkingStatus = false }
        do {
            let alternate = transferRules.verifiedAlternates[endpoint]
            let expected = try expectedUploadScope(NASClient(endpoint: endpoint, token: token))
            let (client, status) = try await NASClient.resolve(primary: endpoint, alternate: alternate, token: token,
                                                               expectedScope: expected)
            guard generation == queueGeneration, endpoint == queueEndpoint, !Task.isCancelled else { return }
            let scope = try validateReceiver(client, status: status)
            receiverConnected(client, status: status, generation: generation)
            do { reconcileCachedCount(scope.stable ? try store.count(scope: scope.key) : 0) }
            catch {
                // A local DB error must not clear the verified receiver's scope.
                cachedCount = 0
                galleryChanges.invalidate()
                publishGalleryChanges()
                statusError = "已连接接收端，但读取本机备份回执失败，请重试。"
            }
        } catch {
            receiverFailed(error, endpoint: endpoint, generation: generation)
        }
    }

    func clearSyncCache() {
        guard !running else { return }
        do {
            guard let status = serverStatus else { throw TransferError.changedTarget }
            let scope = TransferScope(endpoint: queueEndpoint, serverId: status.serverId, targetId: status.targetId)
            guard scope.stable else { throw TransferError.changedTarget }
            try store.clear(scope: scope.key)
            galleryChanges.invalidate()
            publishGalleryChanges()
            results.removeAll(where: { $0.fromLocalCache && $0.scope == scope.key })
            rebuildIndexes()
            historyCursor = nil
            cachedCount = 0
            message = "已清除此目标的本机增量缓存，下次将重新核验全部所选项目。"
        } catch {
            message = error.localizedDescription
        }
    }

    var countFilter: UploadCountFilter {
        UploadCountFilter(kind: mediaKindFilter, range: dateRangeFilter, assets: BackupAssetFilter(uploadExclusions))
    }

    var refreshingCounts: Bool { loadingLibrary || countedFilter != countFilter }

    func refreshLibrary(requestAccess: Bool, selectAll: Bool = false) async {
        let request = UUID()
        libraryRequest = request
        libraryCountTask?.cancel()
        albumCountTask?.cancel()
        countingAlbums = false
        loadingLibrary = true
        defer {
            if libraryRequest == request {
                loadingLibrary = false
                libraryCountTask = nil
            }
        }
        if requestAccess { _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite) }
        guard libraryRequest == request else { return }
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        let filter = countFilter
        authStatus = status
        guard status == .authorized || status == .limited else {
            allLibraryCount = 0
            albums = []
            clearAlbumSelection()
            countedFilter = filter
            return
        }
        let selected = selectedAlbumIDs
        let task = Task.detached(priority: .userInitiated) {
            Self.loadLibrarySnapshot(filter: filter, retaining: selected)
        }
        libraryCountTask = task
        let snapshot = await task.value
        guard !task.isCancelled, libraryRequest == request, countFilter == filter,
              status == PHPhotoLibrary.authorizationStatus(for: .readWrite) else { return }
        allLibraryCount = snapshot.totalCount
        albums = snapshot.albums
        let validIDs = Set(snapshot.albums.map(\.id))
        selectedAlbumIDs = selectAll ? validIDs : selectedAlbumIDs.intersection(validIDs)
        countedFilter = filter
        await updateSelectedAlbumsCount()
    }

    func toggleAlbum(_ id: String) {
        if selectedAlbumIDs.contains(id) { selectedAlbumIDs.remove(id) }
        else { selectedAlbumIDs.insert(id) }
        recountSelectedAlbums()
    }

    func selectAllAlbums() {
        selectedAlbumIDs = Set(albums.map(\.id))
        recountSelectedAlbums()
    }

    func clearAlbumSelection() {
        albumCountTask?.cancel()
        albumCountTask = nil
        countingAlbums = false
        selectedAlbumIDs = []
        selectedAlbumsAssetCount = 0
    }

    private func recountSelectedAlbums() {
        countingAlbums = true
        Task { await updateSelectedAlbumsCount() }
    }

    private func updateSelectedAlbumsCount() async {
        albumCountTask?.cancel()
        let ids = selectedAlbumIDs
        guard !ids.isEmpty else { clearAlbumSelection(); return }
        countingAlbums = true
        let filter = countFilter
        let task = Task.detached(priority: .userInitiated) {
            Self.fetchAssetTargets(forAlbumIDs: Array(ids), kind: filter.kind, dateRange: filter.range,
                                   filter: filter.assets).count
        }
        albumCountTask = task
        let count = await task.value
        guard !task.isCancelled else { return }
        albumCountTask = nil
        countingAlbums = false
        guard ids == selectedAlbumIDs, countFilter == filter else { return }
        selectedAlbumsAssetCount = count
    }

    func resolveAllLibraryTargets(includeHidden: Bool = false) async throws -> [AssetUploadTarget] {
        let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        authStatus = status
        guard status == .authorized || status == .limited else { throw TransferError.permission }
        let kind = mediaKindFilter
        let range = dateRangeFilter
        return await Task.detached(priority: .userInitiated) {
            Self.fetchAllLibraryAssetIDs(kind: kind, dateRange: range, includeHidden: includeHidden).map { AssetUploadTarget(id: $0, albumName: nil) }
        }.value
    }

    func resolveAlbumTargets(includeHidden: Bool = false) async throws -> [AssetUploadTarget] {
        let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        authStatus = status
        guard status == .authorized || status == .limited else { throw TransferError.permission }
        let ids = Array(selectedAlbumIDs)
        let kind = mediaKindFilter
        let range = dateRangeFilter
        return await Task.detached(priority: .userInitiated) {
            Self.fetchAssetTargets(forAlbumIDs: ids, kind: kind, dateRange: range, includeHidden: includeHidden)
        }.value
    }

    // Explicit, read-only promotion of history to a freshly verified local original.
    // Deletion still performs its own independent recheck and system confirmation.
    func inspectHistory(_ candidates: [Receipt], client: NASClient) async {
        guard !running, !preflighting, !preparingQueue, !checkingStatus, !restoreFailed, !candidates.isEmpty else { return }
        let generation = queueGeneration
        running = true
        defer { running = false; publishGalleryChanges() }
        do {
            let status = try await fetchReceiverStatus(client)
            let client = try client.boundForWriting(status)
            let scope = client.scope(for: status)
            guard !status.syntheticOnly, scope.stable, client.canonicalEndpoint == queueEndpoint,
                  candidates.allSatisfy({ $0.scope == scope.key && $0.fromLocalCache }) else { throw TransferError.changedTarget }
            var count = 0
            for (offset, old) in candidates.enumerated() {
                try Task.checkCancellation()
                message = "正在核对本机原件 \(offset + 1) / \(candidates.count)"
                do {
                    guard let i = resultIndexes[old.id], results[i].fromLocalCache,
                          !old.syntheticOnly, let target = status.targetId, status.backupMounted, status.exportEnabled != nil,
                          let rid = old.receiptId,
                          client.acceptsReceipt(old, target: target) else { continue }
                    let current = try Self.asset(old.id)
                    let staged = try await Self.stage(current, allowNetwork: false, requireExactCleanupPolicy: true, hashOnly: true)
                    defer { try? FileManager.default.removeItem(at: staged.dir) }
                    let parts = staged.items.map(\.part)
                    guard staged.cleanupAllowed, !parts.isEmpty, parts.count == old.parts.count,
                          zip(parts, old.parts).allSatisfy({ $0.0.sha256 == $0.1.sha256 && $0.0.bytes == $0.1.bytes && $0.0.role == $0.1.role }) else { continue }
                    let proofStarted = Date()
                    let check = try await client.verify(parts)
                    guard status.readyForRelease, check.confirmsCatalog(exportEnabled: status.exportEnabled),
                          check.complete, check.backupVerified, check.cleanupEligible, !check.syntheticOnly,
                          check.items.allSatisfy({ $0.present && $0.backed }) else { continue }
                    var fresh = old
                    fresh.ingestStatus = try await Self.recheckIngest(old, client: client, status: status)
                    let latest = try Self.asset(old.id)
                    guard let stamp = current.modificationDate, latest.modificationDate == stamp else { continue }
                    fresh.createdAt = latest.creationDate
                    fresh.fromLocalCache = false
                    fresh.serverEligible = true
                    fresh.cleanupAllowedByAsset = true
                    fresh.backupVerified = true
                    fresh.remoteChecked = true
                    fresh.lastVerified = Date()
                    fresh.releaseProofAt = proofStarted
                    try Task.checkCancellation()
                    guard generation == queueGeneration, !restoreFailed else { return }
                    if var record = try store.cached(old.id, scope: scope.key),
                       record.receipt.receiptId == rid, record.receipt.parts == old.parts,
                       record.modificationTime == stamp.timeIntervalSince1970 {
                        record.receipt = fresh
                        try store.updateRecord(record)
                        galleryChanges.record(old.id, scope: scope.key)
                    }
                    recordReceipt(fresh)
                    count += 1
                } catch let error as URLError { throw error }
                catch TransferError.rejected(let code) where code == 401 || code == 403 { throw TransferError.rejected(code) }
                catch { try Task.checkCancellation() }
            }
            message = "本次复核通过 \(count) / \(candidates.count) 项，未删除照片。"
        } catch { message = error.localizedDescription }
    }

    func removeVerified(_ receipts: [Receipt], client: NASClient, keepRecent: Bool) async -> Set<String> {
        do {
            let plan = try await releaseReceipts(receipts, client: client, keepRecent: keepRecent) { progress in
                self.progressDone = progress.done
                self.progressTotal = progress.total
                self.message = "清理前复核 \(progress.done) / \(progress.total)，提交前将再次核对双盘。"
            }
            return Set(plan.items.map(\.receipt.id))
        } catch {
            message = "未完成清理，请重新核验。\(error.localizedDescription)"
            return []
        }
    }

    nonisolated static func fetchAssets(ids: [String]) -> [String: PHAsset] {
        guard !ids.isEmpty else { return [:] }
        var map: [String: PHAsset] = [:]
        map.reserveCapacity(ids.count)
        let opts = PHFetchOptions()
        opts.includeHiddenAssets = true
        opts.includeAllBurstAssets = true
        for start in stride(from: 0, to: ids.count, by: 256) {
            let chunk = Array(ids[start..<min(start + 256, ids.count)])
            let fetched = PHAsset.fetchAssets(withLocalIdentifiers: chunk, options: opts)
            for i in 0..<fetched.count {
                let item = fetched.object(at: i)
                map[item.localIdentifier] = item
            }
        }
        return map
    }

    nonisolated static func supportedResources(_ asset: PHAsset, requireExactCleanupPolicy: Bool) throws -> ([PHAssetResource], BackupPlan) {
        let all = PHAssetResource.assetResources(for: asset)
        let types = all.map { resource -> (PHAssetResourceType, UTType) in
            if #available(iOS 26.0, *) { return (resource.type, resource.contentType) }
            let identifier = resource.uniformTypeIdentifier
            let fallback = identifier == AdjustmentEnvelope.identifier ? UTType(importedAs: identifier, conformingTo: .data) : .data
            return (resource.type, UTType(identifier) ?? fallback)
        }
        if requireExactCleanupPolicy {
            guard let exact = resourcePlan(media: asset.mediaType, live: asset.mediaSubtypes.contains(.photoLive), resources: types) else {
                throw TransferError.unsupported
            }
            return (all, BackupPlan(entries: exact.map { PlannedResource(index: $0.0, role: $0.1) }, cleanupAllowed: true))
        }
        let plan = try checkedBackupResourcePlan(media: asset.mediaType, live: asset.mediaSubtypes.contains(.photoLive),
                                                resources: types, subtypes: asset.mediaSubtypes)
        return (all, plan)
    }

    nonisolated static func resourceFilename(_ resource: PHAssetResource) -> String {
        if #available(iOS 27.0, *) { return resource.filename ?? "未命名项目" }
        return resource.originalFilename
    }

    nonisolated static func stage(
        _ asset: PHAsset,
        allowNetwork: Bool,
        requireExactCleanupPolicy: Bool,
        hashOnly: Bool = false,
        omitHidden: Bool = true,
        onICloudProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> (label: String, dir: URL, cleanupAllowed: Bool, items: [(part: AssetPart, file: URL)]) {
        let all: [PHAssetResource], plan: BackupPlan
        do {
            (all, plan) = try Self.supportedResources(asset, requireExactCleanupPolicy: requireExactCleanupPolicy)
        } catch is BackupResourceIssue where !hashOnly {
            // Keep the upload queue's error and retry semantics unchanged.
            throw TransferError.unsupported
        }
        let selected = plan.entries.map { (all[$0.index], $0.role) }
        var dir = FileManager.default.temporaryDirectory.appending(path: "lumina-stage-" + UUID().uuidString)
        if !hashOnly {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false,
                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        }
        do {
            if !hashOnly {
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try dir.setResourceValues(values)
            }
            var out: [(AssetPart, URL)] = []
            let access = AssetReadCheck(id: asset.localIdentifier, omitHidden: omitHidden, modified: asset.modificationDate)
            let hasEnvelope = plan.entries.contains { $0.role == AdjustmentEnvelope.role }
            for (index, item) in selected.enumerated() {
                try access.check()
                let dest = dir.appending(path: String(index))
                let opts = PHAssetResourceRequestOptions()
                opts.isNetworkAccessAllowed = allowNetwork
                if allowNetwork, let cb = onICloudProgress {
                    opts.progressHandler = { @Sendable progress in cb(progress) }
                }
                let original = resourceFilename(item.0)
                let name = item.1 == AdjustmentEnvelope.role ? AdjustmentEnvelope.archiveFilename(original) : original
                let part = try await ResourceStream().read(item.0, options: opts, destination: hashOnly ? nil : dest,
                                                           role: item.1, filename: name)
                if hasEnvelope, #available(iOS 27.0, *), let size = item.0.dataSize, size > 0, size != part.bytes {
                    throw TransferError.changedAsset
                }
                out.append((part, dest))
            }
            if hasEnvelope { try access.check() }
            let label = resourceFilename(selected[0].0)
            return (label, dir, plan.cleanupAllowed, out)
        } catch {
            if !hashOnly { try? FileManager.default.removeItem(at: dir) }
            throw error
        }
    }

    nonisolated static func mediaFetchOptions(kind: MediaKindFilter, dateRange: DateRangeFilter) -> PHFetchOptions {
        let opts = PHFetchOptions()
        var predicates: [NSPredicate] = []
        switch kind {
        case .all:
            predicates.append(NSPredicate(
                format: "mediaType == %d OR mediaType == %d",
                PHAssetMediaType.image.rawValue,
                PHAssetMediaType.video.rawValue
            ))
        case .photos:
            predicates.append(NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue))
        case .videos:
            predicates.append(NSPredicate(format: "mediaType == %d", PHAssetMediaType.video.rawValue))
        }
        if let cutoff = dateRange.cutoffDate() {
            predicates.append(NSPredicate(format: "creationDate >= %@", cutoff as NSDate))
        }
        opts.predicate = NSCompoundPredicate(andPredicateWithSubpredicates: predicates)
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        opts.includeAllBurstAssets = true
        return opts
    }

    nonisolated static func loadLibrarySnapshot(filter: UploadCountFilter, retaining selected: Set<String>) -> (totalCount: Int, albums: [AlbumChoice]) {
        let opts = mediaFetchOptions(kind: filter.kind, dateRange: filter.range)
        filter.assets.apply(to: opts)
        let totalCount = PHAsset.fetchAssets(with: opts).count
        var list: [AlbumChoice] = []
        var seen = Set<String>()
        func collect(_ fetch: PHFetchResult<PHAssetCollection>, isSmart: Bool) {
            fetch.enumerateObjects { collection, _, stop in
                if Task.isCancelled { stop.pointee = true; return }
                if isSmart && collection.assetCollectionSubtype == .smartAlbumAllHidden { return }
                guard seen.insert(collection.localIdentifier).inserted else { return }
                let count = PHAsset.fetchAssets(in: collection, options: opts).count
                // A temporary filter can hide every asset in a selected album.
                // Keep its selection until the album itself becomes unavailable.
                guard count > 0 || selected.contains(collection.localIdentifier) else { return }
                let title = collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
                list.append(AlbumChoice(
                    id: collection.localIdentifier,
                    title: (title?.isEmpty == false ? title! : "未命名相册"),
                    count: count,
                    isSmartAlbum: isSmart
                ))
            }
        }
        collect(PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumUserLibrary, options: nil), isSmart: true)
        collect(PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil), isSmart: false)
        collect(PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .any, options: nil), isSmart: true)
        return (totalCount, list)
    }

    nonisolated static func fetchAllLibraryAssetIDs(kind: MediaKindFilter, dateRange: DateRangeFilter, includeHidden: Bool = false) -> [String] {
        let options = mediaFetchOptions(kind: kind, dateRange: dateRange)
        options.includeHiddenAssets = includeHidden
        let fetched = PHAsset.fetchAssets(with: options)
        var ids: [String] = []
        ids.reserveCapacity(fetched.count)
        fetched.enumerateObjects { asset, _, _ in ids.append(asset.localIdentifier) }
        return ids
    }

    nonisolated static func fetchAssetTargets(forAlbumIDs albumIDs: [String], kind: MediaKindFilter, dateRange: DateRangeFilter,
                                              includeHidden: Bool = false, filter: BackupAssetFilter? = nil) -> [AssetUploadTarget] {
        guard !albumIDs.isEmpty else { return [] }
        let opts = mediaFetchOptions(kind: kind, dateRange: dateRange)
        opts.includeHiddenAssets = includeHidden
        filter?.apply(to: opts)
        let collections = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: albumIDs, options: nil)
        var list: [AssetUploadTarget] = []
        var seen = Set<String>()
        collections.enumerateObjects { collection, _, stop in
            if Task.isCancelled { stop.pointee = true; return }
            let title = collection.assetCollectionType == .album
                ? collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
                : nil
            let albumName = (title?.isEmpty == false) ? title : nil
            let assets = PHAsset.fetchAssets(in: collection, options: opts)
            assets.enumerateObjects { asset, _, stop in
                if Task.isCancelled { stop.pointee = true; return }
                if seen.insert(asset.localIdentifier).inserted {
                    list.append(AssetUploadTarget(id: asset.localIdentifier, albumName: albumName))
                }
            }
        }
        return list
    }

    // Compute a complete inverse membership map once per selection, including folders.
    nonisolated static func includingAlbums(_ targets: [AssetUploadTarget]) -> [AssetUploadTarget] {
        guard !targets.isEmpty else { return [] }
        let wanted = Set(targets.map(\.id))
        let options = PHFetchOptions()
        options.includeHiddenAssets = true
        options.includeAllBurstAssets = true
        var paths: [String: Set<String>] = [:]
        var visited = Set<String>()
        func collect(_ collection: PHCollection, parent: String) {
            guard !Task.isCancelled, visited.insert(collection.localIdentifier).inserted else { return }
            let raw = collection.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let title = raw.isEmpty ? "未命名相册" : raw.replacingOccurrences(of: "/", with: "／")
            let path = parent.isEmpty ? title : parent + "/" + title
            if let folder = collection as? PHCollectionList {
                PHCollection.fetchCollections(in: folder, options: nil).enumerateObjects { child, _, _ in
                    collect(child, parent: path)
                }
            } else if let album = collection as? PHAssetCollection, album.assetCollectionType == .album {
                PHAsset.fetchAssets(in: album, options: options).enumerateObjects { asset, _, stop in
                    if Task.isCancelled { stop.pointee = true; return }
                    if wanted.contains(asset.localIdentifier) {
                        paths[asset.localIdentifier, default: []].insert(path)
                    }
                }
            }
        }
        PHCollectionList.fetchTopLevelUserCollections(with: nil).enumerateObjects { collection, _, _ in
            collect(collection, parent: "")
        }
        return targets.map { target in
            let names = paths[target.id]?.sorted() ?? target.paths
            var enriched = target
            enriched.albumName = names.first?.split(separator: "/").last.map(String.init)
            enriched.albumPaths = names
            return enriched
        }
    }

    nonisolated static func hash(_ file: URL, role: String, filename: String) throws -> AssetPart {
        try AssetPart.hash(file, role: role, filename: filename)
    }
}

// MARK: - Formatting & Thumbnail Cache Helper

func formatByteSize(_ bytes: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
}
