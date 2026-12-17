import SwiftUI

enum AppearanceMode: String, CaseIterable, Identifiable {
    case system = "跟随系统"
    case light = "浅色"
    case dark = "深色"
    case oled = "深色（纯黑 OLED）"
    var id: String { rawValue }
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark, .oled: .dark
        }
    }
    var isOLED: Bool { self == .oled }
}

enum GridSpacingStyle: String, CaseIterable, Identifiable {
    case compact = "紧凑"
    case standard = "标准"
    case relaxed = "舒展"
    var id: String { rawValue }
    var points: CGFloat {
        switch self {
        case .compact: 1.5
        case .standard: 2
        case .relaxed: 4
        }
    }
}

enum TileCornerStyle: String, CaseIterable, Identifiable {
    case sharp = "直角"
    case rounded = "微圆角"
    var id: String { rawValue }
    var radius: CGFloat {
        switch self {
        case .sharp: 0
        case .rounded: 6
        }
    }
}

enum GalleryStyle {
    static let corner: CGFloat = 18
    static let gutter: CGFloat = 12
    static let inset: CGFloat = 16
    static let gradient = LinearGradient(stops: [
        .init(color: .clear, location: 0.18), .init(color: .black.opacity(0.17), location: 0.55),
        .init(color: .black.opacity(0.82), location: 1)
    ], startPoint: .top, endPoint: .bottom)
}

extension View {
    /// Prominent controls need a dark fill behind their white labels, including in Dark Mode.
    func galleryPrimaryAction() -> some View {
        buttonStyle(.borderedProminent).tint(GalleryPalette.actionFill)
    }
}

extension LibrarySignal {
    var icon: String {
        switch self {
        case .phone: "iphone"
        case .nas: "externaldrive.fill"
        case .offline: "arrow.down.circle.fill"
        case .waiting: "icloud"
        case .paused: "pause.circle.fill"
        case .sending: "arrow.up.circle.fill"
        case .uploaded: "checkmark.circle.fill"
        case .verified: "checkmark.shield.fill"
        case .matched: "link"
        case .failed, .missing: "exclamationmark.triangle.fill"
        }
    }

    var tint: Color {
        switch self {
        case .missing, .failed: .red
        case .sending, .uploaded: .blue
        case .verified: .green
        case .offline, .matched: .teal
        default: .secondary
        }
    }

    var advice: String {
        switch self {
        case .missing: "请保留现有副本。检查 NAS 存储是否在线，再刷新图库。"
        case .failed: "保留本机原件。请到备份任务查看失败原因并重试。"
        case .waiting, .paused, .sending: "请到备份任务查看传输进度。原件与独立备份均需核验。"
        case .uploaded: "已记录上传，尚未确认独立备份。请保留本机原件。"
        case .verified: "上次核验时已有独立备份。清理前仍须在备份页重新核对原件和回执。"
        case .matched: "原件内容一致，未取得独立备份凭据。请保留本机原件。"
        case .phone: "当前没有上传记录或已匹配的 NAS 照片。可前往备份页上传。"
        case .nas: "未匹配本机原件。可以下载到系统相册或保存为离线相册。"
        case .offline: "登录有效期内可离线查看。退出登录或到期后会清除离线副本。"
        }
    }
}

struct StatusGlyph: View {
    let state: LibrarySignal
    var body: some View {
        Group {
            if state == .sending {
                ProgressView().controlSize(.mini).tint(.blue)
            } else {
                Image(systemName: state.icon).foregroundStyle(state.tint)
            }
        }.accessibilityLabel(state.rawValue)
    }
}

struct StatusSheet: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Environment(\.dismiss) private var dismiss
    let item: GalleryItem
    @State private var route: TransferTab?
    @State private var detent: PresentationDetent = .large
    @State private var refreshing = false
    @State private var refreshed: GalleryItem?
    @State private var downloadMessage = ""
    private var current: GalleryItem { refreshed ?? item }
    private var state: LibrarySignal { store.signal(current, work: work) }
    private var facts: PhotoAvailability {
        PhotoAvailability(current, queue: current.local.flatMap { work.libraryQueue[$0.id] },
                          saved: store.hasOfflineCopy(current.remote))
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Label(state.rawValue, systemImage: state.icon).foregroundStyle(state.tint).font(.headline)
                    Text(state.advice).font(.callout)
                    action
                }
                Section("原件位置") {
                    LabeledContent("系统相册", value: facts.original)
                    LabeledContent("NAS 图库", value: facts.nas)
                    if let api = store.api {
                        LabeledContent("正在浏览", value: ConnectionSummary.destination(api.session.origin.absoluteString))
                    }
                }
                Section("上传与独立备份") {
                    LabeledContent("接收端", value: ConnectionSummary.destination(CredentialStore.loadEndpoint()))
                    LabeledContent("上传", value: facts.upload)
                    LabeledContent("独立备份", value: facts.backup)
                    LabeledContent("上次回执核验", value: current.local?.checkedAt?.formatted() ?? "暂无可用记录")
                }
                Section("离线查看") {
                    LabeledContent("离线原件", value: facts.offline)
                    if store.hasOfflineCopy(current.remote), let expires = store.api?.session.expires {
                        LabeledContent("保留至", value: expires.formatted())
                    }
                    if let photo = current.remote, let api = store.api, photo.isMissing != true, !store.hasOfflineCopy(photo) {
                        Button("下载原件供离线查看", systemImage: "arrow.down.circle") {
                            refreshing = true
                            Task {
                                defer { refreshing = false }
                                do {
                                    try await store.downloads.add([photo])
                                    downloadMessage = "已加入下载任务"
                                } catch {
                                    downloadMessage = error.localizedDescription
                                    await store.handle(error, scope: api.session.scope)
                                }
                            }
                        }.disabled(refreshing)
                        if !downloadMessage.isEmpty { Text(downloadMessage).font(.footnote) }
                    }
                    if store.api != nil { NavigationLink("下载与离线相册") { OfflinePage() } }
                }
            }.navigationTitle("照片状态").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
                .sheet(item: $route, onDismiss: updateLocal) { target in
                    let local = current.local
                    let ids: Set<String> = if target == .queue, let local, local.uploaded || local.ingestFailed {
                        [local.id]
                    } else { [] }
                    TransferView(startAt: target, followUpIDs: ids)
                }
        }.presentationDetents([.medium, .large], selection: $detent)
    }

    private func updateLocal() {
        guard let id = current.local?.id, let local = store.local.first(where: { $0.id == id }) else { return }
        refreshed = GalleryItem(local: local, remote: current.remote)
    }

    @ViewBuilder private var action: some View {
        switch state {
        case .missing:
            Button("刷新图库并检查原件", systemImage: "arrow.clockwise") {
                refreshing = true
                Task {
                    defer { refreshing = false }
                    await store.refreshRemote()
                    if let photo = store.remote.first(where: { $0.id == item.remote?.id }) {
                        refreshed = GalleryItem(local: current.local, remote: photo)
                    }
                }
            }.disabled(refreshing || store.api == nil)
            if refreshing { ProgressView() }
            if let message = store.message { Text(message).font(.footnote).foregroundStyle(.secondary) }
            NavigationLink("检查 NAS 连接") { NASManager() }
        case .phone, .matched:
            Button("选择上传范围", systemImage: "icloud.and.arrow.up") { route = .upload }
        case .nas, .offline: EmptyView()
        default:
            Button(state == .failed ? "查看原因并重试" : "查看任务与核验回执", systemImage: "list.bullet") {
                route = .queue
            }
        }
    }
}

extension GalleryStore {
    func signal(_ item: GalleryItem, work: UploadModel) -> LibrarySignal {
        LibrarySignal.resolve(item, queue: item.local.flatMap { work.libraryQueue[$0.id] },
                              saved: hasOfflineCopy(item.remote))
    }
}

struct Chip: View {
    let title: String
    let selected: Bool
    var symbol: String?
    var remove = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    var body: some View {
        let accent = GalleryPalette.accent(scheme, contrast: contrast)
        HStack(spacing: 5) {
            if let symbol { Image(systemName: symbol) }
            Text(title)
            if remove { Image(systemName: "xmark.circle.fill").imageScale(.small) }
            else if selected && symbol == nil { Image(systemName: "checkmark").imageScale(.small) }
        }.font(.subheadline.weight(selected ? .semibold : .regular)).lineLimit(1).fixedSize()
            .padding(.horizontal, 13).padding(.vertical, 8)
            .foregroundStyle(selected ? accent : Color.primary)
            .background(selected ? accent.opacity(0.12) : Color.secondary.opacity(0.1), in: Capsule())
            .overlay { if selected { Capsule().strokeBorder(accent.opacity(contrast == .increased ? 1 : 0.36)) } }
            .frame(minHeight: 44).contentShape(Rectangle())
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct PhotoFilters: View {
    @Binding var source: PhotoSource
    @Binding var favorites: Bool
    @Binding var filter: BackupFilter
    @State private var choosing = false

    private var active: WallFilter { .init(source: source, favorites: favorites, status: filter) }
    private func reset() {
        source = .all
        favorites = false
        filter = .all
    }

    var body: some View {
        VStack(spacing: 3) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) { sources; favoriteChip; statusChip }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 4) {
                    sources
                    HStack(spacing: 6) { favoriteChip; statusChip }
                }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 4) { sources; favoriteChip; statusChip }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if active.count > 0 {
                ViewThatFits(in: .horizontal) {
                    HStack { condition; Spacer(minLength: 4); clear }
                    VStack(alignment: .leading, spacing: 0) { condition; clear }
                        .frame(maxWidth: .infinity, alignment: .leading)
                }.font(.subheadline)
            }
        }.padding(.horizontal, GalleryStyle.inset)
            .sheet(isPresented: $choosing) {
                NavigationStack {
                    List {
                        Section("备份与离线状态") {
                            ForEach(BackupFilter.allCases, id: \.self) { choice in
                                Button {
                                    filter = choice
                                    choosing = false
                                } label: {
                                    HStack {
                                        Text(choice.label).foregroundStyle(.primary)
                                        Spacer()
                                        if filter == choice { Image(systemName: "checkmark").accessibilityHidden(true) }
                                    }.contentShape(Rectangle())
                                }.accessibilityAddTraits(filter == choice ? .isSelected : [])
                            }
                        }
                        Section {
                            Button("清除全部筛选") { reset(); choosing = false }.disabled(active.count == 0)
                        } footer: {
                            Text("仅本机表示没有上传记录，也没有匹配到 NAS 原件。匹配或上传成功都不能证明独立备份已经完成。")
                        }
                    }
                    .navigationTitle("筛选照片").navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { choosing = false } } }
                }.presentationDetents([.large])
            }
    }

    private var sources: some View {
        Menu {
            Picker("照片来源", selection: $source) {
                ForEach(PhotoSource.allCases, id: \.self) { item in Text(item.title).tag(item) }
            }
        } label: { Chip(title: source.title, selected: source != .all, symbol: "chevron.down") }
        .accessibilityLabel("照片来源").accessibilityValue(source.title).accessibilityIdentifier("gallery.source")
    }
    private var favoriteChip: some View {
        Button { favorites.toggle() } label: {
            Chip(title: "收藏", selected: favorites, symbol: favorites ? "heart.fill" : "heart")
        }.accessibilityHint("只显示所选来源的收藏").accessibilityIdentifier("gallery.favorites")
    }
    private var statusChip: some View {
        Button { choosing = true } label: {
            Chip(title: active.count == 0 ? "筛选" : "筛选 \(active.count)", selected: filter != .all,
                 symbol: "line.3.horizontal.decrease")
        }.accessibilityValue(filter.label).accessibilityIdentifier("gallery.filter")
    }
    @ViewBuilder private var condition: some View {
        if filter != .all {
            Button { filter = .all } label: {
                Label(filter.label, systemImage: "xmark.circle.fill").fixedSize(horizontal: false, vertical: true)
            }.accessibilityLabel("移除条件，\(filter.label)").frame(minHeight: 44)
        } else {
            Text(favorites ? "已收藏的项目" : "仅显示" + source.rawValue + "项目").foregroundStyle(.secondary)
        }
    }
    private var clear: some View {
        Button("清除筛选", action: reset).frame(minHeight: 44)
    }
}

struct GridLoading: View {
    @AppStorage("gallery.columns") private var columns = 3
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var soft = false
    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 2), count: max(2, columns)), spacing: 2) {
            ForEach(0..<(max(2, columns) * 4), id: \.self) { _ in
                Color.secondary.opacity(0.12).aspectRatio(1, contentMode: .fit)
            }
        }.opacity(!reduced && soft ? 0.48 : 1)
            .task(id: reduced) {
                soft = false
                guard !reduced else { return }
                // Most local grids load before the first pulse. Leave long loads at rest.
                do {
                    try await Task.sleep(for: .milliseconds(180))
                    for pulse in [true, false, true, false] {
                        try Task.checkCancellation()
                        withAnimation(.easeInOut(duration: 0.7)) { soft = pulse }
                        try await Task.sleep(for: .milliseconds(700))
                    }
                } catch { return }
            }
            .accessibilityElement(children: .ignore).accessibilityLabel("正在加载照片")
    }
}

private struct ToastOverlay: ViewModifier {
    @Binding var message: String?
    @Environment(\.accessibilityReduceMotion) private var reduced
    func body(content: Content) -> some View {
        content.overlay(alignment: .bottom) {
            if let message {
                Label(message, systemImage: "checkmark.circle.fill").font(.callout.weight(.medium))
                    .padding(.horizontal, 18).padding(.vertical, 12).background(.regularMaterial, in: Capsule())
                    .padding(.horizontal).padding(.bottom, 18).allowsHitTesting(false)
                    .transition(.opacity)
                    .task(id: message) {
                        UIAccessibility.post(notification: .announcement, argument: message)
                        do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
                        if self.message == message { self.message = nil }
                    }
            }
        }.animation(reduced ? nil : .easeInOut(duration: 0.18), value: message)
    }
}

extension View {
    func galleryHeading() -> some View {
        font(.title2.bold()).accessibilityAddTraits(.isHeader)
    }
    func galleryToast(_ message: Binding<String?>) -> some View { modifier(ToastOverlay(message: message)) }
}

enum WallBookmark {
    static func key(scope: UUID?, source: PhotoSource, filter: BackupFilter, favorites: Bool = false) -> String {
        "wall." + (scope?.uuidString ?? "device") + "." + WallFilter(source: source, favorites: favorites, status: filter).bookmark
    }
    static func save(_ item: GalleryItem, key: String) {
        UserDefaults.standard.set(item.id, forKey: key)
        UserDefaults.standard.set(item.remote?.id, forKey: key + ".remote")
    }
    static func remote(scope: UUID) -> Int? {
        let defaults = UserDefaults.standard
        let filter = BackupFilter(rawValue: defaults.string(forKey: "gallery.backup.filter") ?? "") ?? .all
        let selection = WallFilter(savedSource: defaults.string(forKey: "gallery.last.source") ?? "",
                                   favorites: defaults.bool(forKey: "gallery.favoriteOnly"), status: filter)
        guard selection.pagesNAS else { return nil }
        let order = WallOrder(rawValue: defaults.string(forKey: "wall.order") ?? "") ?? .capture
        let suffix = order == .capture ? "" : "." + order.rawValue
        return defaults.object(forKey: key(scope: scope, source: selection.source, filter: filter) + suffix + ".remote") as? Int
    }
}

struct WallDayHeader: View {
    let day: TimelineDay
    let month: String
    let partial: Bool
    let compact: Bool
    let trip: Int?
    let showEvents: Bool
    let calendar: () -> Void
    let select: () -> Void
    let range: () -> Void
    let showTrip: () -> Void
    let event: (Range<Int>) -> Void
    @AppStorage("map.resolve") private var resolve = false

    private var title: String {
        let cal = WallDate.calendar
        if cal.isDateInToday(day.date) { return "今天 " + day.date.formatted(.dateTime.weekday(.wide)) }
        if cal.isDateInYesterday(day.date) { return "昨天 " + day.date.formatted(.dateTime.weekday(.wide)) }
        if let prior = cal.date(byAdding:.day,value:-2,to:Date()), cal.isDate(prior,inSameDayAs:day.date) { return "前天" }
        if day.date == .distantPast { return WallDate.title(day.stamp) }
        return day.date.formatted(.dateTime.year().month().day().weekday(.abbreviated))
    }
    private var count: String {
        let label = compact || day.videos == 0 ? "\(day.range.count) 项" : "\(day.range.count-day.videos) 张 · \(day.videos) 视频"
        return (partial ? "已载 " : "") + label
    }
    var body: some View {
        VStack(alignment:.leading,spacing:4) {
            if day.startsMonth && !compact && day.date != .distantPast {
                HStack {
                    Button(WallDate.title(WallDate.month(day.stamp)),action:calendar).font(.title3.bold())
                    Spacer()
                    Text(month).font(.caption).foregroundStyle(.secondary)
                }
            }
            ViewThatFits(in:.horizontal) {
                HStack(spacing:7) { date; location; Spacer(minLength:0); details }.fixedSize(horizontal:true,vertical:false)
                VStack(alignment:.leading,spacing:2) { date; HStack { location; Spacer(); details } }
            }
            if let trip, !compact {
                Button(action:showTrip) { Label("旅行片段 · 展开 \(trip) 项",systemImage:"map").font(.caption.bold()) }
            }
        }.font(.subheadline).buttonStyle(.plain)
            .padding(.horizontal,GalleryStyle.inset).padding(.vertical,compact ? 4 : 8)
            .frame(maxWidth:.infinity,alignment:.leading).background(.regularMaterial)
    }
    private var date: some View {
        Button(action:calendar) {
            HStack(spacing:4) { Text(title).fontWeight(.semibold); Image(systemName:"chevron.down").font(.caption2) }
                .frame(minHeight:30).contentShape(Rectangle())
        }.accessibilityAddTraits(.isHeader).accessibilityHint("跳转到日期")
            .contextMenu { Button("从此日期开始选择", action: range) }
    }
    @ViewBuilder private var details: some View {
        if showEvents && !day.events.isEmpty {
            Menu {
                let bounds = [0] + day.events + [day.range.count]
                ForEach(0..<(bounds.count-1),id:\.self) { i in
                    Button("片段 \(i+1) · \(bounds[i+1]-bounds[i]) 项") {
                        event((day.range.lowerBound+bounds[i])..<(day.range.lowerBound+bounds[i+1]))
                    }
                }
            } label: { Label("\(day.events.count+1)",systemImage:"rectangle.stack").font(.caption) }
        }
        Button(count,action:select).font(.caption).foregroundStyle(.secondary).accessibilityHint("选择当天已加载项目")
    }
    @ViewBuilder private var location: some View {
        if day.place != nil || (resolve && day.latitude != nil) {
            NavigationLink {
                PhotoMap()
            } label: {
                if let name = day.place { Text(name) }
                else if let lat = day.latitude, let lng = day.longitude { PlaceLabel(lat:lat,lng:lng,title:nil) }
            }.font(.caption).foregroundStyle(.secondary).lineLimit(1).accessibilityHint("打开地图相册")
        }
    }
}
