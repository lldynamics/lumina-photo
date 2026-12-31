import SwiftUI
import Photos

struct GalleryWall<Header: View, Footer: View>: View {
    @Environment(GalleryStore.self) var store
    private let uploadSummary = UploadRootSummary.shared
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Namespace private var zoom
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultipleWindows) private var multiwindow
    @AppStorage("gallery.tabletInspector") private var preferInspector = true
    @State private var configuredInspector = false
    @State private var inspectorFits = true
    @FocusState private var keyboard: Bool
    @State var scale = LibraryScale.all
    @State private var periods = [Period]()
    @AppStorage("gallery.columns") var columns = 3
    @AppStorage("gallery.masonry") private var useMasonry = false
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    @AppStorage("gallery.tileSpacing") var spacingStyle = GridSpacingStyle.standard
    @AppStorage("gallery.tileRadius") private var cornerStyle = TileCornerStyle.sharp
    #if targetEnvironment(simulator)
    private let previewMasonry = ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "masonry"
    #endif
    var masonry: Bool {
        #if targetEnvironment(simulator)
        return useMasonry || previewMasonry
        #else
        return useMasonry
        #endif
    }
    @AppStorage("gallery.backup.filter") var backup = BackupFilter.all
    @AppStorage("gallery.favoriteOnly") var favorites = false
    @AppStorage("gallery.groupDays") var groupDays = true
    @State var stops = [MonthStop]()
    @State var calendarOpen = false
    @State private var calendarSelection: WallPeriod?
    @State var pending: WallJump?
    @State var back: WallJump?
    @State var scaleOrigin: WallJump?
    @State var summaryTarget: String?
    @State var excerptSheet: WallExcerpt?
    @State var expanded = Set<String>()
    @State var sheets = WallSheets()
    @State var lastTop = 0
    @State var preheater = WallPreheater()
    @AppStorage("wall.fold") private var fold = true
    @AppStorage("wall.events") var showEvents = true
    @AppStorage("wall.trips") var showTrips = true
    // Tile and header geometry is read only by gestures and jump alignment, never to draw.
    // Keep it outside SwiftUI state: in selection mode every tile reports its frame on each
    // scroll step, and a @State write there re-evaluated the whole wall per frame.
    @State private var geometry = WallGeometry()
    var frames: [String: CGRect] { geometry.tiles }
    var headerFrames: [String: CGRect] { geometry.headers }
    @GestureState private var dragDirection: Axis?
    @State private var dragStart: Set<String>?
    @State private var lastDragPair: String?
    @State private var box: CGRect?
    @State private var boxMode = false
    @State var compact = false
    @State var inspect = false
    @State private var keys = WallKeyState()
    @State var focusID: String?
    @State private var keyboardTarget: String?
    @State private var acrossPages = WallSelectionSnapshot()
    @State var pinch = 1.0
    @State var initialColumns: Int?
    @State var restoredKey = ""
    @State var restoredScaleKey = ""
    var previewScale: LibraryScale? {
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
    @State private var dropShelf = false
    @Environment(\.dynamicTypeSize) private var type
    var positionKey: String {
        grid.position ?? "wall." + (store.visibleScope?.uuidString ?? "device") + ".album." + (album?.id ?? "temporary")
    }
    @State var viewer: ViewerSelection?
    @State private var viewedID:String?
    @State var scrollID: String?
    @State var wallScrolling = false
    @State var landingID: String?
    @State var showingStart = true
    var top: String? {
        get {
            guard let id = landingID ?? scrollID else { return nil }
            if grid.index[id] != nil { return id }
            return TimelineDay.photoID(for:id, stops:grid.byStamp, items:rows)
        }
        nonmutating set { landingID = nil; scrollID = newValue }
    }
    @State private var masonryEdge = CGFloat.zero
    @State var laneRevision: UUID?
    @State var laneJump: String?
    @State var selecting = false
    @State var chosen = Set<String>()
    @State var actions = GalleryActions()
    @AppStorage("gallery.markers") private var marker = MarkerStyle.minimal
    @State private var statusItem: GalleryItem?
    @State private var removal: RemovalPlan?
    @State private var requested: UUID?
    @State private var hasPickDraft = false
    @State private var jumpID: String?
    let grid: GridSnapshot
    var album: AlbumLink?
    var home = false
    var paging: ViewerPaging?
    var bulk: SelectionSource?
    var nextPage: (@MainActor () async -> Void)?
    var highlight: [String: OCRHit] = [:]
    var availability: [Int: OfflineAvailability] = [:]
    @ViewBuilder let header: () -> Header
    @ViewBuilder let footer: () -> Footer

    var rows: [GalleryItem] { grid.items }
    private var emptyPickScope: String? {
        guard home && rows.isEmpty && !sheets.triageOpen && !selecting else { return nil }
        return store.visibleScope?.uuidString ?? "device"
    }
    private var canResumePicks: Bool {
        hasPickDraft || (store.api != nil && store.api?.session.role != "viewer" && !store.offline)
    }
    private var topDate: Date? {
        guard let top, let i = grid.index[top] else { return rows.first?.date }
        return rows[i].date
    }
    var animation: Animation? { reduced ? nil : .snappy(duration: 0.27) }
    /// While a backup runs, iOS 26.1 shows its progress bar above the tab bar. Step the scale
    /// switch aside during scrolling so three floating layers don't stack over the photos.
    private var sharesBottom: Bool {
        home && uploadSummary.running && BackupAccessory.supported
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
            .modifier(WallSelectionSheets(sheets: sheets, selecting: $selecting, chosen: $chosen,
                                          acrossPages: $acrossPages, grid: grid, album: album, bulk: bulk,
                                          home: home, mayTriage: { viewer == nil }, actions: actions,
                                          selection: { selectedItems }, finishSelection: finishSelection,
                                          resetKeyboardRange: keys.resetRange))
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
                case "batch": selecting = true; chosen = Set(rows.filter { !$0.video }.prefix(4).map(\.id)); sheets.batchEditing = chosen.count > 1
                case "compare": selecting = true; chosen = Set(rows.prefix(2).map(\.id)); sheets.compare = chosen.count == 2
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
                if sheets.rangeRequest != nil || !acrossPages.isEmpty {
                    sheets.rangeRequest = nil
                    finishSelection()
                    actions.toast = GalleryToast("照片列表已更新，请重新核对选择范围", .info)
                }
            }
            .onChange(of: rows.isEmpty) { _, empty in
                if empty { cachedLanes = []; laneRevision = nil; finishSelection() }
            }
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
            .modifier(WallFavoritePrompt(sheets: sheets, actions: actions, selection: { selectedItems }))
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
            .sensoryFeedback(.selection, trigger: selecting)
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
            .modifier(WallEditingSheets(sheets: sheets, dropShelf: $dropShelf, grid: grid, album: album,
                                        actions: actions, selection: { selectedItems }, selectedRows: selectedRows,
                                        finishSelection: finishSelection))
    }

    private var wallCore: some View {
        TabletInspector(visible: inspect && !rows.isEmpty && scale == .all, fits: $inspectorFits) { viewport in
            wallViewport(viewport)
        } inspector: {
            if let focusID, let i = grid.index[focusID] {
                let focused = rows[i]
                WallInspectorPane(focused: focused, actions: actions, commands: photoCommands,
                                  selectedCount: selecting ? chosen.count : nil,
                                  isSelected: selecting && chosen.contains(focused.id),
                                  ratingRevision: keys.ratingRevision, isOLED: appearance.isOLED,
                                  close: { inspect = false; preferInspector = false },
                                  edit: { sheets.inspectorEditing = focused }, share: { sheets.shareLinkTarget = $0 },
                                  toggleSelection: { selecting = true; tap(focused) },
                                  addToAlbum: {
                                      if !selecting || chosen.isEmpty { selecting = true; chosen = [focused.id] }
                                      sheets.showAdd = true
                                  })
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
                            WallScaleBar(scale: $scale, animation: animation)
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
                    do { try await Task.sleep(for: .seconds(8)) } catch { return }
                    back = nil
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
                    } else if home {
                        WallPeriodCards(cards: cards, grid: grid, scale: scale, mixed: mixed,
                                        navigate: navigate, shiftScale: { shiftScale($0, at: $1) })
                    } else {
                        WallPeriodSummaries(periods: periods, rows: rows, scale: scale) {
                            jumpID = $0
                            scale = .all
                        }
                    }
                }
                footer()
            }.padding(.vertical, 6).padding(.bottom, !selecting && !rows.isEmpty ? (type.isAccessibilitySize ? 88 : 64) : 0).id(WallEdge.start)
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
            if direction == nil { dragStart = nil; lastDragPair = nil; box = nil }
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

    private func follow(_ id: String) {
        let latest = paging?.snapshot() ?? grid
        guard let i = latest.index[id] else { return }
        viewedID = id
        if home || album != nil {
            WallBookmark.save(latest.items[i], key: positionKey)
            store.sync.track([latest.items[i]], position: store.source, access: store.api)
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
            store.sync.track([item], position: store.source, access: store.api)
        }
        viewer = ViewerSelection(id:item.id,items:rows,index:i)
    }

    @ViewBuilder private var continuousHeader: some View {
        if home, let day = currentDay {
            dayHeader(day)
        } else if let topDate, let bounds = grid.dateRange {
            WallDateRangeHeader(date: topDate, bounds: bounds)
        }
    }

    private func interactiveTiles(_ viewport: CGSize) -> some View {
        let width = viewport.width
        let gap = spacingStyle.points
        let count = sizeClass == .regular ? max(2, Int(width / 112) + columns - 3) : columns
        return Group {
            if masonry {
                let lanes = laneRevision == grid.revision ? cachedLanes : []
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
                            WallDayTiles(grid: grid, day: day, zoom: zoom, cornerStyle: cornerStyle,
                                         showAll: !fold || selecting || expanded.contains(day.id) || keyboard,
                                         expand: { expanded.insert(day.id) }) { tile($0, count: count) }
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
        .modifier(WallKeyboard(selecting: $selecting, chosen: $chosen, focusID: $focusID,
                               keys: keys, grid: grid, count: count, grouped: home && groupDays && !masonry,
                               actions: actions, commands: photoCommands, canNavigate: { viewer == nil },
                               moveFocus: { landingID = nil; focusID = $0; keyboardTarget = $0 },
                               selectAll: { beginRange(.all) }, finishSelection: finishSelection))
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
                    if dragStart == nil { dragStart = chosen; keys.resetRange() }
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
                    if dragStart == nil { dragStart = chosen; keys.resetRange() }
                    let pair = "\(a)|\(b)"
                    guard pair != lastDragPair else { return }
                    lastDragPair = pair
                    let range = rows[min(i, j)...max(i, j)].map(\.id)
                    let prior = dragStart ?? []
                    chosen = prior.contains(a) ? prior.subtracting(range) : prior.union(range)
                }
            }
            .onEnded { drag in
                if selecting {
                    dragStart = nil
                    lastDragPair = nil
                    box = nil
                } else if !inspect && !type.isAccessibilitySize && abs(drag.translation.height) > max(44, abs(drag.translation.width)) {
                    compact = drag.translation.height < 0 && (top.flatMap { grid.index[$0] } ?? 0) >= 4
                }
            }
    }

    @State private var cachedLanes: [[GalleryItem]] = []

    private func tap(_ item: GalleryItem) {
        keys.resetRange()
        focusID = item.id
        if sizeClass == .regular { keyboard = true }
        if selecting {
            if !chosen.insert(item.id).inserted { chosen.remove(item.id) }
        } else if !inspect || !inspectorFits { open(item) }
    }

    private func separate(_ item: GalleryItem) {
        guard multiwindow else { open(item); return }
        let id = PhotoWindows.shared.register(item, scope: store.visibleScope, album: album)
        openWindow(id: "photo-window", value: id)
    }

    private var photoCommands: WallPhotoCommands {
        WallPhotoCommands(tap: tap, open: open, separate: separate,
                          selectOnly: { selecting = true; chosen = [$0.id] },
                          showStatus: { statusItem = $0 }, requestRemoval: requestRemoval)
    }

    func tile(_ item: GalleryItem, count: Int) -> some View {
        WallPhotoTile(item: item, grid: grid, album: album, home: home, count: count,
                      masonry: masonry, cornerStyle: cornerStyle, zoom: zoom, marker: marker,
                      highlight: highlight[item.id], availability: item.remote.flatMap { availability[$0.id] },
                      selecting: selecting, selected: chosen.contains(item.id),
                      focused: focusID == item.id && (inspect || keyboard),
                      measure: selecting || initialColumns != nil || (pending != nil && landingID != nil && top == item.id),
                      actions: actions, commands: photoCommands)
            .onAppear {
                if viewer == nil, pending == nil, let nextPage, let i = grid.index[item.id], i >= grid.threshold,
                   requested != grid.revision, !selecting {
                    let revision = grid.revision
                    requested = revision
                    Task {
                        await nextPage()
                        if requested == revision { requested = nil }
                    }
                }
            }
    }

    @ToolbarContentBuilder private var controls: some ToolbarContent {
        if home && rows.isEmpty && !selecting && canResumePicks {
            ToolbarItem(placement: .topBarTrailing) {
                Button("挑片进度", systemImage: "rectangle.stack") { sheets.triageOpen = true }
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
                        WallDisplayOptions(useMasonry: $useMasonry, groupDays: $groupDays, marker: $marker,
                                           fold: $fold, showEvents: $showEvents, showTrips: $showTrips,
                                           home: home, columns: columns, masonry: masonry, resize: resize,
                                           openCalendar: { calendarOpen = true }, resetLanding: { landingID = nil })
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
                            sheets.triageOpen = true
                        }
                        Button("照片访问与匹配", systemImage: "photo.stack") { store.tab = .account }
                    } label: { Label("显示选项", systemImage: "ellipsis") }
                }
            }
        }
    }

    func beginRange(_ unit: SelectionSpan.Unit, _ date: Date? = nil) {
        let anchor = date ?? topDate ?? Date()
        sheets.rangeRequest = RangeRequest(date: anchor == .distantPast ? Date() : anchor, unit: unit, revision: grid.revision)
    }

    private func finishSelection() {
        keys.resetRange()
        selecting = false; chosen.removeAll(); acrossPages = WallSelectionSnapshot()
        boxMode = false; dragStart = nil; lastDragPair = nil; box = nil
    }

    private func selectedRows(_ ids: Set<String>) -> [GalleryItem] {
        acrossPages.resolve(ids, visible: rows, index: grid.index)
    }

    private var selectedItems: [GalleryItem] { selectedRows(chosen) }

    private var available: PhotoSelection {
        PhotoSelection(selectedItems, online: store.api != nil && !store.offline, saved: store.savedOriginals)
    }

    private var selectionBar: some View {
        WallSelectionBar(dropShelf: $dropShelf, boxMode: $boxMode, chosen: chosen, revision: grid.revision,
                         actions: actions, sheets: sheets, album: album, selection: available,
                         requestRemoval: requestRemoval, beginRange: { beginRange($0) },
                         showTriage: { sheets.triageOpen = true }, chooseDates: { sheets.chooseDay = true },
                         selectLoaded: { invert in
                             acrossPages = WallSelectionSnapshot()
                             let loaded = Set(grid.index.keys)
                             chosen = invert ? loaded.subtracting(chosen) : loaded
                         }, finishSelection: finishSelection)
    }

    private func requestRemoval(_ items: [GalleryItem]) {
        guard !items.isEmpty, !store.changingPhotos, !actions.busy else { return }
        removal = RemovalPlan(items, session: store.api?.session, queue: TransferAutomation.shared.work.libraryQueue)
    }

}
