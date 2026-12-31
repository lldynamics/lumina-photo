import SwiftUI
import PhotosUI
import Photos
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

enum TransferTab: String, Identifiable {
    case home = "备份", upload = "上传", queue = "任务", settings = "备份设置", receipts = "回执与核验", health = "备份健康报告"
    var id: String { rawValue }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
}
private enum Sheet: String, Identifiable {
    case albums, pairing
    var id: String { rawValue }
}

struct BackupStatusGrid: View {
    let counts: BackupCounts
    let showQueue: (QueueFilter) -> Void
    let showReceipts: (ReceiptStage) -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let columns = Array(repeating: GridItem(.flexible(), spacing: 8), count: dynamicTypeSize.isAccessibilitySize ? 2 : 3)
        LazyVGrid(columns: columns, spacing: 8) {
            ForEach(QueueFilter.allCases.dropFirst()) { state in
                backupMetricTile(title: state.displayTitle, count: counts.tasks[state, default: 0],
                                 tint: state == .failed ? .red : state == .paused ? .orange : .blue) {
                    showQueue(state)
                }
            }
            ForEach(ReceiptStage.allCases) { stage in
                backupMetricTile(title: stage.displayTitle, count: counts.receipts[stage, default: 0],
                                 tint: stage == .verified ? .teal : stage == .ingestFailed ? .red : .orange) {
                    showReceipts(stage)
                }
            }
        }
    }

    private func backupMetricTile(title: String, count: Int, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Text("\(count)")
                    .font(.headline.monospacedDigit())
                    .foregroundStyle(count > 0 ? tint : Color.primary)
                Text(title)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2).minimumScaleFactor(0.85)
            }
            .frame(maxWidth: .infinity, minHeight: 54)
            .padding(.horizontal, 4)
            .background(count > 0 ? tint.opacity(0.11) : Color.secondary.opacity(0.09),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay {
                if count > 0 {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(tint.opacity(0.24), lineWidth: 0.5)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title) \(count) 项")
    }
}

struct TransferView: View {
    var reviewIDs: Set<String>? = nil
    var startAt: TransferTab?
    var confirmedPair: PairingPayload?
    @State private var appliedPair = false
    @State private var scannedOrigin = ""
    var followUpIDs = Set<String>()
    @State private var routed = false
    @Environment(\.dismiss) private var dismissReview
    @Environment(\.openURL) private var openURL
    @ObservedObject var manager = TransferAutomation.shared
    @ObservedObject var work = TransferAutomation.shared.work
    @State private var path: [TransferTab] = []

    func navigate(_ page: TransferTab) {
        if page == .home { path.removeAll() }
        else if let index = path.firstIndex(of: page) { path = Array(path.prefix(through: index)) }
        else { path.append(page) }
    }
    @State private var unlinkGeneration: UUID?
    @State private var sheet: Sheet?
    @State private var selecting = false
    @State var draft = ReceiverDraft()
    @State private var credentialGeneration: UUID?
    @State private(set) var endpoint = CredentialStore.loadEndpoint()
    @State private(set) var token = ""
    @State private var mode: SelectionMode = .albums
    @State private var selection: [PhotosPickerItem] = []
    private struct ManualReview {
        let plan: BackupPlanSettings
        let inspection: Bool?
        let identifiers: [String?]
        let review: SelectionReview
    }
    @State private var pendingSelection: ManualReview?
    private struct PickerCountRequest: Equatable {
        let items: [PhotosPickerItem]
        let filters: BackupAssetFilter
        let access: PHAuthorizationStatus
        let libraryRequest: UUID
    }
    @State private var pickerResult: (request: PickerCountRequest, review: SelectionReview)?
    @State private var queueLimit = 60
    @State private var queueFilter: QueueFilter = .all
    @State private var receiptDisplay = ReceiptDisplay()
    @State var offeredEndpoint: String?
    @State var discoveryScope: UUID?
    @State var pairMessage = ""
    @State var connectionExpanded = false
    @State var connectionSaveIssue: String?
    @State var pairing = false
    @State private var discoveryAttempt = 0
    @State private var nasLogin = false
    @Environment(\.scenePhase) private var backupScenePhase
    @State var devices: (list: BackupDeviceList, scope: String)?
    @State var revoking: (device: BackupDeviceList.Device, scope: String)?
    @State var deviceMessage = ""
    @State private var automaticSetup = false
    @State private var configureAuto = false
    @State private var shareReview = ShareInboxReview()
    @State private var refreshing: Task<Void, Never>?

    var busy: Bool { pairing || work.running || work.preflighting || work.preparingQueue || selecting || manager.userPreparing || manager.autoRunning || manager.shareBusy }
    private var gallery: URL? { TransferRules.webURL(manager.rules.webLinks[endpoint] ?? "") }

    private var pickerCountRequest: PickerCountRequest? {
        guard mode == .manual, !selection.isEmpty else { return nil }
        return PickerCountRequest(items: selection, filters: work.countFilter.assets,
                                  access: work.authStatus, libraryRequest: work.libraryRequest)
    }

    private var pickerReview: SelectionReview? {
        guard let pickerResult, pickerResult.request == pickerCountRequest else { return nil }
        return pickerResult.review
    }

    private func refreshPickerCount() async {
        guard !selecting else { return }
        pickerResult = nil
        guard let request = pickerCountRequest, request.access == .authorized || request.access == .limited else { return }
        let plan = work.uploadExclusions
        let ids = request.items.map(\.itemIdentifier)
        let review = await Task.detached(priority: .userInitiated) {
            TransferAutomation.reviewPicker(ids, plan: plan)
        }.value
        guard !Task.isCancelled, !selecting, request == pickerCountRequest else { return }
        pickerResult = (request, review)
    }

    private var uploadCount: Int? {
        switch mode {
        case .allLibrary: return work.refreshingCounts ? nil : work.allLibraryCount
        case .albums: return work.refreshingCounts || work.countingAlbums ? nil : work.selectedAlbumsAssetCount
        case .manual: return pickerReview?.targets.count
        }
    }

    private var canStartUpload: Bool {
        guard !busy, !work.checkingStatus, !work.restoreFailed else { return false }
        if mode == .manual {
            if work.authStatus == .notDetermined { return !selection.isEmpty }
            return (work.authStatus == .authorized || work.authStatus == .limited) && pickerReview?.eligible == true
        }
        return (work.authStatus == .authorized || work.authStatus == .limited) && (uploadCount ?? 0) > 0
    }

    // Another TransferView (including one presented from NASManager) may
    // complete pairing while this navigation stack is still alive.
    @discardableResult
    private func syncPairing() -> Bool {
        let paired = CredentialStore.loadEndpoint()
        let current = paired.isEmpty ? "" : try? CredentialStore.readToken()
        if credentialGeneration != work.queueGeneration || paired != endpoint || current != token {
            credentialGeneration = nil
            endpoint = paired
            token = current ?? ""
            draft = manager.rules.receiverDraft(primary: paired, token: token)
            unlinkGeneration = nil
            devices = nil
            revoking = nil
            deviceMessage = ""
            receiptDisplay = ReceiptDisplay()
            shareReview = ShareInboxReview()
            pendingSelection = nil
            configureAuto = false
            offeredEndpoint = nil
            discoveryScope = nil
        }
        guard current != nil, paired == work.queueEndpoint else {
            manager.diagnostics = String(localized: "无法读取当前配对，请解锁设备后重试。")
            return false
        }
        credentialGeneration = work.queueGeneration
        return true
    }

    var pairingIsCurrent: Bool {
        credentialGeneration == work.queueGeneration && endpoint == work.queueEndpoint &&
            endpoint == CredentialStore.loadEndpoint() &&
            (endpoint.isEmpty || (try? CredentialStore.readToken()) == token)
    }

    private var uploadButtonTitle: String {
        guard let count = uploadCount, count > 0 else { return String(localized: "核验并上传") }
        switch mode {
        case .allLibrary: return String(localized: "核验并上传全部（\(count) 项）")
        case .albums: return String(localized: "核验并上传所选相册（\(count) 项）")
        case .manual: return String(localized: "核验并上传（\(count) 项）")
        }
    }

    @ViewBuilder private func page(_ destination: TransferTab) -> some View {
        Group {
            switch destination {
            case .home: home
            case .upload: upload
            case .queue:
                TransferTaskList(work: work, manager: manager, queueFilter: $queueFilter, queueLimit: $queueLimit,
                                 refreshing: $refreshing, followUpIDs: followUpIDs, busy: busy, gallery: gallery,
                                 useClient: useClient, pauseBackup: pauseBackup)
            case .settings: settings
            case .receipts: receiptPage
            case .health: health
            }
        }
        .navigationTitle(automaticSetup && destination == .upload ? String(localized: "开启自动备份") : destination.displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if startAt != nil {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismissReview() } }
            }
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            if reviewIDs != nil {
                receiptPage.navigationTitle("待复核回执")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismissReview() } } }
            } else {
                page(.home)
                    .navigationDestination(for: TransferTab.self) { page($0) }
            }
        }
        .onChange(of: path) { _, value in
            if !value.contains(.upload) { automaticSetup = false }
        }
        .onAppear {
            if let startAt, !routed { navigate(startAt); routed = true }
        }
        .task {
            guard syncPairing() else { return }
            if !appliedPair, let confirmedPair {
                appliedPair = true
                connect(confirmedPair)
            }
            if !busy { work.uploadExclusions = manager.rules.automatic.enabled ? manager.rules.automatic : BackupPlanSettings() }
            if manager.rules.automatic.enabled {
                let plan = manager.rules.automatic
                mode = plan.allLibrary ? .allLibrary : .albums
                if !busy {
                    work.selectedAlbumIDs = Set(plan.albumIDs)
                    work.mediaKindFilter = MediaKindFilter(rawValue: plan.kind) ?? .all
                    work.dateRangeFilter = DateRangeFilter(rawValue: plan.range) ?? .all
                    work.allowICloudDownload = plan.iCloud
                }
            }
            await work.refreshLibrary(requestAccess: false)
        }
        .onChange(of: work.queueGeneration) { _, _ in syncPairing() }
        .task(id: discoveryAttempt) {
            if endpoint.isEmpty && !pairing { await discover() }
        }
        .onChange(of: GalleryStore.shared.api?.session.scope) { _, _ in
            // Signing in from the pairing card can reveal a receiver to authorize.
            if endpoint.isEmpty && !pairing { discoveryAttempt &+= 1 }
        }
        .onChange(of: backupScenePhase) { _, phase in
            if phase == .active { syncPairing() }
            if phase == .active && endpoint.isEmpty && !pairing && !pairMessage.isEmpty {
                discoveryAttempt &+= 1
            }
            if phase == .active, path.contains(.upload), !work.loadingLibrary, !busy {
                let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
                if status == .limited || status != work.authStatus { refreshCounts() }
            }
        }
        .onChange(of: mode) { _, _ in work.preflight = nil; pendingSelection = nil }
        .onChange(of: work.statusError) { _, error in
            if error != nil { connectionExpanded = true }
        }
        .onChange(of: work.countFilter) { _, _ in refreshCounts(); pendingSelection = nil }
        .onChange(of: work.selectedAlbumIDs) { _, _ in work.preflight = nil }
        .onChange(of: selection) { _, _ in work.preflight = nil; pendingSelection = nil }
        .sheet(item: $sheet, onDismiss: {
            if !scannedOrigin.isEmpty { navigate(.home); nasLogin = true }
        }) { item in
            switch item {
            case .albums: AlbumPickerSheet(work: work)
            case .pairing:
                QRPairingSheet(onGallery: { scannedOrigin = $0 }, onPaired: connect)
            }
        }
    }

    private func perform(inspection: Bool? = nil, automatic: Bool = false, approved: ManualReview? = nil) {
        guard canStartUpload else { return }
        let initialMode = mode, initialFilter = work.countFilter, initialCount = uploadCount
        let initialAlbums = work.selectedAlbumIDs
        useClient { client in
            selecting = true
            manager.userPreparing = true
            Task {
                defer { selecting = false; manager.userPreparing = false }
                do {
                    var plan = work.uploadExclusions
                    plan.endpoint = endpoint
                    plan.allLibrary = mode == .allLibrary
                    plan.albumIDs = mode == .albums ? Array(work.selectedAlbumIDs) : []
                    plan.kind = work.mediaKindFilter.rawValue
                    plan.range = work.dateRangeFilter.rawValue
                    plan.iCloud = work.allowICloudDownload
                    if automatic {
                        let status = try await work.fetchReceiverStatus(client)
                        let scope = client.scope(for: status)
                        guard scope.stable else { throw TransferError.wrongReceipt }
                        plan.scope = scope.key
                        plan.identity = UUID().uuidString
                        manager.rules.suspended = false
                        manager.rules.automatic = plan
                        manager.foreground()
                        manager.enqueueAutomatic(delay: 1)
                        navigate(.home)
                        return
                    }
                    let snapshot = plan
                    let targets: [AssetUploadTarget]
                    if let approved, mode != .manual || approved.plan != plan || approved.inspection != inspection {
                        work.message = "上传范围或目标已变化，请重新确认。"
                        return
                    }
                    if mode == .manual {
                        let selected = selection.map(\.itemIdentifier)
                        work.preflight = nil
                        work.authStatus = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
                        let review = await Task.detached { TransferAutomation.reviewPicker(selected, plan: snapshot) }.value
                        guard mode == .manual, selection.map(\.itemIdentifier) == selected, initialFilter == work.countFilter,
                              approved == nil || approved?.identifiers == selected else {
                            work.message = "所选项目已变化，请重新确认。"
                            return
                        }
                        guard let request = pickerCountRequest else { return }
                        pickerResult = (request, review)
                        guard review.eligible else {
                            work.message = review.unreadable > 0
                                ? "部分项目没有可用标识或已不可读，本次未开始。请重新选择或在系统设置中调整访问范围。"
                                : "已按条件排除全部项目，本次未开始。"
                            return
                        }
                        let changedCount = initialCount.map { $0 != review.targets.count } ?? false
                        if changedCount || review.needsConfirmation(approved: approved?.review.targets.map(\.id)) {
                            pendingSelection = ManualReview(plan: snapshot, inspection: inspection, identifiers: selected, review: review)
                            return
                        }
                        guard inspection != nil || work.queue.isEmpty else { work.message = "请先处理未完成的任务。"; return }
                        targets = review.targets
                    } else {
                        let raw = mode == .allLibrary
                            ? try await work.resolveAllLibraryTargets(includeHidden: !plan.omitHidden)
                            : try await work.resolveAlbumTargets(includeHidden: !plan.omitHidden)
                        targets = await Task.detached { TransferAutomation.filtered(raw, plan: snapshot) }.value
                        guard mode == initialMode, initialFilter == work.countFilter, initialCount == targets.count,
                              mode != .albums || initialAlbums == work.selectedAlbumIDs else {
                            work.message = String(localized: "图库或筛选条件已变化，请核对更新后的数量再试。")
                            refreshCounts()
                            return
                        }
                    }
                    guard !targets.isEmpty else { work.message = "排除后没有可上传的项目。"; return }
                    if let inspection {
                        await work.inspect(targets: targets, client: client, accurate: inspection)
                    } else {
                        work.transferConcurrency = manager.rules.maxParallel
                        work.start(targets: targets, client: client)
                        navigate(.queue)
                    }
                } catch { work.message = error.localizedDescription }
            }
        }
    }

    private var taskSummary: String {
        if !work.failures.isEmpty { return "\(work.failures.count) 项失败" }
        if work.running && work.activeTask != nil && work.progressTotal > work.progressDone {
            return "剩余 \(work.progressTotal - work.progressDone) 项"
        }
        return work.queue.isEmpty ? "查看记录" : "\(work.queue.count) 项待处理"
    }

    private func pairingStep(_ number: Int, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(number)").font(.subheadline.weight(.bold)).monospacedDigit()
                .foregroundStyle(.white).frame(width: 26, height: 26)
                .background(GalleryPalette.actionFill, in: Circle())
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("第 \(number) 步，\(title)。\(detail)")
    }

    private var home: some View {
        return List {
            Section {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 14) {
                        BackupRing(size: 52, idleSymbol: "icloud.and.arrow.up")
                        VStack(alignment: .leading, spacing: 4) {
                            Text(manager.phase.displayTitle).font(.title3.bold()).accessibilityIdentifier("backup.phase")
                            Text(endpoint.isEmpty ? "通过相册登录授权，或扫描配对码" : clientTitle)
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    if let connectionSaveIssue {
                        Label(connectionSaveIssue, systemImage: "exclamationmark.triangle.fill")
                            .font(.subheadline).foregroundStyle(.orange)
                    } else if !endpoint.isEmpty {
                        BackupConnection(work: work, fallback: "等待验证连接")
                            .font(.subheadline).accessibilityIdentifier("backup.connection")
                    }
                    if connectionSaveIssue != nil || work.statusError != nil {
                        Button("检查连接设置") { connectionExpanded = true; navigate(.settings) }
                            .buttonStyle(.bordered)
                    }
                    if endpoint.isEmpty {
                        if let url = offeredEndpoint {
                            Text(url).font(.footnote).foregroundStyle(.secondary)
                            Button { Task { await enroll(url) } } label: {
                                Label("授权此设备备份到该 NAS", systemImage: "checkmark.shield")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                            .disabled(busy)
                        }
                        if !pairMessage.isEmpty {
                            Text(pairMessage).font(.footnote).foregroundStyle(.secondary)
                            if TransferRules.isPermissionHint(pairMessage) { NetworkSettingsButton() }
                            Button("重新查找接收端") { discoveryAttempt &+= 1 }.disabled(busy)
                        }
                        Button { sheet = .pairing } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "qrcode.viewfinder")
                                Text("扫码配对")
                            }
                            .font(.body.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                        }
                        .galleryPrimaryAction()
                        .controlSize(.regular)
                        .disabled(busy || work.checkingStatus)
                        if GalleryStore.shared.api == nil {
                            // Login-based pairing only appears after signing in; make that path visible.
                            Button { nasLogin = true } label: {
                                Label("登录 NAS 相册后自动配对", systemImage: "person.badge.key")
                                    .font(.body.weight(.medium)).frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered).controlSize(.regular)
                            .disabled(busy)
                        }
                    } else {
                        if work.restoreFailed {
                            Button("上传记录需要处理，查看任务", systemImage: "exclamationmark.triangle") { navigate(.queue) }
                                .tint(.orange)
                        } else if work.serverStatus?.targetBound == false && work.serverStatus?.exportEnabled == true {
                            Label("收件箱尚未绑定目标，请在网页相册核对。", systemImage: "exclamationmark.triangle")
                                .foregroundStyle(.orange)
                        }
                        if work.running && work.progressTotal > 0 {
                            ProgressView(value: Double(work.progressDone), total: Double(work.progressTotal)) {
                                HStack {
                                    Text("已处理 \(work.progressDone) / \(work.progressTotal) 项").monospacedDigit()
                                    if work.uploadedBytes > 0 {
                                        Spacer(minLength: 6)
                                        Text("已传 \(formatByteSize(work.uploadedBytes))")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                            if let eta = manager.estimate() { Text(eta).font(.footnote).foregroundStyle(.secondary) }
                        }
                        if let reason = manager.problem ?? manager.holdReason, !work.running, manager.phase != .paused {
                            Text(reason).font(.subheadline).foregroundStyle(.secondary)
                            if TransferRules.isPermissionHint(reason) { NetworkSettingsButton() }
                        }
                        if !work.results.isEmpty {
                            LabeledContent("已核验独立备份", value: "\(work.confirmedCount) / \(work.results.count) 项")
                        }
                        if work.restoreFailed {
                            Text("重试读取前，自动上传与空间释放已暂停。").font(.footnote)
                        } else if work.running && work.activeTask != nil {
                            Button("暂停备份") { pauseBackup() }
                        } else if !work.queue.isEmpty && !manager.rules.automatic.enabled {
                            Button("继续处理 \(work.queue.count) 项") { navigate(.queue) }
                        } else if !manager.rules.automatic.enabled {
                            Button { mode = .allLibrary; automaticSetup = true; navigate(.upload) } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "icloud.and.arrow.up")
                                    Text("开启自动备份")
                                }
                                .font(.body.weight(.semibold))
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity)
                            }
                            .accessibilityIdentifier("backup.setup")
                            .galleryPrimaryAction()
                            .controlSize(.regular)
                            .disabled(busy)
                        } else if manager.rules.suspended == true {
                            Button("继续自动备份") { manager.setSuspended(false) }.accessibilityIdentifier("backup.resume")
                        } else {
                            Button("立即检查") { manager.checkNow() }.disabled(busy)
                        }
                    }
                }.buttonStyle(.borderless).padding(.vertical, 10)
            }
            if let feedback = shareReview.feedback {
                Section("系统分享") {
                    Text(feedback).font(.footnote)
                    Button("关闭提示") { shareReview.feedback = nil }
                }
            }
            if !manager.pendingShares.isEmpty {
                ShareInboxSection(manager: manager, work: work, review: $shareReview,
                                  clientTitle: clientTitle, hasEndpoint: !endpoint.isEmpty, busy: busy,
                                  useClient: useClient)
            }
            if endpoint.isEmpty {
                Section {
                    pairingStep(1, "在网页相册创建收件箱", "「手机备份」面板会生成接收地址和配对二维码。")
                    pairingStep(2, "扫码，或登录后授权本机", "管理员账号登录后可直接发现接收端，无需手动输入。")
                    pairingStep(3, "测试连接并开启自动备份", "默认仅在 Wi-Fi 且充电时上传，自动备份不会删除原件。")
                } header: { Text("如何配对") }
            }
            if !endpoint.isEmpty {
                Section {
                    if manager.rules.automatic.enabled && manager.rules.suspended != true && !work.running {
                        Button("暂停自动备份", systemImage: "pause.circle") { manager.setSuspended(true) }
                            .accessibilityIdentifier("backup.pause")
                    }
                    NavigationLink(value: TransferTab.upload) { Label("选择范围或手动上传", systemImage: "photo.stack") }
                    NavigationLink(value: TransferTab.health) { Label("备份健康报告", systemImage: "heart.text.square") }
                        .accessibilityIdentifier("backup.health")
                    if work.backupCounts.receipts[.ingestFailed, default: 0] > 0 || !work.failures.isEmpty {
                        Button("查看需要处理的项目", systemImage: "exclamationmark.circle") {
                            if !work.failures.isEmpty { navigate(.queue) }
                            else { receiptDisplay.receiptFilter = .ingestFailed; navigate(.receipts) }
                        }.tint(.orange)
                    }
                } footer: { Text("仅统计已载入的回执。自动备份不会删除原件。") }
            }
            Section("任务与设置") {
                NavigationLink(value: TransferTab.queue) {
                    LabeledContent("任务与回执", value: taskSummary)
                }.accessibilityLabel("任务与回执").accessibilityValue(taskSummary).accessibilityIdentifier("backup.tasks")
                NavigationLink(value: TransferTab.settings) { Label("备份设置", systemImage: "gearshape") }
                    .accessibilityIdentifier("backup.settings")
                if !endpoint.isEmpty {
                    NavigationLink(value: TransferTab.receipts) {
                        Label("回执与高级核验", systemImage: "checklist")
                    }.accessibilityIdentifier("backup.storage")
                    DisclosureGroup("备份明细与空间管理") {
                        backupPipeline
                        releasePhotosLink
                        if let gallery { Link("打开网页相册", destination: gallery) }
                    }
                }
            }
        }
        .galleryOLEDBackground()
        .navigationDestination(isPresented: $nasLogin) { NASManager(suggestedAddress: scannedOrigin).environment(GalleryStore.shared).onDisappear { scannedOrigin = "" } }
        .refreshable {
            manager.foreground()
            if !busy && !endpoint.isEmpty { await work.testConnection(endpoint: endpoint, token: token) }
        }
    }

    private func pauseBackup() {
        if manager.autoRunning { manager.setSuspended(true) }
        else { work.pause() }
    }

    var clientTitle: String { URL(string: endpoint)?.host ?? "NAS" }

    private var settings: some View {
        Form {
            Section {
                DisclosureGroup("连接与高级设置", isExpanded: $connectionExpanded) {
                    ForEach(manager.rules.endpoints, id: \.self) { key in
                        Button {
                            do {
                                draft = manager.rules.receiverDraft(primary: key, token: try CredentialStore.readToken(account: key))
                            } catch {
                                manager.diagnostics = "无法读取钥匙串，请解锁后重试。"
                                return
                            }
                            saveConnection()
                        } label: {
                            HStack { Text(key); Spacer(); if key == endpoint { Image(systemName: "checkmark") } }
                        }
                    }
                    if [draft.primary, draft.alternate, draft.web].contains(where: { $0.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("http:") }) {
                        HTTPSHelp()
                    }
                    TextField("接收端 HTTPS 地址", text: $draft.primary)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    SecureField("上传令牌", text: $draft.token)
                    if let legacy = manager.rules.alternateEndpoints[draft.primary] {
                        Text("旧备用地址 \(legacy) 已暂停使用。确认属于同一接收端后，请重新填写并保存。")
                            .font(.footnote)
                    }
                    TextField("备用 HTTPS 地址（内网/外网切换，可选）", text: $draft.alternate)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    TextField("网页相册 HTTPS 地址（可选）", text: $draft.web)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    Button("保存并测试连接") { saveConnection() }
                    Button("扫码配对") { sheet = .pairing }
                    if !endpoint.isEmpty {
                        Button("解除本机配对", role: .destructive) { unlinkGeneration = work.queueGeneration }
                            .disabled(busy || work.checkingStatus)
                            .confirmationDialog("解除配对并移除本机保存的令牌？", isPresented: Binding(
                                get: { unlinkGeneration != nil }, set: { if !$0 { unlinkGeneration = nil } }
                            ), presenting: unlinkGeneration) { generation in
                                Button("解除配对", role: .destructive) { unlinkReceiver(generation: generation) }
                            } message: { _ in
                                Text("接收端为 \(endpoint)。自动备份将停止。保留传输记录与所有照片。其他设备和服务器上的授权不变。")
                            }
                    }
                    Button("添加另一台 NAS") { draft = ReceiverDraft() }
                    Button("测速（上传 1 MiB 测试数据）") { useClient { client in Task { await manager.speedTest(client: client) } } }
                        .disabled(endpoint.isEmpty)
                    if !endpoint.isEmpty, connectionSaveIssue == nil {
                        BackupConnection(work: work, fallback: "等待验证连接")
                    }
                    if let status = work.serverStatus {
                        LabeledContent("主盘剩余", value: status.primaryFreeBytes.map(formatByteSize) ?? "未知")
                        LabeledContent("备份卷剩余", value: status.backupFreeBytes.map(formatByteSize) ?? "未知")
                        LabeledContent("自动入库", value: status.ingestDescription)
                        LabeledContent("已有原件索引", value: status.catalogConnected == true ? "已连接" : "未连接")
                    }
                    if !manager.diagnostics.isEmpty { Text(manager.diagnostics).font(.footnote) }
                    Text("令牌存入本机钥匙串。切换目标后需重新开启自动备份。").font(.footnote).foregroundStyle(.secondary)
                }.onAppear {
                    if endpoint.isEmpty || work.statusError != nil || connectionSaveIssue != nil || !manager.diagnostics.isEmpty {
                        connectionExpanded = true
                    }
                }
            }.disabled(busy || work.checkingStatus)
            Section("自动备份条件") {
                if manager.rules.automatic.enabled {
                    let p = manager.rules.automatic
                    let source = p.allLibrary ? "全部照片" : "\(p.albumIDs.count) 个相册"
                    Text([source, p.kind, p.range].filter { !$0.isEmpty }.joined(separator: " · "))
                    Text(manager.problem ?? manager.holdReason ?? manager.phase.displayTitle).font(.caption)
                    Button(manager.rules.suspended == true ? "恢复自动备份" : "立即检查新增项目") { manager.setSuspended(false) }.disabled(busy)
                    Button("关闭自动备份", role: .destructive) { manager.rules.automatic = BackupPlanSettings() }
                } else {
                    Button("前往上传页选择备份范围") { navigate(.upload) }
                }
                Toggle("允许使用蜂窝数据", isOn: Binding(get: { manager.rules.useMobile == true }, set: { manager.rules.useMobile = $0 }))
                    .disabled(!manager.rules.ssid.isEmpty || busy)
                    .accessibilityIdentifier("backup.cellular")
                Toggle("夜间充电备份", isOn: Binding(get: { manager.rules.night == true }, set: { manager.rules.night = $0 }))
                    .accessibilityIdentifier("backup.night")
                if manager.rules.night == true {
                    Text("每天 22:00 至次日 07:00 接通电源时备份。前台传输期间保持屏幕常亮。").font(.footnote)
                } else { Toggle("仅充电时", isOn: $manager.rules.onlyCharging) }
                Toggle("低电量时暂停", isOn: $manager.rules.pauseOnLowPower)
                TextField("指定 Wi-Fi 名称（留空允许所有 Wi-Fi）", text: $manager.rules.ssid)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                if !manager.rules.ssid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    if let hint = manager.ssidLocationHint {
                        Text(hint).font(.footnote).foregroundStyle(.orange)
                        Button("打开本应用设置") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                    } else {
                        Button("允许读取当前 Wi-Fi 名称") { manager.requestSSIDAccess() }
                    }
                    Text("无法取得网络名或名称不匹配时暂停自动备份。注意：iOS 在后台锁屏时不会向“使用期间”权限提供 Wi-Fi 名称，指定名称后仅在前台自动检查。")
                        .font(.footnote)
                }
                Text("后台执行由系统安排。打开应用会检查新增照片，自动备份不会删除任何原件。").font(.footnote)
            }
            Section("传输与提醒") {
                Stepper("最多同时传输 \(manager.rules.maxParallel) 项", value: $manager.rules.maxParallel, in: 1...3)
                Toggle("锁屏实时活动", isOn: $manager.rules.live)
                    .onChange(of: manager.rules.live) { manager.publish(force: true) }
                Toggle("完成和异常通知", isOn: Binding(get: { manager.rules.notifications }, set: { enable in
                    if enable { Task { await manager.enableNotifications() } } else { manager.rules.notifications = false }
                }))
                Toggle("上传时保持屏幕常亮", isOn: $work.keepScreenAwake)
                BackgroundTransferSettings(work: work, endpoint: endpoint, token: token)
                    .id(work.queueGeneration)
                    .disabled(work.checkingStatus)
                if work.cachedCount > 0 {
                    Button("清除本机增量缓存（当前目标 \(work.cachedCount) 项）") { work.clearSyncCache() }
                }
            }.disabled(busy)
            if !work.message.isEmpty { Text(work.message).font(.footnote) }
        }
        .galleryOLEDBackground()
    }

    private var upload: some View {
        Form {
            UploadSelectionSection(work: work, mode: $mode, exclusions: $work.uploadExclusions, selection: $selection,
                                   automaticSetup: automaticSetup, selectionSummary: pickerReview?.summary,
                                   chooseAlbums: { sheet = .albums })
                .disabled(busy)
            if automaticSetup {
                Section {
                    Text("自动上传新增原件并关联相册，跳过已同步项目。仅在允许的网络和电量条件下运行。")
                        .font(.footnote)
                    Button("确认开启自动备份") { configureAuto = true }
                        .disabled(!canStartUpload || !work.queue.isEmpty)
                        .confirmationDialog("按以上范围自动备份到 \(clientTitle)？", isPresented: $configureAuto) {
                            Button("开启自动备份") { perform(automatic: true) }
                        }
                    if !work.message.isEmpty { Text(work.message).font(.footnote) }
                }
            } else {
                Section("预检与上传") {
                    HStack {
                        Button("快速估算") { perform(inspection: false) }
                        Spacer()
                        Button("完整核验") { perform(inspection: true) }
                    }.buttonStyle(.borderless).disabled(!canStartUpload)
                    if work.preflighting {
                        ProgressView("正在核验…")
                        Button("停止预检") { work.cancelInspection() }
                    }
                    if !work.queue.isEmpty {
                        Button("先处理未完成的 \(work.queue.count) 项") { navigate(.queue) }
                    } else {
                        Button(uploadButtonTitle) { perform() }.disabled(!canStartUpload)
                    }
                    if mode != .manual {
                        Button("按当前范围开启自动增量备份") { configureAuto = true }.disabled(!canStartUpload || !work.queue.isEmpty)
                            .confirmationDialog("使用当前相册、时间和排除条件，自动备份到 \(clientTitle)？", isPresented: $configureAuto) {
                                Button("启用并替换原计划") { perform(automatic: true) }
                            }
                    }
                    if !work.message.isEmpty { Text(work.message).font(.footnote) }
                }
                if let report = work.preflight {
                    PreflightSummary(report: report, status: work.serverStatus)
                }
            }
        }
        .galleryOLEDBackground()
        .task(id: pickerCountRequest) { await refreshPickerCount() }
        .confirmationDialog("确认本次选片范围", isPresented: Binding(
            get: { pendingSelection != nil }, set: { if !$0 { pendingSelection = nil } }),
            titleVisibility: .visible, presenting: pendingSelection) { approval in
            Button(approval.inspection == nil ? "上传这 \(approval.review.targets.count) 项" : "预检这 \(approval.review.targets.count) 项") {
                perform(inspection: approval.inspection, approved: approval)
            }
            Button("返回重选", role: .cancel) {}
        } message: { approval in
            Text(approval.review.summary + "\n目标为 " + clientTitle)
        }
    }

    private var releasePhotosLink: some View {
        NavigationLink {
            PhotoSpaceView(work: work, endpoint: endpoint, token: token)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Label("空间释放中心", systemImage: "checkmark.shield")
                Text("安全释放已核验的照片、实况与视频")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityIdentifier("backup.freeUpSpace")
        .disabled(busy)
    }

    private var backupPipeline: some View {
        let counts = work.backupCounts
        let queue = counts.tasks, records = counts.receipts
        return VStack(alignment: .leading, spacing: 10) {
            Label("上传和独立副本", systemImage: "externaldrive.badge.checkmark").font(.headline)
            LabeledContent("上传", value: "等待 \(queue[.waiting, default: 0]) · 进行中 \(queue[.active, default: 0])")
            if work.serverStatus?.exportEnabled == false {
                LabeledContent("入库", value: "仅接收")
            } else {
                LabeledContent("入库", value: "等待 \(records[.ingest, default: 0])")
            }
            LabeledContent("独立双备份", value: "待完成 \(records[.pendingBackup, default: 0]) · 已核验 \(records[.verified, default: 0])")
            if queue[.failed] != nil || queue[.paused] != nil {
                Button("上传失败 \(queue[.failed, default: 0]) · 暂停 \(queue[.paused, default: 0])") {
                    queueLimit = 60
                    queueFilter = .all
                    navigate(.queue)
                }.tint(.orange)
            }
            Button("入库或核验失败 \(records[.ingestFailed, default: 0]) · 待核验 \(records[.unconfirmed, default: 0]) ›") {
                navigate(.receipts)
            }.tint(records[.ingestFailed] == nil ? Color.accentColor : .orange)
            Text("按当前队列和已载入回执分别统计。移除本机原件前仍需复核。").font(.caption).foregroundStyle(.secondary)
        }.font(.subheadline).buttonStyle(.borderless)
    }

    private var receiptPage: some View {
        TransferReceipts(work: work, display: $receiptDisplay, reviewIDs: reviewIDs,
                         endpoint: endpoint, token: token, busy: busy, useClient: useClient,
                         showQueue: { state in
                             queueLimit = 60
                             queueFilter = state
                             navigate(.queue)
                         }, releasePhotosLink: releasePhotosLink)
    }
}

private struct BackgroundTransferSettings: View {
    @ObservedObject var work: UploadModel
    let endpoint: String
    let token: String
    @Environment(\.scenePhase) private var scene
    @State private var checking = false
    @State private var proposal: Proposal?
    @State private var compared = false
    @State private var issue: String?

    private struct Proposal: Identifiable {
        let id: UUID // Pairing generation at the start of the foreground request.
        let scope: String
        let key: String
        let fingerprint: String
        let previous: String?
    }

    private var scope: String? { work.transferRules.expectedScope(for: endpoint) }

    var body: some View {
        let enabled = work.useBackgroundSession
        VStack(alignment: .leading, spacing: 10) {
            Toggle("后台会话传输", isOn: Binding(get: { enabled }, set: { requested in
                issue = nil
                if requested { checking = true }
                else if let scope { work.disableBackgroundSession(scope: scope) }
            }))
            .accessibilityIdentifier("backup.sealedTransfer")
            .disabled(endpoint.isEmpty || token.isEmpty || checking || scene != .active)
            if checking {
                ProgressView("正在核对主接收端身份…")
            } else if enabled {
                Button("重新核对 NAS 公钥指纹") { issue = nil; checking = true }
                    .buttonStyle(.borderless)
            } else if work.needsBackgroundConfirmation {
                Text("升级后，旧版后台会话设置已停用。请重新核对 NAS 公钥指纹。自动备份设置不变。")
                    .font(.footnote).foregroundStyle(.orange)
            }
            if let issue { Text(issue).font(.footnote).foregroundStyle(.orange) }
            Text("只将加密后的上传内容交给 iOS 后台会话。未确认公钥或使用旧版接收端时，自动备份可继续使用普通会话。")
                .font(.footnote).foregroundStyle(.secondary)
            Text("后台传输前会核对接收端。iOS 仍可能自动跟随上传地址的重定向，仅在确认接收端和反向代理均不重定向上传请求时开启。")
                .font(.footnote).foregroundStyle(.secondary)
        }
        .task(id: checking) {
            guard checking else { return }
            await requestPin()
        }
        .onChange(of: scene) { _, phase in
            if phase == .background { checking = false; proposal = nil }
        }
        .sheet(item: $proposal) { review in
            NavigationStack {
                Form {
                    Section("主接收端") { Text(verbatim: endpoint).textSelection(.enabled) }
                    Section("公钥指纹（SHA-256）") {
                        if let previous = review.previous, previous != review.key {
                            Text("NAS 公钥已变化。请先向管理员确认更换原因，再核对新指纹。")
                                .foregroundStyle(.orange)
                        }
                        Text("请在 NAS 本机查询指纹，或向管理员核对下方完整 SHA-256 指纹。若不一致，请取消。")
                        Text(verbatim: review.fingerprint)
                            .font(.system(.body, design: .monospaced))
                            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                            .accessibilityIdentifier("backup.receiverFingerprint")
                    }
                    Section {
                        Toggle("我已核对完整指纹，确认一致", isOn: $compared)
                        Button("保存公钥并开启后台会话") { approve(review) }
                            .disabled(!compared || scene != .active || work.running || work.checkingStatus)
                    }
                }
                .navigationTitle("核对 NAS 身份").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("取消") { proposal = nil } }
                }
            }
        }
    }

    private func checkPairing(_ generation: UUID, scope expected: String) throws {
        guard scene == .active, UIApplication.shared.applicationState == .active,
              generation == work.queueGeneration, !expected.isEmpty, scope == expected,
              endpoint == work.queueEndpoint, endpoint == CredentialStore.loadEndpoint(),
              !token.isEmpty, try CredentialStore.readToken() == token else { throw TransferError.changedTarget }
    }

    private func requestPin() async {
        defer { if !Task.isCancelled { checking = false } }
        do {
            try Task.checkCancellation()
            let generation = work.queueGeneration
            guard let scope else { throw TransferError.pairingRequired }
            try checkPairing(generation, scope: scope)
            // Initial trust always starts at the primary endpoint, never an
            // alternate, a cached status, a scanned code, or a background job.
            let client = try NASClient(endpoint: endpoint, token: token)
            guard try work.expectedUploadScope(client) == scope else { throw TransferError.changedTarget }
            let previous = try CredentialStore.readBackgroundPin(scope: scope)
            let status = try await client.fetchStatus()
            try Task.checkCancellation()
            try checkPairing(generation, scope: scope)
            let target = client.scope(for: status)
            guard target.stable, target.key == scope else { throw TransferError.changedTarget }
            guard let key = status.sealedUploadKey, let fingerprint = try? SealedUpload.fingerprint(serverKey: key) else {
                issue = String(localized: "未取得有效的后台上传公钥。请更新 NAS 接收端后重试。自动备份可继续使用普通会话。")
                return
            }
            _ = try client.boundForWriting(status)
            compared = false
            proposal = Proposal(id: generation, scope: scope, key: key, fingerprint: fingerprint, previous: previous)
        } catch {
            if !Task.isCancelled { issue = TransferRules.connectionError(error) }
        }
    }

    private func approve(_ review: Proposal) {
        defer { proposal = nil }
        guard compared, review.id == proposal?.id, review.key == proposal?.key, !work.running, !work.checkingStatus else { return }
        do {
            try checkPairing(review.id, scope: review.scope)
            try work.confirmBackgroundSession(scope: review.scope, key: review.key, previous: review.previous)
            issue = nil
        } catch { issue = error.localizedDescription }
    }
}
