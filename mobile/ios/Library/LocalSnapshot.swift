import Foundation
import Observation
import UIKit
import Photos

struct LocalSnapshot: Sendable {
    var photos: [LocalPhoto]
    var offsets: [String: Int]
    var albums: [AlbumLink]
    var keys: [String: LocalFingerprint]
    var receiptsComplete: Bool

    var assets: PHFetchResult<PHAsset>
    var rawIDs: Set<String>
    var rawAssets: PHFetchResult<PHAsset>?

    private static func describe(_ asset: PHAsset, raw rawIDs: Set<String>, index: [String: LocalFingerprint],
                                 keys: inout [String: LocalFingerprint]) -> LocalPhoto {
        let id = asset.localIdentifier
        let stamp = asset.modificationDate?.timeIntervalSince1970
        let video = asset.mediaType == .video
        let live = asset.mediaSubtypes.contains(.photoLive)
        var item = LocalPhoto(id: id, date: asset.creationDate ?? .distantPast, modified: stamp,
                              video: video, live: live, duration: asset.duration, favorite: asset.isFavorite)
        if let point = asset.location?.coordinate {
            item.latitude = point.latitude
            item.longitude = point.longitude
        }
        if #available(iOS 26, *) { item.added = asset.addedDate }
        item.burst = asset.burstIdentifier
        item.pixels = asset.pixelWidth * asset.pixelHeight
        item.aspect = Double(asset.pixelWidth) / Double(max(1,asset.pixelHeight))
        item.screenshot = asset.mediaSubtypes.contains(.photoScreenshot)
        item.isHDR = asset.mediaSubtypes.contains(.photoHDR)
        item.isRAW = rawIDs.contains(id)
        if let stamp {
            if let cached = index[id], cached.modified == stamp, cached.fromReceipt != true {
                if !live { item.originalBytes = cached.primaryBytes }
                keys[id] = cached
                item.identity = cached.key
            }
        }
        return item
    }

    func updating(_ changes: [PHChange], receipts: TransferGalleryChanges,
                  transfers: TransferStore, scope: GalleryReceipts.Source) -> Self? {
        guard scope != .unresolved, assets.count == photos.count else { return nil }
        // Keep PhotoKit's mutable captures local to the enumeration.
        var photos = self.photos
        var offsets = self.offsets
        var albums = self.albums
        var keys = self.keys
        var assets = self.assets
        var rawIDs = self.rawIDs
        var rawAssets = self.rawAssets
        for change in changes {
            if let raw = rawAssets, let diff = change.changeDetails(for: raw) {
                guard diff.hasIncrementalChanges else { return nil }
                rawIDs.subtract(diff.removedObjects.map(\.localIdentifier))
                rawIDs.formUnion(diff.insertedObjects.map(\.localIdentifier))
                rawAssets = diff.fetchResultAfterChanges
            } else if rawAssets == nil,
                      let raw = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumRAW, options: nil).firstObject {
                let fetch = PHAsset.fetchAssets(in: raw, options: nil)
                rawAssets = fetch
                var fetchedRaw = rawIDs
                fetch.enumerateObjects { asset, _, _ in fetchedRaw.insert(asset.localIdentifier) }
                rawIDs = fetchedRaw
            }
            guard let diff = change.changeDetails(for: assets) else { continue }
            guard diff.hasIncrementalChanges else { return nil }
            let after = diff.fetchResultAfterChanges
            var targets = diff.insertedIndexes ?? IndexSet()
            targets.formUnion(diff.changedIndexes ?? IndexSet())
            if diff.hasMoves { diff.enumerateMoves { _, to in targets.insert(to) } }
            guard targets.count <= 4096 else { return nil }
            let removed = Set(diff.removedObjects.map(\.localIdentifier))
            for id in removed { keys[id] = nil }
            var updated = [Int: LocalPhoto]()
            for i in targets {
                guard i < after.count else { return nil }
                let asset = after.object(at: i)
                let id = asset.localIdentifier
                let existing = keys.removeValue(forKey: id)
                var item = Self.describe(asset, raw: rawIDs, index: existing.map { [id: $0] } ?? [:], keys: &keys)
                do {
                    if case .receiver(let scope) = scope, let record = try transfers.cached(id, scope: scope) {
                        guard record.receipt.id == id, record.receipt.scope == scope else { return nil }
                        GalleryReceipts.link(record, to: &item, keys: &keys)
                    }
                } catch {
                    // The full reader below distinguishes damaged rows from a missing receipt.
                    return nil
                }
                updated[i] = item
            }
            guard let patched = LocalChanges.apply(photos, removed: removed, updated: updated, count: after.count) else { return nil }
            photos = patched
            assets = after
        }
        if !changes.isEmpty {
            let options = UploadModel.mediaFetchOptions(kind: .all, dateRange: .all)
            options.includeAllBurstAssets = true
            offsets = Dictionary(uniqueKeysWithValues: photos.enumerated().map { ($0.element.id, $0.offset) })
            albums = Self.readAlbums(options)
        }
        guard let updated = GalleryReceipts.applying(receipts, scope: scope, transfers: transfers,
                                                     photos: photos, offsets: offsets, keys: keys) else { return nil }
        return Self(photos: updated.photos, offsets: offsets, albums: albums, keys: updated.keys,
                    receiptsComplete: receiptsComplete, assets: assets, rawIDs: rawIDs, rawAssets: rawAssets)
    }

    static func read(scope: GalleryReceipts.Source, transfers: TransferStore, index: [String: LocalFingerprint],
                     previous: Self?) -> Self {
        var keys = [String: LocalFingerprint]()
        let options = UploadModel.mediaFetchOptions(kind: .all, dateRange: .all)
        options.includeAllBurstAssets = true
        var rawIDs = Set<String>()
        var rawResult: PHFetchResult<PHAsset>?
        if let rawAlbum = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumRAW, options: nil).firstObject {
            let rawAssets = PHAsset.fetchAssets(in: rawAlbum, options: nil)
            rawResult = rawAssets
            rawAssets.enumerateObjects { asset, _, _ in rawIDs.insert(asset.localIdentifier) }
        }
        let assets = PHAsset.fetchAssets(with: options)
        var photos = [LocalPhoto]()
        var offsets = [String: Int]()
        photos.reserveCapacity(assets.count)
        assets.enumerateObjects { asset, _, _ in
            let item = describe(asset, raw: rawIDs, index: index, keys: &keys)
            let id = item.id
            offsets[id] = photos.count
            photos.append(item)
        }
        let complete = GalleryReceipts.read(scope: scope, transfers: transfers, photos: &photos,
                                            offsets: offsets, keys: &keys) { id in
            guard let previous, let index = previous.offsets[id], previous.photos.indices.contains(index) else { return nil }
            return previous.photos[index]
        }
        return Self(photos: photos, offsets: offsets, albums: readAlbums(options), keys: keys, receiptsComplete: complete,
                    assets: assets, rawIDs: rawIDs, rawAssets: rawResult)
    }

    private static func readAlbums(_ options: PHFetchOptions) -> [AlbumLink] {
        // The "recent" hero already represents the accessible user library.
        let library = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumUserLibrary, options: nil).firstObject?.localIdentifier
        let saved = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumRecentlyAdded, options: nil).firstObject?.localIdentifier
        var albums = [AlbumLink]()
        for kind in [PHAssetCollectionType.album,.smartAlbum] {
            let fetch = PHAssetCollection.fetchAssetCollections(with:kind,subtype:.any,options:nil)
            fetch.enumerateObjects { collection, _, _ in
                let id = collection.localIdentifier
                guard id != library, collection.assetCollectionSubtype != .smartAlbumAllHidden else { return }
                let count = PHAsset.fetchAssets(in:collection,options:options).count
                let editable = kind == .album && collection.assetCollectionSubtype == .albumRegular
                guard count > 0 || editable else { return }
                let title:String
                switch collection.assetCollectionSubtype {
                case .smartAlbumRAW: title = "RAW"
                case .smartAlbumScreenshots: title = "屏幕快照"
                case .smartAlbumPanoramas: title = "全景照片"
                case .smartAlbumSelfPortraits: title = "自拍"
                case .smartAlbumVideos: title = "视频"
                case .smartAlbumLivePhotos: title = "实况照片"
                case .smartAlbumFavorites: title = "收藏"
                default:
                    let label = collection.localizedTitle ?? "未命名相册"
                    title = id == saved || (kind == .smartAlbum && ["Recently Saved","Recently Added"].contains(label)) ? "最近保存" : label
                }
                albums.append(AlbumLink(id:"p"+id,title:title,count:count,symbol:kind == .album ? "photo.stack" : "sparkles.rectangle.stack",localID:id,editable:editable))
            }
        }
        return albums
    }
}
