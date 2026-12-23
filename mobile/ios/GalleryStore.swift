import Foundation
import Observation
import UIKit
import Photos

private struct LocalSnapshot: Sendable {
    var photos: [LocalPhoto]
    var offsets: [String: Int]
    var albums: [AlbumLink]
    var keys: [String: LocalFingerprint]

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

    private static func link(_ record: CachedSyncRecord, to item: inout LocalPhoto,
                             keys: inout [String: LocalFingerprint]) {
        let receipt = record.receipt
        guard let stamp = item.modified, record.modificationTime == stamp else { return }
        let key = PhotoIdentity.key(video: item.video, live: item.live, parts: receipt.parts)
        item.identity = key
        item.ingestFailed = receipt.ingestStatus == "failed"
        item.uploaded = receipt.ingestStatus != "failed"
        item.backed = LibrarySignal.receipt(receipt) == .verified
        item.originalBytes = Int64(receipt.totalBytes)
        item.originalName = receipt.parts.first?.filename
        if !receipt.syntheticOnly && (!receipt.fromLocalCache || receipt.remoteChecked == true) {
            item.checkedAt = receipt.lastVerified ?? record.syncedAt
        }
        if let key, let primary = receipt.parts.first {
            keys[receipt.id] = LocalFingerprint(modified: stamp, key: key, primaryBytes: Int64(primary.bytes), fromReceipt: true)
        } else { keys[receipt.id] = nil }
    }

    func updating(_ changes: [PHChange], transfers: TransferStore, scope: String) -> Self? {
        guard assets.count == photos.count else { return nil }
        var next = self
        for change in changes {
            if let raw = next.rawAssets, let diff = change.changeDetails(for: raw) {
                guard diff.hasIncrementalChanges else { return nil }
                next.rawIDs.subtract(diff.removedObjects.map(\.localIdentifier))
                next.rawIDs.formUnion(diff.insertedObjects.map(\.localIdentifier))
                next.rawAssets = diff.fetchResultAfterChanges
            } else if next.rawAssets == nil,
                      let raw = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumRAW, options: nil).firstObject {
                let fetch = PHAsset.fetchAssets(in: raw, options: nil)
                next.rawAssets = fetch
                fetch.enumerateObjects { asset, _, _ in next.rawIDs.insert(asset.localIdentifier) }
            }
            guard let diff = change.changeDetails(for: next.assets) else { continue }
            guard diff.hasIncrementalChanges else { return nil }
            let after = diff.fetchResultAfterChanges
            var targets = diff.insertedIndexes ?? IndexSet()
            targets.formUnion(diff.changedIndexes ?? IndexSet())
            if diff.hasMoves { diff.enumerateMoves { _, to in targets.insert(to) } }
            guard targets.count <= 4096 else { return nil }
            let removed = Set(diff.removedObjects.map(\.localIdentifier))
            for id in removed { next.keys[id] = nil }
            var updated = [Int: LocalPhoto]()
            for i in targets {
                guard i < after.count else { return nil }
                let asset = after.object(at: i)
                let id = asset.localIdentifier
                let existing = next.keys.removeValue(forKey: id)
                var item = Self.describe(asset, raw: next.rawIDs, index: existing.map { [id: $0] } ?? [:], keys: &next.keys)
                if !scope.isEmpty, let record = try? transfers.cached(id, scope: scope), record.receipt.scope == scope {
                    Self.link(record, to: &item, keys: &next.keys)
                }
                updated[i] = item
            }
            guard let patched = LocalChanges.apply(next.photos, removed: removed, updated: updated, count: after.count) else { return nil }
            next.photos = patched
            next.assets = after
        }
        let options = UploadModel.mediaFetchOptions(kind: .all, dateRange: .all)
        options.includeAllBurstAssets = true
        next.offsets = Dictionary(uniqueKeysWithValues: next.photos.enumerated().map { ($0.element.id, $0.offset) })
        next.albums = Self.readAlbums(options)
        return next
    }

    static func read(scope: String, transfers: TransferStore, index: [String: LocalFingerprint]) -> Self {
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
        // Keep just a single batch of receipts alive, even for a large library.
        var cursor = ""
        while !scope.isEmpty, let batch = try? transfers.galleryRecords(scope: scope, after: cursor),
              let last = batch.last, last.receipt.id != cursor {
            for record in batch where record.receipt.scope == scope {
                guard let i = offsets[record.receipt.id] else { continue }
                link(record, to: &photos[i], keys: &keys)
            }
            if batch.count < 512 { break }
            cursor = last.receipt.id
        }
        return Self(photos: photos, offsets: offsets, albums: readAlbums(options), keys: keys, assets: assets, rawIDs: rawIDs, rawAssets: rawResult)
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

enum GalleryTab: Hashable { case photos, albums, discover, account }
@MainActor @Observable
final class GalleryStore {
    static let shared = GalleryStore()
    let downloads = DownloadCenter()
    let sync = PhotoSync()
    let favorites = FavoriteOutbox()
    let intelligence = VisionIndex()
    var tab = GalleryTab.photos
    var backupPage: TransferTab?
    var commandRefreshTick = 0
    var commandTriageTick = 0
    var commandTabTick = 0
    func selectTab(_ next: GalleryTab) {
        tab = next
        commandTabTick &+= 1
    }
    /// Set when another page asks Explore to open with its search field focused.
    var pendingSearchFocus = false
    /// iOS 26 hosts Explore's search field on the tab view. Explore mirrors these into its model.
    var exploreQuery = ""
    var exploreSubmitTick = 0
    func openSearch() {
        selectTab(.discover)
        pendingSearchFocus = true
    }
    var source = PhotoSource.all
    var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    var canRead: Bool { status == .authorized || status == .limited }
    var local = [LocalPhoto]()
    // Share completed PhotoKit changes between the viewer and wall until the next snapshot.
    var recentLocalFavorites = [String: Bool]()
    func favoriteState(for item: GalleryItem) -> PhotoFavoriteState {
        let phone = item.local.map { photo in
            if let value = recentLocalFavorites[photo.id] { return value }
            if let index = localOffsets?[photo.id], local.indices.contains(index), local[index].id == photo.id {
                return local[index].favorite
            }
            return photo.favorite
        }
        return PhotoFavoriteState(phone: phone, nas: item.remote.map { favorites.value($0, sync: sync) })
    }
    var remote = [RemotePhoto]()
    var localAlbums = [AlbumLink]()
    var folders = [AlbumLink]()
    var albums = [AlbumLink]()
    var discovery = Discovery()
    var familyNews = [Int: Int]()
    var familyLabels = [Int: String]()
    var familyCovers = [Int: Int]()
    var api: GalleryAPI?
    var hasUnlockedFolders: Bool { api?.unlockCookie?.isEmpty == false }
    private(set) var relockID = UUID()
    private var remoteAccess: UUID?
    var canSaveRemote: Bool {
        guard let api else { return false }
        return api.unlockCookie == nil && remoteAccess == api.unlockEpoch
    }

    // A stale request cannot install or clear a different account's grants.
    @discardableResult
    func applyFolderUnlockCookie(_ cookie: String?, from source: GalleryAPI) -> Bool {
        guard source.matchesAccess(api), var current = api else { return false }
        if cookie?.isEmpty == false && UIApplication.shared.applicationState == .background { return false }
        let wasUnlocked = hasUnlockedFolders
        current.rotateUnlock(cookie)
        api = current
        version += 1
        windowRequest += 1
        loadingRemote = false
        remoteAccess = nil
        remote = []; albums = []; folders = []; discovery = Discovery()
        catalog = nil; addition = nil; more = 0; albumDrop = nil
        invalidateFavorites()
        ThumbnailBatchCoalescer.shared.clear(scope: current.session.scope)
        ThumbnailMemoryCache.shared.clearAll()
        LargePreviewPool.shared.clear()
        intelligence.resetRemote(keepingPreference: true)
        LibrarySpotlight.clearNAS()
        DailyCards.clearNAS()
        if wasUnlocked {
            relockID = UUID()
            PhotoWindows.shared.dismissRemote(current.session.scope)
        }
        revision += 1
        return true
    }

    func lockAllPrivacyFolders() {
        guard let current = api, hasUnlockedFolders, applyFolderUnlockCookie(nil, from: current),
              let locked = api else { return }
        let activity = ChunkUploadActivity(name: "锁定隐私文件夹", allowBackground: true)
        Task { @MainActor in
            defer { activity.end() }
            do { _ = try await current.lockFolders() }
            catch {
                if locked.matchesAccess(api) { message = "本机已锁定，未能通知 NAS。" }
            }
        }
        Task { @MainActor in
            if locked.matchesAccess(api), UIApplication.shared.applicationState == .active { await refreshRemote() }
        }
    }

    func backgroundPrivacyLock() {
        guard var current = api else { return }
        if hasUnlockedFolders { lockAllPrivacyFolders(); return }
        // An unlock may still be in flight even when there is no cookie yet.
        current.rotateUnlock(nil)
        api = current
        version += 1
        loadingRemote = false
        ThumbnailBatchCoalescer.shared.clear(scope: current.session.scope)
    }
    var cache: GalleryCache?
    var offline = false
    var cacheEnabled = false
    var savedOriginals = [Int: RemotePhoto]()
    var offlineGeneration = 0
    func hasOfflineCopy(_ photo: RemotePhoto?) -> Bool {
        guard let photo, let saved = savedOriginals[photo.id] else { return false }
        return saved.canRepresent(photo)
    }
    func reloadOffline() async {
        guard let scope = visibleScope else { return }
        do {
            let result = try await OfflineFiles.shared.catalog(scope)
            guard visibleScope == scope else { return }
            savedOriginals = result
            offlineGeneration &+= 1
        } catch { if visibleScope == scope { downloads.issue = error.localizedDescription } }
    }
    var signingIn = false
    private(set) var profiles = NASProfiles()
    var lastLibraryUpdate = [UUID: Date]()
    var localReady = false
    var loadingLocal = false
    var loadingRemote = false
    var more = 0
    var newerCount: Int { catalog?.loaded.lowerBound ?? 0 }
    private var restoredScope: UUID?
    var message: String?
    var matching: String?
    var matchResult: String?
    var localGeneration=0
    var widgetIssue:String?
    let insights = InsightIndex()
    let review = ReviewBook()
    let analysis = AnalysisController()
    var matchProgress = 0
    var matchTotal = 0
    var matchSkipped = 0
    var matchFailed = 0
    var editGeneration = 0
    var studioGeneration = 0
    var studioIssue: String?

    func remember(_ items: [GalleryItem], editing: Bool = false) {
        guard UserDefaults.standard.object(forKey: "explore.remember") as? Bool != false else { return }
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
    var changingPhotos = false
    var changeGeneration = 0
    var trashedIDs = Set<Int>()
    var revision = 0
    var alerts = LibraryAlerts()
    // One deadline drives every surface, including sheets and the toolbar.
    var retentionDate = Date()
    var albumDrop: AlbumDrop?
    private(set) var favoritePage: WallWindow?
    private var favoriteRequest = 0
    private func invalidateFavorites() {
        favoriteRequest += 1
        favoritePage = nil
    }

    func wallIndex(_ favorites: Bool) -> WallCatalog? { favorites ? favoritePage?.catalog : catalog }
    func wallRows(_ favorites: Bool) -> [RemotePhoto] { favorites ? (favoritePage?.photos ?? []) : remote }
    func available(_ favorites: Bool, newer: Bool) -> Int {
        guard let index = wallIndex(favorites) else { return 0 }
        return newer ? index.loaded.lowerBound : index.total - index.loaded.upperBound
    }

    func prepareFavorites(order: WallOrder, anchor: Int?) async throws {
        guard let api, !offline, favoritePage?.catalog.order != order else { return }
        favoriteRequest += 1
        let request = favoriteRequest
        var index = try await api.wallCatalog(order: order, anchor: anchor, favorites: true)
        try Task.checkCancellation()
        let range = index.near(index.anchor)
        let batch = try await api.window(index, range: range)
        try Task.checkCancellation()
        guard request == favoriteRequest, api.session == self.api?.session, !offline,
              api.matchesAccess(self.api) else { throw CancellationError() }
        index.loaded = range
        favoritePage = WallWindow(catalog: index, photos: batch)
    }

    private(set) var catalog: WallCatalog?
    private(set) var addition: (base: Int, items: [RemotePhoto])?
    var wallOrder = WallOrder(rawValue: UserDefaults.standard.string(forKey: "wall.order") ?? "") ?? .capture {
        didSet { UserDefaults.standard.set(wallOrder.rawValue, forKey: "wall.order") }
    }
    private var localVersion = 0
    private var version = 0
    private var windowRequest = 0
    private let fingerprints = FingerprintCache()
    private var fingerprintWrite = 0
    private var keys = [String: LocalFingerprint]()
    private(set) var fingerprintIssue: String?
    private var analysisFingerprintsStored = false
    var hasFingerprints: Bool { analysisFingerprintsStored || fingerprintIssue != nil }

    private func persistFingerprints() async {
        fingerprintWrite += 1
        let generation = fingerprintWrite
        do {
            let stored = try await fingerprints.replace(keys, generation: generation)
            if generation == fingerprintWrite {
                analysisFingerprintsStored = stored
                fingerprintIssue = nil
            }
        } catch {
            if generation == fingerprintWrite { fingerprintIssue = "写入或清除本机匹配指纹失败，请解锁设备后重试。" }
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
    private var matchTask: Task<Void, Never>?
    @ObservationIgnored private var snapshotBase: LocalSnapshot?
    var localOffsets: [String: Int]? {
        guard snapshotBase?.photos.count == local.count else { return nil }
        return snapshotBase?.offsets
    }
    @ObservationIgnored private var snapshotScope: String?
    @ObservationIgnored private var events = [PHChange]()
    @ObservationIgnored private var receiptsChanged = false
    private var observer: PhotoLibraryObserver?
    private var changeTask: Task<Void, Never>?
    var visibleScope: UUID? { api?.session.scope }

    private var keychainPending = false

    init() {
        restoreProfiles()
    }

    private func readProfiles() throws -> NASProfiles {
        var book = try GalleryKeychain.read()
        for index in book.sessions.indices {
            let session = book.sessions[index]
            if UserDefaults.standard.bool(forKey: "gallery.locked." + session.scope.uuidString) {
                book.sessions[index] = session.locked
            }
        }
        return book
    }

    private func restoreProfiles() {
        do {
            profiles = try readProfiles()
            keychainPending = false
            if let saved = profiles.active, !saved.isLocked { connect(saved) }
            message = nil
        } catch {
            keychainPending = true
            message = "钥匙串暂不可用，请解锁设备后重试。"
        }
    }

    private func connect(_ session: GallerySession) {
        let prefs = UserDefaults.standard
        let enabled = prefs.string(forKey: "gallery.offline") == session.scope.uuidString ||
            prefs.bool(forKey: "gallery.offline." + session.scope.uuidString)
        cache = GalleryCache(scope: session.scope, enabled: enabled)
        cacheEnabled = enabled
        api = GalleryAPI(session: session)
        sync.attach(session.scope)
        favorites.attach(session.scope)
        for entry in profiles.sessions {
            lastLibraryUpdate[entry.scope] = prefs.object(forKey: "library.update." + entry.scope.uuidString) as? Date
        }
        message = nil
    }

    func removeExpiredProfiles() async {
        retentionDate = Date()
        if keychainPending { restoreProfiles() }
        for session in profiles.sessions where !session.cookie.isEmpty && session.expires <= Date() {
            await forget(session, expired: true)
        }
    }

    static func transferScope(_ work: UploadModel) -> String {
        guard let status = work.serverStatus else { return "" }
        let target = TransferScope(endpoint: work.queueEndpoint, serverId: status.serverId, targetId: status.targetId)
        return target.stable ? target.key : ""
    }

    func scheduleRefresh(work: UploadModel, change: PHChange? = nil, receipts: Bool = false) {
        if let change {
            if events.count < 32 { events.append(change) }
            else { events.removeAll(); snapshotBase = nil }
        }
        if receipts { receiptsChanged = true }
        changeTask?.cancel()
        changeTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard let self, !Task.isCancelled else { return }
            await self.refreshLocal(work: work, scope: Self.transferScope(work), incremental: true)
        }
    }

    func resumeLocal(work: UploadModel, scope: String) async {
        // Limited access may have changed even if the authorization enum did not.
        let permission = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard permission == .authorized, status == permission, observer != nil, localReady,
              snapshotScope == scope, snapshotBase != nil, !receiptsChanged else {
            await refreshLocal(work: work, scope: scope)
            return
        }
        if !events.isEmpty && !loadingLocal {
            await refreshLocal(work: work, scope: scope, incremental: true)
        }
    }

    func refreshLocal(work: UploadModel, scope: String, request: Bool = false, incremental: Bool = false) async {
        localVersion += 1
        let current = localVersion
        if request { _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite) }
        guard current == localVersion else { return }
        status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        work.authStatus = status
        guard canRead else {
            ThumbnailMemoryCache.shared.clearAll()
            analysis.stop(pause: false)
            intelligence.revokeLocal()
            review.suspend()
            localGeneration += 1
            localReady = true
            matchTask?.cancel()
            observer = nil
            events.removeAll(); snapshotBase = nil; snapshotScope = nil; receiptsChanged = false
            recentLocalFavorites.removeAll()
            local = []; localAlbums = []; keys = [:]; loadingLocal = false
            alerts.ingest = []
            work.albums = []; work.allLibraryCount = 0
            LibrarySpotlight.sync(localAlbums: [], nasAlbums: albums, people: discovery.people, scope: visibleScope)
            revision += 1
            await persistFingerprints()
            if current == localVersion { await insights.clear() }
            return
        }
        if observer == nil {
            observer = PhotoLibraryObserver { [weak self] change in self?.scheduleRefresh(work: work, change: change) }
        }
        loadingLocal = true
        let transfers = work.store
        let changes = events
        let canApply = incremental && !receiptsChanged && !changes.isEmpty && status == .authorized && snapshotScope == scope
        var base = canApply ? snapshotBase : nil
        // Fingerprints can be warmed independently of the Photos fetch result.
        base?.photos = local
        base?.keys = keys
        let snapshot = await Task.detached(priority: .userInitiated) { [base, fingerprints] in
            if let patched = base?.updating(changes, transfers: transfers, scope: scope) { return patched }
            let index = await fingerprints.read()
            return LocalSnapshot.read(scope: scope, transfers: transfers, index: index)
        }.value
        guard current == localVersion else { return }
        guard !Task.isCancelled else { loadingLocal = false; return }
        if PHPhotoLibrary.authorizationStatus(for: .readWrite) != status {
            await refreshLocal(work: work, scope: scope)
            return
        }
        events.removeFirst(min(changes.count, events.count))
        receiptsChanged = false
        snapshotBase = snapshot
        snapshotScope = scope
        localReady = true
        localGeneration += 1
        local = snapshot.photos
        recentLocalFavorites.removeAll()
        localAlbums = snapshot.albums
        review.updateAccess(snapshot.photos, limited: status == .limited)
        let generation = localGeneration
        Task {
            guard generation == localGeneration, canRead else { return }
            await insights.refresh(snapshot.photos)
            if generation == localGeneration { analysis.ready = generation }
        }
        keys = snapshot.keys
        loadingLocal = false
        LibrarySpotlight.sync(localAlbums: localAlbums, nasAlbums: albums, people: discovery.people, scope: visibleScope)
        revision += 1
        // Also persist an empty limited selection and unpaired-device refreshes.
        await persistFingerprints()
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

    private func beginMatch() {
        if let task = matchTask { task.cancel(); return }
        let session = api?.session.scope
        let generation = localVersion
        let candidates = local.filter { $0.identity == nil && $0.modified != nil }
        matchProgress = 0
        matchTotal = candidates.count
        matchSkipped = 0
        matchFailed = 0
        matching = "正在比对本机原件"
        matchResult = nil
        matchTask = Task {
            defer { matching = nil; matchTask = nil }
            var count = 0
            var updates = [String: LocalFingerprint]()
            for (index, item) in candidates.enumerated() {
                if Task.isCancelled { break }
                defer { matchProgress = index + 1 }
                matching = "本机匹配 \(index + 1) / \(candidates.count)"
                guard let stamp = item.modified,
                      let asset = PHAsset.fetchAssets(withLocalIdentifiers: [item.id], options: nil).firstObject,
                      asset.modificationDate?.timeIntervalSince1970 == stamp,
                      let staged = try? await UploadModel.stage(asset, allowNetwork: false, requireExactCleanupPolicy: false, hashOnly: true)
                else { if !Task.isCancelled { matchSkipped += 1 }; continue }
                defer { try? FileManager.default.removeItem(at: staged.dir) }
                guard let key = PhotoIdentity.key(video: item.video, live: item.live, parts: staged.items.map(\.part)) else { matchSkipped += 1; continue }
                guard let primary = staged.items.first?.part else { continue }
                updates[item.id] = LocalFingerprint(modified: stamp, key: key, primaryBytes: Int64(primary.bytes))
            }
            guard generation == localVersion, canRead, PHPhotoLibrary.authorizationStatus(for: .readWrite) == status,
                  visibleScope == session else { return }
            var photos = local
            for i in photos.indices {
                let photo = photos[i]
                if let entry = updates[photo.id], photo.modified == entry.modified {
                    keys[photo.id] = entry
                    photos[i].identity = entry.key
                    count += 1
                }
            }
            local = photos
            revision += 1
            await persistFingerprints()
            guard generation == localVersion else { return }
            let verified = await matchScannedPhotos(scope: session)
            let matched = await Task.detached { [local, remote] in
                GalleryItem.merged(local: local, remote: remote).filter { $0.local != nil && $0.remote != nil }.count
            }.value
            matchResult = (Task.isCancelled ? "已停止，" : "") + "新增 \(count) 项本机指纹，补验 \(verified) 项 NAS 原件。已加载照片中有 \(matched) 项匹配。"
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
            guard !Task.isCancelled, current == version else { break }
            matching = "NAS 原件核验 \(i + 1) / \(pending.count)"
            do {
                if let checked = try await api.verifyIdentity(photo) { confirmed[photo.id] = checked }
                else { matchSkipped += 1 }
                matchProgress += 1
            } catch {
                await handle(error, scope: api.session.scope)
                if !Task.isCancelled && current == version { matchFailed += 1; message = error.localizedDescription }
                break
            }
        }
        guard current == version, api.matchesAccess(self.api), !confirmed.isEmpty else { return 0 }
        remote = remote.map { confirmed[$0.id] ?? $0 }
        revision += 1
        if canSaveRemote { await cache?.snapshot(remote, first: newerCount) }
        return confirmed.count
    }

    // A restored original is marked as local only after reading its actual PhotoKit resources.
    func indexRestored(_ id: String, expected: RemotePhoto) async {
        let generation = localVersion
        guard let key = expected.identity, canRead,
              let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
              let stamp = asset.modificationDate?.timeIntervalSince1970,
              let staged = try? await UploadModel.stage(asset, allowNetwork: false, requireExactCleanupPolicy: false, hashOnly: true)
        else { return }
        defer { try? FileManager.default.removeItem(at: staged.dir) }
        guard generation == localVersion, canRead, PHPhotoLibrary.authorizationStatus(for: .readWrite) == status,
              let fresh = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
              fresh.modificationDate?.timeIntervalSince1970 == stamp,
              PhotoIdentity.key(video: asset.mediaType == .video, live: asset.mediaSubtypes.contains(.photoLive),
                                parts: staged.items.map(\.part)) == key else { return }
        keys[id] = LocalFingerprint(modified: stamp, key: key, primaryBytes: expected.fileSize)
        await persistFingerprints()
        scheduleRefresh(work: TransferAutomation.shared.work)
    }

    func login(address: String, username: String, passcode: String) async {
        guard !signingIn else { return }
        signingIn = true
        defer { signingIn = false }
        message = nil
        do {
            let account = username.trimmingCharacters(in: .whitespacesAndNewlines)
            let origin = try GallerySession.origin(address)
            if let existing = profiles.sessions.first(where: {
                $0.origin == origin && $0.username == (account.isEmpty ? "admin" : account)
            }) {
                try await renewCredentials(existing, passcode: passcode)
                guard let updated = profiles.sessions.first(where: { $0.scope == existing.scope }) else { throw GalleryError.expired }
                if visibleScope != updated.scope { try await switchTo(updated) }
                return
            }
            let session = try await GalleryAPI.login(address: address, username: account, passcode: passcode)
            do { try await switchTo(session) }
            catch { await GalleryAPI(session: session).logout(); throw error }
        } catch {
            if let origin = try? GallerySession.origin(address),
               let hint = await TransferRules.connectionHint(for: error, url: origin,
                   general: TransferAutomation.shared.networkPermissionHint) {
                message = hint
            } else {
                message = error.localizedDescription
            }
        }
    }

    func renew(_ session: GallerySession, passcode: String) async throws {
        guard !signingIn, profiles.sessions.contains(session) else { throw GalleryError.expired }
        signingIn = true
        defer { signingIn = false }
        try await renewCredentials(session, passcode: passcode)
        if session.isLocked, let updated = profiles.sessions.first(where: { $0.scope == session.scope }) {
            try await switchTo(updated)
        }
    }

    func renewIfNeeded() async {
        guard !signingIn else { return }
        signingIn = true
        defer { signingIn = false }
        await renewCurrentProfileIfNeeded()
    }

    private func renewCurrentProfileIfNeeded() async {
        guard let current = api, !current.session.isLocked,
              current.session.expires.timeIntervalSinceNow <= 86400, current.session.account != nil else { return }
        let session = current.session
        do {
            let fresh = try await current.renewSession()
            // The server has retired the old cookie, even if local validation or storage fails.
            do { try await installCredentials(session, confirmed: session.account, fresh: fresh) }
            catch { await forget(session, expired: true) }
        } catch {
            // Older servers, an offline NAS and the hard renewal limit leave the deadline intact.
            if session.invalidated(by: error) { await forget(session, expired: true) }
        }
    }

    private func renewCredentials(_ session: GallerySession, passcode: String) async throws {
        var old = session
        var confirmed = session.account
        if !session.isLocked {
            do {
                let access: NASAccess = try await GalleryAPI(session: session).get("auth/status")
                guard access.authenticated else { throw GalleryError.loginRejected(session.scope, session.expires) }
                confirmed = access.currentUser
            } catch where session.invalidated(by: error) {
                await forget(session, expired: true)
                old = session.locked
            }
        } else if !session.cookie.isEmpty {
            await forget(session, expired: true)
            old = session.locked
        }
        guard profiles.sessions.contains(old), let account = confirmed, let username = account.username,
              username == old.username, account.role == old.role,
              old.account?.corresponds(to: account) != false else { throw GalleryError.differentAccount }
        let fresh = try await GalleryAPI.login(address: old.origin.absoluteString, username: username, passcode: passcode)
        try await installCredentials(old, confirmed: account, fresh: fresh)
        if !old.isLocked && old.cookie != fresh.cookie { await GalleryAPI(session: old).logout() }
    }

    private func installCredentials(_ session: GallerySession, confirmed: NASAccount?, fresh: GallerySession) async throws {
        do {
            try Task.checkCancellation()
            let albums = try await OfflineFiles.shared.list(session.scope)
            let ids = Set(albums.flatMap { $0.entries.map(\.id) })
            if !ids.isEmpty {
                let allowed = try await GalleryAPI(session: fresh).selection()
                guard ids.isSubset(of: Set(allowed.ids)) else { throw GalleryError.differentAccount }
            }
            try Task.checkCancellation()
            var book = try readProfiles()
            guard profiles.sessions.contains(session), let account = confirmed else { throw GalleryError.expired }
            let updated = try session.cookie.isEmpty ? book.unlock(session, fresh: fresh)
                : book.renew(session, confirmed: account, fresh: fresh)
            try GalleryKeychain.save(book)
            profiles = book
            keychainPending = false
            if session.cookie.isEmpty {
                UserDefaults.standard.removeObject(forKey: "gallery.locked." + session.scope.uuidString)
                await OfflineFiles.shared.unlock(session.scope)
            }
            if visibleScope == session.scope {
                if let current = api { applyFolderUnlockCookie(nil, from: current) }
                api = GalleryAPI(session: updated)
                message = nil
                await refreshRemote()
            }
        } catch {
            if fresh.cookie != session.cookie { await GalleryAPI(session: fresh).logout() }
            throw error
        }
    }

    func selectProfile(_ session: GallerySession) async {
        guard !signingIn, profiles.sessions.contains(session) else { return }
        signingIn = true
        defer { signingIn = false }
        do {
            try await switchTo(session)
            // Switching profiles in an active scene does not trigger another foreground event.
            if api?.session == session && !offline { await renewCurrentProfileIfNeeded() }
        } catch { message = error.localizedDescription }
    }

    private func switchTo(_ session: GallerySession) async throws {
        guard !session.isLocked else { throw GalleryError.expired }
        var book = try readProfiles()
        guard !book.sessions.contains(where: { $0.scope == session.scope && $0 != session }) else { throw GalleryError.expired }
        book.activate(session)
        try GalleryKeychain.save(book)
        profiles = book
        keychainPending = false
        if visibleScope != session.scope {
            disconnect()
            connect(session)
        }
        await refreshRemote()
    }

    func setCache(_ enabled: Bool) async {
        guard let cache, let scope = api?.session.scope else { return }
        cacheEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: "gallery.offline." + scope.uuidString)
        if UserDefaults.standard.string(forKey: "gallery.offline") == scope.uuidString {
            UserDefaults.standard.removeObject(forKey: "gallery.offline")
        }
        await cache.setEnabled(enabled)
        guard api?.session.scope == scope else { return }
        if enabled { if canSaveRemote { await cache.snapshot(remote, first: newerCount) } }
        else {
            ThumbnailMemoryCache.shared.clearAll()
            if offline { remote = []; revision += 1 }
        }
    }

    private func disconnect() {
        ThumbnailMemoryCache.shared.clearAll()
        LibrarySpotlight.clearNAS()
        if let scope = visibleScope { ThumbnailBatchCoalescer.shared.clear(scope: scope) }
        matchTask?.cancel()
        if analysis.request == .match || analysis.request == .combined { analysis.stop(pause: false) }
        intelligence.resetRemote()
        if let scope = visibleScope { PhotoWindows.shared.dismissRemote(scope) }
        familyNews = [:]; familyLabels = [:]
        familyCovers = [:]
        studioIssue = nil
        DailyCards.clearNAS()
        sync.attach(nil)
        favorites.attach(nil)
        invalidateFavorites()
        downloads.reset()
        savedOriginals = [:]
        trashedIDs = []
        offlineGeneration &+= 1
        version += 1
        remoteAccess = nil
        LargePreviewPool.shared.clear()
        api = nil; cache = nil; cacheEnabled = false
        remote = []; albums = []; folders = []; discovery = Discovery()
        alerts.missing = []
        albumDrop = nil
        catalog = nil; addition = nil; more = 0; loadingRemote = false; offline = false
        restoredScope = nil
        source = .all
        revision += 1
    }

    func forget(_ session: GallerySession, expired: Bool = false) async {
        guard profiles.sessions.contains(session) else { return }
        let scope = session.scope
        let active = scope == visibleScope
        if expired {
            guard !session.cookie.isEmpty else { return }
            if active { disconnect() }
            // Keep the identity and storage scope, never a usable credential.
            guard let index = profiles.sessions.firstIndex(of: session) else { return }
            profiles.sessions[index] = session.locked
            UserDefaults.standard.set(true, forKey: "gallery.locked." + scope.uuidString)
            if active { message = GalleryError.expired.localizedDescription }
            do {
                var book = try GalleryKeychain.read()
                guard let i = book.sessions.firstIndex(of: session) else { throw GalleryError.expired }
                book.sessions[i] = session.locked
                try GalleryKeychain.save(book)
            } catch { message = "NAS 已锁定，无法更新钥匙串，请解锁设备后重试。" }
            await OfflineFiles.shared.lock(scope)
            return
        }
        let oldCache = active ? cache : GalleryCache(scope: scope, enabled: false)
        do {
            var next = try readProfiles()
            guard next.sessions.contains(session) else { throw GalleryError.expired }
            next.remove(scope)
            try GalleryKeychain.save(next)
            profiles = next
            keychainPending = false
        } catch {
            message = "无法更新钥匙串，请解锁设备后重试。"
            return
        }
        if active {
            disconnect()
            message = nil
        }
        UserDefaults.standard.removeObject(forKey: "gallery.locked." + scope.uuidString)
        SearchJournal.erase(scope)
        do { try await PickShelf.shared.erase(scope) }
        catch { message = "该账号的挑片和旅行草稿清除失败，请检查设备存储。" }
        do { try RuleBook.erase(scope) }
        catch { message = "当前账号的动态搜索清除失败，请检查本机存储。" }
        favorites.forget(scope)
        for suffix in ["", ".start", ".end"] {
            UserDefaults.standard.removeObject(forKey: "travelPack." + scope.uuidString + suffix)
        }
        do { try await StudioArchive.shared.erase(scope) }
        catch { message = "该账号的创作记录清除失败，请检查设备存储。" }
        let prefs = UserDefaults.standard
        if prefs.string(forKey: "gallery.offline") == scope.uuidString { prefs.removeObject(forKey: "gallery.offline") }
        for prefix in ["gallery.offline.", "gallery.pins.", "library.update.", "sync.enabled.", "sync.picks.", "sync.last.", "sync.edited.", "sync.wall."] {
            prefs.removeObject(forKey: prefix + scope.uuidString)
        }
        for key in prefs.dictionaryRepresentation().keys
        where key.hasPrefix("family.read." + scope.uuidString + ".") || key.hasPrefix("wall." + scope.uuidString + ".") {
            prefs.removeObject(forKey: key)
        }
        lastLibraryUpdate[scope] = nil
        await ReplicaDisk.shared.erase(scope)
        await oldCache?.setEnabled(false)
        do { try DownloadCenter.erase(scope) }
        catch { message = "下载记录清除失败，请检查设备存储。" }
        do { try await OfflineFiles.shared.erase(scope) }
        catch { message = "离线副本清除失败，请检查设备存储。" }
        if !session.isLocked { await GalleryAPI(session: session).logout() }
    }

    func handle(_ error: Error, scope: UUID) async {
        guard let session = api?.session, session.scope == scope, session.invalidated(by: error) else { return }
        await forget(session, expired: true)
    }

    func remoteFavoritesChanged() {
        guard favoritePage != nil else { return }
        invalidateFavorites()
        addition = nil
        revision += 1
    }

    func applyFavorites(_ edits: [FavoriteChange], scope: UUID) async {
        guard !edits.isEmpty, visibleScope == scope else { return }
        invalidateFavorites()
        let marks = Dictionary(edits.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var ranks = IndexSet()
        for i in remote.indices {
            guard let mark = marks[remote[i].id], mark.matches(remote[i]) else { continue }
            remote[i].isFavorite = mark.value
            ranks.insert(i + newerCount)
        }
        var saved = [Int: FavoriteChange]()
        for (id, edit) in marks {
            guard let photo = savedOriginals[id], edit.matches(photo) else { continue }
            savedOriginals[id]?.isFavorite = edit.value
            saved[id] = edit
        }
        revision += 1
        do {
            if canSaveRemote { try await cache?.markFavorites(marks, ranks: ranks) }
        } catch {
            if visibleScope == scope { message = "收藏已同步，离线预览索引暂未更新。" }
        }
        guard !saved.isEmpty, visibleScope == scope else { return }
        do { try await OfflineFiles.shared.markFavorites(saved, scope: scope) }
        catch { if visibleScope == scope { message = "收藏已同步，离线相册的收藏记录暂未更新。" } }
    }

    func offlineAfterSearchFailure(_ error: Error, session: GallerySession) async -> Bool {
        guard let error = error as? URLError, [.notConnectedToInternet, .timedOut, .cannotConnectToHost,
              .cannotFindHost, .networkConnectionLost, .dnsLookupFailed].contains(error.code),
              api?.session == session, session.expires > Date(), !loadingRemote, !Task.isCancelled else { return false }
        if offline { return true }
        let current = version
        let cached = await cache?.snapshot() ?? []
        guard !Task.isCancelled, version == current, api?.session == session, !loadingRemote else { return false }
        version += 1
        offline = true
        remote = cached.filter { !trashedIDs.contains($0.id) }
        invalidateFavorites()
        catalog = nil; addition = nil; more = 0; albums = []; folders = []; discovery = Discovery()
        message = "NAS 离线，正在检索此账号已下载和已缓存的项目。"
        revision += 1
        return true
    }

    func refreshRemote() async {
        guard let api else { return }
        version += 1
        let current = version
        loadingRemote = true
        defer { if version == current { loadingRemote = false } }
        do {
            let saved = restoredScope != api.session.scope ? WallBookmark.remote(scope: api.session.scope) :
                (newerCount > 0 ? remote.dropFirst(min(96, max(0, remote.count - 1))).first?.id : nil)
            var index = try await api.wallCatalog(order: wallOrder, anchor: saved)
            guard current == version else { return }
            let range = index.near(index.anchor)
            let batch = try await api.window(index, range: range)
            guard current == version else { return }
            index.loaded = range
            restoredScope = api.session.scope
            trashedIDs.subtract(batch.map(\.id))
            remoteAccess = api.unlockEpoch
            remote = batch; catalog = index; more = index.total - range.upperBound
            invalidateFavorites()
            addition = nil
            if index.order != wallOrder { wallOrder = index.order }
            offline = false; message = nil; revision += 1
            favorites.observed(batch)
            let now = Date()
            lastLibraryUpdate[api.session.scope] = now
            UserDefaults.standard.set(now, forKey: "library.update." + api.session.scope.uuidString)
            if canSaveRemote { await cache?.snapshot(remote, first: range.lowerBound) }
            guard version == current else { return }
            await loadCollections(api, current: current)
        } catch {
            guard current == version, !Task.isCancelled else { return }
            if api.session.invalidated(by: error) { await forget(api.session, expired: true); return }
            if let networkError = error as? URLError, [.notConnectedToInternet, .timedOut, .cannotConnectToHost,
                    .cannotFindHost, .networkConnectionLost, .dnsLookupFailed].contains(networkError.code) {
                let cached = await cache?.snapshot() ?? []
                guard current == version else { return }
                offline = true
                remote = cached.filter { !trashedIDs.contains($0.id) }
                message = cached.isEmpty ? "暂时连不上 NAS，仍可浏览本机照片。" : "NAS 离线，正在显示上次缓存的预览。"
            } else {
                remote = []; message = error.localizedDescription
                // Preserve the last known-good snapshot on a transient service/decoding failure.
                if case GalleryError.access = error { await cache?.snapshot([]) }
            }
            guard current == version else { return }
            invalidateFavorites()
            catalog = nil; addition = nil; more = 0; albums = []; folders = []; discovery = Discovery()
            revision += 1
        }
    }

    func reflectRemoval(_ result: RemovalResult, session: GallerySession?) async {
        if !result.removedDevice.isEmpty {
            local.removeAll { result.removedDevice.contains($0.id) }
            revision += 1
        }
        let sameAccount = session != nil && api?.session == session
        if sameAccount && result.sentNASRequest {
            version += 1
            loadingRemote = false
            addition = nil
            invalidateFavorites()
            trashedIDs.formUnion(result.trashed.map(\.id))
            trashedIDs.subtract(result.restored)
            remote.removeAll { trashedIDs.contains($0.id) }
            revision += 1
        }
        if !result.removedDevice.isEmpty || (sameAccount && result.sentNASRequest) {
            studioGeneration += 1
            changeGeneration += 1
        }
        if sameAccount && result.sentNASRequest {
            if canSaveRemote { await cache?.snapshot(remote, first: newerCount) }
            guard api?.session == session else { return }
            await refreshRemote()
        }
    }

    func loadNewer(favorites: Bool = false) async { await extend(newer: true, favorites: favorites) }
    func loadMore(favorites: Bool = false) async { await extend(newer: false, favorites: favorites) }

    func extend(newer: Bool, favorites: Bool) async {
        guard !loadingRemote, !changingPhotos, let index = wallIndex(favorites) else { return }
        let range = index.page(newer: newer)
        if !range.isEmpty { await readWindow(index, range, replace: false) }
    }

    func seek(_ stamp: String, offset: Int? = nil, favorites: Bool = false) async {
        guard !changingPhotos, let index = wallIndex(favorites), let target = index.target(stamp, preferred:offset) else { return }
        if index.loaded.contains(target) { return }
        await readWindow(index, index.near(target), replace: true)
    }

    private func readWindow(_ index: WallCatalog, _ range: Range<Int>, replace: Bool) async {
        guard let api else { return }
        windowRequest += 1
        let current = version, request = windowRequest
        loadingRemote = true
        defer { if version == current && request == windowRequest { loadingRemote = false } }
        do {
            let batch = try await api.window(index, range: range)
            guard current == version, request == windowRequest, !Task.isCancelled else { return }
            trashedIDs.subtract(batch.map(\.id))
            guard api.matchesAccess(self.api),
                  wallIndex(index.favorites)?.loaded == index.loaded,
                  wallIndex(index.favorites)?.revision == index.revision else { return }
            var window = WallWindow(catalog: index, photos: wallRows(index.favorites))
            let additive = try window.merge(batch, at: range, replace: replace)
            message = nil
            if index.favorites {
                favoritePage = window
                addition = nil
                revision += 1
                return
            }
            remote = window.photos
            catalog = window.catalog
            addition = additive ? (revision, batch) : nil
            more = index.total - window.catalog.loaded.upperBound
            revision += 1
            guard canSaveRemote else { return }
            if replace { await cache?.snapshot(remote, first: range.lowerBound) }
            else {
                await cache?.extend(batch, page: range, prior: index.loaded, keeping: window.catalog.loaded, fallback: remote)
            }
        } catch GalleryError.unavailable(409) {
            if current == version && request == windowRequest { await refreshRemote() }
        } catch {
            guard current == version, request == windowRequest, !Task.isCancelled else { return }
            message = error.localizedDescription
            await handle(error, scope: api.session.scope)
        }
    }

    private func loadCollections(_ api: GalleryAPI, current: Int) async {
        async let tree: FolderTree? = try? api.get("folder-albums/tree")
        async let sets: AlbumTree? = try? api.get("albums")
        async let people: Discovery.People? = try? api.get("people")
        async let places: Discovery.Places? = try? api.get("timeline/locations")
        async let memories: Discovery.Memories? = try? api.get("timeline/memories")
        let (f, a, p, l, m) = await (tree, sets, people, places, memories)
        guard version == current, api.matchesAccess(self.api) else { return }
        folders = f?.libraries.flatMap { $0.links(0) } ?? []
        albums = a?.albums.flatMap { $0.links(0) } ?? []
        discovery.people = p?.people.filter { !$0.isHidden }.map {
            AlbumLink(id: "person\($0.id)", title: $0.displayName, count: $0.mediaCount, symbol: "person.crop.circle",
                      filter: ["personId": String($0.id)])
        } ?? []
        discovery.cities = l?.cities.map {
            AlbumLink(id: "city" + $0.locationName, title: $0.locationName, count: $0.count, symbol: "mappin.circle",
                      filter: ["location": $0.locationName])
        } ?? []
        discovery.nearby = m?.isNearbyFallback == true
        discovery.memories = m?.memories.map {
            AlbumLink(id: "memory" + $0.dayBucket, title: $0.dayBucket, count: $0.items.count,
                      symbol: "clock.arrow.circlepath", preview: $0.items)
        } ?? []
        if f == nil || a == nil || p == nil || l == nil || m == nil {
            message = "部分相册或探索内容加载失败，下拉可重试。"
        }
        LibrarySpotlight.sync(localAlbums: localAlbums, nasAlbums: albums, people: discovery.people, scope: visibleScope)
    }
}

private final class PhotoLibraryObserver: NSObject, PHPhotoLibraryChangeObserver {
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
