import Combine
import CoreSpotlight
import UIKit

@MainActor
private final class PrivacyCurtain: UIView {
    static func set(_ covered: Bool, scene: UIWindowScene) {
        for window in scene.windows {
            let existing = window.subviews.first { $0 is PrivacyCurtain }
            if !covered { existing?.removeFromSuperview(); continue }
            guard existing == nil, !window.isHidden else { continue }
            let cover = PrivacyCurtain(frame: window.bounds)
            cover.backgroundColor = .systemBackground
            cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            window.addSubview(cover)
        }
    }
}

extension View {
    func protectAppSnapshot() -> some View {
        onReceive(NotificationCenter.default.publisher(for: UIScene.willDeactivateNotification)) { event in
            if let scene = event.object as? UIWindowScene { PrivacyCurtain.set(true, scene: scene) }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIScene.didActivateNotification)) { event in
            if let scene = event.object as? UIWindowScene { PrivacyCurtain.set(false, scene: scene) }
        }
    }
}
import SwiftUI
import Photos

enum GalleryPalette {
    // A fixed fill for white text and symbols, including overlays on photos.
    static let actionFill = Color(red: 0.02, green: 0.43, blue: 0.44)
    static func accent(_ scheme: ColorScheme, contrast: ColorSchemeContrast) -> Color {
        if scheme == .dark { return Color(red: 0.35, green: 0.9, blue: 0.85) }
        if contrast == .increased { return Color(red: 0.0, green: 0.31, blue: 0.32) }
        return actionFill
    }
}

private struct GalleryTint: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    func body(content: Content) -> some View {
        content.tint(GalleryPalette.accent(scheme, contrast: contrast))
    }
}

@MainActor @Observable
final class UploadRootSummary {
    static let shared = UploadRootSummary(work: TransferAutomation.shared.work)
    var running = false
    var failureCount = 0
    var galleryRevision = 0
    var scope: GalleryReceipts.Source = .unpaired
    var queueStates = [String: QueueState]()
    private var cancellable: AnyCancellable?

    init(work: UploadModel) {
        sync(from: work)
        cancellable = work.objectWillChange.sink { [weak self, weak work] _ in
            Task { @MainActor in
                guard let self, let work else { return }
                self.sync(from: work)
            }
        }
    }

    private func sync(from work: UploadModel) {
        if running != work.running { running = work.running }
        let count = work.failures.count
        if failureCount != count { failureCount = count }
        if galleryRevision != work.galleryRevision { galleryRevision = work.galleryRevision }
        let nextScope = GalleryStore.transferScope(work)
        if scope != nextScope { scope = nextScope }
        let nextQueue = work.libraryQueue
        if queueStates != nextQueue { queueStates = nextQueue }
    }
}

struct GalleryRoot: View {
    @Environment(\.scenePhase) private var scene
    @State private var store = GalleryStore.shared
    @State private var albumID: String?
    @State private var sidebarTool: SidebarTool?
    @State private var spotlightAlbum: AlbumLink?
    private var selectedAlbum: AlbumLink? {
        guard let albumID else { return nil }
        return store.localAlbums.first { $0.id == albumID } ?? store.albums.first { $0.id == albumID } ??
            store.folders.first { $0.id == albumID && !$0.locked }
    }
    private let work = TransferAutomation.shared.work
    @State private var workSummary = UploadRootSummary.shared
    @AppStorage("widget.photos.enabled") private var widgets = false
    @AppStorage("widget.photos.version") private var widgetVersion = 0
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    private var scope: GalleryReceipts.Source { workSummary.scope }

    @Environment(\.horizontalSizeClass) private var sizeClass
    private var wide: Bool { UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular }

    private var photosPage: some View {
        NavigationStack {
            PhotosHome(request: { Task { await local(request: true) } }, refresh: { await refresh() })
        }.id("photos-" + (store.visibleScope?.uuidString ?? ""))
    }
    private var albumsPage: some View {
        NavigationStack { AlbumsHome() }.id("albums-" + (store.visibleScope?.uuidString ?? ""))
    }
    private var explorePage: some View {
        NavigationStack { ExploreHome() }
            // The search-role tab docks a field attached to its navigation stack in the tab bar.
            .modifier(TabSearch(store: store))
            .environment(\.exploreSearchHosted, ExploreSearch.native)
            .id("explore-" + (store.visibleScope?.uuidString ?? ""))
    }
    private var accountPage: some View {
        NavigationStack { AccountHome(request: { Task { await local(request: true) } }) }
    }

    @ViewBuilder private var pages: some View {
        @Bindable var gallery = store
        if #available(iOS 18, *) {
            TabView(selection: $gallery.tab) {
                Tab("照片", systemImage: "photo.on.rectangle.angled", value: GalleryTab.photos) { photosPage }
                Tab("相册", systemImage: "rectangle.stack", value: GalleryTab.albums) { albumsPage }
                    .badge(store.familyNews.count)
                // iOS 26 lifts the search role out of the bar and docks its search field at the bottom.
                Tab("探索", systemImage: "sparkle.magnifyingglass", value: GalleryTab.discover,
                    role: ExploreSearch.native ? TabRole.search : nil) { explorePage }
                Tab("我的", systemImage: "person.crop.circle", value: GalleryTab.account) { accountPage }
                    .badge(workSummary.failureCount)
            }
            .galleryTabBarMinimize()
            .modifier(BackupAccessory(open: { store.backupPage = .home }))
        } else {
            TabView(selection: $gallery.tab) {
                photosPage
                    .tabItem { Label("照片", systemImage: "photo.on.rectangle.angled") }.tag(GalleryTab.photos)
                albumsPage
                    .tabItem { Label("相册", systemImage: "rectangle.stack") }.tag(GalleryTab.albums)
                    .badge(store.familyNews.count)
                explorePage
                    .tabItem { Label("探索", systemImage: "sparkle.magnifyingglass") }.tag(GalleryTab.discover)
                accountPage
                    .tabItem { Label("我的", systemImage: "person.crop.circle") }.tag(GalleryTab.account)
                    .badge(workSummary.failureCount)
            }
        }
    }

    var body: some View {
        @Bindable var gallery = store
        Group {
            if wide {
                NavigationSplitView {
                    GallerySidebar(albumID: $albumID, tool: $sidebarTool)
                } detail: {
                    if let sidebarTool {
                        NavigationStack {
                            switch sidebarTool {
                            case .tags: TagsManagerView()
                            case .shares: SharesManagerView()
                            case .offline: OfflinePage().id(store.visibleScope)
                            case .serverControl: NASControlCenterView()
                            }
                        }.id("tool-\(sidebarTool.id)-\(store.visibleScope?.uuidString ?? "")")
                    } else {
                        switch store.tab {
                        case .photos:
                            NavigationStack {
                                PhotosHome(request: { Task { await local(request: true) } }, refresh: { await refresh() })
                            }.id(store.visibleScope)
                        case .albums:
                            NavigationStack {
                                if let album = selectedAlbum { AlbumPhotos(link: album).id(album.id) }
                                else { AlbumsHome() }
                            }.id(store.visibleScope)
                        case .discover: NavigationStack { ExploreHome() }.id(store.visibleScope)
                        case .account:
                            NavigationStack { AccountHome(request: { Task { await local(request: true) } }) }
                        }
                    }
                }
                .navigationSplitViewStyle(.balanced)
            } else { pages }
        }
        .id(store.visibleScope)
        .sheet(item: $gallery.backupPage) { TransferView(startAt: $0) }
        .sheet(item: $spotlightAlbum) { link in
            NavigationStack {
                AlbumPhotos(link: link)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { spotlightAlbum = nil } } }
            }
        }
        .onContinueUserActivity(CSSearchableItemActionType) { activity in
            guard let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
                  let album = LibrarySpotlight.resolveAlbum(identifier: id, store: store) else { return }
            spotlightAlbum = album
        }
        .onChange(of: store.commandRefreshTick) { _, _ in
            Task { await refresh() }
        }
        .onChange(of: store.tab) { _, tab in
            sidebarTool = nil
            if tab != .albums { albumID = nil }
        }
        .onChange(of: store.commandTabTick) { _, _ in
            sidebarTool = nil
            if store.tab == .albums { albumID = nil }
        }
        .onOpenURL { url in
            guard url.scheme == "luminagallery" else { return }
            switch url.host {
            case "search":
                sidebarTool = nil
                store.openSearch()
            case "memories":
                sidebarTool = nil
                store.openMemories()
            case "discover":
                store.backupPage = nil
                sidebarTool = nil
                store.selectTab(.discover)
            case "backup":
                store.backupPage = .home
            case "albums":
                store.backupPage = nil
                sidebarTool = nil
                albumID = nil
                store.selectTab(.albums)
            case "photos":
                store.backupPage = nil
                sidebarTool = nil
                store.selectTab(.photos)
            default: break
            }
        }
        .modifier(WidgetNavigation(store: store, enabled: widgets, version: widgetVersion))
        .id(store.relockID)
        .protectAppSnapshot()
        .onChange(of: store.relockID) { _, _ in spotlightAlbum = nil; albumID = nil }
        .onChange(of: scene) { _, phase in
            if phase == .background { store.backgroundPrivacyLock() }
        }
        .environment(store)
        .modifier(GalleryTint())
        #if targetEnvironment(simulator)
        .preferredColorScheme(ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "dark" ? .dark : appearance.colorScheme)
        #else
        .preferredColorScheme(appearance.colorScheme)
        #endif
        .environmentObject(work)
        .task {
            #if targetEnvironment(simulator)
            switch ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] {
            case "home": store.tab = .account; store.backupPage = .home
            case "upload": store.tab = .account; store.backupPage = .upload
            case "queue": store.tab = .account; store.backupPage = .queue
            case "settings": store.tab = .account; store.backupPage = .settings
            case "albums", "ledger", "travel", "year", "smart", "people", "insights", "private", "family", "space", "offline": store.tab = .albums
            case "explore", "search", "map", "topics", "story", "movie": store.tab = .discover
            case "account", "nas", "sync", "appearance", "legend": store.tab = .account
            case "searchfocus": store.openSearch()
            default: break
            }
            #endif
            PrivatePhotos.cleanInterruptedPlayback()
            cleanInterruptedGalleryTemp()
        }
        .task(id: scene == .background) {
            // The route to a private NAS can change while the app is in the background.
            guard scene != .background, !TransferAutomation.shared.userPreparing else { return }
            let endpoint = CredentialStore.loadEndpoint()
            if !endpoint.isEmpty && !TransferAutomation.shared.autoRunning {
                await work.testConnection(endpoint: endpoint, token: CredentialStore.loadToken())
            }
        }
        .task(id: "\(store.visibleScope?.uuidString ?? "")-\(scene == .active)") {
            guard scene == .active, let scope = store.visibleScope else { return }
            while !Task.isCancelled, store.visibleScope == scope {
                await store.refreshFamilyNews()
                do { try await Task.sleep(for: .seconds(90)) } catch { return }
            }
        }
        .task(id: store.api?.session) {
            guard store.api != nil else { return }
            store.downloads.attach(store)
            await store.reloadOffline()
        }
        .task(id: store.api?.session) {
            guard let session = store.api?.session, session.account != nil else { return }
            let delay = session.expires.timeIntervalSinceNow - 86400
            guard delay > 0 else { return } // Foreground handling covers the final day.
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard !Task.isCancelled, session == store.api?.session, scene == .active else { return }
            await store.renewIfNeeded()
        }
        .task(id: store.profiles.sessions) {
            // A slow renewal must never delay the lock for this or another NAS.
            let sessions = store.profiles.sessions
            await store.removeExpiredProfiles()
            let deadlines = sessions.filter { !$0.cookie.isEmpty }.map(\.expires)
            for deadline in Set(deadlines).sorted() where deadline > store.retentionDate {
                do { try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow))) } catch { return }
                guard !Task.isCancelled, sessions == store.profiles.sessions else { return }
                await store.removeExpiredProfiles()
            }
        }
        .task(id: store.revision) {
            let generation = store.revision
            let local = store.local, remote = store.remote
            let alerts = await Task.detached(priority: .utility) { LibraryAlerts(local: local, remote: remote) }.value
            if !Task.isCancelled, generation == store.revision { store.alerts = alerts }
        }
        .modifier(AnalysisLifecycle(store: store))
        .modifier(SyncLifecycle(store: store))
        .task(id: scene) {
            if scene == .active {
                TransferAutomation.shared.leaveBackground()
                await store.removeExpiredProfiles()
                guard !Task.isCancelled else { return }
                TransferAutomation.shared.foreground()
                async let remote: Void = store.refreshForForeground()
                await store.resumeLocal(work: work, scope: scope)
                await remote
            } else if scene == .background {
                store.downloads.enterBackground()
                TransferAutomation.shared.enterBackground()
            }
        }
        .onChange(of: scope) { _, _ in store.scheduleRefresh(work: work) }
        .onChange(of: workSummary.galleryRevision, initial: true) { _, _ in
            let changes = work.galleryChanges.take()
            if changes.hasReceipts { store.scheduleRefresh(work: work, receipts: changes) }
            if changes.remoteChanged { Task { await store.refreshRemote() } }
        }
    }

    private func local(request: Bool = false) async {
        await store.refreshLocal(work: work, scope: scope, request: request)
    }

    private func refresh() async {
        async let network: Void = store.refreshRemote()
        await local()
        await network
    }
}

struct PhotoAccessLink: View {
    @Environment(\.openURL) private var open
    let text: String
    var body: some View {
        Button(text) {
            if let url = URL(string: UIApplication.openSettingsURLString) { open(url) }
        }.font(.footnote).frame(minHeight: 44)
    }
}

struct ConnectPrompt: View {
    @Environment(GalleryStore.self) private var store
    var body: some View {
        ContentUnavailableView {
            Label("连接 NAS 相册", systemImage: "externaldrive.connected.to.line.below")
        } description: {
            Text("使用网页相册的账号，就能浏览图库、精选集和回忆。")
        } actions: {
            NavigationLink("前往登录") { NASManager() }.galleryPrimaryAction()
        }
    }
}

struct Tile: View {
    let item: GalleryItem
    let selected: Bool?
    var dense = false
    var cornerRadius: CGFloat = 0
    var precomputedFavorite: PhotoFavoriteState?
    @Environment(GalleryStore.self) private var store

    private var markers: some View {
        let favorite = precomputedFavorite ?? store.favoriteState(for: item)
        return HStack(spacing: 4) {
            if favorite.liked || favorite.partial { Image(systemName: favorite.symbol) }
            if item.live { Image(systemName: "livephoto") }
            if !dense, let badge = item.rawBadge, !item.video {
                Text(badge)
                    .font(.caption2.bold())
                    .minimumScaleFactor(0.75)
                    .padding(.horizontal, 4).padding(.vertical, 1)
                    .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 3, style: .continuous))
                    .fixedSize()
            }
            if item.video {
                Spacer(minLength: 0)
                if dense {
                    Image(systemName: "play.fill")
                } else {
                    Text(item.wallDuration).monospacedDigit().fixedSize()
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    var body: some View {
        GalleryImage(item: item)
            .overlay {
                // Wash selected tiles and frame with accent border so multi-selection reads on bright photos too.
                if selected == true {
                    Color.white.opacity(0.20).allowsHitTesting(false)
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(GalleryPalette.actionFill, lineWidth: 2.5)
                        .allowsHitTesting(false)
                }
            }
            .overlay(alignment: .topTrailing) {
                if let selected {
                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                        .font(.title3).foregroundStyle(.white, GalleryPalette.actionFill)
                        .background(.black.opacity(0.3), in: Circle()).shadow(radius: 1).padding(6)
                }
            }
            .overlay(alignment: .bottom) {
                markers.padding(5)
            }
            .font(.caption.weight(.semibold)).foregroundStyle(.white).shadow(color: .black.opacity(0.55), radius: 2)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .accessibilityHidden(true)
    }
}

struct AlbumPhotos: View {
    @Environment(GalleryStore.self) private var store
    let link: AlbumLink
    @State private var grid = GridSnapshot()
    private var rows: [GalleryItem] { grid.items }
    @State private var page: GalleryPage?
    @State private var loading = true
    @State private var generation = 0
    @State private var request: Task<Void, Never>?
    @State private var problem: String?

    private var nextPage: (@MainActor () async -> Void)? {
        guard (page?.remaining ?? 0) > 0 else { return nil }
        return { await load(more: true) }
    }

    var body: some View {
        GalleryWall(grid: grid, album: link.wallAlbum, paging: ViewerPaging(snapshot: { grid }, available: { previous in
            guard let page else { return false }
            return previous ? page.start > 0 : page.remaining > 0
        }, load: { previous in await load(more: true, newer: previous) }),
                    bulk: SelectionSource(title: (link.wallAlbum?.title ?? String(localized: "标签")) + " · 拍摄时间") { span, progress in
            guard !loading, problem == nil else { throw TransferError.unavailable }
            if let page {
                guard let api = store.api, !store.offline else { throw TransferError.unavailable }
                let all = try await api.complete(page, progress: progress)
                guard api.matchesAccess(store.api) else { throw GalleryError.expired }
                let selected = try await Task.detached { [local = store.local, link] in
                    try span.filter(link.gallery(local: local, remote: all))
                }.value
                guard api.matchesAccess(store.api) else { throw GalleryError.expired }
                return selected
            }
            return try await Task.detached { [rows] in try span.filter(rows) }.value
        }, nextPage: nextPage) {
            if let problem {
                ContentUnavailableView {
                    Label("无法打开相册", systemImage: "wifi.exclamationmark")
                } description: { Text(problem) } actions: {
                    Button("重试", systemImage: "arrow.clockwise") { Task { await load() } }
                        .galleryPrimaryAction().disabled(loading)
                }
            } else if rows.isEmpty {
                if loading { GridLoading() }
                else {
                    if link.id.hasPrefix("nas-filter-") {
                        ContentUnavailableView("没有符合条件的 NAS 项目", systemImage: "tray")
                    } else { ContentUnavailableView("相册为空", systemImage: "photo.stack",
                                           description: Text("请在照片页选择项目，再点“加入相册”。")) }
                }
            }
        } footer: {
            if loading && !rows.isEmpty { ProgressView("正在加载更多照片…").padding() }
            else if let page, page.start > 0 {
                Button("加载较新的 \(page.start) 项") { Task { await load(more: true, newer: true) } }
            }
            if !loading, let page, page.remaining > 0 {
                Button("继续加载 \(page.remaining) 项") { Task { await load(more: true) } }.padding()
            }
        }
        .navigationTitle(link.title).navigationBarTitleDisplayMode(.inline)
        .task(id: "\(store.revision)-\(link.smart == nil ? 0 : store.insights.revision)-\(link.smart == nil ? 0 : store.intelligence.completed)") { await load() }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in
            if link.smart != nil { Task { await load() } }
        }
        .refreshable { await load() }
    }

    private func load(more: Bool = false, newer: Bool = false) async {
        guard !Task.isCancelled, !(more && loading) else { return }
        request?.cancel()
        generation &+= 1
        let token = generation
        loading = true; problem = nil
        let task = Task { @MainActor in await fetch(more: more, newer: newer, token: token) }
        request = task
        await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
        if token == generation { loading = false; request = nil }
    }

    private func fetch(more: Bool, newer: Bool, token: Int) async {
        let api = store.api
        func isCurrent() -> Bool {
            token == generation && !Task.isCancelled && api?.session.scope == store.visibleScope &&
            api?.matchesAccess(store.api) != false
        }
        guard isCurrent() else { return }
        do {
            if let rule = link.smart {
                let topics = Dictionary(uniqueKeysWithValues: store.intelligence.localTopics.map { ($0.topic, $0.link.members ?? []) })
                let membership = try await AlbumMembership.resolve(store.localAlbums, needed: PhotoQuery(rule.search.text).conditions.needsAlbums)
                let result = await Task.detached { [local = store.local, remote = store.remote, index = store.insights.records] in
                    let ids = rule.matches(local, topics: topics, index: index, membership: membership)
                    return GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { ids.contains($0.id) })
                }.value
                guard isCurrent() else { return }
                grid = result
            } else if let ids = link.members {
                let snapshot = await Task.detached { [local = store.local, remote = store.remote] in
                    GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { ids.contains($0.id) })
                }.value
                guard isCurrent() else { return }
                grid = snapshot
            } else if let subset = link.subset, link.filter.isEmpty {
                let snapshot = await Task.detached { [local = store.local, remote = store.remote] in
                    GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { item in
                        item.local.map { subset.includes($0) } ?? false
                    })
                }.value
                guard isCurrent() else { return }
                grid = snapshot
            } else if let id = link.localID {
                let ids = await Task.detached {
                    guard let album = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [id], options: nil).firstObject else { return Set<String>() }
                    let assets = PHAsset.fetchAssets(in: album, options: UploadModel.mediaFetchOptions(kind: .all, dateRange: .all))
                    var ids = Set<String>()
                    assets.enumerateObjects { asset, _, _ in ids.insert(asset.localIdentifier) }
                    return ids
                }.value
                guard isCurrent() else { return }
                let snapshot = await Task.detached { [local = store.local, remote = store.remote] in
                    GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { ids.contains($0.local?.id ?? "") })
                }.value
                guard isCurrent() else { return }
                grid = snapshot
            } else if let preview = link.preview {
                grid = GridSnapshot(preview.filter { !store.trashedIDs.contains($0.id) }.map { GalleryItem(local: nil, remote: $0) })
            } else if let api {
                var next: GalleryPage
                if more, let page { next = page }
                else if let ids = link.ids { next = GalleryPage(ids: ids, filter: [:]) }
                else { next = try await api.selection(link.filter) }
                guard isCurrent() else { return }
                if !more, link.wallAlbum != nil {
                    let key = "wall." + (store.visibleScope?.uuidString ?? "device") + ".album." + link.id
                    next.center(on: UserDefaults.standard.object(forKey: key + ".remote") as? Int)
                }
                let request = newer ? next.newer : next
                let batch = try await api.items(request)
                guard isCurrent() else { return }
                let photos = try next.merge(batch, with: more ? rows.compactMap(\.remote) : [], newer: newer)
                let snapshot = await Task.detached { [local = store.local, link] in
                    GridSnapshot(link.gallery(local: local, remote: photos))
                }.value
                guard isCurrent() else { return }
                page = next
                grid = snapshot
            } else { page = nil; grid = GridSnapshot() }
        } catch {
            guard isCurrent() else { return }
            problem = error.localizedDescription
            if !more { page = nil; grid = GridSnapshot() }
            if let api { await store.handle(error, scope: api.session.scope) }
        }
    }
}
