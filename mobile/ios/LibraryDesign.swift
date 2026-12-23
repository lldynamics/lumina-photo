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
        case .phone: "当前没有上传记录或已匹配的 NAS 照片。备份不会移除本机原件。"
        case .nas: "未匹配本机原件。可以下载到系统相册或保存为离线相册。"
        case .offline: "登录有效期内可离线查看。到期后锁定，退出登录时清除离线副本。"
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
    @AppStorage(CredentialStore.endpointKey) private var receiver = ""
    @State private var preparingBackup: Task<Void, Never>?
    @State private var backupIssue: String?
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
                Section("照片来源") {
                    LabeledContent("本机相册", value: facts.original)
                    LabeledContent("NAS 图库", value: facts.nas)
                    LabeledContent("离线副本", value: facts.offline)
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
                    Text("离线副本用于在 App 内查看，到期锁定，退出账号时清除，不能用于核验独立备份。")
                        .font(.footnote).foregroundStyle(.secondary)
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
        .onDisappear { preparingBackup?.cancel() }
        .onChange(of: receiver) { _, _ in backupIssue = nil }
        .onChange(of: store.revision) { _, _ in updateLocal() }
    }

    private func updateLocal() {
        guard let id = current.local?.id, let local = store.local.first(where: { $0.id == id }) else { return }
        refreshed = GalleryItem(local: local, remote: current.remote)
    }

    private func startBackup(_ photo: LocalPhoto, endpoint: String) {
        guard preparingBackup == nil, state == .phone, current.local?.id == photo.id else { return }
        backupIssue = nil
        preparingBackup = Task {
            defer { preparingBackup = nil }
            do {
                try await TransferAutomation.shared.startSingleBackup(id: photo.id, modified: photo.modified, endpoint: endpoint)
                if !Task.isCancelled { route = .queue }
            } catch is CancellationError {
                return
            } catch {
                if !Task.isCancelled { backupIssue = error.localizedDescription }
            }
        }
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
        case .phone:
            if let photo = current.local {
                if receiver.isEmpty {
                    Button("连接备份接收端", systemImage: "qrcode.viewfinder") { route = .home }
                    Text("配对后返回这里，即可单独备份当前项目。").font(.footnote).foregroundStyle(.secondary)
                } else if !work.queue.isEmpty {
                    Button("查看未完成的备份任务", systemImage: "list.bullet") { route = .queue }
                    Text("先处理现有任务，再备份当前项目。").font(.footnote).foregroundStyle(.secondary)
                } else {
                    let busy = work.preparingQueue || work.running || work.preflighting || work.checkingStatus
                    Text("仅上传当前\(photo.video ? "视频" : photo.live ? "实况照片及动态部分" : "照片")至 \(ConnectionSummary.destination(receiver))。")
                        .font(.footnote).foregroundStyle(.secondary)
                    Button(photo.video ? "立即备份这个视频" : "立即备份这张照片", systemImage: "icloud.and.arrow.up") {
                        startBackup(photo, endpoint: receiver)
                    }
                    .disabled(preparingBackup != nil || busy)
                    .accessibilityIdentifier("status.singleBackup")
                    if preparingBackup != nil { ProgressView("正在核对原件和备份目标…") }
                    else if busy { Text("备份服务正在处理其他任务，请稍后再试。").font(.footnote).foregroundStyle(.secondary) }
                    if let backupIssue {
                        Label(backupIssue, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                        Button("打开照片备份", systemImage: "icloud") { route = .home }
                    }
                }
            }
            Button("选择上传范围", systemImage: "photo.on.rectangle") { route = .upload }
                .disabled(preparingBackup != nil)
        case .matched:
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

/// Shows only the conditions in effect. Choosing filters lives in `PhotoFilterMenu` in the
/// navigation bar, so an unfiltered library starts with photos instead of a row of controls.
struct PhotoFilters: View {
    @Binding var source: PhotoSource
    @Binding var favorites: Bool
    @Binding var filter: BackupFilter

    private var active: WallFilter { .init(source: source, favorites: favorites, status: filter) }
    private func reset() {
        source = .all
        favorites = false
        filter = .all
    }

    var body: some View {
        if active.count > 0 {
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    if source != .all {
                        Button { source = .all } label: { Chip(title: source.title, selected: true, remove: true) }
                            .accessibilityLabel("移除条件，\(source.title)").accessibilityIdentifier("gallery.source")
                    }
                    if favorites {
                        Button { favorites = false } label: {
                            Chip(title: "收藏", selected: true, symbol: "heart.fill", remove: true)
                        }.accessibilityLabel("移除条件，收藏").accessibilityIdentifier("gallery.favorites")
                    }
                    if filter != .all {
                        Button { filter = .all } label: { Chip(title: filter.label, selected: true, remove: true) }
                            .accessibilityLabel("移除条件，\(filter.label)")
                    }
                    if active.count > 1 {
                        Button("清除筛选", action: reset).font(.subheadline).foregroundStyle(.tint)
                            .frame(minHeight: 44).padding(.leading, 4)
                    }
                }.padding(.horizontal, GalleryStyle.inset)
            }
            .scrollIndicators(.hidden)
            .buttonStyle(.plain)
            .transition(.opacity)
        }
    }
}

/// The navigation bar entry for source, favorites and backup status filters.
struct PhotoFilterMenu: View {
    @Environment(GalleryStore.self) private var store
    @State private var nasFilter = false
    @State private var inbox = false
    @Binding var source: PhotoSource
    @Binding var favorites: Bool
    @Binding var filter: BackupFilter
    var order: WallOrder = .capture
    var newer = 0
    var legacy = false
    var loadNewer: (() -> Void)?
    @State private var explaining = false

    private var active: WallFilter { .init(source: source, favorites: favorites, status: filter) }

    var body: some View {
        Menu {
            Picker("照片来源", selection: $source) {
                ForEach(PhotoSource.allCases, id: \.self) { item in Text(item.title).tag(item) }
            }.pickerStyle(.inline)
            if store.api != nil {
                Button("NAS 待整理", systemImage: "tray") { inbox = true }.disabled(store.offline)
                Button("NAS 星级与媒体类型", systemImage: "star") { nasFilter = true }.disabled(store.offline)
            }
            Toggle(isOn: $favorites) { Label("仅显示收藏", systemImage: "heart") }
            Picker(selection: $filter) {
                ForEach(BackupFilter.allCases, id: \.self) { choice in Text(choice.label).tag(choice) }
            } label: {
                Label("备份与离线状态", systemImage: "checkmark.shield")
                Text(filter.label)
            }.pickerStyle(.menu)
            Divider()
            if newer > 0, let loadNewer {
                Button("加载较新的 \(newer) 项", systemImage: "arrow.up.circle", action: loadNewer)
            }
            if legacy && source != .phone { Text("当前 NAS 仅支持按拍摄时间浏览") }
            else { Text("按\(order.label)排列") }
            Button("状态说明", systemImage: "questionmark.circle") { explaining = true }
            if active.count > 0 {
                Button("清除全部筛选", systemImage: "xmark.circle", role: .destructive) {
                    source = .all; favorites = false; filter = .all
                }
            }
        } label: {
            Label(active.count == 0 ? "筛选" : "筛选 \(active.count)",
                  systemImage: active.count == 0 ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
        }
        .accessibilityValue(active.count == 0 ? "未筛选" : "\(active.count) 个条件")
        .accessibilityIdentifier("gallery.filter")
        .sheet(isPresented: $nasFilter) { NASFilterView(favorites: favorites) }
        .sheet(isPresented: $inbox) { NASFilterView(inbox: true) }
        .alert("备份与离线状态", isPresented: $explaining) {
            Button("好", role: .cancel) {}
        } message: {
            Text("仅本机表示没有上传记录，也没有匹配到 NAS 原件。匹配或上传成功都不能证明独立备份已经完成。")
        }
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

struct GalleryToast: Equatable {
    enum Tone { case success, info, warning }
    let message: String
    let tone: Tone

    init(_ message: String, _ tone: Tone = .success) {
        self.message = message
        self.tone = tone
    }

    @ViewBuilder var icon: some View {
        switch tone {
        case .success: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
        case .info: Image(systemName: "info.circle.fill").foregroundStyle(.blue)
        case .warning: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
        }
    }
}

private struct ToastOverlay: ViewModifier {
    @Binding var toast: GalleryToast?
    @Environment(\.accessibilityReduceMotion) private var reduced
    func body(content: Content) -> some View {
        content.overlay(alignment: .top) {
            if let toast {
                Label { Text(toast.message) } icon: { toast.icon }
                    .font(.callout.weight(.medium))
                    .multilineTextAlignment(.leading)
                    .lineLimit(3)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(.primary.opacity(0.08), lineWidth: 0.5)
                    }
                    .shadow(color: .black.opacity(0.14), radius: 10, y: 4)
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                    .allowsHitTesting(false)
                    .transition(reduced ? .opacity : .move(edge: .top).combined(with: .opacity))
                    .task(id: toast) {
                        UIAccessibility.post(notification: .announcement, argument: toast.message)
                        do { try await Task.sleep(for: .seconds(toast.tone == .warning ? 5 : 2.5)) } catch { return }
                        if self.toast == toast { self.toast = nil }
                    }
            }
        }.animation(reduced ? nil : .snappy(duration: 0.22), value: toast)
    }
}

private struct OLEDListBackground: ViewModifier {
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(appearance.isOLED ? .hidden : .automatic)
            .background(appearance.isOLED ? Color.black : Color.clear)
    }
}

extension View {
    func galleryHeading() -> some View {
        font(.title2.bold()).accessibilityAddTraits(.isHeader)
    }
    func galleryToast(_ message: Binding<String?>) -> some View {
        modifier(ToastOverlay(toast: Binding(get: { message.wrappedValue.map { GalleryToast($0) } },
                                             set: { message.wrappedValue = $0?.message })))
    }
    func galleryToast(_ toast: Binding<GalleryToast?>) -> some View { modifier(ToastOverlay(toast: toast)) }
    func galleryOLEDBackground() -> some View { modifier(OLEDListBackground()) }

    /// iOS 26 draws Liquid Glass bars with a scroll edge effect. A forced bar material would
    /// replace it with an opaque band, so only older systems get the explicit background.
    @ViewBuilder func galleryLegacyBarBackground(_ material: Material) -> some View {
        if #available(iOS 26, *) { self } else { toolbarBackground(material, for: .navigationBar) }
    }

    /// Collapse the tab bar while scrolling down through content on iOS 26.
    @ViewBuilder func galleryTabBarMinimize() -> some View {
        if #available(iOS 26, *) { tabBarMinimizeBehavior(.onScrollDown) } else { self }
    }

    /// Floating controls over photos: Liquid Glass on iOS 26, a bordered material before it.
    @ViewBuilder func galleryFloatingGlass<S: Shape>(in shape: S, interactive: Bool = true) -> some View {
        if #available(iOS 26, *) {
            glassEffect(interactive ? .regular.interactive() : .regular, in: shape)
        } else {
            background(.regularMaterial, in: shape)
                .overlay { shape.stroke(.primary.opacity(0.08), lineWidth: 0.5) }
                .shadow(color: .black.opacity(0.16), radius: 10, y: 4)
        }
    }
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
    let source: PhotoSource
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
        // The month row above already names the year and month. Repeat only what it lacks.
        if showsMonth { return day.date.formatted(.dateTime.month().day().weekday(.abbreviated)) }
        if cal.component(.year, from: day.date) == cal.component(.year, from: Date()) {
            return day.date.formatted(.dateTime.month().day().weekday(.abbreviated))
        }
        return day.date.formatted(.dateTime.year().month().day().weekday(.abbreviated))
    }
    private var showsMonth: Bool { day.startsMonth && !compact && day.date != .distantPast }
    private var count: String {
        let label = compact || day.videos == 0 ? "\(day.range.count) 项" : "\(day.range.count-day.videos) 张 · \(day.videos) 视频"
        return (partial ? "已载 " : "") + label
    }
    var body: some View {
        VStack(alignment:.leading,spacing:4) {
            if showsMonth {
                HStack {
                    Button(WallDate.title(WallDate.month(day.stamp)),action:calendar).font(.title3.bold())
                    Spacer()
                    if !month.isEmpty { Text(month).font(.caption).foregroundStyle(.secondary) }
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
            .padding(.horizontal,GalleryStyle.inset).padding(.vertical,compact ? 4 : 6)
            .frame(maxWidth:.infinity,alignment:.leading).background(.background.opacity(0.94))
    }
    private var date: some View {
        Button(action:calendar) {
            HStack(spacing:4) { Text(title).fontWeight(.semibold); Image(systemName:"chevron.down").font(.caption2) }
                .frame(minHeight:44).contentShape(Rectangle())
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
            } label: {
                Label("\(day.events.count+1) 个片段",systemImage:"rectangle.stack").font(.caption).foregroundStyle(.secondary)
            }.accessibilityHint("按时间和地点查看当天的片段")
        }
        Button(count,action:select).font(.caption).foregroundStyle(.secondary).accessibilityHint("选择当天已加载项目")
    }
    @ViewBuilder private var location: some View {
        if let target = day.mapTarget(source: source), day.place != nil || resolve {
            NavigationLink {
                DayPhotoMap(target: target)
            } label: {
                if let name = day.place { Text(name) }
                else if let lat = day.latitude, let lng = day.longitude { PlaceLabel(lat:lat,lng:lng,title:nil) }
            }.font(.caption).foregroundStyle(.secondary).lineLimit(1).accessibilityHint("打开地图相册")
        }
    }
}

// NAS queries use the server selection and page through the entire matching range.
private struct NASFilterView: View {
    @Environment(\.dismiss) private var dismiss
    @State var favorites = false
    @State var inbox = false
    @State private var stars = 0
    @State private var kind = "全部"
    private var results: AlbumLink {
        var query = kind == "全部" ? [:] : PhotoQuery(kind).filter
        if stars > 0 { query["minRating"] = String(stars) }
        if inbox { query["inbox"] = "1" }
        if favorites { query["favorite"] = "1" }
        let title = [inbox ? "NAS 待整理" : "NAS", kind, stars > 0 ? "\(stars) 星以上" : "", favorites ? "收藏" : ""]
            .filter { !$0.isEmpty }.joined(separator: " · ")
        return AlbumLink(id: "nas-filter-" + title, title: title, count: 0, symbol: "tray", filter: query)
    }

    var body: some View {
        NavigationStack {
            let link = results
            AlbumPhotos(link: link).id(link.id)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Picker("最低星级", selection: $stars) {
                                Text("不限星级").tag(0)
                                ForEach(1...5, id: \.self) { Text("\($0) 星及以上").tag($0) }
                            }
                            Picker("媒体类型", selection: $kind) {
                                ForEach(["全部", "照片", "视频", "实况", "RAW", "截图"], id: \.self) { Text($0) }
                            }
                            Toggle("仅待整理", isOn: $inbox)
                            Toggle("仅收藏", isOn: $favorites)
                        } label: { Label("星级与媒体类型", systemImage: "line.3.horizontal.decrease.circle") }
                    }
                }
        }
    }
}
