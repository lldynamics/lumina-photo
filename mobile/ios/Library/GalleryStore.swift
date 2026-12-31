import Foundation
import Observation
import UIKit
import Photos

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
    /// Set when a widget, Control Center shortcut or Siri intent requests Today's Memories.
    var pendingMemoriesOpen = false
    /// iOS 26 hosts Explore's search field on the tab view. Explore mirrors these into its model.
    var exploreQuery = ""
    var exploreSubmitTick = 0
    func openSearch() {
        backupPage = nil
        selectTab(.discover)
        pendingSearchFocus = true
    }
    func openMemories() {
        backupPage = nil
        selectTab(.discover)
        pendingMemoriesOpen = true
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
        let localOnly = phone != nil && api?.session.isReadOnly == true
        return PhotoFavoriteState(phone: phone, nas: localOnly ? nil : item.remote.map { favorites.value($0, sync: sync) })
    }
    var remote = [RemotePhoto]()
    var localAlbums = [AlbumLink]()
    var folders = [AlbumLink]()
    private var folderVersion: Int?
    var foldersLoaded: Bool {
        folderVersion == version && api != nil && api?.unlockEpoch == remoteAccess && !offline
    }
    var albums = [AlbumLink]()
    var discovery = Discovery()
    var familyNews = [Int: Int]()
    var familyLabels = [Int: String]()
    var familyCovers = [Int: Int]()
    let motionCache = LiveMotionCache()
    var api: GalleryAPI? {
        didSet { if oldValue?.matchesAccess(api) != true { motionCache.clear() } }
    }
    var hasUnlockedFolders: Bool { api?.unlockCookie?.isEmpty == false }
    private(set) var relockID = UUID()
    private var remoteAccess: UUID?
    var canSaveRemote: Bool {
        guard let api else { return false }
        return api.unlockCookie == nil && remoteAccess == api.unlockEpoch
    }

    // A stale request cannot install or clear a different account's grants.
    @discardableResult
    func applyFolderUnlockCookie(_ cookie: String?, from source: GalleryAPI, privacyChanged: Bool = false) -> Bool {
        let scope = source.session.scope
        if privacyChanged, visibleScope == scope || profiles.sessions.contains(where: { $0.scope == scope }) {
            // A successful rule write still narrows access when the user
            // switched accounts while waiting for its response.
            UserDefaults.standard.set(UUID().uuidString, forKey: OfflineFiles.privacyReviewKey(scope))
            if visibleScope != scope, DailyCards.filter.scope == scope { DailyCards.clearNAS() }
        }
        guard var current = api, current.session.scope == scope else { return false }
        let accept = source.matchesAccess(current) &&
            (cookie?.isEmpty != false || UIApplication.shared.applicationState != .background)
        guard accept || privacyChanged else { return false }
        let wasUnlocked = hasUnlockedFolders
        current.rotateUnlock(accept ? cookie : nil)
        api = current
        sync.attach(current.session.scope)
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
        if wasUnlocked || privacyChanged {
            relockID = UUID()
            changeGeneration &+= 1
            exploreQuery = ""
            familyNews = [:]; familyLabels = [:]; familyCovers = [:]
            PiPRegistry.shared.stopAll()
            PhotoWindows.shared.dismissRemote(current.session.scope)
        }
        if privacyChanged {
            downloads.reset()
            savedOriginals = [:]
            offlineGeneration &+= 1
        }
        collectionsRevision += 1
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
    var offline = false {
        didSet {
            if offline {
                motionCache.clear()
                if let scope = api?.session.scope { ThumbnailBatchCoalescer.shared.clear(scope: scope) }
            }
        }
    }
    var cacheEnabled = false
    var savedOriginals = [Int: RemotePhoto]()
    var offlineGeneration = 0
    let accounts = GalleryAccountState()
    var lastLibraryUpdate = [UUID: Date]()
    var localReady = false
    var loadingLocal = false
    private(set) var receiptsIncomplete = false
    @ObservationIgnored private var receiptRetry: Task<Void, Never>?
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

    var changingPhotos = false
    var changeGeneration = 0
    var trashedIDs = Set<Int>()
    var revision = 0
    var collectionsRevision = 0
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

    // Patch only rows that still represent the selected version. The single-ID
    // response has no wall position, and may arrive after scrolling or re-login.
    func applyVerifiedOriginal(_ fresh: RemotePhoto, for selected: RemotePhoto, api source: GalleryAPI) async {
        guard source.matchesAccess(api), !source.session.isLocked, !Task.isCancelled,
              case .available = OriginalCheck.resolve(selected, found: fresh) else { return }
        func replace(in rows: inout [RemotePhoto]) -> Bool {
            guard let index = rows.firstIndex(where: { $0.id == selected.id }) else { return false }
            let old = rows[index]
            guard old.deletedAt == nil, old.isMissing == selected.isMissing,
                  old.revision == selected.revision, old.sourceVersion == selected.sourceVersion,
                  case .available(let updated) = OriginalCheck.resolve(old, found: fresh) else { return false }
            var verified = updated
            verified.isFavorite = old.isFavorite
            rows[index] = verified
            return true
        }
        let updated = replace(in: &remote)
        var favoriteUpdated = false
        if var window = favoritePage, replace(in: &window.photos) {
            favoritePage = window
            favoriteUpdated = true
        }
        guard updated || favoriteUpdated else { return }
        addition = nil
        revision += 1
        if updated && canSaveRemote { await cache?.snapshot(remote, first: newerCount) }
    }

    func applyScannedIdentities(_ confirmed: [Int: RemotePhoto]) async -> Int {
        var merged = Set<Int>()
        func patch(_ rows: inout [RemotePhoto]) {
            for i in rows.indices {
                let row = rows[i]
                guard let checked = confirmed[row.id], let updated = row.fillingDigest(from: checked) else { continue }
                rows[i] = updated
                merged.insert(row.id)
            }
        }
        patch(&remote)
        if var window = favoritePage {
            patch(&window.photos)
            favoritePage = window
        }
        guard !merged.isEmpty else { return 0 }
        addition = nil
        revision += 1
        if canSaveRemote { await cache?.snapshot(remote, first: newerCount) }
        return merged.count
    }

    private(set) var catalog: WallCatalog?
    private(set) var addition: (base: Int, items: [RemotePhoto])?
    var wallOrder = WallOrder(rawValue: UserDefaults.standard.string(forKey: "wall.order") ?? "") ?? .capture {
        didSet { UserDefaults.standard.set(wallOrder.rawValue, forKey: "wall.order") }
    }
    var localVersion = 0
    private(set) var version = 0
    @ObservationIgnored private var remoteRefresh: (version: Int, window: Int, api: GalleryAPI, order: WallOrder, task: Task<Void, Never>)?
    @ObservationIgnored private var verifiedJumpVersion: Int?
    private var windowRequest = 0
    private let fingerprints = FingerprintCache()
    private var fingerprintWrite = 0
    var keys = [String: LocalFingerprint]()
    private(set) var fingerprintIssue: String?
    private var analysisFingerprintsStored = false
    var hasFingerprints: Bool { analysisFingerprintsStored || fingerprintIssue != nil }

    func persistFingerprints() async {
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

    var matchTask: Task<Void, Never>?
    @ObservationIgnored private var snapshotBase: LocalSnapshot?
    var localOffsets: [String: Int]? {
        guard snapshotBase?.photos.count == local.count else { return nil }
        return snapshotBase?.offsets
    }
    func localAsset(for id: String) -> PHAsset? {
        guard let base = snapshotBase,
              let index = base.offsets[id],
              index < base.assets.count else { return nil }
        let asset = base.assets.object(at: index)
        return asset.localIdentifier == id ? asset : nil
    }
    @ObservationIgnored private var snapshotScope: GalleryReceipts.Source?
    @ObservationIgnored private var snapshotAuthorization: PHAuthorizationStatus?
    @ObservationIgnored private var events = [PHChange]()
    @ObservationIgnored private var pendingReceipts = TransferGalleryChanges()
    @ObservationIgnored private var refreshTicket = 0
    private var observer: PhotoLibraryObserver?
    private var changeTask: Task<Void, Never>?
    var visibleScope: UUID? { api?.session.scope }

    init() {
        restoreProfilesIfNeeded()
    }

    static func transferScope(_ work: UploadModel) -> GalleryReceipts.Source {
        GalleryReceipts.Source(endpoint: CredentialStore.loadEndpoint(), queueEndpoint: work.queueEndpoint,
                               serverId: work.serverStatus?.serverId, targetId: work.serverStatus?.targetId)
    }

    func scheduleRefresh(work: UploadModel, change: PHChange? = nil, receipts: TransferGalleryChanges = .init()) {
        refreshTicket &+= 1
        if let change {
            if events.count < 32 { events.append(change) }
            else { events.removeAll(); snapshotBase = nil }
        } else if !receipts.hasReceipts {
            pendingReceipts.invalidate()
        }
        pendingReceipts.merge(receipts)
        changeTask?.cancel()
        changeTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard let self, !Task.isCancelled,
                  !self.events.isEmpty || self.pendingReceipts.hasReceipts || self.snapshotBase == nil else { return }
            await self.refreshLocal(work: work, scope: Self.transferScope(work), incremental: true)
        }
    }

    func resumeLocal(work: UploadModel, scope: GalleryReceipts.Source) async {
        // Limited access may have changed even if the authorization enum did not.
        let permission = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard permission == .authorized, status == permission, snapshotAuthorization == permission, observer != nil, localReady,
              snapshotScope == scope, snapshotBase != nil, !pendingReceipts.reloadReceipts, !receiptsIncomplete else {
            await refreshLocal(work: work, scope: scope)
            return
        }
        if (!events.isEmpty || pendingReceipts.hasReceipts) && !loadingLocal {
            await refreshLocal(work: work, scope: scope, incremental: true)
        }
    }

    func refreshLocal(work: UploadModel, scope: GalleryReceipts.Source, request: Bool = false, incremental: Bool = false,
                      retryReceipts: Bool = true) async {
        receiptRetry?.cancel()
        receiptRetry = nil
        localVersion += 1
        let current = localVersion
        if request { _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite) }
        guard current == localVersion else { return }
        status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        work.authStatus = status
        guard canRead else {
            PhoneMedia.invalidateAssets()
            ThumbnailMemoryCache.shared.clearAll()
            analysis.stop(pause: false)
            intelligence.revokeLocal()
            review.suspend()
            localGeneration += 1
            localReady = true
            matchTask?.cancel()
            observer = nil
            events.removeAll(); snapshotBase = nil; snapshotScope = nil; snapshotAuthorization = nil
            pendingReceipts = .init()
            receiptsIncomplete = false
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
        let receipts = pendingReceipts
        let ticket = refreshTicket
        let previous = snapshotScope == scope ? snapshotBase : nil
        let canApply = incremental && !receipts.reloadReceipts && !receiptsIncomplete &&
            (!changes.isEmpty || receipts.hasReceipts) && status == .authorized && snapshotAuthorization == status
        var base = canApply ? previous : nil
        // Fingerprints can be warmed independently of the Photos fetch result.
        base?.photos = local
        base?.keys = keys
        let startedAtWrite = fingerprintWrite
        let (loaded, receiptsOnly) = await Task.detached(priority: .userInitiated) { [base, fingerprints] in
            if let patched = base?.updating(changes, receipts: receipts, transfers: transfers, scope: scope) {
                return (patched, changes.isEmpty)
            }
            let index = await fingerprints.read()
            return (LocalSnapshot.read(scope: scope, transfers: transfers, index: index, previous: previous), false)
        }.value
        guard current == localVersion else { return }
        guard !Task.isCancelled, ticket == refreshTicket else { loadingLocal = false; return }
        guard Self.transferScope(work) == scope else {
            loadingLocal = false
            scheduleRefresh(work: work)
            return
        }
        if PHPhotoLibrary.authorizationStatus(for: .readWrite) != status {
            await refreshLocal(work: work, scope: scope)
            return
        }
        events.removeFirst(min(changes.count, events.count))
        pendingReceipts = .init()
        // Do not overwrite matches completed while PhotoKit was reading. A
        // removed item or a new revision cannot inherit the earlier fingerprint.
        var snapshot = loaded
        if matchTask != nil || startedAtWrite != fingerprintWrite {
            LocalFingerprint.merge(keys, into: &snapshot.photos, offsets: snapshot.offsets, keys: &snapshot.keys)
        }
        snapshotBase = snapshot
        snapshotScope = scope
        snapshotAuthorization = status
        receiptsIncomplete = !snapshot.receiptsComplete
        if receiptsOnly {
            // The PhotoKit membership, albums and local analysis are unchanged.
            local = snapshot.photos
            keys = snapshot.keys
            loadingLocal = false
            revision += 1
            return
        }
        if receiptsIncomplete && retryReceipts && scope != .unresolved {
            receiptRetry = Task { [weak self, weak work] in
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                guard let self, let work, !Task.isCancelled, self.localVersion == current,
                      Self.transferScope(work) == scope, UIApplication.shared.applicationState == .active else { return }
                self.receiptRetry = nil
                await self.refreshLocal(work: work, scope: scope, retryReceipts: false)
            }
        }
        PhoneMedia.invalidateAssets()
        if status == .limited { ThumbnailMemoryCache.shared.clearAll() }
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
        if hasUnlockedFolders {
            LibrarySpotlight.sync(localAlbums: localAlbums, nasAlbums: [], people: [], scope: nil)
        } else {
            LibrarySpotlight.sync(localAlbums: localAlbums, nasAlbums: albums, people: discovery.people, scope: visibleScope)
        }
        revision += 1
        // Also persist an empty limited selection and unpaired-device refreshes.
        await persistFingerprints()
    }

    func refreshForForeground() async {
        guard !Task.isCancelled else { return }
        let source = api
        let before = version
        if api?.session.alternateOrigin != nil {
            _ = await resolveActiveOriginIfNeeded()
        }
        guard !Task.isCancelled, source?.session.scope == api?.session.scope else { return }
        await renewIfNeeded()
        guard !Task.isCancelled else { return }
        // Resuming a download captures the current API. Wait for any cookie
        // rotation, but don't block an ordinary resume on a wall request.
        downloads.foreground()
        // Installing a new session already refreshes its wall. A switch,
        // relock or newer explicit refresh also supersedes this foreground event.
        guard let source, !source.session.isLocked, before == version,
              source.session.scope == api?.session.scope,
              source.unlockEpoch == api?.unlockEpoch else { return }
        if let active = remoteRefresh, active.version == version, active.api.matchesAccess(api),
           active.order == wallOrder, !active.task.isCancelled {
            await active.task.value
            return
        }
        guard !signingIn else { return }
        await refreshRemote()
    }

    func setCache(_ enabled: Bool) async {
        guard let cache, let scope = api?.session.scope else { return }
        guard OfflineFiles.privacyReview(scope) == nil else { return }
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

    func resetRemoteForProfileChange() {
        PiPRegistry.shared.stopAll()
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
        collectionsRevision += 1
        revision += 1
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
        guard OfflineFiles.privacyReview(session.scope) == nil else { return false }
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
        collectionsRevision += 1
        revision += 1
        return true
    }

    func refreshRemote() async {
        guard let api, !Task.isCancelled else { return }
        // Explicit reloads (including completed edits) always start a new
        // generation. Only a matching foreground event can join this one.
        version += 1
        let current = version
        let order = wallOrder
        let request = windowRequest
        loadingRemote = true
        let task = Task { @MainActor in
            await self.loadRemote(api, order: order, current: current)
        }
        remoteRefresh = (current, request, api, order, task)
        defer {
            if remoteRefresh?.version == current { remoteRefresh = nil }
            if version == current && request == windowRequest { loadingRemote = false }
        }
        await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    }

    private func reviewOfflineAccess(_ source: GalleryAPI, ticket: String, revision: Int) async throws {
        let scope = source.session.scope
        func isCurrent() -> Bool {
            !Task.isCancelled && revision == version && source.matchesAccess(api) && OfflineFiles.privacyReview(scope) == ticket
        }
        try await cache?.retireForPrivacyChange()
        guard isCurrent() else { throw CancellationError() }
        let ids = try await OfflineFiles.shared.pendingReviewIDs(scope)
        if !ids.isEmpty {
            guard isCurrent() else { throw CancellationError() }
            // Validate without the temporary unlock, even if another folder is open.
            let allowed = try await GalleryAPI(session: source.session).selection()
            guard isCurrent() else { throw CancellationError() }
            try await OfflineFiles.shared.prune(inaccessible: ids.subtracting(allowed.ids), scope: scope)
        }
        guard isCurrent() else { throw CancellationError() }
        UserDefaults.standard.removeObject(forKey: OfflineFiles.privacyReviewKey(scope))
        cache = GalleryCache(scope: scope, enabled: cacheEnabled)
        downloads.attach(self)
        await reloadOffline()
    }

    private func loadRemote(_ api: GalleryAPI, order: WallOrder, current: Int, allowFailover: Bool = true) async {
        func isCurrent() -> Bool {
            !Task.isCancelled && current == version && api.matchesAccess(self.api)
        }
        guard isCurrent() else { return }
        do {
            if let ticket = OfflineFiles.privacyReview(api.session.scope) {
                try await reviewOfflineAccess(api, ticket: ticket, revision: current)
                guard isCurrent() else { return }
            }
            let saved = restoredScope != api.session.scope ? WallBookmark.remote(scope: api.session.scope) :
                (newerCount > 0 ? remote.dropFirst(min(96, max(0, remote.count - 1))).first?.id : nil)
            var index = try await api.wallCatalog(order: order, anchor: saved)
            guard isCurrent(), order == wallOrder else { return }
            let range = index.near(index.anchor)
            let batch = try await api.window(index, range: range)
            guard isCurrent(), order == wallOrder else { return }
            // A date jump can finish while this refresh is reading the default
            // window. Keep the user's position only if the NAS confirmed the
            // same catalog, including its privacy rules. Legacy galleries
            // also need a freshly fetched window for those IDs.
            let ownsWindow = remoteRefresh?.window == windowRequest
            let sameRevision = index.revision?.isEmpty == false && catalog?.revision == index.revision
            let sameLegacy = verifiedJumpVersion == current && index.legacy != nil && catalog?.legacy == index.legacy
            let keepPosition = !ownsWindow && catalog?.order == index.order && (sameRevision || sameLegacy)
            restoredScope = api.session.scope
            remoteAccess = api.unlockEpoch
            if !keepPosition {
                index.loaded = range
                trashedIDs.subtract(batch.map(\.id))
                remote = batch; catalog = index; more = index.total - range.upperBound
                invalidateFavorites()
                addition = nil
                if index.order != wallOrder { wallOrder = index.order }
                offline = false; message = nil; revision += 1
                favorites.observed(batch)
            }
            let now = Date()
            lastLibraryUpdate[api.session.scope] = now
            UserDefaults.standard.set(now, forKey: "library.update." + api.session.scope.uuidString)
            // The new window is installed. Album and discovery requests no
            // longer own the pagination lock.
            if ownsWindow { loadingRemote = false }
            if canSaveRemote { await cache?.snapshot(remote, first: newerCount) }
            guard isCurrent() else { return }
            await loadCollections(api, current: current)
        } catch {
            guard isCurrent() else { return }
            if api.session.invalidated(by: error) { await forget(api.session, expired: true); return }
            if let networkError = error as? URLError, [.notConnectedToInternet, .timedOut, .cannotConnectToHost,
                    .cannotFindHost, .networkConnectionLost, .dnsLookupFailed].contains(networkError.code) {
                // A slower request for the default position cannot send a
                // newer, authenticated replacement window back to the cache.
                if verifiedJumpVersion == current, remoteAccess == api.unlockEpoch {
                    await loadCollections(api, current: current)
                    return
                }
                if allowFailover, api.session.alternateOrigin != nil,
                   await resolveActiveOriginIfNeeded(),
                   let switched = self.api,
                   switched.session.scope == api.session.scope,
                   switched.session.effectiveOrigin != api.session.effectiveOrigin {
                    await loadRemote(switched, order: order, current: current, allowFailover: false)
                    return
                }
                let cached = await cache?.snapshot() ?? []
                guard isCurrent() else { return }
                offline = true
                remote = cached.filter { !trashedIDs.contains($0.id) }
                let available = cached.isEmpty ? String(localized: "仍可浏览本机照片。") : String(localized: "正在显示上次缓存的预览。")
                message = TransferRules.connectionError(networkError) + " " + available
            } else {
                remote = []; message = TransferRules.connectionError(error)
                // Preserve the last known-good snapshot on a transient service/decoding failure.
                if case GalleryError.access = error { await cache?.snapshot([]) }
            }
            guard isCurrent() else { return }
            invalidateFavorites()
            catalog = nil; addition = nil; more = 0; albums = []; folders = []; discovery = Discovery()
            collectionsRevision += 1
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
        // readWindow takes over pagination immediately. Leave the refresh
        // running to verify access and load folders for the current version.
        await readWindow(index, index.near(target), replace: true)
    }

    private func readWindow(_ index: WallCatalog, _ range: Range<Int>, replace: Bool) async {
        guard let api else { return }
        windowRequest += 1
        let current = version, request = windowRequest
        loadingRemote = true
        defer { if version == current && request == windowRequest { loadingRemote = false } }
        func isCurrent() -> Bool {
            guard current == version, request == windowRequest, !Task.isCancelled,
                  api.matchesAccess(self.api), let live = wallIndex(index.favorites) else { return false }
            return live.loaded == index.loaded && live.revision == index.revision &&
                live.order == index.order && live.legacy == index.legacy
        }
        do {
            let batch = try await api.window(index, range: range)
            guard isCurrent() else { return }
            trashedIDs.subtract(batch.map(\.id))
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
            if replace {
                verifiedJumpVersion = current
                remoteAccess = api.unlockEpoch
            }
            addition = additive ? (revision, batch) : nil
            more = index.total - window.catalog.loaded.upperBound
            revision += 1
            guard canSaveRemote else { return }
            if replace { await cache?.snapshot(remote, first: range.lowerBound) }
            else {
                await cache?.extend(batch, page: range, prior: index.loaded, keeping: window.catalog.loaded, fallback: remote)
            }
        } catch GalleryError.unavailable(409) {
            if isCurrent() { await refreshRemote() }
        } catch {
            guard isCurrent() else { return }
            message = TransferRules.connectionError(error)
            await handle(error, scope: api.session.scope)
        }
    }

    private func loadCollections(_ api: GalleryAPI, current: Int) async {
        async let tree: FolderTree? = try? api.get("folder-albums/tree")
        async let sets: AlbumTree? = try? api.get("albums")
        async let people: Discovery.People? = try? api.get("people")
        async let places: Discovery.Places? = try? api.get("timeline/locations")
        async let memories: Discovery.Memories? = try? api.get("timeline/memories", ["allPhotosView": "1"])
        let (f, a, p, l, m) = await (tree, sets, people, places, memories)
        guard !Task.isCancelled, version == current, api.matchesAccess(self.api) else { return }
        folders = f?.libraries.flatMap { $0.links(0) } ?? []
        folderVersion = f == nil ? nil : current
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
        if hasUnlockedFolders {
            LibrarySpotlight.sync(localAlbums: localAlbums, nasAlbums: [], people: [], scope: nil)
        } else {
            LibrarySpotlight.sync(localAlbums: localAlbums, nasAlbums: albums, people: discovery.people, scope: visibleScope)
        }
        collectionsRevision += 1
    }
}
