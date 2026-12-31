import Photos
import SwiftUI

struct PeriodArt: View {
    @Environment(GalleryStore.self) private var store
    let period: WallPeriod
    let grid: GridSnapshot
    let scale: LibraryScale
    let mixed: Bool
    @State private var fetched: GalleryItem?
    @AppStorage private var manual: String

    static func preference(_ grid: GridSnapshot, _ id: String) -> String {
        (grid.position ?? "gallery") + ".cover." + id
    }
    init(period: WallPeriod, grid: GridSnapshot, scale: LibraryScale, mixed: Bool) {
        self.period = period; self.grid = grid; self.scale = scale; self.mixed = mixed
        _manual = AppStorage(wrappedValue: "", Self.preference(grid,period.id))
    }

    var body: some View {
        let covers = period.covers.map { grid.items[$0] }
        let custom = grid.index[manual].map { grid.items[$0] }
        let detail = [period.place,period.caption(mixed: mixed)].compactMap { $0 }.joined(separator: " · ")
        CoverArt(item: custom ?? covers.first ?? fetched, title: WallDate.title(period.id),
                 subtitle: detail, symbol: "calendar", ratio: scale == .day ? 1.3 : 1.6,
                 mosaic: custom == nil && scale != .day ? covers : [])
            .task(id: period.sample) {
                fetched = nil
                guard covers.isEmpty, let id = period.sample else { return }
                fetched = await store.wallPreview(id)
            }
            .contextMenu {
                if !manual.isEmpty { Button("恢复自动封面") { manual = "" } }
            }
    }
}

extension GalleryStore {
    func wallPreview(_ id: Int) async -> GalleryItem? {
        guard let api, !offline else { return nil }
        do {
            try await Task.sleep(for: .milliseconds(130))
            guard api.matchesAccess(self.api), !api.session.isLocked, !offline else { return nil }
            let page = GalleryPage(ids: [id], filter: ["allPhotosView":"1"])
            guard let photo = try await api.items(page).first, !Task.isCancelled, !offline,
                  api.matchesAccess(self.api), !api.session.isLocked else { return nil }
            return GalleryItem(local: nil, remote: photo)
        } catch { return nil }
    }
}

struct WallRail: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduced
    let rail: RailScale
    let current: String
    let position: String?
    let rows: [GalleryItem]
    let mixed: Bool
    let scrolling: Bool
    let choose: () -> Void
    let go: (WallPeriod) -> Void
    @State private var active: Int?
    @State private var fine: (Int, CGFloat)?
    @State private var preview: GalleryItem?
    @State private var visible = false
    @State private var armed = false
    @State private var y: CGFloat = 0
    @GestureState private var dragging = false
    private var hover: WallPeriod? {
        if let active, rail.periods.indices.contains(active) { return rail.periods[active] }
        return nil
    }
    private struct Activity: Equatable {
        let position: String?
        let scrolling: Bool
        let dragging: Bool
    }

    @ViewBuilder private func marks(_ month: String, _ height: CGFloat) -> some View {
        if let ruler = rail.ruler(current: month, height: height) {
            ZStack(alignment: .topTrailing) {
                LinearGradient(colors: [.clear, .black.opacity(scheme == .dark ? 0.42 : 0.24)], startPoint: .leading, endPoint: .trailing)
                    .mask(LinearGradient(stops: [
                        .init(color: .clear, location: 0), .init(color: .black, location: 0.06),
                        .init(color: .black, location: 0.94), .init(color: .clear, location: 1)
                    ], startPoint: .top, endPoint: .bottom))
                Canvas { context, size in
                    let end = size.width - 6
                    for mark in ruler.marks {
                        let length: CGFloat = mark.year == nil ? 6 : 17
                        let thickness: CGFloat = mark.year == nil ? 1.2 : 1.8
                        let rect = CGRect(x: end - length, y: mark.y - thickness/2, width: length, height: thickness)
                        context.fill(Path(roundedRect: rect, cornerRadius: 1),
                                     with: .color(.white.opacity(mark.year == nil ? 0.82 : 1)))
                        if let year = mark.year {
                            let text = Text(verbatim: year).font(.system(size: 13, weight: .semibold).monospacedDigit())
                                .foregroundStyle(.white)
                            context.draw(text, at: CGPoint(x: end - length - 6, y: mark.y), anchor: .trailing)
                        }
                    }
                }
                .shadow(color: .black.opacity(0.8), radius: 1.4, y: 0.5)
            }
            .frame(width: 80, height: height)
            .overlay(alignment: .topTrailing) {
                HStack(spacing: 5) {
                    Text(verbatim: ruler.label)
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(.white).fixedSize()
                        .padding(.horizontal, 9).frame(height: 26)
                        .background(GalleryPalette.actionFill, in: Capsule())
                        .overlay { Capsule().strokeBorder(.white.opacity(0.7), lineWidth: 0.8) }
                    Capsule().fill(Color(red: 0.53, green: 1, blue: 0.94)).frame(width: 22, height: 3.5)
                }
                .fixedSize()
                .padding(.trailing, 6).offset(y: ruler.cursor - 13)
                .shadow(color: .black.opacity(0.4), radius: 2, y: 1)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }
    private func drag(_ year: String,_ height: CGFloat) -> some Gesture {
        DragGesture(minimumDistance:5)
                .updating($dragging) { _,state,_ in state = true }
                .onChanged { value in
                    y = min(height,max(0,value.location.y))
                    if value.translation.width < -35 {
                        if fine == nil { fine = (active ?? rail.offsets[year] ?? 0,y) }
                    } else { fine = nil }
                    active = rail.target(RailScale.fraction(at: y, height: height), fast: abs(value.velocity.height) > 650,
                                         fine: fine.map { (index:$0.0, delta:Double(y-$0.1)) })
                }.onEnded { _ in
                    if let hover { go(hover) }
                    active = nil; fine = nil
                }
    }
    @ViewBuilder private func bubble(_ height: CGFloat) -> some View {
                if let hover {
                    VStack(alignment:.leading, spacing:5) {
                        if let photo = hover.covers.first.map({ rows[$0] }) ?? preview {
                            GalleryImage(item:photo).frame(width:155,height:92).clipShape(.rect(cornerRadius:10))
                        }
                        Text(WallDate.title(hover.id)).font(.headline)
                        Text(hover.caption(mixed:mixed)).font(.caption.monospacedDigit())
                        if let place = hover.place { Text(place).font(.caption).lineLimit(1) }
                        Text(fine == nil ? "向左拖动精调" : "逐月定位").font(.caption2).foregroundStyle(.secondary)
                    }.padding(10).frame(width:176).background(.regularMaterial,in:.rect(cornerRadius:16))
                        .offset(x:-126,y:min(max(96,y),max(96,height-96))-height/2).allowsHitTesting(false)
                }
    }
    var body: some View {
        GeometryReader { geo in
            let height = geo.size.height
            let month = hover?.id ?? current
            let shown = visible || scrolling || dragging || voiceOver
            // Keep the wider visual layers outside the 44-point gesture and accessibility area.
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture(perform: choose)
                .gesture(drag(String(month.prefix(4)), height))
                .allowsHitTesting(shown)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("跳转到日期")
                .accessibilityValue(WallDate.title(current))
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { choose() }
                .overlay(alignment: .trailing) {
                    marks(month, height)
                        .opacity(shown ? 1 : 0)
                        .animation(reduced ? nil : .easeOut(duration: 0.18), value: shown)
                }
                .overlay(alignment: .trailing) { bubble(height).accessibilityHidden(true) }
        }
        .task(id: hover?.id) {
            preview = nil
            if let hover, hover.covers.isEmpty, let id = hover.sample { preview = await store.wallPreview(id) }
        }
        .task(id: Activity(position: position, scrolling: scrolling, dragging: dragging)) {
            if !armed {
                armed = true
                guard scrolling || dragging else { return }
            }
            visible = true
            guard !scrolling && !dragging else { return }
            do { try await Task.sleep(for: .milliseconds(1400)) } catch { return }
            visible = false
        }
        .onChange(of:dragging) { _,isDragging in if !isDragging { active = nil; fine = nil } }
        .sensoryFeedback(.selection,trigger:hover?.id)
        .sensoryFeedback(.impact(weight:.medium),trigger:hover.map { String($0.id.prefix(4)) })
    }
}

struct WallCalendar: View {
    @Environment(\.dismiss) private var dismiss
    let feed: WallFeed
    let mixed: Bool
    let jump: (WallPeriod) -> Void
    @State var year: String
    @State private var month: String?
    private var years: [String] { feed.years.map(\.id) }
    private func pick(_ period: WallPeriod) { dismiss(); jump(period) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    HStack {
                        Button { change(1) } label: { Image(systemName:"chevron.left").frame(width:44,height:44) }
                            .disabled(year == years.last).accessibilityLabel("上一年")
                        Spacer()
                        Menu {
                            ForEach(years,id:\.self) { key in Button(WallDate.title(key)) { year = key; month = nil } }
                        } label: { Label(WallDate.title(year),systemImage:"chevron.down").font(.title2.bold()) }
                        Spacer()
                        Button { change(-1) } label: { Image(systemName:"chevron.right").frame(width:44,height:44) }
                            .disabled(year == years.first).accessibilityLabel("下一年")
                    }
                    let months = feed.months.filter { $0.id.hasPrefix(year) }
                    if year != "0000" {
                        let peak = months.map(\.count).max() ?? 1
                        LazyVGrid(columns:Array(repeating:GridItem(.flexible()),count:3),spacing:8) {
                            ForEach(1...12,id:\.self) { n in
                                let key = year + String(format:"-%02d",n)
                                let period = months.first { $0.id == key }
                                Button { month = key } label: {
                                    VStack(spacing:5) {
                                        Text("\(n)月").font(.headline)
                                        Text(period?.caption(mixed:mixed) ?? "—").font(.caption2.monospacedDigit())
                                    }.frame(maxWidth:.infinity,minHeight:62).padding(.vertical,4)
                                        .background(Color.teal.opacity(heat(period?.count,peak)),in:.rect(cornerRadius:12))
                                        .overlay { if month == key { RoundedRectangle(cornerRadius:12).stroke(.teal,lineWidth:2) } }
                                }.buttonStyle(.plain).disabled(period == nil)
                            }
                        }
                    }
                    ForEach(months.filter { $0.id.contains("~") || $0.id == WallDate.unknown }) { item in
                        Button(WallDate.title(item.id)) { pick(item) }
                    }
                    if let month, let period = months.first(where: { $0.id == month }) {
                        Button("浏览\(WallDate.title(month))") { pick(period) }.buttonStyle(.bordered)
                        days(month)
                    }
                    Divider()
                    HStack {
                        shortcut("今天", Date())
                        Spacer()
                        if let past = WallDate.calendar.date(byAdding:.year,value:-1,to:Date()) { shortcut("去年今日",past) }
                        Spacer()
                        Button("最早照片") {
                            if let stop = feed.stops.last(where: { !$0.stamp.hasPrefix("0000") }) ?? feed.stops.last { pick(stop) }
                        }
                    }
                    Text("颜色越深，项目越多。日期下方为当前可用的统计。").font(.footnote).foregroundStyle(.secondary)
                }.padding()
            }
            .navigationTitle("跳转到日期").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("关闭") { dismiss() } }
        }
    }

    private func heat(_ count: Int?, _ peak: Int) -> Double {
        guard let count else { return 0.03 }
        return 0.09 + 0.43 * sqrt(Double(count) / Double(max(1,peak)))
    }
    private func change(_ delta: Int) {
        guard let i = years.firstIndex(of:year), years.indices.contains(i+delta) else { return }
        year = years[i+delta]; month = nil
    }
    private func shortcut(_ label: String, _ date: Date) -> some View {
        let stamp = WallDate.key(date)
        let match = feed.stops.first { $0.id == stamp }
        return Button(label) { if let match { pick(match) } }.disabled(match == nil)
    }
    private func days(_ key: String) -> some View {
        let cal = WallDate.calendar, start = WallDate.date(key + "-01")
        let offset = (cal.component(.weekday,from:start)+5)%7
        let length = cal.range(of:.day,in:.month,for:start)?.count ?? 31
        let group = feed.stops.filter { $0.id.hasPrefix(key + "-") }
        let peak = group.map(\.count).max() ?? 1
        return LazyVGrid(columns:Array(repeating:GridItem(.flexible(),spacing:3),count:7),spacing:5) {
            ForEach(Array("一二三四五六日"),id:\.self) { Text(String($0)).font(.caption) }
            ForEach(0..<offset,id:\.self) { _ in Color.clear.frame(height:1) }
            ForEach(1...length,id:\.self) { n in
                let day = group.first { $0.id == key + String(format:"-%02d",n) }
                Button { if let day { pick(day) } } label: {
                    Text("\(n)").font(.callout.monospacedDigit()).frame(maxWidth:.infinity,minHeight:42)
                        .background(Color.teal.opacity(heat(day?.count,peak)),in:.rect(cornerRadius:8))
                }.buttonStyle(.plain).disabled(day == nil).accessibilityValue(day?.caption(mixed:mixed) ?? "无照片")
            }
        }
    }
}

struct WallDayPicker: View {
    @Environment(\.dismiss) private var dismiss
    let days: [TimelineDay]
    let choose: (Range<Int>) -> Void
    @State var start: String?
    var body: some View {
        NavigationStack {
            List(days) { day in
                Button {
                    if let start, let first = days.first(where: { $0.stamp == start }) {
                        choose(min(first.range.lowerBound,day.range.lowerBound)..<max(first.range.upperBound,day.range.upperBound))
                    } else { choose(day.range) }
                    dismiss()
                } label: {
                    HStack {
                        Text(WallDate.title(day.stamp)); Spacer()
                        Text("\(day.range.count) 项")
                        if start == day.stamp { Image(systemName:"checkmark") }
                    }.contentShape(Rectangle())
                }.contextMenu { Button("设为起始日期") { start = day.stamp } }
            }.navigationTitle(start == nil ? "已加载日期" : "选择结束日期")
                .safeAreaInset(edge:.top) {
                    Text(start.map { "从" + WallDate.title($0) + "开始 · 仅选已加载项目" } ?? "轻点选择当天，长按设置范围起点").font(.footnote)
                }
                .toolbar { Button("取消") { dismiss() } }
        }
    }
}

struct WallJump: Identifiable {
    let id = UUID()
    let stamp: String
    var photo: String?
    var offset: Int?
    var remoteID: Int?
    var point = UnitPoint.top
    var attempts = 0
    var atStart = false
}

struct WallExcerpt: Identifiable {
    let id = UUID()
    let title: String
    let grid: GridSnapshot
    var isTrip = false
}

struct ExcerptSheet: View {
    @State private var completing = false
    let excerpt: WallExcerpt
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            GalleryWall(grid: excerpt.grid) {
                if excerpt.isTrip {
                    Button { completing = true } label: {
                        Label("补全这次旅行", systemImage: "map").frame(maxWidth: .infinity)
                    }.buttonStyle(.bordered).padding(.horizontal)
                        .accessibilityIdentifier("trip.excerpt")
                }
            } footer: { EmptyView() }
                .fullScreenCover(isPresented: $completing) { TripCompletionView(criteria: TripCriteria(seed: excerpt.grid.items)) }
                .navigationTitle(excerpt.title).navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { dismiss() } }
        }
    }
}

@MainActor
final class WallPreheater {
    private var assets = [PHAsset]()
    private let large: Bool
    private var size: CGSize { large ? CGSize(width: 2800, height: 2800) : CGSize(width: 360, height: 360) }
    private var fit: PHImageContentMode { large ? .aspectFit : .aspectFill }
    init(large: Bool = false) { self.large = large }
    private let options: PHImageRequestOptions = {
        let options = PHImageRequestOptions()
        options.resizeMode = .fast
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = false
        return options
    }()
    func stop() {
        if !assets.isEmpty {
            PhoneMedia.manager.stopCachingImages(for:assets,targetSize:size,contentMode:fit,options:options)
            assets = []
        }
    }
    func warm(_ rows: ArraySlice<GalleryItem>, store: GalleryStore) async {
        let ids = rows.compactMap { $0.local?.id }
        // Background preheating must never present the Photos permission prompt.
        let access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if !ids.isEmpty && (access == .authorized || access == .limited) {
            let previousIDs = Set(assets.map(\.localIdentifier))
            let nextIDSet = Set(ids)
            let removed = assets.filter { !nextIDSet.contains($0.localIdentifier) }
            let addedIDs = ids.filter { !previousIDs.contains($0) }
            if !removed.isEmpty {
                PhoneMedia.manager.stopCachingImages(for: removed, targetSize: size, contentMode: fit, options: options)
            }
            if !addedIDs.isEmpty {
                let fetched = await Task.detached(priority: .utility) {
                    let result = PHAsset.fetchAssets(withLocalIdentifiers: addedIDs, options: nil)
                    return (0..<result.count).map { result.object(at: $0) }
                }.value
                guard !Task.isCancelled else { return }
                PhoneMedia.manager.startCachingImages(for: fetched, targetSize: size, contentMode: fit, options: options)
                assets = assets.filter { nextIDSet.contains($0.localIdentifier) } + fetched
            } else {
                assets = assets.filter { nextIDSet.contains($0.localIdentifier) }
            }
        } else {
            stop()
        }
        guard !store.offline, let api = store.api else { return }
        let remotes = Array(rows.compactMap({ $0.local == nil ? $0.remote : nil }).prefix(24))
        guard !remotes.isEmpty, !Task.isCancelled, store.visibleScope == api.session.scope else { return }
        if large {
            for photo in remotes.prefix(2) where photo.mediaType != "video" && !store.hasOfflineCopy(photo) {
                guard !Task.isCancelled, store.visibleScope == api.session.scope,
                      store.api?.unlockCookie == api.unlockCookie, !store.hasUnlockedFolders else { return }
                _ = try? await LargePreviewPool.shared.picture(photo, api: api, diskCache: store.cache)
            }
            return
        }
        await ThumbnailBatchCoalescer.shared.prefetch(remotes, store: store)
    }
}
