import SwiftUI
import Photos

enum ExploreSearch {
    /// iOS 26 docks a search-role tab's field at the bottom of the screen. Use it for Explore
    /// there; earlier systems keep the inline field and the search sheet on the photos page.
    static var native: Bool {
        if #available(iOS 26, *) { true } else { false }
    }
}

extension EnvironmentValues {
    /// True when the tab view owns Explore's search field (iPhone tab layout on iOS 26).
    @Entry var exploreSearchHosted = false
}

private struct ExploreNativeSearch: ViewModifier {
    let active: Bool
    @Binding var text: String
    let prompt: String
    var focus: FocusState<Bool>.Binding
    let submit: () -> Void
    func body(content: Content) -> some View {
        if #available(iOS 26, *), active {
            content
                .searchable(text: $text, placement: .navigationBarDrawer(displayMode: .always), prompt: Text(prompt))
                .searchFocused(focus)
                .onSubmit(of: .search, submit)
        } else { content }
    }
}

struct ExploreHome: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.exploreSearchHosted) private var hosted
    var searchOnly = false
    var smartSearch: SearchPreset?
    var smartScope: UUID?
    @FocusState private var focus: Bool
    @State private var search = PhotoSearch()
    @State private var customize = false
    @State private var categories = [AlbumLink]()
    @State private var years = [AlbumLink]()
    private var native: Bool { ExploreSearch.native && !searchOnly }
    private func apply(_ text: String) {
        guard text != search.draft.text else { return }
        search.draft.text = text
        if text.isEmpty && search.draft.facets.isEmpty { search.reset() }
        else { search.run(store, typing: true) }
    }
    private var prompt: String {
        search.draft.mode == 2 ? "海边的日落" : search.draft.mode == 1 ? "文件名、标签或地点" : "日期、场景、图片中的文字"
    }
    private var nextPage: (@MainActor () async -> Void)? {
        guard search.more > 0 else { return nil }
        return { await search.nextPage(store, newer: false) }
    }

    var body: some View {
        GalleryWall(grid: search.grid, paging: ViewerPaging(snapshot: { search.grid }, available: { previous in
            (previous ? search.earlierPages : search.more) > 0
        }, load: { previous in await search.nextPage(store, newer: previous) }), bulk: search.selection(store),
                    nextPage: nextPage, highlight: search.highlight, availability: search.availability) {
            LazyVStack(alignment: .leading, spacing: 16) {
                SearchOptions(model: search, years: years, focus: $focus, nativeField: native)
                if !search.started && !search.loading && search.draft.title.isEmpty {
                    if !searchOnly {
                        SmartExplore(albumYears: years, categories: categories)
                        if let issue = store.studioIssue { Text(issue).font(.footnote).foregroundStyle(.secondary) }
                    } else {
                        ForEach([ExploreModule.memories, .years, .categories, .cities]) { module in
                            ExploreCollection(module: module, years: years, categories: categories)
                        }
                    }
                    if !store.canRead && store.api == nil {
                        ContentUnavailableView("探索照片与视频", systemImage: "sparkle.magnifyingglass",
                            description: Text("允许本机照片访问，或连接 NAS，按时间、人物和地点查找照片。"))
                    }
                    if !store.canRead || store.api == nil {
                        Button {
                            store.tab = .account
                        } label: {
                            Label(!store.canRead ? "管理照片访问权限" : "连接 NAS，探索人物与地点", systemImage: "person.crop.circle")
                        }.buttonStyle(.bordered)
                    }
                }
                if let message = store.message { Text(message).font(.footnote) }
            }.padding(.horizontal).padding(.bottom, 20)
        } footer: {
            if search.loading && search.started { ProgressView("正在查询更多结果…") }
            if search.more > 0 {
                Button("继续加载 NAS 结果 · 剩余 \(search.more) 项") { search.run(store, append: true) }
                    .disabled(search.loading).padding()
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .modifier(ExploreNativeSearch(
            active: native && !hosted,
            text: Binding(get: { search.draft.text }, set: apply),
            prompt: prompt, focus: $focus,
            submit: { focus = false; search.run(store) }))
        .onChange(of: store.exploreQuery) { _, text in if hosted { apply(text) } }
        .onChange(of: store.exploreSubmitTick) { _, _ in if hosted { search.run(store) } }
        .onChange(of: search.draft.text) { _, text in
            // Suggestions and restored searches edit the draft; keep the docked field in step.
            if hosted, store.exploreQuery != text { store.exploreQuery = text }
        }
        .onChange(of: store.pendingSearchFocus, initial: true) { _, pending in
            guard pending, native, !hosted else { return }
            store.pendingSearchFocus = false
            focus = true
        }
        .navigationTitle(searchOnly ? "搜索" : "探索")
        .toolbar {
            if !searchOnly && !search.started {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("自定义探索", systemImage: "slider.horizontal.3") { customize = true }
                }
            }
        }
        .sheet(isPresented: $customize) { ExploreLayoutEditor() }
        // Browse pages (相册, 探索, 我的) share large titles; the search sheet stays compact.
        .navigationBarTitleDisplayMode(searchOnly ? .inline : .large)
        .refreshable { await store.refreshRemote() }
        .onAppear {
            search.restore(store)
            focus = searchOnly && !search.started && smartSearch == nil
            if let smartSearch, smartScope == store.visibleScope, !search.started {
                search.draft = smartSearch
                search.run(store)
            }
            if hosted { store.exploreQuery = search.draft.text }
        }
        .onDisappear { search.cancel() }
        .onChange(of: store.status) { _, _ in search.reset() }
        .onChange(of: store.visibleScope) { _, _ in
            search.reset(); search.draft = SearchPreset(); search.restore(store)
        }
        .onChange(of: store.offline) { _, offline in
            if !search.loading && search.started && search.draft.mode != 0 {
                if offline { search.run(store) } else { search.reset() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in
            if smartSearch != nil && smartScope == store.visibleScope && search.started { search.run(store) }
        }
        .onChange(of: store.changeGeneration) { _, _ in
            if search.started || search.loading {
                if search.draft.mode == 0 { search.run(store, typing: true) }
                else { search.reset() }
            }
        }
        .onChange(of: store.insights.running) { _, running in
            if !running && search.started && search.draft.mode == 0 { search.run(store, typing: true) }
        }
        .onChange(of: store.localGeneration) { _, _ in
            if search.started && search.draft.mode == 0 { search.run(store, typing: true) }
        }
        #if targetEnvironment(simulator)
        .onChange(of: store.local.count, initial: true) { _, count in
            if count > 0, ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "search" {
                search.draft.text = "2012"
                Task { @MainActor in await Task.yield(); search.run(store, typing: true) }
            }
        }
        #endif
        .task(id: store.localGeneration) {
            let cards = await Task.detached { [local = store.local] in
                var counts = [Int: Int]()
                let calendar = Calendar.current
                for photo in local where photo.date != .distantPast {
                    counts[calendar.component(.year, from: photo.date), default: 0] += 1
                }
                let years = counts.keys.sorted(by: >).map { year in
                    AlbumLink(id: "year-\(year)", title: "\(year)年", count: counts[year] ?? 0, symbol: "calendar", subset: .year(year))
                }
                let options: [(String, String, LocalSubset)] = [
                    ("收藏","heart",.favorites), ("视频","video",.videos), ("实况照片","livephoto",.live),
                    ("屏幕快照","rectangle.dashed",.screenshots), ("照片","photo",.photos)
                ]
                let categories = options.compactMap { title, icon, subset -> AlbumLink? in
                    let count = local.lazy.filter { subset.includes($0) }.count
                    return count == 0 ? nil : AlbumLink(id: icon, title: title, count: count, symbol: icon, subset: subset)
                }
                return (years, categories)
            }.value
            if !Task.isCancelled { years = cards.0; categories = cards.1 }
        }
    }

}

#Preview("相册封面") {
    CoverArt(item: nil, title: "最近项目", subtitle: "128 项", symbol: "photo.stack").padding()
}

struct ExploreCollection: View {
    @Environment(GalleryStore.self) private var store
    let module: ExploreModule
    let years: [AlbumLink]
    let categories: [AlbumLink]

    @ViewBuilder var body: some View {
        switch module {
        case .memories where !store.discovery.memories.isEmpty:
            Text(store.discovery.nearby ? "往年此时" : "那年今日").galleryHeading()
            ForEach(store.discovery.memories) { link in AlbumCard(link, scope: store.visibleScope, ratio: 2.18) }
        case .years where !years.isEmpty:
            Text("按年回顾").galleryHeading()
            ScrollView(.horizontal) {
                LazyHStack(spacing: GalleryStyle.gutter) {
                    ForEach(years) { link in AlbumCard(link, scope: nil, ratio: 1.5).frame(width: 238) }
                }
            }.scrollIndicators(.hidden)
        case .categories where !categories.isEmpty:
            Text("本机精选").galleryHeading()
            CollectionGrid(links: categories, pins: .constant(""), allowPin: false)
        case .cities where !store.discovery.cities.isEmpty:
            Text("地点").galleryHeading()
            CollectionGrid(links: store.discovery.cities, pins: .constant(""), allowPin: false)
        default: EmptyView()
        }
    }
}
