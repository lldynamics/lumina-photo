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
    @ObservedObject private var work = TransferAutomation.shared.work
    @AppStorage("widget.photos.enabled") private var widgets = false
    @AppStorage("widget.photos.version") private var widgetVersion = 0
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    private var scope: String { GalleryStore.transferScope(work) }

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
                    .badge(work.failures.count)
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
                    .badge(work.failures.count)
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
            case "discover", "memories", "search":
                sidebarTool = nil
                store.tab = .discover
            case "backup":
                store.backupPage = .home
            case "albums":
                sidebarTool = nil
                albumID = nil
                store.tab = .albums
            case "photos":
                sidebarTool = nil
                store.tab = .photos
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
                await store.removeExpiredProfiles()
                await store.renewIfNeeded()
                store.downloads.foreground()
                TransferAutomation.shared.foreground()
                async let remote: Void = store.refreshRemote()
                await store.resumeLocal(work: work, scope: scope)
                await remote
            } else if scene == .background {
                store.downloads.enterBackground()
                TransferAutomation.shared.schedule()
            }
        }
        .onChange(of: scope) { _, _ in scheduleRefresh() }
        .onChange(of: work.cachedCount) { _, _ in if !work.running { scheduleRefresh() } }
        .onChange(of: work.running) { _, running in
            if !running {
                scheduleRefresh()
                if work.uploadedItemCount > 0 { Task { await store.refreshRemote() } }
            }
        }
    }

    private func scheduleRefresh() {
        store.scheduleRefresh(work: work, receipts: true)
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

private struct MatchSuggestion: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @SceneStorage("gallery.dismissedMatchScope") private var dismissed = ""
    @State private var overlap: UUID?
    @State private var confirming = false
    let scope: UUID

    var body: some View {
        let active = store.matching != nil || store.analysis.request == .match
        if dismissed != scope.uuidString {
            Group {
                if overlap == scope {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(store.matching ?? "本机与 NAS 可能有相同照片")
                                .font(.subheadline).foregroundStyle(.secondary)
                            Button(active ? "停止匹配" : "匹配原件，合并重复显示") {
                                if active { store.matchLocal() } else { confirming = true }
                            }
                            .frame(minHeight: 44)
                            .disabled(!active && (work.running || store.loadingLocal || store.analysis.request != .idle))
                            .accessibilityIdentifier("gallery.match")
                        }
                        Spacer()
                        Button { dismissed = scope.uuidString } label: {
                            Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
                        }.accessibilityLabel("关闭匹配建议")
                    }
                    .padding(.horizontal)
                    .alert("在本机比对原件？", isPresented: $confirming) {
                        Button("取消", role: .cancel) {}
                        Button("开始匹配") {
                            guard store.visibleScope == scope, !store.offline, !work.running,
                                  store.analysis.request == .idle, store.matching == nil else { return }
                            store.matchLocal()
                        }
                    } message: {
                        Text("仅合并指纹一致的照片显示，不删除或上传照片，也不下载 iCloud 原件。比对需要时间，NAS 会按需读取候选原件。")
                    }
                } else {
                    Color.clear.frame(height: 0).accessibilityHidden(true)
                }
            }
            .task(id: "\(store.revision)-\(active)") {
                guard !active else { return }
                guard let found = await WallComputation.run({ [local = store.local, remote = store.remote] in
                    GalleryItem.mayOverlap(local: local, remote: remote)
                }), store.visibleScope == scope else { return }
                overlap = found ? scope : nil
            }
        }
    }
}

private struct PhotosHome: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// Matches GalleryRoot: only the iPad regular layout replaces the tab bar with a sidebar.
    private var tablet: Bool { UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular }
    @EnvironmentObject private var work: UploadModel
    let request: () -> Void
    let refresh: () async -> Void
    @State private var grid = GridSnapshot()
    @State private var statusRows: (key: String, rows: [GalleryItem], problem: String?)?
    @State private var queueRefresh: Task<Void, Never>?
    @State private var queueTick = 0
    @State private var appliedQueue = -1
    @State private var showingTasks = false
    @State private var searching = false
    @State private var computing = false
    @State private var problem: String?
    @State private var retry = 0
    @State private var expandNotices = false
    @State private var lowDeviceSpace = false
    @AppStorage("gallery.backup.filter") private var filter = BackupFilter.all
    @AppStorage("gallery.last.source") private var savedSource = "全部"
    @AppStorage("gallery.favoriteOnly") private var favorites = false
    private var choice: WallFilter { .init(source: store.source, favorites: favorites, status: filter) }
    private var newer: Int { store.available(favorites, newer: true) }
    private var remaining: Int { store.available(favorites, newer: false) }
    private func clearFilters() { store.source = .all; favorites = false; filter = .all }
    private var order: WallOrder {
        store.source == .phone ? store.wallOrder : store.catalog?.order ?? store.wallOrder
    }
    private var sourceKey: String {
        "\(store.visibleScope?.uuidString ?? "")-\(store.offline)-\(store.revision)-\(store.insights.revision)-\(order.rawValue)-\(choice.bookmark)-\(store.offlineGeneration)-\(retry)"
    }
    private var queueGeneration: Int { filter.dependsOnQueue ? work.libraryGeneration : 0 }
    private var key: String { sourceKey + "-" + String(queueTick) }

    // Coalesce bursts without starving a continuously active queue. Never cancel a
    // structural refresh (including its favorites request) just to change a badge.
    private func scheduleQueueRefresh() {
        guard queueRefresh == nil, filter.dependsOnQueue, !computing, appliedQueue != queueGeneration else { return }
        queueRefresh = Task {
            do { try await Task.sleep(for: .milliseconds(450)) } catch { return }
            guard !Task.isCancelled else { return }
            queueRefresh = nil
            if !computing, filter.dependsOnQueue, appliedQueue != queueGeneration { queueTick &+= 1 }
        }
    }
    private var rows: [GalleryItem] { grid.items }

    private struct HomeNotice: Identifiable {
        let id: String
        let icon: String
        let text: String
        let tint: Color
    }

    private var notices: [HomeNotice] {
        var list = [HomeNotice]()
        if !work.failures.isEmpty || !work.failedReceiptIDs.isEmpty || !store.alerts.ingest.isEmpty {
            list.append(.init(id: "backup", icon: "exclamationmark.icloud", text: "有备份任务失败 · 查看并重试", tint: .red))
        }
        if let status = work.serverStatus, SpaceWarning.nas(primary: status.primaryFreeBytes,
                backup: status.backupMounted ? status.backupFreeBytes : nil, reserve: status.minFreeBytes) {
            list.append(.init(id: "nasSpace", icon: "externaldrive.badge.exclamationmark", text: "备份目标空间已到预留值 · 查看存储", tint: .orange))
        }
        if lowDeviceSpace {
            list.append(.init(id: "localSpace", icon: "internaldrive", text: "本机可用空间不足 1 GB · 查看建议", tint: .orange))
        }
        if let problem { list.append(.init(id: "problem", icon: "exclamationmark.triangle", text: problem + " · 点按重试", tint: .orange)) }
        if store.offline && choice.pagesNAS {
            list.append(.init(id: "message", icon: "wifi.slash", text: "NAS 离线 · 点按重新连接", tint: .orange))
        } else if let message = store.message, !store.offline {
            list.append(.init(id: "message", icon: "arrow.clockwise", text: message, tint: .orange))
        }
        if store.downloads.jobs.contains(where: { $0.phase == .failed }) {
            list.append(.init(id: "downloads", icon: "arrow.down.circle", text: "下载失败 · 查看任务", tint: .orange))
        }
        return list
    }

    @ViewBuilder private var noticeStrip: some View {
        let active = notices
        if !active.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    noticeAction(active[0])
                    Spacer(minLength: 4)
                    if active.count > 1 {
                        Button {
                            withAnimation(.snappy(duration: 0.22)) { expandNotices.toggle() }
                        } label: {
                            Text(expandNotices ? "收起" : "+\(active.count - 1)")
                                .font(.caption.weight(.semibold)).monospacedDigit()
                                .padding(.horizontal, 8).padding(.vertical, 3)
                                .background(.secondary.opacity(0.16), in: Capsule())
                        }.buttonStyle(.plain)
                    }
                }
                if expandNotices {
                    ForEach(active.dropFirst()) { item in noticeAction(item) }
                    if #unavailable(iOS 26), order == .added, store.source != .nas {
                        Text("此系统无法读取本机入库时间，缺失日期的项目归到日期未知。")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 7)
            .background(.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .padding(.horizontal, GalleryStyle.inset)
        }
    }

    @ViewBuilder private func noticeAction(_ item: HomeNotice) -> some View {
        switch item.id {
        case "problem":
            Button { retry += 1 } label: {
                Label(item.text, systemImage: item.icon).font(.caption.weight(.medium)).foregroundStyle(item.tint).lineLimit(1)
            }.buttonStyle(.plain)
        case "message":
            Button { Task { await refresh() } } label: {
                Label(item.text, systemImage: item.icon).font(.caption.weight(.medium)).foregroundStyle(item.tint).lineLimit(1)
            }.buttonStyle(.plain)
        case "backup", "nasSpace":
            Button {
                if item.id == "backup" { showingTasks = true } else { store.backupPage = .settings }
            } label: {
                Label(item.text, systemImage: item.icon).font(.caption.weight(.semibold)).foregroundStyle(item.tint)
            }.buttonStyle(.plain)
        case "localSpace":
            NavigationLink { SpacePanel() } label: {
                Label(item.text, systemImage: item.icon).font(.caption.weight(.medium)).foregroundStyle(item.tint)
            }.buttonStyle(.plain)
        case "downloads":
            NavigationLink { OfflinePage() } label: {
                Label(item.text, systemImage: item.icon).font(.caption.weight(.medium)).foregroundStyle(item.tint).lineLimit(1)
            }.buttonStyle(.plain)
        default:
            Label(item.text, systemImage: item.icon).font(.caption).foregroundStyle(item.tint).lineLimit(1)
        }
    }

    var body: some View {
        @Bindable var gallery = store
        GalleryWall(grid: grid, home: true, paging: viewerPaging, bulk: bulkSource, nextPage: remaining > 0 && choice.pagesNAS ? {
            Task { await store.loadMore(favorites: favorites) }
        } : nil) {
            if store.canRead || store.api != nil {
                PhotoFilters(source: $gallery.source, favorites: $favorites, filter: $filter)
            }
            if store.source == .all, store.canRead, !store.offline, let scope = store.visibleScope {
                MatchSuggestion(scope: scope).id(scope)
            }
            noticeStrip
            BackupStrip(suppressed: BackupAccessory.supported && !tablet) { store.backupPage = .home }
            if !store.canRead && store.source != .nas &&
                ((store.remote.isEmpty && store.savedOriginals.isEmpty) || store.source == .phone) {
                LibraryWelcome(request: request)
            } else if store.source == .nas && store.api == nil {
                ConnectPrompt()
            } else if rows.isEmpty {
                if computing || store.loadingLocal || store.loadingRemote { GridLoading() }
                else if problem != nil || store.message != nil {
                    ContentUnavailableView("暂时无法显示照片", systemImage: "exclamationmark.icloud",
                                           description: Text("请检查连接后重试，或切换到本机。"))
                } else if choice.count > 0 {
                    ContentUnavailableView {
                        Label("当前范围没有符合条件的照片", systemImage: "line.3.horizontal.decrease.circle")
                    } description: {
                        Text(choice.pagesNAS && remaining > 0 ? "还有 NAS 照片未加载，可继续加载后查看。" : "试试其他来源或减少筛选条件。")
                    } actions: {
                        Button("显示全部照片", action: clearFilters).galleryPrimaryAction()
                    }
                } else {
                    ContentUnavailableView("还没有照片", systemImage: "photo.on.rectangle", description: Text("下拉刷新或选择其他来源。"))
                }
            }
            if store.status == .limited && store.source != .nas {
                PhotoAccessLink(text: "仅显示已授权的本机项目 · 管理权限")
            }
        } footer: {
            if choice.pagesNAS && remaining > 0 {
                Button("继续加载 NAS 照片 · 剩余 \(remaining) 项") { Task { await store.loadMore(favorites: favorites) } }
                    .buttonStyle(.bordered).disabled(store.loadingRemote)
            }
            if !rows.isEmpty {
                Text("已显示 \(rows.count) 项").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .animation(.snappy(duration: 0.22), value: choice.count)
        .navigationTitle("照片")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await refresh() }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                TaskCenterButton(presented: $showingTasks)
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                if !ExploreSearch.native || tablet {
                    Button("搜索", systemImage: "magnifyingglass") {
                        if ExploreSearch.native { store.openSearch() } else { searching = true }
                    }.keyboardShortcut("f")
                        .accessibilityIdentifier("gallery.search")
                }
                if store.canRead || store.api != nil {
                    PhotoFilterMenu(source: $gallery.source, favorites: $favorites, filter: $filter, order: order,
                                    newer: choice.pagesNAS ? newer : 0, legacy: store.catalog?.legacy != nil) {
                        Task { await store.loadNewer(favorites: favorites) }
                    }
                }
            }
        }
        .onChange(of: store.tab) { _, tab in if tab != .photos { searching = false } }
        .sheet(isPresented: $showingTasks) {
            NavigationStack {
                TaskCenter().toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("完成") { showingTasks = false } }
                }
            }
        }
        .sheet(isPresented: $searching) {
            NavigationStack {
                ExploreHome(searchOnly: true)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { searching = false } } }
            }
        }
        .onAppear {
            let saved = WallFilter(savedSource: savedSource, favorites: favorites, status: filter)
            if savedSource == "收藏" { favorites = true; savedSource = PhotoSource.all.rawValue }
            if saved.source != .nas || store.api != nil { store.source = saved.source }
        }
        .onChange(of: store.source) { _, source in savedSource = source.rawValue }
        .onChange(of: queueGeneration) { _, _ in scheduleQueueRefresh() }
        .onDisappear { queueRefresh?.cancel(); queueRefresh = nil }
        .task(id: store.retentionDate) {
            let free = await Task.detached(priority: .utility) {
                (try? URL.applicationSupportDirectory.resourceValues(forKeys: [.volumeAvailableCapacityKey]))?
                    .volumeAvailableCapacity.map(Int64.init)
            }.value
            if !Task.isCancelled { lowDeviceSpace = SpaceWarning.phone(free) }
        }
        .task(id: key) { if !viewerLoading { await rebuildWall() } }
    }

    @State private var viewerLoading = false

    private var bulkSource: SelectionSource {
        let limited = store.offline && choice.pagesNAS
        let name = [choice.source.title, favorites ? "收藏" : "", filter == .all ? "" : filter.label,
                    order.label, limited ? "仅离线可检索范围" : ""].filter { !$0.isEmpty }.joined(separator: " · ")
        return SelectionSource(title: name) { span, progress in
            let scope = store.visibleScope, key = sourceKey
            let selection = choice, sort = order, local = store.local
            guard problem == nil || limited else { throw TransferError.unavailable }
            if selection.pagesNAS && !store.offline, let api = store.api {
                guard let catalog = store.wallIndex(selection.favorites), catalog.order == sort else {
                    throw TransferError.unavailable
                }
                let range = selection.status == .all ? span : SelectionSpan(.all, start: .now, end: .now)
                let remote = try await api.complete(catalog, span: range, progress: progress)
                guard scope == store.visibleScope, key == sourceKey,
                      store.wallIndex(selection.favorites)?.revision == catalog.revision else { throw GalleryError.invalid }
                let states = filter.dependsOnQueue ? work.libraryQueue : [:], saved = store.savedOriginals
                guard let items = await WallComputation.run({
                    let merged = try GalleryItem.combined(local: local, remote: remote, sort: false, check: Task.checkCancellation)
                    let filtered = try WallComputation.select(merged, filter: selection, queue: states, saved: saved)
                    let selection = try span.filter(filtered, order: sort, wall: true)
                    return WallFeed.build(selection, order: sort, phone: false, records: [:], catalog: nil).items
                }) else { throw CancellationError() }
                guard scope == store.visibleScope, key == sourceKey else { throw GalleryError.invalid }
                return items
            }
            let items = rows
            return try await Task.detached { try span.filter(items, order: sort, phone: selection.source == .phone, wall: true) }.value
        }
    }

    private var viewerPaging: ViewerPaging {
        ViewerPaging(snapshot: { grid }, available: { previous in
            choice.pagesNAS && !store.offline && (previous ? newer : remaining) > 0
        }, load: { previous in
            let original = choice
            viewerLoading = true
            defer { viewerLoading = false }
            await store.extend(newer: previous, favorites: original.favorites)
            guard original == choice, !Task.isCancelled else { return }
            // A full-screen cover can suspend the wall's .task. Publish the
            // same grid explicitly so the viewer stays live while covered.
            if grid.feed?.revision != store.revision { await rebuildWall() }
        })
    }

    private func rebuildWall() async {
        computing = true
        defer {
            if !Task.isCancelled {
                computing = false
                scheduleQueueRefresh()
            }
        }
        let inputKey = sourceKey
        if statusRows?.key != inputKey { statusRows = nil }
        let cached = statusRows
        problem = cached?.problem
        let selection = choice, order = self.order
        let position = WallBookmark.key(scope: store.visibleScope, source: selection.source, filter: filter, favorites: favorites)
            + (order == .capture ? "" : "." + order.rawValue)
        if grid.position != position && !rows.isEmpty { grid = GridSnapshot() }
        let local = store.local
        var remote = store.remote
        if cached == nil && (store.offline || filter == .saved) {
            let saved = store.savedOriginals
            let seen = Set(remote.map(\.id))
            remote += saved.values.filter { !seen.contains($0.id) && (filter == .saved || !store.trashedIDs.contains($0.id)) }
        }
        if cached == nil && selection.favorites && selection.pagesNAS, let api = store.api {
            if store.offline { problem = "离线中，仅显示缓存的收藏" }
            else {
                do {
                    let anchor = UserDefaults.standard.object(forKey: position + ".remote") as? Int
                    try await store.prepareFavorites(order: order, anchor: anchor)
                    guard !Task.isCancelled, api.session.scope == store.visibleScope else { return }
                    remote = store.wallRows(true)
                } catch {
                    guard !Task.isCancelled else { return }
                    await store.handle(error, scope: api.session.scope)
                    problem = "NAS 收藏未完整加载"
                }
            }
        }
        guard inputKey == sourceKey, !Task.isCancelled else { return }
        let generation = queueGeneration
        let states = filter.dependsOnQueue ? work.libraryQueue : [:]
        let saved = store.savedOriginals
        let tail = Set(store.wallRows(favorites).suffix(42).map(\.id))
        let records = store.insights.records, version = store.revision
        let info = store.insights.revision
        let online = selection.pagesNAS && selection.status == .all ? store.wallIndex(favorites) : nil
        let addition = favorites ? nil : store.addition, old = grid.position == position ? grid.feed : nil
        let previousGrid = grid
        let result = await WallComputation.run { [remote] in
            let delta: [RemotePhoto]?
            if let addition, let old, online != nil, old.revision == addition.base, version == addition.base + 1,
               old.insightVersion == info, old.canExtend(addition.items) { delta = addition.items }
            else { delta = nil }
            let all: [GalleryItem]
            if let cached { all = cached.rows }
            else if let delta { all = delta.map { GalleryItem(local: nil, remote: $0) } }
            else {
                // WallFeed already sorts NAS and combined days using the chosen order.
                all = try GalleryItem.combined(local: local, remote: remote, sort: selection.source == .phone,
                                               check: Task.checkCancellation)
            }
            let rows = try WallComputation.select(all, filter: selection, queue: states, saved: saved)
            if cached != nil, rows.count == previousGrid.items.count,
               rows.allSatisfy({ !Task.isCancelled && previousGrid.index[$0.id] != nil }) {
                return (previousGrid, all)
            }
            try Task.checkCancellation()
            var feed = WallFeed.build(rows, order: order, phone: selection.source == .phone, records: records,
                                      catalog: online, previous: delta == nil ? nil : old,
                                      allLocal: online == nil ? nil : local)
            feed.revision = version
            feed.insightVersion = info
            let next = try GridSnapshot(feed.items, position: position, tail: tail, feed: feed, check: Task.checkCancellation)
            return (next, all)
        }
        guard let result, !Task.isCancelled, inputKey == sourceKey else { return }
        if result.0.revision != grid.revision { grid = result.0 }
        if selection.status.dependsOnQueue && cached == nil { statusRows = (inputKey, result.1, problem) }
        appliedQueue = generation
    }
}

/// iOS 26: a search field attached to the search tab's navigation stack docks in the tab bar while the search-role
/// tab is selected. Explore reads the query and submissions back from the store.
private struct TabSearch: ViewModifier {
    @Bindable var store: GalleryStore
    @FocusState private var focused: Bool
    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content
                .searchable(text: $store.exploreQuery, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("日期、场景、图片中的文字"))
                .searchFocused($focused)
                .onSubmit(of: .search) { store.exploreSubmitTick &+= 1 }
                .onChange(of: store.pendingSearchFocus, initial: true) { _, pending in
                    guard pending else { return }
                    store.pendingSearchFocus = false
                    Task { @MainActor in
                        // Let the tab switch settle before activating the field.
                        try? await Task.sleep(for: .milliseconds(250))
                        focused = true
                    }
                }
        } else { content }
    }
}

private struct LibraryWelcome: View {
    @Environment(GalleryStore.self) private var store
    let request: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            ZStack {
                RoundedRectangle(cornerRadius: 18).fill(.teal.opacity(0.15)).frame(width: 102, height: 83)
                    .rotationEffect(.degrees(-15)).offset(x: -12, y: -6)
                Image(systemName: "photo.fill")
                    .font(.system(size: 88, weight: .regular))
                    .foregroundStyle(.linearGradient(colors: [.mint, .teal, .indigo], startPoint: .topLeading, endPoint: .bottomTrailing))
                    .rotationEffect(.degrees(8))
            }.accessibilityHidden(true).padding(.bottom, 12)
            Text("把回忆放在一起").font(.title2.bold())
            Text("查看本机和 NAS 里的照片与视频。\n你可以只允许访问选中的照片。")
                .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
            if store.status == .notDetermined {
                Button(action: request) { Label("选择可查看的照片", systemImage: "photo.on.rectangle") }
                    .galleryPrimaryAction().controlSize(.large).padding(.top, 8)
            } else { PhotoAccessLink(text: "在设置中允许照片访问") }
            if store.api == nil {
                NavigationLink("连接 NAS 相册") { NASManager() }.padding(.vertical, 6)
            }
        }
        .frame(maxWidth: .infinity).padding(.horizontal).padding(.top, 56)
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
    @Environment(GalleryStore.self) private var store

    private var markers: some View {
        let favorite = store.favoriteState(for: item)
        return HStack(spacing: 4) {
            if favorite.liked || favorite.partial { Image(systemName: favorite.symbol) }
            if item.live { Image(systemName: "livephoto") }
            if let badge = item.rawBadge, !item.video {
                ViewThatFits(in: .horizontal) {
                    Text(badge)
                        .font(.system(size: 9, weight: .bold))
                        .padding(.horizontal, 4).padding(.vertical, 1)
                        .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 3, style: .continuous))
                        .fixedSize()
                    Color.clear.frame(width: 0, height: 0)
                }
            }
            if item.video {
                Spacer(minLength: 0)
                ViewThatFits(in: .horizontal) {
                    Text(item.wallDuration).monospacedDigit().fixedSize()
                    Image(systemName: "play.fill")
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    var body: some View {
        GalleryImage(item: item)
            .overlay {
                // Wash selected tiles so the choice reads at a glance, not only from the small check.
                if selected == true { Color.white.opacity(0.22).allowsHitTesting(false) }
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
    @State private var problem: String?

    var body: some View {
        GalleryWall(grid: grid, album: link, paging: ViewerPaging(snapshot: { grid }, available: { previous in
            guard let page else { return false }
            return previous ? page.start > 0 : page.remaining > 0
        }, load: { previous in await load(more: true, newer: previous) }), bulk: SelectionSource(title: link.title + " · 拍摄时间") { span, progress in
            guard !loading, problem == nil else { throw TransferError.unavailable }
            if let page {
                guard let api = store.api, !store.offline else { throw TransferError.unavailable }
                let all = try await api.complete(page, progress: progress)
                guard store.visibleScope == api.session.scope else { throw GalleryError.expired }
                return try await Task.detached { [local = store.local, link] in
                    try span.filter(link.gallery(local: local, remote: all))
                }.value
            }
            return try await Task.detached { [rows] in try span.filter(rows) }.value
        }, nextPage: (page?.remaining ?? 0) > 0 ? {
            if !loading { Task { await load(more: true) } }
        } : nil) {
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
        if more && loading { return }
        loading = true; problem = nil
        defer { loading = false }
        let api = store.api
        do {
            if let rule = link.smart {
                let topics = Dictionary(uniqueKeysWithValues: store.intelligence.localTopics.map { ($0.topic, $0.link.members ?? []) })
                let membership = try await AlbumMembership.resolve(store.localAlbums, needed: PhotoQuery(rule.search.text).conditions.needsAlbums)
                let result = await Task.detached { [local = store.local, remote = store.remote, index = store.insights.records] in
                    let ids = rule.matches(local, topics: topics, index: index, membership: membership)
                    return GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { ids.contains($0.id) })
                }.value
                try Task.checkCancellation()
                grid = result
            } else if let ids = link.members {
                let snapshot = await Task.detached { [local = store.local, remote = store.remote] in
                    GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { ids.contains($0.id) })
                }.value
                try Task.checkCancellation()
                grid = snapshot
            } else if let subset = link.subset, link.filter.isEmpty {
                let snapshot = await Task.detached { [local = store.local, remote = store.remote] in
                    GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { item in
                        item.local.map { subset.includes($0) } ?? false
                    })
                }.value
                try Task.checkCancellation()
                grid = snapshot
            } else if let id = link.localID {
                let ids = await Task.detached {
                    guard let album = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [id], options: nil).firstObject else { return Set<String>() }
                    let assets = PHAsset.fetchAssets(in: album, options: UploadModel.mediaFetchOptions(kind: .all, dateRange: .all))
                    var ids = Set<String>()
                    assets.enumerateObjects { asset, _, _ in ids.insert(asset.localIdentifier) }
                    return ids
                }.value
                try Task.checkCancellation()
                let snapshot = await Task.detached { [local = store.local, remote = store.remote] in
                    GridSnapshot(GalleryItem.merged(local: local, remote: remote).filter { ids.contains($0.local?.id ?? "") })
                }.value
                try Task.checkCancellation()
                grid = snapshot
            } else if let preview = link.preview {
                grid = GridSnapshot(preview.filter { !store.trashedIDs.contains($0.id) }.map { GalleryItem(local: nil, remote: $0) })
            } else if let api {
                var next: GalleryPage
                if more, let page { next = page }
                else if let ids = link.ids { next = GalleryPage(ids: ids, filter: [:]) }
                else { next = try await api.selection(link.filter) }
                if !more {
                    let key = "wall." + (store.visibleScope?.uuidString ?? "device") + ".album." + link.id
                    next.center(on: UserDefaults.standard.object(forKey: key + ".remote") as? Int)
                }
                let request = newer ? next.newer : next
                let batch = try await api.items(request)
                try Task.checkCancellation()
                guard store.api?.session.scope == api.session.scope else { return }
                let photos = try next.merge(batch, with: more ? rows.compactMap(\.remote) : [], newer: newer)
                let snapshot = await Task.detached { [local = store.local, link] in
                    GridSnapshot(link.gallery(local: local, remote: photos))
                }.value
                try Task.checkCancellation()
                guard store.api?.session == api.session else { return }
                page = next
                grid = snapshot
            } else { page = nil; grid = GridSnapshot() }
        } catch {
            if Task.isCancelled { return }
            problem = error.localizedDescription
            if !more { page = nil; grid = GridSnapshot() }
            if let api { await store.handle(error, scope: api.session.scope) }
        }
    }
}

private struct AccountBackupSection: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @ObservedObject private var automation = TransferAutomation.shared
    @AppStorage(CredentialStore.endpointKey) private var receiver = ""

    var body: some View {
        Section {
            Button { store.backupPage = .home } label: {
                HStack(spacing: 12) {
                    BackupRing(size: 36, idleSymbol: "icloud.and.arrow.up")
                    VStack(alignment: .leading, spacing: 2) {
                        Text("照片备份").font(.headline).foregroundStyle(Color(uiColor: .label))
                        Text(receiver.isEmpty
                             ? "未配对接收端"
                             : work.results.isEmpty
                             ? automation.phase.rawValue
                             : "\(automation.phase.rawValue) · 已核验 \(work.confirmedCount)/\(work.results.count)")
                            .font(.caption)
                            .foregroundStyle(Color(uiColor: .secondaryLabel))
                            .lineLimit(1)
                    }
                    Spacer()
                    if receiver.isEmpty { Text("去配对").font(.subheadline).foregroundStyle(.tint) }
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                }
                .padding(.vertical, 2)
                .contentShape(Rectangle())
            }
            .accessibilityIdentifier("account.backup")
            if !receiver.isEmpty {
                BackupConnection(work: work, fallback: "等待连接")
            }
            if !automation.pendingShares.isEmpty {
                Button { store.backupPage = .home } label: {
                    HStack {
                        Label("系统分享待确认", systemImage: "square.and.arrow.down.on.square")
                            .foregroundStyle(.teal)
                        Spacer()
                        Text("\(automation.pendingShares.count) 项")
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(.secondary)
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                    }
                }
            }
            if work.running || !work.queue.isEmpty || !work.failures.isEmpty {
                Button { store.backupPage = .queue } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("任务与回执", systemImage: "list.bullet")
                        if work.running && work.progressTotal > 0 {
                            ProgressView(value: Double(work.progressDone), total: Double(work.progressTotal)) {
                                Text("正在备份 \(work.progressDone) / \(work.progressTotal)").monospacedDigit()
                            }
                        } else if work.running {
                            ProgressView("正在备份")
                        } else if !work.queue.isEmpty {
                            Text("队列 \(work.queue.count) 项").foregroundStyle(.secondary)
                        }
                        if !work.failures.isEmpty {
                            Text("\(work.failures.count) 项失败，查看并重试").foregroundStyle(.orange)
                        }
                    }
                }
                .accessibilityIdentifier("account.backup.tasks")
            }
        }
    }
}

private struct AccountHome: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    let request: () -> Void
    @State private var confirmMatch = false
    @State private var nasManager = false
    @State private var syncing = false
    #if targetEnvironment(simulator)
    @State private var previewPage: String?
    #endif
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system

    var body: some View {
        Form {
            AccountBackupSection()
            Section {
                ConnectionSummary(showsReceiver: false)
                if store.api == nil, let locked = store.profiles.active, locked.isLocked {
                    ExpiryNotice(session: locked)
                }
                Button(store.api == nil ? "连接 NAS 相册" : "管理 NAS 与连接诊断", systemImage: "externaldrive.connected.to.line.below") { nasManager = true }
                if let api = store.api {
                    NavigationLink {
                        NASControlCenterView()
                    } label: {
                        Label("NAS 服务端控制台", systemImage: "server.rack")
                    }
                    Button("跨设备同步", systemImage: "arrow.triangle.2.circlepath") { syncing = true }
                    NavigationLink("下载与离线相册") { OfflinePage().id(store.visibleScope) }
                    ExpiryNotice(session: api.session)
                    Toggle("离线保留预览", isOn: Binding(get: { store.cacheEnabled },
                                                    set: { value in Task { await store.setCache(value) } }))
                }
                if let message = store.message { Text(message).font(.footnote).foregroundStyle(.secondary) }
            } header: { Text("NAS 相册") } footer: {
                Text(store.api == nil ? "「连接 NAS」可识别相册地址和备份配对码。浏览和备份分别授权。" :
                     "开启后在本机保留已加载的列表和看过的缩略图，离线时可能显示上次的内容。关闭会清除离线预览。")
            }
            Section("日常管理") {
                NavigationLink { TaskCenter() } label: { Label("待处理中心", systemImage: "tray.full") }
                NavigationLink { TrashView() } label: { Label("回收站", systemImage: "trash") }
            }
            Section("本机照片") {
                if store.canRead {
                    LabeledContent("可访问项目", value: "\(store.local.count)")
                    PhotoAccessLink(text: "管理系统照片权限")
                    Button(store.matching == nil ? "匹配本机与 NAS 原件" : "停止匹配") {
                        if store.matching != nil { store.matchLocal() } else { confirmMatch = true }
                    }.disabled(store.matching == nil && (work.running || store.loadingLocal))
                    if let info = store.matching ?? store.matchResult { Text(info).font(.footnote).foregroundStyle(.secondary) }
                } else if store.status == .notDetermined {
                    Button("允许查看本机照片", action: request)
                } else { PhotoAccessLink(text: "在设置中允许照片访问") }
            }
            PhotoWidgetSettings()
            Section("图库与空间") {
                NavigationLink { OrganizationCenter() } label: { Label("整理工作台", systemImage: "sparkles.rectangle.stack") }
                NavigationLink { SpacePanel() } label: { Label("空间与释放", systemImage: "internaldrive") }
                if let free = work.serverStatus?.primaryFreeBytes { LabeledContent("NAS 可用空间", value: formatByteSize(free)) }
                if let free = work.serverStatus?.backupFreeBytes { LabeledContent("独立备份可用空间", value: formatByteSize(free)) }
            }
            Section("设置") {
                NavigationLink { AppearanceSettings() } label: {
                    LabeledContent {
                        Text(appearance.rawValue)
                    } label: { Label("外观与显示", systemImage: "paintbrush") }
                }
                NavigationLink { StatusLegend() } label: { Label("照片状态标记说明", systemImage: "questionmark.circle") }
            }
        }
        .navigationTitle("我的")
        .galleryOLEDBackground()
        .navigationDestination(isPresented: $nasManager) { NASManager() }
        .navigationDestination(isPresented: $syncing) { SyncSettings().id(store.visibleScope) }
        #if targetEnvironment(simulator)
        .navigationDestination(item: $previewPage) { page in
            if page == "appearance" { AppearanceSettings() } else { StatusLegend() }
        }
        #endif
        #if targetEnvironment(simulator)
        .onAppear {
            switch ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] {
            case "nas": nasManager = true
            case "sync": syncing = true
            case "appearance": previewPage = "appearance"
            case "legend": previewPage = "legend"
            default: break
            }
        }
        #endif
        .alert("在本机比对原件？", isPresented: $confirmMatch) {
            Button("取消", role: .cancel) {}
            Button("开始匹配") { store.matchLocal() }
        } message: {
            Text("逐项计算本机原件指纹，不上传照片或下载 iCloud 原件。对已加载且大小相符的候选照片，NAS 会按需读取原件补算指纹。")
        }
    }
}

/// Low-frequency display preferences, moved off the main 「我的」 list.
private struct AppearanceSettings: View {
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    @AppStorage("gallery.tileSpacing") private var spacingStyle = GridSpacingStyle.standard
    @AppStorage("gallery.tileRadius") private var cornerStyle = TileCornerStyle.sharp
    @AppStorage("gallery.hdrDisplay") private var hdrDisplay = true
    var body: some View {
        Form {
            Section {
                Picker("外观模式", selection: $appearance) {
                    ForEach(AppearanceMode.allCases) { Text($0.rawValue).tag($0) }
                }
            } footer: { Text("「深色（纯黑 OLED）」在 OLED 屏幕上更省电，也更能衬托照片。") }
            Section("照片墙") {
                Picker("间距", selection: $spacingStyle) {
                    ForEach(GridSpacingStyle.allCases) { Text($0.rawValue).tag($0) }
                }
                Picker("缩略图边角", selection: $cornerStyle) {
                    ForEach(TileCornerStyle.allCases) { Text($0.rawValue).tag($0) }
                }
            }
            Section {
                Toggle("HDR 高动态范围显示", isOn: $hdrDisplay)
            } footer: { Text("关闭后按标准动态范围显示 HDR 照片和视频。") }
        }
        .navigationTitle("外观与显示").navigationBarTitleDisplayMode(.inline)
        .galleryOLEDBackground()
    }
}

private struct StatusLegend: View {
    var body: some View {
        List {
            Section {
                ForEach([LibrarySignal.phone, .waiting, .paused, .sending, .uploaded, .verified, .matched, .nas, .offline, .failed, .missing], id: \.self) { signal in
                    Label { Text(signal.rawValue) } icon: { StatusGlyph(state: signal) }
                }
            } footer: {
                Text("点按照片角标或大图下方的状态，可核对原件位置、上传回执与独立备份。")
            }
        }
        .navigationTitle("照片状态标记").navigationBarTitleDisplayMode(.inline)
        .galleryOLEDBackground()
    }
}

#Preview("首次打开") {
    LibraryWelcome(request: {}).environment(GalleryStore())
}
