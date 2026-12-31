import Photos
import Foundation

struct TripResult: Sendable {
    let preview: SelectionPreview
    let unverified: Int
    let removed: Int

    static func candidates(_ criteria: TripCriteria, photos: [LocalPhoto]) async throws -> [LocalPhoto] {
        try criteria.localCandidates(photos)
    }

    static func finish(_ criteria: TripCriteria, local: [LocalPhoto], remote: [RemotePhoto]) async throws -> Self {
        let preview = try criteria.combine(local: local, remote: remote)
        let unknown = preview.items.filter { row in
            if let local = row.local { return local.identity == nil }
            return row.remote?.identity == nil
        }.count
        return Self(preview: preview, unverified: criteria.phone && criteria.nas ? unknown : 0, removed: 0)
    }

    static func resolve(_ refs: [PickReference], local: [LocalPhoto], remote: [RemotePhoto]) async throws -> [GalleryItem?] {
        try PickReference.resolve(refs, local: local, remote: remote)
    }
}

extension GalleryStore {
    /// Re-read the current PhotoKit grant. This never prompts for additional access.
    private func draftLibrary(_ work: UploadModel) async throws -> Int {
        await refreshLocal(work: work, scope: Self.transferScope(work))
        try Task.checkCancellation()
        guard localReady, !loadingLocal else { throw GalleryError.mismatch }
        return localGeneration
    }

    private func checkDraftAccess(_ scope: UUID?, generation: Int?) throws {
        try Task.checkCancellation()
        guard visibleScope == scope else { throw GalleryError.differentAccount }
        if let generation {
            guard generation == localGeneration, status == PHPhotoLibrary.authorizationStatus(for: .readWrite)
            else { throw GalleryError.mismatch }
        }
    }

    func resolveDraft(_ refs: [PickReference], work: UploadModel,
                      progress: SelectionProgress) async throws -> [GalleryItem?] {
        let scope = visibleScope, access = api
        let generation = refs.contains { $0.localID != nil } ? try await draftLibrary(work) : nil
        try checkDraftAccess(scope, generation: generation)
        let ids = refs.compactMap(\.remoteID)
        var remote = [RemotePhoto]()
        if !ids.isEmpty {
            guard var client = access, !offline else { throw GalleryError.login }
            guard client.matchesAccess(api) else { throw CancellationError() }
            client.unlockCookie = nil
            remote = try await client.draftItems(ids, progress: progress)
            guard access?.matchesAccess(api) == true else { throw CancellationError() }
        }
        let rows = try await TripResult.resolve(refs, local: canRead ? local : [], remote: remote)
        try checkDraftAccess(scope, generation: generation)
        guard ids.isEmpty || access?.matchesAccess(api) == true else { throw CancellationError() }
        return rows
    }

    func completeTrip(_ criteria: TripCriteria, work: UploadModel,
                      progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> TripResult {
        let scope = visibleScope
        let generation = criteria.phone ? try await draftLibrary(work) : nil
        try checkDraftAccess(scope, generation: generation)
        guard criteria.phone || criteria.nas, !criteria.phone || canRead else { throw GalleryError.access }
        var photos = try await TripResult.candidates(criteria, photos: local)
        var server = [RemotePhoto]()
        if criteria.nas {
            guard var client = api, !offline else { throw GalleryError.login }
            // A temporary personal folder unlock cannot become a family selection.
            client.unlockCookie = nil
            progress("正在核对 NAS 的拍摄日期…")
            let catalog = try await client.wallCatalog(order: .capture, anchor: nil)
            server = try await client.complete(catalog, span: criteria.span) { done, total in
                progress("正在补查 NAS · \(done) / \(total)")
            }
            if criteria.verify && !server.isEmpty && !photos.isEmpty {
                var sizes = TripCriteria.primarySizes(photos, keys: keys)
                let pending = photos.indices.filter { photos[$0].identity == nil }
                for (offset, index) in pending.enumerated() {
                    try checkDraftAccess(scope, generation: generation)
                    progress("正在核对本机原片 · \(offset + 1) / \(pending.count)")
                    let item = photos[index]
                    guard let stamp = item.modified,
                          let asset = PHAsset.fetchAssets(withLocalIdentifiers: [item.id], options: nil).firstObject,
                          !asset.isHidden, asset.modificationDate?.timeIntervalSince1970 == stamp,
                          let staged = try? await UploadModel.stage(asset, allowNetwork: false,
                              requireExactCleanupPolicy: false, hashOnly: true) else { continue }
                    defer { try? FileManager.default.removeItem(at: staged.dir) }
                    guard let key = PhotoIdentity.key(video: item.video, live: item.live, parts: staged.items.map(\.part)),
                          let part = staged.items.first?.part else { continue }
                    photos[index].identity = key
                    sizes.insert(Int64(part.bytes))
                }
                // Length only limits expensive requests. A matching digest is still required.
                let candidates = server.indices.filter { server[$0].contentKey == nil && sizes.contains(server[$0].fileSize) }
                for (offset, index) in candidates.enumerated() {
                    try checkDraftAccess(scope, generation: generation)
                    progress("正在核对 NAS 原片 · \(offset + 1) / \(candidates.count)")
                    let photo = server[index]
                    if var fresh = try await client.verifyIdentity(photo) {
                        fresh.wallDay = photo.wallDay
                        fresh.wallOrder = photo.wallOrder
                        fresh.wallTime = photo.wallTime
                        server[index] = fresh
                    }
                }
            }
        }
        progress("正在按地点整理并合并相同原件…")
        let result = try await TripResult.finish(criteria, local: photos, remote: server)
        try checkDraftAccess(scope, generation: generation)
        return result
    }
}
