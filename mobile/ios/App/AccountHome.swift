import Combine
import CoreSpotlight
import UIKit
import SwiftUI
import Photos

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
                             ? String(localized: "未配对接收端")
                             : work.results.isEmpty
                             ? automation.phase.displayTitle
                             : String(localized: "\(automation.phase.displayTitle) · 已核验 \(work.confirmedCount)/\(work.results.count)"))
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
            if work.running || !work.queue.isEmpty || !work.failures.isEmpty || work.restoreFailed {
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
                        if work.restoreFailed {
                            Text("上传记录暂时不可用，点此重试").foregroundStyle(.orange)
                        } else if !work.failures.isEmpty {
                            Text("\(work.failures.count) 项失败，查看并重试").foregroundStyle(.orange)
                        }
                    }
                }
                .accessibilityIdentifier("account.backup.tasks")
            }
        }
    }
}

struct AccountHome: View {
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
                Button { nasManager = true } label: {
                    HStack {
                        Label(store.api == nil ? "连接 NAS 相册" : "管理 NAS 与连接诊断", systemImage: "externaldrive.connected.to.line.below")
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                if let api = store.api {
                    NavigationLink {
                        NASControlCenterView()
                    } label: {
                        Label("NAS 服务端控制台", systemImage: "server.rack")
                    }
                    Button { syncing = true } label: {
                        HStack {
                            Label("跨设备同步", systemImage: "arrow.triangle.2.circlepath")
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        }
                        .contentShape(Rectangle())
                    }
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
                if let status = work.serverStatus, let free = status.primaryFreeBytes {
                    let low = SpaceWarning.nas(primary: free, backup: nil, reserve: status.minFreeBytes)
                    LabeledContent("NAS 可用空间") {
                        Text(formatByteSize(free)).monospacedDigit().foregroundStyle(low ? Color.orange : Color.secondary)
                    }
                }
                if let status = work.serverStatus, let free = status.backupFreeBytes {
                    let low = status.backupMounted && SpaceWarning.nas(primary: nil, backup: free, reserve: status.minFreeBytes)
                    LabeledContent("独立备份可用空间") {
                        Text(formatByteSize(free)).monospacedDigit().foregroundStyle(low ? Color.orange : Color.secondary)
                    }
                }
            }
            Section("设置") {
                NavigationLink { AppearanceSettings() } label: {
                    LabeledContent {
                        Text(appearance.displayTitle)
                    } label: { Label("外观与显示", systemImage: "paintbrush") }
                }
                NavigationLink { StatusLegend() } label: { Label("照片状态标记说明", systemImage: "questionmark.circle") }
            }
            Section("帮助与隐私") {
                NavigationLink { LibraryGuide() } label: {
                    Label("使用指南", systemImage: "book")
                }.accessibilityIdentifier("account.guide")
                PrivacyPolicyLink()
                NavigationLink { LibraryDataGuide() } label: {
                    Label("数据存储与删除", systemImage: "externaldrive.badge.person.crop")
                }.accessibilityIdentifier("account.data")
                Link(destination: LibraryGuide.support) {
                    Label("技术支持与常见问题", systemImage: "safari")
                }.accessibilityIdentifier("account.support")
                LabeledContent("Lumina 相册", value: LibraryGuide.version)
                    .accessibilityIdentifier("account.version")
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

struct PrivacyPolicyLink: View {
    var body: some View {
        Link(destination: LibraryGuide.support.appending(path: "privacy", directoryHint: .isDirectory)) {
            Label("隐私政策", systemImage: "hand.raised")
        }.accessibilityIdentifier("lumina.privacy")
    }
}

struct LibraryGuide: View {
    @Environment(GalleryStore.self) private var store
    static let support = URL(string: "https://apps.chengjinfang.com/lumina-photo/")!
    static var version: String {
        let info = Bundle.main.infoDictionary
        let release = info?["CFBundleShortVersionString"] as? String ?? "–"
        let build = info?["CFBundleVersion"] as? String ?? "–"
        return "\(release) (\(build))"
    }

    var body: some View {
        List {
            Section {
                Text("无需注册。在「照片」页选择允许查看的照片，即可浏览、对比和整理。你可以随时在系统设置中调整访问范围。")
                if store.canRead {
                    NavigationLink("分析照片与画质") { InsightPanel() }
                }
            } header: { Label("本机照片", systemImage: "photo.on.rectangle") }
            Section {
                Text("家里已运行 Lumina Photo 服务时，使用管理员提供的 HTTPS 地址和账号登录。浏览图库和备份照片需要分别授权。")
                NavigationLink { NASManager() } label: {
                    Label("连接 NAS 相册", systemImage: "externaldrive")
                }
            } header: { Label("浏览家庭图库", systemImage: "person.2") }
            Section {
                Text("配对上传接收端，确认目标后先试传几张照片。自动备份默认关闭。上传后请核验独立副本，并试着恢复原件。")
                Button("打开照片备份") { store.backupPage = .home }
                    .accessibilityIdentifier("guide.backup")
            } header: { Label("照片备份", systemImage: "icloud.and.arrow.up") }
            Section {
                NavigationLink("数据存储与删除") { LibraryDataGuide() }
                PrivacyPolicyLink()
            }
        }
        .navigationTitle("使用指南")
        .navigationBarTitleDisplayMode(.inline)
        .galleryOLEDBackground()
    }
}

private struct LibraryDataGuide: View {
    var body: some View {
        List {
            Section("系统照片") {
                Text("删除本机原件或释放空间会向系统请求确认。开启 iCloud 照片后，删除会同步到其他设备。请先确认备份可恢复。")
            }
            Section("本机索引与私密相册") {
                Text("在「我的 → 整理工作台 → 分析照片与画质 → 管理本机索引」清除文字、画质与指纹索引。清除索引会保留原件。")
                Text("私密相册保存在本机。卸载、换机或重设生物识别前，请逐本导出加密备份，把恢复码与文件分开保管。")
            }
            Section("NAS 与离线副本") {
                Text("备份保存在你配对的接收端。关闭自动备份后，请检查仍在进行的任务。退出图库账号会清除该账号的离线内容，接收端的原件仍会保留。")
                Text("移入 NAS 回收站会影响其他成员。清空前请确认无需恢复。")
            }
            Section { PrivacyPolicyLink() }
        }
        .navigationTitle("数据存储与删除")
        .navigationBarTitleDisplayMode(.inline)
        .galleryOLEDBackground()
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
                    ForEach(AppearanceMode.allCases) { Text($0.displayTitle).tag($0) }
                }
            } footer: { Text("「深色（纯黑 OLED）」在 OLED 屏幕上更省电，也更能衬托照片。") }
            Section("照片墙") {
                Picker("间距", selection: $spacingStyle) {
                    ForEach(GridSpacingStyle.allCases) { Text($0.displayTitle).tag($0) }
                }
                Picker("缩略图边角", selection: $cornerStyle) {
                    ForEach(TileCornerStyle.allCases) { Text($0.displayTitle).tag($0) }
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
                ForEach([LibrarySignal.phone, .waiting, .paused, .sending, .uploaded, .verified, .matched, .nas, .offline, .failed, .missing, .receiptUnavailable], id: \.self) { signal in
                    Label { Text(signal.displayTitle) } icon: { StatusGlyph(state: signal) }
                }
            } footer: {
                Text("点按照片角标或大图下方的状态，可核对原件位置、上传回执与独立备份。")
            }
        }
        .navigationTitle("照片状态标记").navigationBarTitleDisplayMode(.inline)
        .galleryOLEDBackground()
    }
}
