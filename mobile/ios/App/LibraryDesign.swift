import SwiftUI

enum AppearanceMode: String, CaseIterable, Identifiable {
    case system = "跟随系统"
    case light = "浅色"
    case dark = "深色"
    case oled = "深色（纯黑 OLED）"
    var id: String { rawValue }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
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
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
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
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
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
        case .receiptUnavailable: "exclamationmark.icloud"
        case .failed, .missing: "exclamationmark.triangle.fill"
        }
    }

    var tint: Color {
        switch self {
        case .missing, .failed: .red
        case .receiptUnavailable: .orange
        case .sending, .uploaded: .blue
        case .verified: .green
        case .offline, .matched: .teal
        default: .secondary
        }
    }

    var advice: String {
        switch self {
        case .missing: "请保留现有副本。检查 NAS 存储是否在线，再刷新图库。"
        case .receiptUnavailable: "暂时无法核实备份回执。请保留原件，历史记录仅供参考。"
        case .failed: "保留本机原件。请到备份任务查看失败原因并重试。"
        case .waiting, .paused, .sending: "请到备份任务查看传输进度。原件与独立备份均需核验。"
        case .uploaded: "已记录上传，尚未确认独立备份。请保留本机原件。"
        case .verified: "上次核验时已有独立备份。清理前仍须在备份页重新核对原件和回执。"
        case .matched: "原件内容一致，未取得独立备份凭据。请保留本机原件。"
        case .phone: "当前没有上传记录或已匹配的 NAS 照片。备份不会移除本机原件。"
        case .nas: "未匹配本机原件。可以选择保存在 App 内或存到系统相册。"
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
    var verified: ((RemotePhoto) -> Void)? = nil
    @State private var route: TransferTab?
    @State private var detent: PresentationDetent = .large
    private enum Request { case checkOriginal, saveToPhotos, retryReceipts }
    @State private var request: Request?
    @State private var confirmation = false
    @State private var offlineTask: UUID?
    @State private var checkMessage: String?
    @State private var originalVerified = false
    @State private var refreshed: GalleryItem?
    @State private var downloadMessage = ""
    @AppStorage(CredentialStore.endpointKey) private var receiver = ""
    @State private var preparingBackup: Task<Void, Never>?
    @State private var backupIssue: String?
    private var current: GalleryItem {
        var result = refreshed ?? item
        // A timeline row may predate lazy hashing. Adopt a verified copy only
        // for the same scan or the single download just requested here.
        if let photo = result.remote, photo.contentKey == nil,
           let saved = store.savedOriginals[photo.id], photo.acceptsVerification(saved),
           photo.sourceVersion != nil || store.downloads.jobs.contains(where: { $0.id == offlineTask && $0.phase == .finished }) {
            result.remote = saved
        }
        return result
    }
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
                    if let checkMessage { Text(checkMessage).font(.callout).accessibilityIdentifier("status.checkResult") }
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
                    if current.local?.receiptIssue == .receiver {
                        Button("检查备份接收端", systemImage: "network") { route = .home }
                            .accessibilityIdentifier("status.checkReceiver")
                    } else if current.local?.receiptIssue == .storage {
                        if let history = current.local?.historicalReceipt {
                            LabeledContent("上次记录（仅供参考）", value: history.rawValue)
                        }
                        Button("重新读取备份回执", systemImage: "arrow.clockwise") { request = .retryReceipts }
                            .disabled(request != nil || store.loadingLocal).accessibilityIdentifier("status.retryReceipts")
                        if request == .retryReceipts { ProgressView("正在读取回执…") }
                    }
                    LabeledContent("上次回执核验", value: current.local?.checkedAt?.formatted() ?? "暂无可用记录")
                }
                if let photo = current.remote, let api = store.api {
                    downloadActions(photo, api: api)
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
        .onAppear(perform: updateLocal)
        .onChange(of: receiver) { _, _ in backupIssue = nil }
        .onChange(of: store.revision) { _, _ in updateLocal() }
        .onChange(of: store.visibleScope) { _, _ in if item.remote != nil { dismiss() } }
        .task(id: request) { await performRequest() }
        .alert("保存原件到系统相册？", isPresented: $confirmation) {
            Button("取消", role: .cancel) {}
            Button("保存") { request = .saveToPhotos }
        } message: {
            Text(current.remote?.systemSaveNotice ?? "")
        }
    }

    @ViewBuilder private func downloadActions(_ photo: RemotePhoto, api: GalleryAPI) -> some View {
        let available = photo.isMissing != true && photo.deletedAt == nil
        // A single-item check can succeed before the cached wall reconnects.
        let offline = store.offline && !originalVerified
        let blocked = request != nil || offline || store.hasUnlockedFolders || api.session.isLocked
        Section("保存原件") {
            if store.hasOfflineCopy(photo) {
                LabeledContent("App 内离线可用至", value: api.session.expires.formatted())
                    .accessibilityIdentifier("status.offlineSaved")
            } else if available {
                if let job = store.downloads.jobs.first(where: { $0.source == photo.offlineSource && $0.phase != .finished }) {
                    Label("App 内离线任务 · \(job.phase.rawValue)", systemImage: "arrow.down.circle")
                    if let error = job.error { Text(error).font(.footnote).foregroundStyle(.red) }
                } else {
                    Button("保存到 App 离线空间", systemImage: "arrow.down.circle") {
                        do { offlineTask = try store.downloads.saveOffline(photo); downloadMessage = "" }
                        catch { downloadMessage = error.localizedDescription }
                    }.disabled(blocked).accessibilityIdentifier("status.saveOffline")
                }
            }
            Text("App 内的离线副本在登录到期时锁定，退出账号时清除，不计入独立备份。")
                .font(.footnote).foregroundStyle(.secondary)
            if available && current.local == nil {
                Button("存到系统相册", systemImage: "square.and.arrow.down") { confirmation = true }
                    .disabled(blocked).accessibilityIdentifier("status.saveToPhotos")
                if request == .saveToPhotos { ProgressView("正在准备保存…") }
            }
            if store.hasUnlockedFolders { Text("请先锁定隐私文件夹再创建下载任务。").font(.footnote) }
            else if offline { Text("连接 NAS 后可下载原件。").font(.footnote) }
            if !downloadMessage.isEmpty { Text(downloadMessage).font(.footnote) }
            NavigationLink("下载与离线相册") { OfflinePage() }
        }
    }

    private func performRequest() async {
        guard let action = request else { return }
        defer { request = nil }
        if action == .retryReceipts {
            await store.refreshLocal(work: work, scope: GalleryStore.transferScope(work))
            updateLocal()
            return
        }
        guard let photo = current.remote, let api = store.api else { return }
        do {
            switch action {
            case .retryReceipts: return
            case .saveToPhotos:
                guard current.local == nil, photo.isMissing != true, photo.deletedAt == nil else { throw GalleryError.mismatch }
                try await store.downloads.saveToSystemPhotos([photo])
                guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                downloadMessage = "已加入系统相册保存任务。"
            case .checkOriginal:
                checkMessage = nil
                let result = try await api.checkOriginal(photo)
                guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked else { return }
                switch result {
                case .available(let fresh):
                    originalVerified = true
                    refreshed = GalleryItem(local: current.local, remote: fresh)
                    verified?(fresh)
                    checkMessage = photo.contentKey == nil && photo.sourceVersion == nil
                        ? "已核验 NAS 当前原件。旧记录没有版本信息，无法比较历史内容。" : "已核验 NAS 原件，版本一致。"
                    await store.applyVerifiedOriginal(fresh, for: photo, api: api)
                case .missing: checkMessage = "NAS 仍标记原件缺失，请检查存储或重新扫描。"
                case .changed: checkMessage = "原件版本已变化，请刷新图库后重新选择。"
                case .notVisible: checkMessage = "此记录已移除或当前账号无权查看。"
                case .unverified: checkMessage = "NAS 未能核验完整原件，请检查存储后重试。"
                }
            }
        } catch {
            guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
            if action == .checkOriginal {
                let notVerified = String(localized: "未能连接 NAS，原件状态尚未更新。请联网后重试。")
                if (error as? URLError)?.code == .notConnectedToInternet {
                    checkMessage = notVerified
                } else {
                    checkMessage = TransferRules.connectionError(error, fallback: error is URLError ? notVerified : nil)
                }
            } else { downloadMessage = TransferRules.connectionError(error) }
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func updateLocal() {
        guard let id = current.local?.id, let index = store.localOffsets?[id], store.local.indices.contains(index),
              store.local[index].id == id else { return }
        refreshed = GalleryItem(local: store.local[index], remote: current.remote)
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
                if !Task.isCancelled { backupIssue = TransferRules.connectionError(error) }
            }
        }
    }

    @ViewBuilder private var action: some View {
        switch state {
        case .missing:
            Button("重新检查 NAS 原件", systemImage: "arrow.clockwise") { request = .checkOriginal }
                .disabled(request != nil || store.api == nil).accessibilityIdentifier("status.checkOriginal")
            if request == .checkOriginal { ProgressView("正在核验这项原件…") }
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
        case .nas, .offline, .receiptUnavailable: EmptyView()
        default:
            Button(state == .failed ? "查看原因并重试" : "查看任务与核验回执", systemImage: "list.bullet") {
                route = .queue
            }
        }
    }
}

extension GalleryStore {
    func signal(_ item: GalleryItem, work: UploadModel) -> LibrarySignal {
        signal(item, queueStates: work.libraryQueue)
    }

    func signal(_ item: GalleryItem, queueStates: [String: QueueState]) -> LibrarySignal {
        LibrarySignal.resolve(item, queue: item.local.flatMap { queueStates[$0.id] },
                              saved: hasOfflineCopy(item.remote))
    }
}

@MainActor
enum WallTileDateFormat {
    private static let formatter: DateFormatter = {
        let fmt = DateFormatter()
        fmt.dateStyle = .short
        fmt.timeStyle = .short
        return fmt
    }()

    static func string(for date: Date) -> String {
        date == .distantPast ? "日期未知" : formatter.string(from: date)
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
    @AppStorage("gallery.tileSpacing") private var spacingStyle = GridSpacingStyle.standard
    @AppStorage("gallery.tileRadius") private var cornerStyle = TileCornerStyle.sharp
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var soft = false
    var body: some View {
        let gap = spacingStyle.points
        let cols = max(2, columns)
        VStack(alignment: .leading, spacing: 10) {
            Capsule()
                .fill(Color.secondary.opacity(0.14))
                .frame(width: 118, height: 14)
                .padding(.horizontal, GalleryStyle.inset)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: gap), count: cols), spacing: gap) {
                ForEach(0..<(cols * 4), id: \.self) { _ in
                    RoundedRectangle(cornerRadius: cornerStyle.radius, style: .continuous)
                        .fill(Color.secondary.opacity(0.12))
                        .aspectRatio(1, contentMode: .fit)
                }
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
                    .galleryFloatingGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous), interactive: false)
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
        }
        .animation(reduced ? nil : .snappy(duration: 0.22), value: toast)
        .sensoryFeedback(trigger: toast) { _, next in
            guard let next else { return nil }
            switch next.tone {
            case .success: return .success
            case .info: return .selection
            case .warning: return .warning
            }
        }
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
