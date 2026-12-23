import SwiftUI
import Photos

struct GridSnapshot: Sendable {
    static func distribute(_ count: Int, rows:[GalleryItem]) -> [[GalleryItem]] {
        var lanes = Array(repeating:[GalleryItem](),count:count)
        var heights = Array(repeating:CGFloat.zero,count:count)
        for item in rows {
            let lane = heights.indices.min { heights[$0] < heights[$1] } ?? 0
            lanes[lane].append(item)
            heights[lane] += 1 / item.aspect
        }
        return lanes
    }

    let revision = UUID()
    let items: [GalleryItem]
    let feed: WallFeed?
    let index: [String: Int]

    let position: String?
    let timeline: [TimelineDay]
    let byStamp: [String:WallPeriod]
    let byMonth: [String:WallPeriod]
    let rail: RailScale
    let firstNAS: Int?
    let lastNAS: Int?
    func day(at index: Int) -> TimelineDay? {
        var start = 0, end = timeline.count
        while start < end {
            let middle = (start + end)/2
            if timeline[middle].range.upperBound <= index { start = middle+1 }
            else { end = middle }
        }
        return start < timeline.count ? timeline[start] : nil
    }
    let dateRange: ClosedRange<Date>?
    let threshold: Int
    init(_ items: [GalleryItem] = [], position: String? = nil, tail: Set<Int> = [], feed: WallFeed? = nil) {
        self.init(items, position: position, tail: tail, feed: feed, check: {})
    }

    init(_ items: [GalleryItem], position: String?, tail: Set<Int>, feed: WallFeed?,
         check: () throws -> Void) rethrows {
        try check()
        self.feed = feed
        self.position = position
        timeline = feed?.days ?? []
        rail = RailScale(feed?.months ?? [])
        byStamp = Dictionary(uniqueKeysWithValues:(feed?.stops ?? []).map { ($0.id,$0) })
        byMonth = Dictionary(uniqueKeysWithValues:rail.periods.map { ($0.id,$0) })
        var nas: Int?, endNAS: Int?
        var lookup = [String: Int]()
        lookup.reserveCapacity(items.count)
        var boundary = max(0, items.count - 36)
        var first = Date.distantFuture, last = Date.distantPast
        for (index, item) in items.enumerated() {
            if index.isMultiple(of: 256) { try check() }
            if item.remote != nil { if nas == nil { nas = index }; endNAS = index }
            if lookup[item.id] == nil { lookup[item.id] = index }
            first = min(first, item.date)
            last = max(last, item.date)
            if let id = item.remote?.id, tail.contains(id) { boundary = min(index, boundary) }
        }
        dateRange = first <= last ? first...last : nil
        threshold = boundary
        self.items = items
        firstNAS = nas
        lastNAS = endNAS
        index = lookup
    }
}

extension Date {
    func wallLabel(_ scale: LibraryScale) -> String {
        if self < Date.distantPast.addingTimeInterval(86400) { return "日期未知" }
        switch scale {
        case .year: return formatted(.dateTime.year())
        case .month: return formatted(.dateTime.year().month())
        default: return formatted(.dateTime.year().month().day())
        }
    }
}

/// A masonry wall has multiple independent lazy stacks, so there is no single scroll-target layout.
private struct WallPosition: ViewModifier {
    let masonry: Bool
    @Binding var top: String?
    @Binding var scrolling: Bool
    let grouped: GridSnapshot?

    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            tracked(content).onScrollPhaseChange { _, phase in scrolling = phase.isScrolling }
        } else {
            tracked(content)
        }
    }

    @ViewBuilder private func tracked(_ content: Content) -> some View {
        if masonry { content }
        else if #available(iOS 18.0, *), let grouped {
            // Observe the visible photos without driving a second scroll during pinned-header jumps.
            content.onScrollTargetVisibilityChange(idType: String.self, threshold: 0.35) { ids in
                if let first = ids.compactMap({ grouped.index[$0] }).min() {
                    top = grouped.items[first].id
                }
            }
        } else { content.scrollPosition(id: $top, anchor: .top) }
    }
}

private enum WallEdge { case start }

private struct WallHeaderFrames: PreferenceKey {
    static let defaultValue = [String: CGRect]()
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

struct GalleryWall<Header: View, Footer: View>: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Namespace private var zoom
    @Namespace private var scalePill
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultipleWindows) private var multiwindow
    @AppStorage("gallery.tabletInspector") private var preferInspector = true
    @State private var configuredInspector = false
    @State private var inspectorFits = true
    @FocusState private var keyboard: Bool
    @State private var scale = LibraryScale.all
    @State private var periods = [Period]()
    @AppStorage("gallery.columns") private var columns = 3
    @AppStorage("gallery.masonry") private var useMasonry = false
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    @AppStorage("gallery.tileSpacing") private var spacingStyle = GridSpacingStyle.standard
    @AppStorage("gallery.tileRadius") private var cornerStyle = TileCornerStyle.sharp
    #if targetEnvironment(simulator)
    private let previewMasonry = ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "masonry"
    #endif
    private var masonry: Bool {
        #if targetEnvironment(simulator)
        return useMasonry || previewMasonry
        #else
        return useMasonry
        #endif
    }
    @AppStorage("gallery.backup.filter") private var backup = BackupFilter.all
    @AppStorage("gallery.favoriteOnly") private var favorites = false
    @AppStorage("gallery.groupDays") private var groupDays = true
    @State private var stops = [MonthStop]()
    @State private var calendarOpen = false
    @State private var calendarSelection: WallPeriod?
    @State private var pending: WallJump?
    @State private var back: WallJump?
    @State private var scaleOrigin: WallJump?
    @State private var summaryTarget: String?
    @State private var excerptSheet: WallExcerpt?
    @State private var expanded = Set<String>()
    @State private var rangeStart: String?
    @State private var lastTop = 0
    @State private var preheater = WallPreheater()
    @AppStorage("wall.fold") private var fold = true
    @AppStorage("wall.events") private var showEvents = true
    @AppStorage("wall.trips") private var showTrips = true
    // Tile and header geometry is read only by gestures and jump alignment, never to draw.
    // Keep it outside SwiftUI state: in selection mode every tile reports its frame on each
    // scroll step, and a @State write there re-evaluated the whole wall per frame.
    @State private var geometry = WallGeometry()
    private var frames: [String: CGRect] { geometry.tiles }
    private var headerFrames: [String: CGRect] { geometry.headers }
    @GestureState private var dragDirection: Axis?
    @State private var dragStart: Set<String>?
    @State private var box: CGRect?
    @State private var boxMode = false
    @State private var compact = false
    @State private var showAdd = false
    @State private var compare = false
    @State private var inspect = false
    @State private var ratingBusy = false
    @State private var ratingRevision = 0
    @State private var focusID: String?
    @State private var keyboardTarget: String?
    @State private var keyboardAnchor: String?
    @State private var keyboardBase = Set<String>()
    @State private var confirmDownload = false
    @State private var chooseDay = false
    @State private var rangeRequest: RangeRequest?
    @State private var acrossPages = [GalleryItem]()
    @State private var pinch = 1.0
    @State private var initialColumns: Int?
    @State private var restoredKey = ""
    @State private var restoredScaleKey = ""
    private var previewScale: LibraryScale? {
        #if targetEnvironment(simulator)
        switch ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] {
        case "years": return .year
        case "months": return .month
        case "days": return .day
        default: break
        }
        #endif
        return nil
    }
    @State private var dropTarget: AlbumLink?
    @State private var dropped: [GalleryItem] = []
    @State private var dropShelf = false
    @Environment(\.dynamicTypeSize) private var type
    private var positionKey: String {
        grid.position ?? "wall." + (store.visibleScope?.uuidString ?? "device") + ".album." + (album?.id ?? "temporary")
    }
    @State private var viewer: ViewerSelection?
    @State private var viewedID:String?
    @State private var scrollID: String?
    @State private var wallScrolling = false
    @State private var landingID: String?
    @State private var showingStart = true
    private var top: String? {
        get {
            guard let id = landingID ?? scrollID else { return nil }
            if grid.index[id] != nil { return id }
            return TimelineDay.photoID(for:id, stops:grid.byStamp, items:rows)
        }
        nonmutating set { landingID = nil; scrollID = newValue }
    }
    @State private var masonryEdge = CGFloat.zero
    @State private var laneRevision: UUID?
    @State private var laneJump: String?
    @State private var selecting = false
    @State private var chosen = Set<String>()
    @State private var actions = GalleryActions()
    @AppStorage("gallery.markers") private var marker = MarkerStyle.minimal
    @State private var statusItem: GalleryItem?
    @State private var removal: RemovalPlan?
    @State private var requested: UUID?
    @State private var confirmFavorites = false
    @State private var markFavorite = true
    @State private var compose = false
    @State private var batchEditing = false
    @State private var batchReceipt: BatchAdjustments?
    @State private var undoBatch = false
    @State private var batchDateOpen = false
    @State private var batchLocationOpen = false
    @State private var batchTagsOpen = false
    @State private var shareLinkTarget: ShareTarget?
    @State private var moveToFolderOpen = false
    @State private var confirmRemoveFromAlbum = false
    @State private var triageOpen = false
    @State private var hasPickDraft = false
    @State private var inspectorEditing: GalleryItem?
    @State private var vaultItems: [GalleryItem] = []
    @State private var vaultOpen = false
    @State private var jumpID: String?
    let grid: GridSnapshot
    var album: AlbumLink?
    var home = false
    var paging: ViewerPaging?
    var bulk: SelectionSource?
    var nextPage: (() -> Void)?
    var highlight: [String: OCRHit] = [:]
    var availability: [Int: OfflineAvailability] = [:]
    @ViewBuilder let header: () -> Header
    @ViewBuilder let footer: () -> Footer

    private var rows: [GalleryItem] { grid.items }
    private var emptyPickScope: String? {
        guard home && rows.isEmpty && !triageOpen && !selecting else { return nil }
        return store.visibleScope?.uuidString ?? "device"
    }
    private var canResumePicks: Bool {
        hasPickDraft || (store.api != nil && store.api?.session.role != "viewer" && !store.offline)
    }
    private var topDate: Date? {
        guard let top, let i = grid.index[top] else { return rows.first?.date }
        return rows[i].date
    }
    private var animation: Animation? { reduced ? nil : .snappy(duration: 0.27) }
    /// While a backup runs, iOS 26.1 shows its progress bar above the tab bar. Step the scale
    /// switch aside during scrolling so three floating layers don't stack over the photos.
    private var sharesBottom: Bool {
        home && work.running && BackupAccessory.supported
            && !(UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular)
    }

    var body: some View {
        wallWithSheets
            .task(id: emptyPickScope) {
                hasPickDraft = false
                guard emptyPickScope != nil else { return }
                let draft = try? await PickShelf.shared.position(store.visibleScope)
                if !Task.isCancelled { hasPickDraft = draft != nil }
            }
            .fullScreenCover(isPresented: $triageOpen) {
                let selection = selecting && !chosen.isEmpty
                let scope = album?.title ?? bulk?.title ?? (home ? store.source.title : "当前筛选")
                PhotoTriageSheet(items: selection ? selectedItems : rows, title: album?.title ?? "快速滑卡整理",
                                 rangeTitle: scope + (selection ? " · 已选项目" : " · 已载入项目"))
            }
            .fullScreenCover(item: $inspectorEditing) { PhotoStudio(item: $0) }
            .onChange(of: store.commandTriageTick) { _, _ in
                if home && viewer == nil { triageOpen = true }
            }
            .sheet(isPresented: $vaultOpen, onDismiss: { vaultItems = [] }) {
                QuickVaultImportSheet(items: vaultItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
            .confirmationDialog("从「\(album?.title ?? "此相册")」移出 \(chosen.count) 项？",
                                isPresented: $confirmRemoveFromAlbum, titleVisibility: .visible) {
                Button("移出相册（保留原件）", role: .destructive) {
                    guard let album else { return }
                    let targets = selectedItems
                    Task {
                        do {
                            try await AlbumMembershipActions.remove(targets, from: album, store: store)
                            actions.toast = GalleryToast("已移出 \(targets.count) 项")
                            finishSelection()
                        } catch { actions.message = error.localizedDescription }
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("仅从当前相册移除关联，不会删除手机或 NAS 中的照片原件。")
            }
            .fullScreenCover(isPresented:$compare) { PhotoCompare(photos:selectedItems) }
            .sheet(item: $rangeRequest) { request in
                RangeSelectionSheet(source: rangeSource, request: request) { result in
                    guard grid.revision == request.revision else { return }
                    resetKeyboardRange()
                    acrossPages = result
                    chosen = Set(result.map(\.id))
                    selecting = true
                }
            }
            .sheet(isPresented:$chooseDay,onDismiss:{ rangeStart = nil }) {
                if home {
                    WallDayPicker(days:grid.timeline,choose:{ range in
                        selecting = true; chosen.formUnion(rows[range].map(\.id))
                    },start:rangeStart)
                } else {
                    NavigationStack {
                        List(Period.make(rows, scale:.day)) { day in
                            Button("\(day.id.wallLabel(.day)) · \(day.range.count) 项") {
                                chosen.formUnion(rows[day.range].map(\.id)); chooseDay = false
                            }
                        }.navigationTitle("按日选择已加载的照片")
                        .toolbar { Button("取消") { chooseDay = false } }
                    }
                }
            }
            .confirmationDialog("保存到系统相册？", isPresented: $confirmDownload, titleVisibility: .visible) {
                Button("下载 \(available.downloads.count) 项并保存") { actions.download(available.downloads, store: store) }
                    .disabled(available.downloads.isEmpty)
            } message: {
                let skipped = max(0, chosen.count - available.downloads.count)
                Text((skipped > 0 ? "仅下载未匹配本机的 NAS 项目，跳过其他 \(skipped) 项。" : "") +
                     "若系统相册已有相同原件，保存后可能产生重复项。")
            }
            .task(id:grid.revision) {
                guard !home else { return }
                let remote = [String:Int]()
                let next = await Task.detached { [rows] in MonthStop.stops(rows, remote:remote) }.value
                if !Task.isCancelled { stops = next }
            }
            .safeAreaInset(edge: .bottom) {
                if selecting { selectionBar }
            }
            #if targetEnvironment(simulator)
            .onChange(of: rows.isEmpty, initial: true) { _, empty in
                guard !empty else { return }
                switch ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] {
                case "viewer", "info", "editor", "wipe":  viewer = ViewerSelection(id: rows[0].id, items: rows, index: 0)
                case "inspector": inspect = true; focusID = rows.first?.id
                case "batch": selecting = true; chosen = Set(rows.filter { !$0.video }.prefix(4).map(\.id)); batchEditing = chosen.count > 1
                case "compare": selecting = true; chosen = Set(rows.prefix(2).map(\.id)); compare = chosen.count == 2
                case "select": selecting = true; chosen = Set(rows.prefix(2).map(\.id))
                default: break
                }
            }
            #endif
            .task(id: PeriodKey(scale: scale, revision: grid.revision)) {
                let rows = rows, scale = scale
                if acrossPages.isEmpty { chosen = chosen.filter { grid.index[$0] != nil } }
                guard !home, scale != .all else { periods = []; return }
                let next = await Task.detached { Period.make(rows, scale: scale) }.value
                if !Task.isCancelled { periods = next }
            }
            .onChange(of: store.status) { _, _ in
                viewer = nil; cachedLanes = []; inspect = false; excerptSheet = nil; preheater.stop(); finishSelection()
            }
            .onChange(of: grid.revision) { _,_ in
                excerptSheet = nil
                if rangeRequest != nil || !acrossPages.isEmpty {
                    rangeRequest = nil
                    finishSelection()
                    actions.toast = GalleryToast("照片列表已更新，请重新核对选择范围", .info)
                }
            }
            .onChange(of: rows.isEmpty) { _, empty in if empty { finishSelection() } }
            .onChange(of: store.source) { _, _ in finishSelection(); top = nil; compact = false }
            .onChange(of: favorites) { _, _ in if home { finishSelection(); top = nil; compact = false } }
            .onChange(of: backup) { _, _ in if home { finishSelection(); top = nil; compact = false } }
            .fullScreenCover(item: $viewer) { selection in
                if #available(iOS 18, *), !reduced {
                    GalleryViewer(selection: selection, album: album, paging: paging, nativeZoomDismiss: true, moved: follow)
                        .presentationBackground(.clear)
                        .navigationTransition(.zoom(sourceID: viewedID ?? selection.id, in: zoom))
                } else {
                    GalleryViewer(selection: selection, album: album, paging: paging, moved: follow)
                        .presentationBackground(.clear)
                }
            }
            .confirmationDialog(markFavorite ? "加入收藏" : "取消收藏", isPresented: $confirmFavorites, titleVisibility: .visible) {
                if confirmFavorites {
                    let local = selectedItems.filter { $0.local != nil }
                    let nas = selectedItems.filter { $0.remote != nil && $0.remote?.isMissing != true }
                    if !local.isEmpty && !nas.isEmpty {
                        Button("两端 · 本机 \(local.count) 项、NAS \(nas.count) 项") {
                            actions.favorite(selectedItems, value: markFavorite, store: store, work: work, both: true)
                        }
                    }
                    if !local.isEmpty {
                        Button("仅本机 · \(local.count) 项") {
                            actions.favorite(local, value: markFavorite, store: store, work: work)
                        }
                    }
                    if !nas.isEmpty {
                        Button("仅 NAS · \(nas.count) 项") {
                            actions.favorite(nas, value: markFavorite, store: store, work: work, nas: true)
                        }
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("仅更新所选位置已有的照片。NAS 离线时将在重新连接后核对原件并同步。")
            }
            .galleryPresentation(actions)
    }

    private var wallWithSheets: some View {
        wallCore
            .modifier(TabletImport(album: album, actions: actions))
            .onChange(of: grid.revision, initial: true) { _, _ in
                guard UIDevice.current.userInterfaceIdiom == .pad, sizeClass == .regular, home || album != nil else { return }
                if !configuredInspector && !rows.isEmpty {
                    configuredInspector = true
                    inspect = preferInspector
                }
                if let id = focusID, grid.index[id] != nil { return }
                focusID = rows.first?.id
            }
            .onChange(of: sizeClass) { _, next in
                if next == .compact { inspect = false }
                else if configuredInspector { inspect = preferInspector }
            }
            .toolbar { controls }
            .toolbar(compact && !rows.isEmpty && !selecting && home && !inspect && scale == .all && !type.isAccessibilitySize ? .hidden : .automatic, for:.navigationBar)
            .galleryLegacyBarBackground(.ultraThinMaterial)
            .toolbar(selecting ? .hidden : .automatic, for: .tabBar)
            .sensoryFeedback(.selection, trigger: chosen.count)
            .sensoryFeedback(.selection, trigger: columns)
            .removalSheet($removal, onChange: finishSelection)
            .sheet(item: $statusItem) { StatusSheet(item: $0) }
            .sheet(isPresented: $calendarOpen, onDismiss: {
                // Let the sheet finish restoring the wall layout before positioning the grid.
                guard let period = calendarSelection else { return }
                calendarSelection = nil
                navigate(period)
            }) {
                if let feed = grid.feed {
                    WallCalendar(feed:feed,mixed:mixed,jump:{ calendarSelection = $0 },year:String(currentStamp.prefix(4)))
                }
            }
            .sheet(item:$excerptSheet) { ExcerptSheet(excerpt:$0) }
            .onChange(of:positionKey) { _,_ in
                back = nil; pending = nil; expanded = []; calendarSelection = nil; calendarOpen = false
                scaleOrigin = nil; summaryTarget = nil; excerptSheet = nil
            }
            .safeAreaInset(edge:.top) {
                if dropShelf && sizeClass == .regular {
                    ScrollView(.horizontal) {
                        HStack {
                            Button { dropShelf = false } label: {
                                Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
                            }.accessibilityLabel("关闭相册拖放栏")
                            let online = store.api != nil && !store.offline
                            let targets = (store.localAlbums + store.albums + store.folders).filter { $0.acceptsDrop(online: online) }
                            Text(targets.isEmpty ? "暂无可拖入的位置" : "拖到相册或文件夹").font(.caption)
                            ForEach(targets) { album in
                                Label(album.title,systemImage: album.folderDestination ? "folder" : album.localID == nil ? "externaldrive" : "rectangle.stack")
                                    .padding(10).background(.teal.opacity(0.1),in:.capsule)
                                    .modifier(AlbumDropZone(album: album))
                            }
                        }.padding(.horizontal)
                    }.padding(.vertical,6).background(.thinMaterial)
                }
            }
            .onChange(of: store.albumDrop?.id) { _, _ in acceptDrop() }
            .sheet(item: $dropTarget, onDismiss: { dropped = [] }) { target in
                if target.folderDestination {
                    MoveToFolderSheet(items: dropped, onDone: { text in
                        actions.toast = GalleryToast(text, .info); finishSelection()
                    }, initialFolder: target)
                } else {
                    AlbumStudio(items: dropped, destination: target)
                }
            }
            .fullScreenCover(isPresented: $batchEditing, onDismiss: { undoBatch = batchReceipt != nil }) {
                BatchStudio(photos: available.stills) { batchReceipt = $0 }
            }
            .alert("已调整 \(batchReceipt?.count ?? 0) 张照片", isPresented: $undoBatch) {
                Button("完成", role: .cancel) { batchReceipt = nil }
                if let receipt = batchReceipt, receipt.count > 0 {
                    Button("撤销批量调整") {
                        do { try receipt.undo(); store.sync.track(available.stills); store.editGeneration += 1 }
                        catch { actions.message = error.localizedDescription }
                        batchReceipt = nil
                    }
                }
            }
            .sheet(isPresented: $compose) { CustomStory(items: available.stills, title: album?.title ?? "我的回忆") }
            .sheet(isPresented:$showAdd) { AlbumStudio(items:selectedItems) }
            .sheet(isPresented: $batchDateOpen) {
                BatchDateSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
            .sheet(isPresented: $batchLocationOpen) {
                BatchLocationSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
            .sheet(isPresented: $batchTagsOpen) {
                BatchTagAndRateSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                }
            }
            .sheet(item: $shareLinkTarget) { CreateShareLinkSheet(target: $0) }
            .sheet(isPresented: $moveToFolderOpen) {
                MoveToFolderSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
    }

    private var wallCore: some View {
        TabletInspector(visible: inspect && !rows.isEmpty && scale == .all, fits: $inspectorFits) { viewport in
            wallViewport(viewport)
        } inspector: {
            if let focusID, let i = grid.index[focusID] {
                inspectorPane(for: rows[i])
            } else { ContentUnavailableView("选择照片查看信息", systemImage: "sidebar.right") }
        }
    }

    private func wallViewport(_ viewport: CGSize) -> some View {
        ScrollViewReader { proxy in
            wallScroll(proxy: proxy, viewport: viewport)
                .overlay(alignment:.trailing) { navigationRail(proxy,height:viewport.height) }
                .overlay(alignment:.bottom) {
                    VStack(spacing: 8) {
                        if let back, !selecting && scale == .all {
                            Button { self.back = nil; move(back) } label: {
                                Label("返回刚才位置",systemImage:"arrow.uturn.backward")
                            }.buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
                        }
                        if !selecting && !rows.isEmpty && (!compact || scale != .all) && !(sharesBottom && wallScrolling && scale == .all) {
                            floatingScaleBar
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                        }
                    }
                    .padding(.bottom, 12)
                    .animation(reduced ? nil : .snappy(duration: 0.24), value: compact)
                    .animation(reduced ? nil : .snappy(duration: 0.24), value: sharesBottom && wallScrolling)
                    .animation(reduced ? nil : .snappy(duration: 0.24), value: back?.id)
                }
                .task(id:back?.id) {
                    guard back != nil else { return }
                    do { try await Task.sleep(for:.seconds(8)); back = nil } catch {}
                }
                .task(id:pending?.id) {
                    if let pending { await resolve(pending,proxy:proxy,viewport:viewport) }
                }
                .onChange(of:grid.revision) { _,_ in
                    if let pending {
                        self.pending = WallJump(stamp:pending.stamp,photo:pending.photo,offset:pending.offset,
                                                remoteID:pending.remoteID,point:pending.point,attempts:pending.attempts+1,atStart:pending.atStart)
                    }
                }
                .task(id: settledTop) { await preload(settledTop) }
                .onDisappear { preheater.stop() }
                .task(id: settledTop) { await savePosition() }
                .onChange(of: scale) { previous, next in
                    if home {
                        if previous == .all && next != .all {
                            if scaleOrigin == nil { scaleOrigin = bookmark() }
                            if summaryTarget == nil { summaryTarget = scaleOrigin?.stamp }
                        }
                        if next != .all, let key = summaryTarget {
                            let target = next == .year ? String(key.prefix(4)) : next == .month ? WallDate.month(key) : key
                            Task { @MainActor in await Task.yield(); proxy.scrollTo(target,anchor:.center) }
                        } else if next == .all {
                            if pending == nil { pending = scaleOrigin }
                            summaryTarget = nil; scaleOrigin = nil
                        }
                    }
                    if (home || album != nil) && previewScale == nil && restoredScaleKey == positionKey {
                        UserDefaults.standard.set(next.rawValue, forKey: positionKey + ".zoom")
                    }
                    if next == .all, let jumpID {
                        self.jumpID = nil
                        Task { @MainActor in
                            await Task.yield()
                            if grid.index[jumpID] != nil {
                                withAnimation(animation) { proxy.scrollTo(jumpID, anchor: .top) }
                            }
                        }
                    }
                }
        }
    }

    private func wallScroll(proxy: ScrollViewProxy, viewport: CGSize) -> some View {
        ScrollView {
            VStack(spacing: 10) {
                header()
                if !rows.isEmpty {
                    Color.clear.frame(height: 0)
                        .onGeometryChange(for: Bool.self) { geo in
                            geo.frame(in: .named("photoWall")).minY >= 0
                        } action: { showingStart = $0 }
                    if !home && !selecting, let paging, paging.available(true) {
                        Button("加载上一页", systemImage: "arrow.up") { Task { await paging.load(true) } }
                            .font(.footnote)
                    }
                    if scale != .all && home && !navigable && store.source != .phone && !favorites && store.more > 0 {
                        Button("已加载的时间段 · 继续加载 NAS 照片") { Task { await store.loadMore() } }
                            .font(.footnote).disabled(store.loadingRemote)
                    }
                    if home && !selecting && scale == .all && grid.feed?.order == .capture,
                       let anniversary = grid.feed?.anniversary {
                        Button { navigate(anniversary) } label: {
                            Label("往年今日 · " + WallDate.title(anniversary.id),systemImage:"clock.arrow.circlepath")
                                .font(.footnote.weight(.medium))
                                .padding(.horizontal, 12).padding(.vertical, 6)
                                .background(.secondary.opacity(0.1), in: Capsule())
                        }.buttonStyle(.plain)
                    }
                    if scale == .all {
                        if masonry || (home && groupDays) {
                            interactiveTiles(viewport)
                        } else {
                            LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                                Section { interactiveTiles(viewport) } header: {
                                    continuousHeader
                                }
                            }
                        }
                    } else if home { homeCards } else { summaries }
                }
                footer()
            }.padding(.vertical, 6).padding(.bottom, !selecting && !rows.isEmpty ? 54 : 0).id(WallEdge.start)
        }
        .background(appearance.isOLED ? Color.black : Color.clear)
        .safeAreaInset(edge: .top, spacing: 0) {
            // Keep the date pinned without nesting the lazy columns in another lazy stack.
            if masonry && scale == .all && !rows.isEmpty {
                continuousHeader.onGeometryChange(for: CGFloat.self) { geo in
                    geo.frame(in: .named("photoWall")).maxY
                } action: { masonryEdge = $0 }
            }
        }
        .scrollIndicators(showsTimeRail ? .hidden : .automatic, axes: .vertical)
        .modifier(WallPosition(masonry: masonry, top: $scrollID, scrolling: $wallScrolling,
                               grouped: home && groupDays ? grid : nil))
        .coordinateSpace(name: "photoWall")
        .simultaneousGesture(scale == .all && !selecting ? pinchGesture(viewport) : nil)
        .onPreferenceChange(WallHeaderFrames.self) { [geometry] in geometry.headers = $0 }
        .onPreferenceChange(TileFrames.self) { [geometry] in geometry.tiles = $0 }
        .overlay(alignment: .topLeading) {
            if let box {
                Rectangle().fill(.teal.opacity(0.16)).border(.teal)
                    .frame(width: box.width, height: box.height)
                    .offset(x: box.minX, y: box.minY).allowsHitTesting(false)
            }
        }
        .scrollDisabled(selecting && (boxMode || dragStart != nil))
        .simultaneousGesture(scale == .all && (selecting || (home && (landingID != nil || (!inspect && !type.isAccessibilitySize))))
                             ? wallGesture : nil)
        .onChange(of: dragDirection) { _, direction in
            if direction == nil { dragStart = nil; box = nil }
        }
        .onChange(of: grid.revision, initial: true) { _, _ in restorePosition(proxy) }
        .onChange(of: groupDays) { _, _ in landingID = nil }
        .onChange(of: masonry) { _, active in
            landingID = nil
            compact = false
            if active {
                if let top, top != rows.first?.id { laneJump = top }
            } else {
                laneJump = nil
                laneRevision = nil
            }
        }
        .onChange(of: laneRevision) { _, revision in
            guard revision == grid.revision, let target = laneJump else { return }
            laneJump = nil
            guard masonry, scale == .all, grid.index[target] != nil else { return }
            proxy.scrollTo(target, anchor: .top)
        }
        .onChange(of: viewer?.id) { previous, active in
            guard previous != nil, active == nil, let target = viewedID, grid.index[target] != nil else { return }
            if groupDays && home && !masonry, let i = grid.index[target], let day = grid.day(at: i) {
                move(WallJump(stamp: day.stamp, photo: target))
            } else { proxy.scrollTo(target, anchor: .center) }
        }
        .onChange(of: viewedID) { _, target in
            guard let target, scale == .all, grid.index[target] != nil else { return }
            proxy.scrollTo(target)
        }
        .onChange(of: keyboardTarget) { _, target in
            // Keep both ends of a short keyboard selection visible while the sidebar is open.
            guard let target, grid.index[target] != nil, scale == .all else { return }
            proxy.scrollTo(target)
            keyboardTarget = nil
        }
        .onChange(of: top) { _, next in
            // A visibility change also changes the top row. Only a gesture may hide the bar.
            if compact, let next, let i = grid.index[next], i < 4 { compact = false }
        }
    }

    private struct PeriodKey: Equatable {
        let scale: LibraryScale
        let revision: UUID
    }

    @ViewBuilder private func inspectorPane(for focused: GalleryItem) -> some View {
        let favorite = store.favoriteState(for: focused)
        let isLiked = favorite.liked
        VStack(spacing: 0) {
            HStack {
                Text(selecting ? "已选 \(chosen.count) 项" : "照片信息").font(.headline)
                Spacer()
                Button("关闭信息栏", systemImage: "xmark.circle.fill") {
                    inspect = false
                    preferInspector = false
                }.labelStyle(.iconOnly).foregroundStyle(.secondary).frame(width: 44, height: 44)
            }.padding(.leading, 12)
            Button { open(focused) } label: {
                GalleryImage(item: focused, cover: true).frame(height: 164).clipped()
            }.accessibilityLabel("打开照片").buttonStyle(.plain)
            HStack(spacing: 6) {
                Button {
                    actions.favorite([focused], value: !isLiked, store: store, work: work,
                                     both: focused.local != nil && focused.remote != nil)
                } label: {
                    Image(systemName: favorite.symbol)
                        .foregroundStyle(isLiked ? Color.pink : Color.primary)
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .tint(isLiked ? .pink : nil)
                .accessibilityLabel(isLiked ? "取消收藏" : "收藏")
                if !focused.video {
                    Button { inspectorEditing = focused } label: {
                        Image(systemName: "slider.horizontal.3").frame(maxWidth: .infinity, minHeight: 44)
                    }.accessibilityLabel("编辑照片")
                }
                if multiwindow {
                    Button { separate(focused) } label: {
                        Image(systemName: "macwindow.badge.plus").frame(maxWidth: .infinity, minHeight: 44)
                    }.accessibilityLabel("在新窗口打开")
                }
                if let remote = focused.remote, store.api != nil, !store.offline {
                    Button {
                        shareLinkTarget = .selection([remote.id], title: remote.filename)
                    } label: {
                        Image(systemName: "link").frame(maxWidth: .infinity, minHeight: 44)
                    }.accessibilityLabel("生成分享外链")
                }
                Button(role: .destructive) { requestRemoval([focused]) } label: {
                    Image(systemName: "trash").frame(maxWidth: .infinity, minHeight: 44)
                }
                .tint(.red)
                .disabled(store.changingPhotos || actions.busy)
                .accessibilityLabel("删除")
            }
            .buttonStyle(.bordered)
            .padding(.horizontal, 10).padding(.top, 8)
            let layout = type.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: 6)) : AnyLayout(HStackLayout(spacing: 6))
            layout {
                Button(selecting && chosen.contains(focused.id) ? "取消选中" : "选中", systemImage: "checkmark.circle") {
                    selecting = true
                    tap(focused)
                }
                Button("加入相册", systemImage: "rectangle.stack.badge.plus") {
                    if !selecting || chosen.isEmpty { selecting = true; chosen = [focused.id] }
                    showAdd = true
                }
            }.font(.subheadline).buttonStyle(.bordered).padding(.vertical, 6)
            Text("方向键切换 · F 收藏 · 0–5 评星").font(.caption2).foregroundStyle(.secondary)
            PhotoDetails(item: focused).id(focused.id + String(ratingRevision))
        }.background(appearance.isOLED ? Color.black : Color(uiColor: .secondarySystemBackground))
    }

    private func follow(_ id: String) {
        let latest = paging?.snapshot() ?? grid
        guard let i = latest.index[id] else { return }
        viewedID = id
        if home || album != nil {
            WallBookmark.save(latest.items[i], key: positionKey)
            store.sync.track([latest.items[i]], position: store.source)
        }
        if let day = latest.day(at: i), !day.stacks.isEmpty { expanded.insert(day.id) }
        top = id
        if inspect { focusID = id }
    }

    private func open(_ item: GalleryItem) {
        viewedID = item.id
        guard let i = grid.index[item.id] else { return }
        if home || album != nil {
            WallBookmark.save(item, key: positionKey)
            store.sync.track([item], position: store.source)
        }
        viewer = ViewerSelection(id:item.id,items:rows,index:i)
    }

    @ViewBuilder private var continuousHeader: some View {
        if home, let day = currentDay {
            dayHeader(day)
        } else if let topDate, let bounds = grid.dateRange {
            ViewThatFits(in: .horizontal) {
                HStack { rangeTitle(topDate, bounds) }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 3) { rangeTitle(topDate, bounds) }
            }.padding(.horizontal, GalleryStyle.inset).padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading).background(.background.opacity(0.94))
                .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
        }
    }

    @ViewBuilder private func rangeTitle(_ date: Date, _ bounds: ClosedRange<Date>) -> some View {
        Text(date.wallLabel(.day)).font(.subheadline.bold())
        if !Calendar.current.isDate(bounds.lowerBound, inSameDayAs: bounds.upperBound) {
            Text("跨日 · " + bounds.lowerBound.wallLabel(.day) + " – " + bounds.upperBound.wallLabel(.day))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var floatingScaleBar: some View {
        HStack(spacing: 2) {
            ForEach(LibraryScale.allCases, id: \.self) { option in
                let active = scale == option
                Button {
                    withAnimation(animation) { scale = option }
                } label: {
                    Text(option.rawValue)
                        .font(.subheadline.weight(active ? .semibold : .regular))
                        .foregroundStyle(active ? .white : .primary)
                        .padding(.horizontal, 14).padding(.vertical, 7)
                        .frame(minHeight: 44)
                        .background {
                            if active {
                                Capsule()
                                    .fill(GalleryPalette.actionFill)
                                    .matchedGeometryEffect(id: "scale.active", in: scalePill)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
        .padding(4)
        .galleryFloatingGlass(in: Capsule())
        .sensoryFeedback(.selection, trigger: scale)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("时间视图")
    }

    private func interactiveTiles(_ viewport: CGSize) -> some View {
        let width = viewport.width
        let gap = spacingStyle.points
        let count = sizeClass == .regular ? max(2, Int(width / 112) + columns - 3) : columns
        return Group {
            if masonry {
                let lanes = cachedLanes
                let edge = masonryEdge
                let laneWidth = max(1, (width - CGFloat(count - 1) * gap) / CGFloat(count))
                HStack(alignment: .top, spacing: gap) {
                    ForEach(lanes.indices,id:\.self) { lane in
                        LazyVStack(spacing: gap) {
                            ForEach(lanes[lane]) { item in
                                if lane == 0 {
                                    // Read only the leading column at the pinned date. Never drive scrolling from this value.
                                    let first = item.id == lanes[lane].first?.id
                                    tile(item, count: count).onGeometryChange(for: Bool.self) { geo in
                                        let rect = geo.frame(in: .named("photoWall"))
                                        return (first || rect.minY <= edge + 1) && rect.maxY > edge - 1
                                    } action: { visible in
                                        if visible && viewer == nil && laneJump == nil { top = item.id }
                                    }
                                } else { tile(item, count: count) }
                            }
                        }.frame(width: laneWidth)
                    }
                }
            } else if home && groupDays {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: gap), count: count),
                          spacing: gap, pinnedViews: [.sectionHeaders]) {
                    ForEach(grid.timeline) { day in
                        Section {
                            grouped(day, count: count)
                        } header: {
                            dayHeader(day).background {
                                if pending != nil && landingID != nil {
                                    GeometryReader { geo in
                                        Color.clear.preference(key: WallHeaderFrames.self,
                                            value: [day.headerID: geo.frame(in: .named("photoWall"))])
                                    }
                                }
                            }
                        }
                    }
                }.scrollTargetLayout()
            } else {
                LazyVGrid(columns:Array(repeating:GridItem(.flexible(),spacing:gap),count:count),spacing:gap) {
                    ForEach(rows) { item in tile(item, count: count) }
                }.scrollTargetLayout()
            }
        }
        .task(id:"\(grid.revision)-\(count)-\(masonry)") {
            guard masonry else { cachedLanes = []; laneRevision = nil; return }
            let result = await Task.detached { [rows] in GridSnapshot.distribute(count, rows: rows) }.value
            if !Task.isCancelled { cachedLanes = result; laneRevision = grid.revision }
        }
        .focusable(sizeClass == .regular && (home || album != nil))
        .focused($keyboard).focusEffectDisabled()
        .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow]) { press in
            let delta = press.key == .leftArrow ? -1 : press.key == .rightArrow ? 1 : press.key == .upArrow ? -count : count
            return step(delta, extend: press.modifiers.contains(.shift))
        }
        .onKeyPress(characters: CharacterSet(charactersIn: "fF012345"), phases: .down) { press in
            guard press.modifiers.isEmpty else { return .ignored }
            return organizeKey(press.characters.lowercased())
        }
        .onKeyPress("a", phases: .down) { press in
            guard press.modifiers == .command else { return .ignored }
            beginRange(.all)
            resetKeyboardRange()
            return .handled
        }
        .onKeyPress(.space) { activateFocus() }
        .onKeyPress(.return) { activateFocus() }
        .onKeyPress(.escape) { finishSelection(); return .handled }
        .scaleEffect(reduced ? 1 : pinch)
    }

    // Recognize alongside the scroll view's pan. A child grid drag can swallow vertical swipes.
    private var wallGesture: some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .named("photoWall"))
            .updating($dragDirection) { drag, direction, _ in
                if selecting && direction == nil {
                    direction = abs(drag.translation.width) > abs(drag.translation.height) ? .horizontal : .vertical
                }
            }
            .onChanged { drag in
                if abs(drag.translation.height) > abs(drag.translation.width) { landingID = nil }
                guard selecting, !actions.busy else { return }
                if boxMode {
                    if dragStart == nil { dragStart = chosen; resetKeyboardRange() }
                    let region = CGRect(origin: drag.startLocation, size: drag.translation)
                        .standardized.insetBy(dx: -1, dy: -1)
                    box = region
                    chosen = (dragStart ?? []).union(frames.filter { $0.value.intersects(region) }.keys)
                } else {
                    let horizontal = abs(drag.translation.width) > abs(drag.translation.height)
                    guard dragDirection != .vertical, dragStart != nil || horizontal,
                          let a = frames.first(where: { $0.value.contains(drag.startLocation) })?.key,
                          let b = frames.first(where: { $0.value.contains(drag.location) })?.key,
                          let i = grid.index[a], let j = grid.index[b] else { return }
                    if dragStart == nil { dragStart = chosen; resetKeyboardRange() }
                    let range = rows[min(i, j)...max(i, j)].map(\.id)
                    let prior = dragStart ?? []
                    chosen = prior.contains(a) ? prior.subtracting(range) : prior.union(range)
                }
            }
            .onEnded { drag in
                if selecting {
                    dragStart = nil
                    box = nil
                } else if !inspect && !type.isAccessibilitySize && abs(drag.translation.height) > max(44, abs(drag.translation.width)) {
                    compact = drag.translation.height < 0 && (top.flatMap { grid.index[$0] } ?? 0) >= 4
                }
            }
    }

    @State private var cachedLanes: [[GalleryItem]] = []
    private func resetKeyboardRange() { keyboardAnchor = nil; keyboardBase = [] }

    private func step(_ distance: Int, extend: Bool) -> KeyPress.Result {
        guard !rows.isEmpty, viewer == nil else { return .ignored }
        let index = focusID.flatMap { grid.index[$0] } ?? 0
        let target = home && groupDays && !masonry
            ? TimelineDay.step(from: index, by: distance, in: grid.timeline, total: rows.count)
            : min(rows.count - 1, max(0, index + distance))
        let next = rows[target]
        if extend {
            selecting = true
            if keyboardAnchor == nil { keyboardAnchor = rows[index].id; keyboardBase = chosen }
            let anchor = keyboardAnchor.flatMap { grid.index[$0] } ?? index
            chosen = keyboardBase.union(rows[min(anchor, target)...max(anchor, target)].map(\.id))
        } else { resetKeyboardRange() }
        landingID = nil
        focusID = next.id
        keyboardTarget = next.id
        return .handled
    }

    private func organizeKey(_ key: String) -> KeyPress.Result {
        guard !actions.busy, !selecting, viewer == nil, !store.changingPhotos,
              let focusID, let index = grid.index[focusID] else { return .ignored }
        let item = rows[index]
        if key == "f" {
            let favorite = store.favoriteState(for: item)
            actions.favorite([item], value: !favorite.liked, store: store, work: work, both: favorite.paired)
            return .handled
        }
        guard let rating = Int(key), (0...5).contains(rating) else { return .ignored }
        guard let remote = item.remote, let api = store.api, !store.offline else {
            actions.toast = GalleryToast("评分需要连接已入库的 NAS 项目", .info)
            return .handled
        }
        guard !ratingBusy else { return .handled }
        ratingBusy = true
        Task {
            defer { ratingBusy = false }
            do {
                try await api.updateMetadata(remote.id, patch: MediaMetadataPatch(rating: rating, expectedSourceVersion: remote.sourceVersion))
                guard store.api?.session == api.session else { return }
                actions.toast = GalleryToast(rating == 0 ? "已清除评分" : "已评 \(rating) 星")
                ratingRevision += 1
            } catch {
                if store.api?.session == api.session { actions.message = error.localizedDescription }
                await store.handle(error, scope: api.session.scope)
            }
        }
        return .handled
    }

    private func activateFocus() -> KeyPress.Result {
        guard let focusID, let i = grid.index[focusID], viewer == nil else { return .ignored }
        if selecting { tap(rows[i]) } else { open(rows[i]) }
        return .handled
    }

    private func tap(_ item: GalleryItem) {
        resetKeyboardRange()
        focusID = item.id
        if sizeClass == .regular { keyboard = true }
        if selecting {
            if !chosen.insert(item.id).inserted { chosen.remove(item.id) }
        } else if !inspect || !inspectorFits { open(item) }
    }

    private func acceptDrop() {
        guard let drop = store.albumDrop, drop.payloads.first?.grid == grid.revision else { return }
        store.albumDrop = nil
        guard !actions.busy, drop.payloads.allSatisfy({ $0.grid == grid.revision }) else { return }
        let destinations = store.localAlbums + store.albums + store.folders
        guard let target = destinations.first(where: { $0.id == drop.target.id }),
              target.filter == drop.target.filter, target.acceptsDrop(online: store.api != nil && !store.offline) else {
            actions.message = "拖放目标已变化，请刷新后再试。"; return
        }
        let ids = Set(drop.payloads.flatMap(\.ids))
        let matches = selectedRows(ids)
        guard !matches.isEmpty, matches.count == ids.count else { return }
        let local = drop.target.localID != nil
        guard local || (store.api != nil && !store.offline) else {
            actions.message = "连接 NAS 后再加入相册。"; return
        }
        guard matches.allSatisfy({ local ? $0.local != nil : $0.remote != nil && $0.remote?.isMissing != true }) else {
            actions.message = local ? "仅能拖入本机已有的项目。请先下载未匹配的 NAS 照片。" :
                "请先把所选项目上传到当前 NAS，或按来源分别选择。"
            return
        }
        dropped = matches
        dropTarget = target
    }

    private func separate(_ item: GalleryItem) {
        guard multiwindow else { open(item); return }
        let id = PhotoWindows.shared.register(item, scope: store.visibleScope, album: album)
        openWindow(id: "photo-window", value: id)
    }

    @ViewBuilder private func tileMenu(_ item: GalleryItem) -> some View {
        if !selecting {
            Button("打开照片", systemImage: "rectangle.expand.vertical") { open(item) }
            if multiwindow {
                Button("在新窗口打开", systemImage: "macwindow.badge.plus") { separate(item) }
            }
            Button("分享", systemImage: "square.and.arrow.up") { actions.share([item], store: store) }
            Button("照片状态", systemImage: "info.circle") { statusItem = item }
            if home, let i = grid.index[item.id], let day = grid.day(at:i) {
                Menu("设为时间线封面",systemImage:"photo") {
                    let keys = [String(day.id.prefix(4)),WallDate.month(day.id),day.id]
                    ForEach(Array(LibraryScale.allCases.prefix(3).enumerated()),id:\.offset) { offset, level in
                        Button(level.rawValue + "封面") {
                            UserDefaults.standard.set(item.id,forKey:PeriodArt.preference(grid,keys[offset]))
                            actions.toast = GalleryToast("已设为" + level.rawValue + "封面")
                        }
                    }
                }
            }
            Button("选择", systemImage: "checkmark.circle") { selecting = true; chosen = [item.id] }
            if let album, !album.locked, album.members == nil {
                Button("设为相册封面", systemImage: "photo") {
                    AlbumPreferences.cover(item, for: album, scope: store.visibleScope)
                    if let lid = album.filter["libraryId"].flatMap(Int.init),
                       let remote = item.remote,
                       let api = store.api, !store.offline {
                        let path = album.filter["folderPath"] ?? ""
                        Task {
                            do {
                                try await api.setFolderCover(libraryId: lid, folderPath: path, coverMediaId: remote.id)
                                await store.refreshRemote()
                                actions.toast = GalleryToast("已同步设为「\(album.title)」的服务端封面")
                            } catch {
                                actions.toast = GalleryToast("已设为本机封面（服务端同步失败：\(error.localizedDescription)）", .warning)
                            }
                        }
                    } else {
                        actions.toast = GalleryToast("已设为「\(album.title)」的封面")
                    }
                }
            }
            if let album, AlbumMembershipActions.canRemoveFrom(album) {
                Button("从本相册移出", systemImage: "rectangle.stack.badge.minus") {
                    Task {
                        do {
                            try await AlbumMembershipActions.remove([item], from: album, store: store)
                            actions.toast = GalleryToast("已从「\(album.title)」移出")
                        } catch { actions.message = error.localizedDescription }
                    }
                }
            }
            Divider()
            Button("删除", systemImage: "trash", role: .destructive) { requestRemoval([item]) }
                .disabled(store.changingPhotos || actions.busy)
        }
    }

    @ViewBuilder private func tileStatus(_ item: GalleryItem, count: Int) -> some View {
        let state = store.signal(item, work: work)
        if !selecting && marker.shows(state) {
            let glyph = StatusGlyph(state: state).font(.caption.bold()).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .frame(width: 23, height: 23)
                .background(.regularMaterial, in: Circle()).padding(4)
            if count >= 4 {
                glyph.allowsHitTesting(false).accessibilityHidden(true)
            } else {
                Button { statusItem = item } label: {
                    glyph.frame(width: 44, height: 44, alignment: .topTrailing).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityLabel("查看照片状态，" + state.rawValue)
            }
        }
    }

    @ViewBuilder private func caption(_ item: GalleryItem) -> some View {
        if let id = item.remote?.id, let label = availability[id] {
            Text(label.rawValue).font(.caption2.weight(.semibold)).lineLimit(1)
                .foregroundStyle(.white).padding(.horizontal, 5).padding(.vertical, 2)
                .background(.black.opacity(0.7), in: Capsule()).padding(3)
        } else if let hit = highlight[item.id] {
            OCRCaption(hit: hit)
        }
    }

    private func accessibleState(_ item: GalleryItem) -> String {
        let text = item.remote.flatMap { availability[$0.id]?.rawValue } ?? store.signal(item, work: work).rawValue
        let favorite = store.favoriteState(for: item).description
        return favorite.isEmpty ? text : text + "，" + favorite
    }

    private func tilePreview(_ item: GalleryItem) -> some View {
        // UIKit presents previews in a separate hosting hierarchy.
        let ratio = max(0.1, min(10, item.aspect))
        let width: CGFloat = sizeClass == .regular ? 344 : 292
        let height: CGFloat = sizeClass == .regular ? 414 : 334
        return Group {
            if item.video {
                VideoHoverPreview(item: item)
            } else {
                GalleryImage(item: item, cover: true)
            }
        }
        .environment(store)
        .frame(width: min(width, height * ratio), height: min(height, width / ratio))
        .clipped().accessibilityHidden(true)
    }

    private func tile(_ item: GalleryItem, count: Int) -> some View {
                Button { tap(item) } label: {
                    Color.clear.aspectRatio(masonry ? item.aspect : 1, contentMode: .fit)
                        .overlay { Tile(item: item, selected: selecting ? chosen.contains(item.id) : nil) }
                        .clipShape(RoundedRectangle(cornerRadius: cornerStyle.radius, style: .continuous))
                        .overlay(alignment: .bottom) { caption(item) }
                        .contentShape([.interaction, .accessibility], Rectangle())
                        .galleryZoomSource(item.id, namespace: zoom, radius: cornerStyle.radius)
                }
                .buttonStyle(.plain)
                .modifier(TabletClick(enabled: UIDevice.current.userInterfaceIdiom == .pad && !selecting,
                                      single: { tap(item) }, double: { separate(item) }))
                .overlay {
                    if focusID == item.id && (inspect || keyboard) {
                        Rectangle().strokeBorder(Color.accentColor, lineWidth: 3).allowsHitTesting(false)
                    }
                }
                .overlay(alignment: .topTrailing) {
                    tileStatus(item, count: count)
                }
                .background {
                    if selecting || initialColumns != nil || (pending != nil && landingID != nil && top == item.id) {
                        GeometryReader { geo in Color.clear.preference(key:TileFrames.self, value:[item.id:geo.frame(in:.named("photoWall"))]) }
                    }
                }
                .modifier(PhotoDrag(active: sizeClass == .regular && !selecting, item: item,
                                    payload: AlbumDrag(grid: grid.revision, ids: [item.id])))
                .disabled(actions.busy)
                .accessibilityIdentifier("gallery.tile")
                .accessibilityLabel(item.wallMediaLabel + " " + (item.date == .distantPast ? "日期未知" : item.date.formatted()))
                .accessibilityValue(accessibleState(item))
                .accessibilityAction(named: "查看照片状态") { statusItem = item }
                .accessibilityAction(named: "删除") { requestRemoval([item]) }
                .accessibilityAddTraits(chosen.contains(item.id) ? .isSelected : [])
                .contextMenu {
                    tileMenu(item)
                } preview: {
                    tilePreview(item)
                }
                .onAppear {
                    if viewer == nil, pending == nil, let nextPage, let i = grid.index[item.id], i >= grid.threshold,
                       requested != grid.revision, !selecting {
                        requested = grid.revision
                        nextPage()
                    }
                }
    }

    private var summaries: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: scale == .day ? 148 : 285), spacing: 12)], spacing: 12) {
            ForEach(periods) { period in
                if rows.indices.contains(period.range.lowerBound) {
                    Button {
                        jumpID = rows[period.range.lowerBound].id
                        scale = .all
                    } label: {
                        CoverArt(item: rows[period.range.lowerBound], title: period.id.wallLabel(scale),
                                 subtitle: "\(period.range.count) 项", symbol: "calendar", ratio: 1.55)
                    }.buttonStyle(.plain)
                }
            }
        }.padding(.horizontal)
    }

    private var mixed: Bool { home && store.source == .all }
    private var currentDay: TimelineDay? {
        grid.day(at: top.flatMap { grid.index[$0] } ?? 0)
    }
    private var currentStamp: String { currentDay?.stamp ?? grid.timeline.first?.stamp ?? "" }
    private var navigable: Bool { home && backup == .all && store.source != .phone }
    private var cards: [WallPeriod] {
        guard let feed = grid.feed else { return [] }
        switch scale {
        case .year: return feed.years
        case .month: return feed.months
        case .day: return feed.stops
        case .all: return []
        }
    }
    private func bookmark() -> WallJump? {
        guard let day = currentDay else { return nil }
        let item = rows[top.flatMap { grid.index[$0] } ?? day.range.lowerBound]
        let offset = item.remote.flatMap { remote in store.wallRows(favorites).firstIndex { $0.id == remote.id } }.map { store.available(favorites, newer: true) + $0 }
        return WallJump(stamp:day.stamp,photo:item.id,offset:offset,remoteID:item.remote?.id,
                        atStart:showingStart && item.id == rows.first?.id && store.available(favorites, newer: true) == 0)
    }
    private func navigate(_ period: WallPeriod) {
        back = scale == .all ? bookmark() : scaleOrigin
        move(WallJump(stamp:period.stamp))
    }
    private func move(_ jump: WallJump) {
        calendarOpen = false
        compact = false
        scale = .all
        pending = jump
    }
    private func resolve(_ jump: WallJump, proxy: ScrollViewProxy, viewport: CGSize) async {
        if navigable, jump.attempts < 2, jump.photo == nil || grid.index[jump.photo ?? ""] == nil {
            let before = store.revision
            await store.seek(jump.stamp, offset: jump.offset, favorites: favorites)
            guard pending?.id == jump.id, !Task.isCancelled else { return }
            if store.revision != before { return } // next snapshot restarts this task
        }
        guard pending?.id == jump.id, !Task.isCancelled else { return }
        let index = jump.photo.flatMap { grid.index[$0] }
            ?? jump.remoteID.flatMap { id in rows.firstIndex { $0.remote?.id == id } }
            ?? grid.byStamp[jump.stamp]?.first
        guard let index, rows.indices.contains(index) else {
            pending = nil; actions.toast = GalleryToast("此日期暂不可用，请刷新后重试", .warning); return
        }
        let target = rows[index].id
        if let day = grid.day(at:index), day.stacks.contains(where: { $0.contains(index-day.range.lowerBound) }) {
            expanded.insert(day.id)
        }
        await Task.yield()
        guard !Task.isCancelled, pending?.id == jump.id else { return }
        if jump.point == .top {
            if inspect { focusID = target }
            if home && groupDays && !masonry {
                landingID = grid.day(at:index)?.scrollTarget(index:index, photo:target, grouped:true)
            }
        }
        if jump.atStart && index == 0 {
            proxy.scrollTo(WallEdge.start,anchor:.top)
        } else if masonry && laneRevision != grid.revision {
            laneJump = target
        } else if home && groupDays && !masonry && jump.point == .top, let day = grid.day(at:index) {
            // The first scroll materializes the offscreen section. Its pinned header can
            // move again as the lazy grid replaces estimates with actual row heights.
            proxy.scrollTo(target, anchor: .top)
            var aligned = false
            for _ in 0..<16 {
                do { try await Task.sleep(for: .milliseconds(25)) } catch { return }
                guard pending?.id == jump.id, landingID != nil, top == target else { break }
                guard let header = headerFrames[day.headerID], let tile = frames[target],
                      header.height > 0, tile.height > 0 else { continue }
                let gap = spacingStyle.points
                if TimelineDay.clearsHeader(header, tile: tile, gap: gap) {
                    if aligned { break }
                    aligned = true
                    continue
                }
                aligned = false
                let y = TimelineDay.anchorY(header: header.height, viewport: viewport.height,
                                            tile: tile.height, gap: gap)
                proxy.scrollTo(target, anchor: UnitPoint(x: 0.5, y: y))
            }
        } else {
            proxy.scrollTo(target,anchor:jump.point)
        }
        if pending?.id == jump.id { pending = nil }
    }

    private var showsTimeRail: Bool {
        home && scale == .all && !selecting && grid.rail.periods.count > 1
    }

    @ViewBuilder private func navigationRail(_ proxy: ScrollViewProxy, height: CGFloat) -> some View {
        if scale == .all && !selecting {
            if showsTimeRail {
                WallRail(rail:grid.rail,current:WallDate.month(currentStamp),position:top,rows:rows,mixed:mixed,scrolling:wallScrolling,
                         choose:{ calendarOpen = true },go:navigate)
                    .frame(width:44,height:max(44,height - 46)).id(grid.revision)
            } else if !home && stops.count > 1 && rows.count > 24 {
                DateScrubber(stops:stops) { stop in
                    if let item = stop.photo { proxy.scrollTo(item.id,anchor:.top) }
                }.frame(width:44,height:min(260,height*0.55))
            }
        }
    }

    private func excerpt(_ range: Range<Int>, _ title: String, trip: Bool = false) {
        guard range.lowerBound >= 0, range.upperBound <= rows.count else { return }
        excerptSheet = WallExcerpt(title: title, grid: GridSnapshot(Array(rows[range])), isTrip: trip)
    }

    private func dayHeader(_ day: TimelineDay) -> some View {
        let trip = showTrips ? grid.feed?.trips[day.id] : nil
        let month = grid.byMonth[WallDate.month(day.id)]
        // A month holding only this day would repeat the day's own count.
        let soleDay = month.map { $0.missing == 0 && $0.loaded == day.range.count } ?? true
        return WallDayHeader(day:day,source:store.source,month:soleDay ? "" : month?.caption(mixed:mixed) ?? "",
                             partial:(grid.byStamp[day.id]?.missing ?? 0) > 0,
                             compact:compact && currentStamp == day.id,trip:trip?.count,showEvents:showEvents,
                             calendar:{ calendarOpen = true },select:{
                                 if day.date != .distantPast && (grid.byStamp[day.id]?.missing ?? 0) > 0 {
                                     beginRange(.day, day.date)
                                 } else {
                                     selecting = true
                                     chosen.formUnion(rows[day.range].map(\.id))
                                 }
                             },range:{
                                 if day.date != .distantPast { beginRange(.range, day.date) }
                                 else { rangeStart = day.id; chooseDay = true }
                             },showTrip:{
                                 if let trip { excerpt(trip, "旅行片段", trip: true) }
                             },event:{ excerpt($0,WallDate.title(day.id)) })
    }

    @ViewBuilder private func grouped(_ day: TimelineDay, count: Int) -> some View {
        if !fold || selecting || day.stacks.isEmpty || expanded.contains(day.id) || keyboard {
            ForEach(rows[day.range]) { item in tile(item, count: count) }
        } else {
            ForEach(rows[day.range]) { item in
                let offset = (grid.index[item.id] ?? 0) - day.range.lowerBound
                if let range = day.stacks.first(where:{ $0.contains(offset) }) {
                    if range.lowerBound == offset {
                        Button { expanded.insert(day.id) } label: {
                            Color.clear.aspectRatio(1,contentMode:.fit)
                                .overlay { Tile(item:item,selected:nil) }
                                .clipShape(RoundedRectangle(cornerRadius: cornerStyle.radius, style: .continuous))
                                .overlay(alignment:.bottomLeading) {
                                    Label("\(range.count)",systemImage:"square.stack.fill").font(.caption.bold())
                                        .padding(6).foregroundStyle(.white).background(.black.opacity(0.66),in:Capsule()).padding(4)
                                }
                                .galleryZoomSource(item.id, namespace: zoom, radius: cornerStyle.radius)
                        }.buttonStyle(.plain).accessibilityLabel("展开连拍或相似照片，\(range.count) 项")
                    }
                } else { tile(item, count: count) }
            }
        }
    }

    private func pinchGesture(_ viewport: CGSize) -> some Gesture {
        MagnifyGesture().onChanged { value in
            if initialColumns == nil { initialColumns = columns }
            pinch = max(0.92,min(1.08,value.magnification))
        }.onEnded { value in
            let start = Double(initialColumns ?? columns)
            initialColumns = nil
            withAnimation(animation) { pinch = 1 }
            guard !selecting else { return }
            let point = value.startAnchor
            let location = CGPoint(x:point.x*viewport.width,y:point.y*viewport.height)
            let target = frames.first { $0.value.contains(location) }?.key ?? top
            let index = target.flatMap { grid.index[$0] } ?? 0
            let day = grid.day(at:index)
            let anchor = frames[target ?? ""].map { rect in
                UnitPoint(x:0.5,y:min(1,max(0,rect.minY/max(1,viewport.height-rect.height))))
            } ?? .top
            let next = Int((start/max(0.1,value.magnification)).rounded())
            if home, next > 7 {
                scaleOrigin = bookmark()
                summaryTarget = day?.stamp
                scale = .day
            } else {
                resize(next-columns)
                if let target, let day { pending = WallJump(stamp:day.id,photo:target,point:anchor) }
            }
        }
    }

    private func shiftScale(_ direction: Int, at stamp: String? = nil) {
        let levels = LibraryScale.allCases
        guard let i = levels.firstIndex(of:scale), levels.indices.contains(i+direction) else { return }
        let target = stamp ?? summaryTarget ?? scaleOrigin?.stamp ?? currentStamp
        if levels[i+direction] == .all {
            columns = 7
            move(WallJump(stamp:target))
        } else {
            summaryTarget = target
            scale = levels[i+direction]
        }
    }

    private var settledTop: String? { pending == nil ? top : nil }

    private func savePosition() async {
        guard let id = settledTop, let i = grid.index[id], scale == .all, restoredKey == positionKey else { return }
        let key = positionKey, item = rows[i]
        do { try await Task.sleep(for: .milliseconds(140)) } catch { return }
        if key == positionKey && viewer == nil { WallBookmark.save(item, key: key) }
    }

    private func restorePosition(_ proxy: ScrollViewProxy) {
        guard pending == nil, home || album != nil, !rows.isEmpty,
              restoredKey != positionKey || restoredScaleKey != positionKey else { return }
        let key = positionKey
        let defaults = UserDefaults.standard
        // Paging can resolve the saved photo later. Restore the scale only once per source and filter.
        if restoredScaleKey != key {
            restoredKey = ""
            restoredScaleKey = key
            scale = previewScale ?? defaults.string(forKey: key + ".zoom").flatMap(LibraryScale.init(rawValue:)) ?? .all
        }
        guard let saved = defaults.string(forKey: key) else { restoredKey = key; return }
        let remoteID = defaults.object(forKey: key + ".remote") as? Int
        let fallback = grid.index[saved] == nil ? remoteID.flatMap { id in rows.first { $0.remote?.id == id }?.id } : nil
        guard let target = grid.index[saved] != nil ? saved : fallback else {
            if !store.loadingRemote && !store.loadingLocal && store.localReady && nextPage == nil { restoredKey = key }
            return
        }
        restoredKey = key
        guard target != rows.first?.id else { return }
        if let i = grid.index[target], let day = grid.day(at:i), !day.stacks.isEmpty { expanded.insert(day.id) }
        if scale == .all && home && groupDays && !masonry, let i = grid.index[target], let day = grid.day(at:i) {
            pending = WallJump(stamp:day.id,photo:target)
            return
        }
        scrollID = target
        if masonry && laneRevision != grid.revision { laneJump = target; return }
        Task { @MainActor in
            await Task.yield()
            if key == positionKey && scale == .all { proxy.scrollTo(target, anchor: .top) }
        }
    }

    private func preload(_ id: String?) async {
        guard viewer == nil, home || paging != nil, scale == .all, !selecting, pending == nil, let id, let i = grid.index[id] else { return }
        let forward = i >= lastTop
        lastTop = i
        do { try await Task.sleep(for:.milliseconds(95)) } catch { return }
        if !forward, (!home || navigable), let paging, paging.available(true), let first = grid.firstNAS, i <= first+16 {
            await paging.load(true)
        }
        guard home else { return }
        let range = forward ? min(rows.count,i+12)..<min(rows.count,i+52) : max(0,i-40)..<i
        if !Task.isCancelled { await preheater.warm(rows[range],store:store) }
    }

    @ViewBuilder private var homeCards: some View {
        LazyVGrid(columns:[GridItem(.adaptive(minimum:scale == .day ? 148 : 285),spacing:12)],spacing:12) {
            ForEach(cards) { period in
                Button { navigate(period) } label: {
                    PeriodArt(period:period,grid:grid,scale:scale,mixed:mixed)
                }.buttonStyle(.plain)
                    .simultaneousGesture(MagnifyGesture().onEnded { value in
                        if value.magnification < 0.85 { shiftScale(-1,at:period.stamp) }
                        else if value.magnification > 1.16 { shiftScale(1,at:period.stamp) }
                    })
            }
        }.padding(.horizontal)
    }

    @ViewBuilder private var homeOptions: some View {
        Button("跳转到日期",systemImage:"calendar") { calendarOpen = true }
        Picker("排序",selection:Binding(get:{store.wallOrder},set:{ next in
            guard next != store.wallOrder else { return }
            landingID = nil
            store.wallOrder = next
            if store.api != nil && !store.offline { Task { await store.refreshRemote() } }
        })) {
            ForEach(WallOrder.allCases,id:\.self) { Text($0.label).tag($0) }
        }.disabled(store.catalog?.legacy != nil && store.source != .phone)
        Toggle("折叠连拍和相似照片",isOn:$fold)
        Toggle("按时间和地点分事件",isOn:$showEvents)
        Toggle("显示旅行片段",isOn:$showTrips)
    }

    private func resize(_ step: Int) {
        withAnimation(animation) { columns = min(7, max(2, columns + step)) }
    }

    @ToolbarContentBuilder private var controls: some ToolbarContent {
        if home && rows.isEmpty && !selecting && canResumePicks {
            ToolbarItem(placement: .topBarTrailing) {
                Button("挑片进度", systemImage: "rectangle.stack") { triageOpen = true }
                    .accessibilityIdentifier("gallery.pickProgress")
            }
        }
        if !rows.isEmpty || selecting {
            ToolbarItem(placement: .topBarTrailing) {
                Button(selecting ? "取消" : "选择") {
                    if selecting { finishSelection() } else { scale = .all; selecting = true }
                }.disabled(actions.busy).keyboardShortcut("s",modifiers:[.command,.shift])
                    .accessibilityIdentifier("gallery.select")
            }
            if !selecting {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Menu("布局与缩略图", systemImage: "square.grid.3x3") {
                            Button("放大缩略图", systemImage: "plus.magnifyingglass") { resize(-1) }.disabled(columns <= 2)
                            Button("缩小缩略图", systemImage: "minus.magnifyingglass") { resize(1) }.disabled(columns >= 7)
                            Toggle("原比例瀑布流", isOn:$useMasonry)
                            if home { Toggle("按拍摄日期分组", isOn: $groupDays).disabled(masonry) }
                            Picker("缩略图状态", selection: $marker) {
                                ForEach(MarkerStyle.allCases, id: \.self) { Text($0.rawValue) }
                            }
                        }
                        if home {
                            Menu("时间与分组", systemImage: "calendar") { homeOptions }
                        }
                        if sizeClass == .regular {
                            Menu("iPad 工具", systemImage: "sidebar.right") {
                                Button(inspect ? "关闭信息栏" : "显示信息栏",systemImage:"sidebar.right") {
                                    if focusID == nil { focusID = rows.first?.id }
                                    inspect.toggle()
                                    preferInspector = inspect
                                }.keyboardShortcut("i").disabled(!inspectorFits)
                                if multiwindow, let focusID, let i = grid.index[focusID] {
                                    Button("在新窗口打开", systemImage: "macwindow.badge.plus") { separate(rows[i]) }
                                        .keyboardShortcut("o", modifiers: [.command, .shift])
                                }
                                Toggle("显示相册拖放栏", isOn: $dropShelf)
                                Button("框选照片",systemImage:"rectangle.dashed") { selecting = true; scale = .all; boxMode = true }
                            }
                        }
                        Button("滑卡快速整理", systemImage: "rectangle.portrait.on.rectangle.portrait.angled") {
                            triageOpen = true
                        }
                        Button("照片访问与匹配", systemImage: "photo.stack") { store.tab = .account }
                    } label: { Label("显示选项", systemImage: "ellipsis") }
                }
            }
        }
    }

    private func beginRange(_ unit: SelectionSpan.Unit, _ date: Date? = nil) {
        let anchor = date ?? topDate ?? Date()
        rangeRequest = RangeRequest(date: anchor == .distantPast ? Date() : anchor, unit: unit, revision: grid.revision)
    }

    private var rangeSource: SelectionSource {
        bulk ?? SelectionSource(title: "当前照片 · 拍摄时间") { [rows] span, _ in
            try await Task.detached { try span.filter(rows) }.value
        }
    }

    private func finishSelection() {
        resetKeyboardRange()
        selecting = false; chosen.removeAll(); acrossPages = []; boxMode = false; dragStart = nil; box = nil
    }

    private func selectedRows(_ ids: Set<String>) -> [GalleryItem] {
        if acrossPages.isEmpty { return ids.compactMap { grid.index[$0] }.sorted().map { rows[$0] } }
        // Keep full-scope matches, including any other half of a matched pair
        // that was outside the original 256-row page.
        var remaining = ids
        let bulk = acrossPages.filter { remaining.remove($0.id) != nil }
        return bulk + remaining.compactMap { grid.index[$0] }.sorted().map { rows[$0] }
    }

    private var selectedItems: [GalleryItem] { selectedRows(chosen) }

    private var available: PhotoSelection {
        PhotoSelection(selectedItems, online: store.api != nil && !store.offline, saved: store.savedOriginals)
    }

    private var selectionBar: some View {
        let selected = available
        return VStack(spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { selectionMenu; Spacer(minLength: 0); tools(selected) }
                    .fixedSize(horizontal: true, vertical: false)
                VStack(spacing: 2) { selectionMenu; tools(selected) }
            }
            if let note = selected.note {
                Text(note).font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
            }
        }.disabled(actions.busy).padding(.horizontal, GalleryStyle.inset).padding(.vertical, 6)
            .modifier(SelectionBarChrome())
    }

    private var selectionMenu: some View {
        HStack(spacing: 8) {
            Menu {
                Button("跨页选择日期或范围", systemImage: "calendar") { beginRange(.day) }
                Button("选择全部结果", systemImage: "checkmark.rectangle.stack") { beginRange(.all) }.keyboardShortcut("a")
                    .accessibilityIdentifier("bulk.all")
                if !chosen.isEmpty {
                    Button("从所选项目开始挑片", systemImage: "rectangle.portrait.on.rectangle.portrait.angled") {
                        triageOpen = true
                    }.accessibilityIdentifier("bulk.triage")
                }
                Button("全选已加载项目") { acrossPages = []; chosen = Set(grid.index.keys) }
                Button("按已加载日期选择") { chooseDay = true }
                if sizeClass == .regular { Toggle("显示相册拖放栏", isOn: $dropShelf) }
                Button("反选已加载项目") { acrossPages = []; chosen = Set(grid.index.keys).subtracting(chosen) }
                Toggle("框选模式",isOn:$boxMode)
                Button("取消选择") { finishSelection() }.keyboardShortcut(.cancelAction)
            } label: {
                Label("已选 \(chosen.count)", systemImage: boxMode ? "rectangle.dashed" : "chevron.down")
                    .font(.subheadline.weight(.semibold)).frame(minHeight: 44)
            }.accessibilityIdentifier("gallery.selectionMenu")
            if sizeClass == .regular && !chosen.isEmpty {
                Label("拖动所选", systemImage: "hand.draw").font(.footnote.weight(.medium))
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(.secondary.opacity(0.12), in: Capsule())
                    .frame(minHeight: 44).contentShape(.interaction, Rectangle())
                    .contentShape(.dragPreview, Capsule())
                    .draggable(AlbumDrag(grid: grid.revision, ids: Array(chosen))) {
                        Label("已选 \(chosen.count) 项", systemImage: "photo.stack.fill")
                            .font(.headline).padding(12).background(.regularMaterial, in: Capsule())
                    }
                    .accessibilityHint("拖到侧栏相册或文件夹，确认后应用")
            }
            if actions.busy { ProgressView() }
        }.fixedSize(horizontal: true, vertical: false)
    }

    private func requestRemoval(_ items: [GalleryItem]) {
        guard !items.isEmpty, !store.changingPhotos, !actions.busy else { return }
        removal = RemovalPlan(items, session: store.api?.session, queue: work.libraryQueue)
    }

    private func tools(_ selected: PhotoSelection) -> some View {
        SelectionTools(selection: selected, canRemoveFromAlbum: AlbumMembershipActions.canRemoveFrom(album)) { command in
            switch command {
            case .share: actions.share(selected.items, store: store)
            case .album: showAdd = true
            case .favorite, .unmark:
                markFavorite = command == .favorite
                confirmFavorites = true
            case .download: confirmDownload = true
            case .copies: actions.dragCopies(selected.items, store: store)
            case .adjust: batchEditing = true
            case .movie: compose = true
            case .compare: compare = true
            case .delete: requestRemoval(selected.items)
            case .batchDate: batchDateOpen = true
            case .batchLocation: batchLocationOpen = true
            case .batchTags: batchTagsOpen = true
            case .removeFromAlbum: confirmRemoveFromAlbum = true
            case .shareLink:
                let ids = selected.items.compactMap { $0.remote?.id }
                if !ids.isEmpty { shareLinkTarget = .selection(ids, title: album?.title ?? "精选照片") }
            case .moveToFolder: moveToFolderOpen = true
            case .vault:
                vaultItems = selected.items
                vaultOpen = !vaultItems.isEmpty
            }
        }
    }
}

/// Written from preference callbacks and read from gestures, all on the main thread.
private final class WallGeometry: @unchecked Sendable {
    var tiles = [String: CGRect]()
    var headers = [String: CGRect]()
}

private struct SelectionBarChrome: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            // The tab bar hides while selecting, so float the actions where it was.
            content
                .frame(maxWidth: .infinity)
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 30, style: .continuous))
                .padding(.horizontal, 12).padding(.bottom, 4)
        } else {
            content
                .frame(maxWidth: .infinity).background(.regularMaterial)
                .overlay(alignment: .top) { Divider() }
        }
    }
}

private extension View {
    @ViewBuilder func galleryZoomSource(_ id: String, namespace: Namespace.ID, radius: CGFloat = 0) -> some View {
        if #available(iOS 18, *) {
            matchedTransitionSource(id: id, in: namespace) { config in
                config.clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            }
        } else { self }
    }
}
