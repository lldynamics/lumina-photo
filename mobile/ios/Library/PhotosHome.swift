import Combine
import CoreSpotlight
import UIKit

import SwiftUI
import Photos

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

struct PhotosHome: View {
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
    private var nextPage: (@MainActor () async -> Void)? {
        guard remaining > 0, choice.pagesNAS else { return nil }
        return { await store.loadMore(favorites: favorites) }
    }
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
        if store.receiptsIncomplete && store.source != .nas {
            let message = GalleryStore.transferScope(work) == .unresolved
                ? "备份目标未核实 · 检查接收端" : "部分备份回执读取失败 · 重新读取"
            list.append(.init(id: "receipts", icon: "exclamationmark.icloud", text: message, tint: .orange))
        }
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
            let tone = active[0].tint
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    noticeAction(active[0])
                    Spacer(minLength: 4)
                    if active.count > 1 {
                        Button {
                            withAnimation(.snappy(duration: 0.22)) { expandNotices.toggle() }
                        } label: {
                            Text(expandNotices ? "收起" : "+\(active.count - 1)")
                                .font(.caption.weight(.semibold)).monospacedDigit()
                                .padding(.horizontal, 9).padding(.vertical, 4)
                                .background(tone.opacity(0.18), in: Capsule())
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
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(tone.opacity(0.11), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .strokeBorder(tone.opacity(0.24), lineWidth: 0.5)
            }
            .padding(.horizontal, GalleryStyle.inset)
        }
    }

    private func noticeLabel(_ item: HomeNotice, bold: Bool = false, chevron: Bool = false) -> some View {
        HStack(spacing: 6) {
            Label(item.text, systemImage: item.icon)
                .font(bold ? .caption.weight(.semibold) : .caption.weight(.medium))
                .foregroundStyle(item.tint)
                .lineLimit(1)
            if chevron {
                Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(item.tint.opacity(0.75))
            }
        }
        .frame(minHeight: 34, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder private func noticeAction(_ item: HomeNotice) -> some View {
        switch item.id {
        case "receipts":
            Button {
                if GalleryStore.transferScope(work) == .unresolved { store.backupPage = .home }
                else { Task { await store.refreshLocal(work: work, scope: GalleryStore.transferScope(work)) } }
            } label: {
                noticeLabel(item, chevron: true)
            }.buttonStyle(.plain).disabled(store.loadingLocal)
        case "problem":
            Button { retry += 1 } label: {
                noticeLabel(item)
            }.buttonStyle(.plain)
        case "message":
            Button { Task { await refresh() } } label: {
                noticeLabel(item)
            }.buttonStyle(.plain)
        case "backup", "nasSpace":
            Button {
                if item.id == "backup" { showingTasks = true } else { store.backupPage = .settings }
            } label: {
                noticeLabel(item, bold: true, chevron: true)
            }.buttonStyle(.plain)
        case "localSpace":
            NavigationLink { SpacePanel() } label: {
                noticeLabel(item, chevron: true)
            }.buttonStyle(.plain)
        case "downloads":
            NavigationLink { OfflinePage() } label: {
                noticeLabel(item, chevron: true)
            }.buttonStyle(.plain)
        default:
            noticeLabel(item)
        }
    }

    var body: some View {
        @Bindable var gallery = store
        GalleryWall(grid: grid, home: true, paging: viewerPaging, bulk: bulkSource, nextPage: nextPage) {
            if store.canRead || store.api != nil {
                PhotoFilters(source: $gallery.source, favorites: $favorites, filter: $filter)
                    .animation(.snappy(duration: 0.22), value: choice.count)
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
                let values = try? URL.applicationSupportDirectory.resourceValues(forKeys: [
                    .volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey
                ])
                return values?.volumeAvailableCapacityForImportantUsage ?? values?.volumeAvailableCapacity.map(Int64.init)
            }.value
            if !Task.isCancelled { lowDeviceSpace = SpaceWarning.phone(free) }
        }
        .task(id: key) { if !viewerLoading { await rebuildWall() } }
    }

    @State private var viewerLoading = false
    @State private var computation = UUID()
    @State private var publishedKey: String?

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
                let remote = try await api.complete(catalog, span: span, matching: local,
                                                    source: selection.source, progress: progress)
                guard scope == store.visibleScope, key == sourceKey, api.matchesAccess(store.api),
                      store.wallIndex(selection.favorites)?.revision == catalog.revision else { throw GalleryError.invalid }
                let states = filter.dependsOnQueue ? work.libraryQueue : [:], saved = store.savedOriginals
                guard let items = await WallComputation.run({
                    let merged = try GalleryItem.combined(local: local, remote: remote, sort: false, check: Task.checkCancellation)
                    let filtered = try WallComputation.select(merged, filter: selection, queue: states, saved: saved)
                    let selection = try span.filter(filtered, order: sort, wall: true)
                    return WallFeed.build(selection, order: sort, phone: false, records: [:], catalog: nil).items
                }) else { throw CancellationError() }
                guard scope == store.visibleScope, key == sourceKey, api.matchesAccess(store.api) else { throw GalleryError.invalid }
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
            defer {
                viewerLoading = false
                if publishedKey != key || grid.feed?.revision != store.revision { queueTick &+= 1 }
            }
            await store.extend(newer: previous, favorites: original.favorites)
            guard original == choice, !Task.isCancelled else { return }
            // A full-screen cover can suspend the wall's .task. Publish the
            // same grid explicitly so the viewer stays live while covered.
            if grid.feed?.revision != store.revision { await rebuildWall() }
        })
    }

    private func rebuildWall() async {
        let job = UUID()
        computation = job
        computing = true
        defer {
            if job == computation {
                computing = false
                scheduleQueueRefresh()
            }
        }
        let inputKey = sourceKey
        let requestedKey = key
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
        guard let result, !Task.isCancelled, inputKey == sourceKey, job == computation else { return }
        if result.0.revision != grid.revision { grid = result.0 }
        publishedKey = requestedKey
        if selection.status.dependsOnQueue && cached == nil { statusRows = (inputKey, result.1, problem) }
        appliedQueue = generation
    }
}

/// iOS 26: a search field attached to the search tab's navigation stack docks in the tab bar while the search-role
/// tab is selected. Explore reads the query and submissions back from the store.
struct TabSearch: ViewModifier {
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
            Text("整理本机照片无需登录，可以只允许查看选中的照片。\n连接 NAS 可浏览家庭图库，备份需另行配对。")
                .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
            if store.status == .notDetermined {
                Button(action: request) { Label("选择可查看的照片", systemImage: "photo.on.rectangle") }
                    .galleryPrimaryAction().controlSize(.large).padding(.top, 8)
            } else { PhotoAccessLink(text: "在设置中允许照片访问") }
            if store.api == nil {
                NavigationLink("连接 NAS 相册") { NASManager() }.padding(.vertical, 6)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 24) { helpLinks }
                VStack(spacing: 4) { helpLinks }
            }.font(.subheadline)
        }
        .frame(maxWidth: .infinity).padding(.horizontal).padding(.top, 56)
    }

    @ViewBuilder private var helpLinks: some View {
        NavigationLink { LibraryGuide() } label: {
            Label("使用指南", systemImage: "book")
        }.frame(minHeight: 44).accessibilityIdentifier("welcome.guide")
        PrivacyPolicyLink().frame(minHeight: 44)
    }
}


#Preview("首次打开") {
    LibraryWelcome(request: {}).environment(GalleryStore())
}
