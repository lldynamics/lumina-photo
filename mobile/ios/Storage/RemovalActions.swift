import Foundation
import Photos

enum SystemPhotoRemoval {
    private static func assets(_ rows: [LocalPhoto]) throws -> [PHAsset] {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard status == .authorized || status == .limited, !rows.isEmpty else { throw RemovalFailure.unavailable }
        let ids = rows.map(\.id)
        guard !ids.contains(""), Set(ids).count == rows.count else { throw RemovalFailure.changed }
        let options = PHFetchOptions()
        options.includeAllBurstAssets = true
        let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: options)
        guard assets.count == rows.count else { throw RemovalFailure.unavailable }
        let selected = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        var verified = [PHAsset]()
        for index in 0..<assets.count {
            let asset = assets.object(at: index)
            guard let row = selected[asset.localIdentifier],
                  asset.modificationDate?.timeIntervalSince1970 == row.modified,
                  (asset.creationDate ?? .distantPast) == row.date,
                  asset.mediaType == (row.video ? .video : .image),
                  asset.mediaSubtypes.contains(.photoLive) == row.live else { throw RemovalFailure.changed }
            guard asset.canPerform(.delete) else { throw RemovalFailure.unsupported }
            verified.append(asset)
        }
        return verified
    }

    static func check(_ rows: [LocalPhoto]) async throws {
        _ = try assets(rows)
    }

    @MainActor
    static func delete(_ rows: [LocalPhoto]) async throws {
        // Recheck permissions and versions after the NAS round trip and before the system prompt.
        let verified = try assets(rows)
        try Task.checkCancellation()
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetChangeRequest.deleteAssets(verified as NSArray)
            }
        } catch let error as NSError where error.domain == PHPhotosErrorDomain && error.code == PHPhotosError.Code.userCancelled.rawValue {
            throw RemovalFailure.cancelled
        }
    }
}

extension GalleryStore {
    private func trashClient(for session: GallerySession?) throws -> GalleryAPI {
        guard let session, let api, api.session == session else { throw RemovalFailure.account }
        guard session.canManageTrash else { throw RemovalFailure.readOnly }
        guard session.expires > Date() else { throw GalleryError.expired }
        guard !offline else { throw RemovalFailure.offline }
        return api
    }

    private func removalService(session: GallerySession?, work: UploadModel?) -> RemovalService {
        func checkDevice(_ rows: [LocalPhoto]) throws {
            guard let work else { throw RemovalFailure.unavailable }
            if let session { _ = try trashClient(for: session) }
            guard !rows.contains(where: { work.libraryQueue[$0.id] == .active || work.workers[$0.id] != nil })
            else { throw RemovalFailure.uploading }
        }
        return RemovalService(checkLocal: { rows in
            try checkDevice(rows)
            try await SystemPhotoRemoval.check(rows)
        }, removeLocal: { rows in
            try checkDevice(rows)
            try await SystemPhotoRemoval.delete(rows)
        }, readNAS: { ids, trash in
            do {
                let client = try self.trashClient(for: session)
                let items = try await client.items(GalleryPage(ids: ids, filter: trash ? ["trashed": "1"] : [:]))
                _ = try self.trashClient(for: session)
                return items
            } catch {
                if let session { await self.handle(error, scope: session.scope) }
                throw error
            }
        }, writeNAS: { request in
            do {
                let client = try self.trashClient(for: session)
                let receipt = try await client.changeTrash(request)
                _ = try self.trashClient(for: session)
                return receipt
            } catch {
                if let session { await self.handle(error, scope: session.scope) }
                throw error
            }
        })
    }

    func prepareNASRemoval(_ plan: RemovalPlan) async throws -> RemovalPlan {
        let client = try trashClient(for: plan.session)
        let bound = try await plan.bindingMissingVersions { row in
            let fresh = try await client.verifyIdentity(row)
            _ = try self.trashClient(for: plan.session)
            return fresh
        }
        _ = try trashClient(for: plan.session)
        return bound
    }

    func removePhotos(_ plan: RemovalPlan, scope: RemovalScope, work: UploadModel) async -> RemovalResult {
        guard !changingPhotos else { return RemovalResult(problems: [RemovalFailure.busy.localizedDescription]) }
        changingPhotos = true
        defer { changingPhotos = false }
        let session = scope.includesNAS ? plan.session : nil
        let result = await removalService(session: session, work: work).run(plan, scope: scope)
        await reflectRemoval(result, session: session)
        if !result.removedDevice.isEmpty { await refreshLocal(work: work, scope: Self.transferScope(work)) }
        return result
    }

    func restorePhotos(_ rows: [RemotePhoto], session: GallerySession) async -> RemovalResult {
        guard !changingPhotos else { return RemovalResult(problems: [RemovalFailure.busy.localizedDescription]) }
        changingPhotos = true
        defer { changingPhotos = false }
        let result = await removalService(session: session, work: nil).restore(rows)
        await reflectRemoval(result, session: session)
        return result
    }
}
