import SwiftUI
import PhotosUI
import Photos
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

private struct ShareCopyThumbnail: View {
    let url: URL
    @State private var image: UIImage?

    private var isVideo: Bool {
        UTType(filenameExtension: url.pathExtension)?.conforms(to: .movie) == true
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Color.secondary.opacity(0.14)
                        .overlay {
                            Image(systemName: isVideo ? "video.fill" : "photo")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                }
            }
            .frame(width: 46, height: 46)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            if isVideo {
                Image(systemName: "play.circle.fill")
                    .font(.caption2)
                    .foregroundStyle(.white)
                    .shadow(radius: 1.5)
                    .padding(3)
            }
        }
        .task(id: url) {
            let fileURL = url
            let video = isVideo
            let thumb = await Task.detached(priority: .utility) { () -> UIImage? in
                if video {
                    let generator = AVAssetImageGenerator(asset: AVURLAsset(url: fileURL))
                    generator.appliesPreferredTrackTransform = true
                    generator.maximumSize = CGSize(width: 120, height: 120)
                    guard let cg = try? generator.copyCGImage(at: CMTime(seconds: 0.1, preferredTimescale: 600), actualTime: nil) else { return nil }
                    return UIImage(cgImage: cg)
                }
                guard let source = CGImageSourceCreateWithURL(fileURL as CFURL, nil) else { return nil }
                let options: [CFString: Any] = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: 120
                ]
                guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
                return UIImage(cgImage: cg)
            }.value
            if !Task.isCancelled { image = thumb }
        }
    }
}

struct AssetThumbnailView: View {
    let assetID: String
    @Environment(\.scenePhase) private var phase
    @State private var image: UIImage?

    private struct Request: Equatable {
        let id: String
        let generation: Int
        let active: Bool
    }

    private var request: Request {
        Request(id: assetID, generation: GalleryStore.shared.localGeneration, active: phase == .active)
    }

    private func canReadLibrary() -> Bool {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        return status == .authorized || status == .limited
    }

    var body: some View {
        Group {
            if let image, phase == .active {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                ZStack {
                    Color.secondary.opacity(0.14)
                    Image(systemName: "photo")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .frame(width: 44, height: 44)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .task(id: request) {
            image = nil
            // A history row is not an authorization request. Do not reuse a receipt
            // thumbnail across changes to the user's permitted selection.
            guard request.active, canReadLibrary(), !Task.isCancelled else { return }
            guard let value = await PhoneMedia.image(id: assetID, large: false, cover: false, smallSize: 96),
                  !Task.isCancelled, phase == .active, canReadLibrary(),
                  PHAsset.fetchAssets(withLocalIdentifiers: [assetID], options: nil).firstObject?.isHidden == false
            else { return }
            image = value
        }
    }
}

// MARK: - QR Pairing Scanner

final class QRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onFound: ((String) -> Void)?
    private let session = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var hasDelivered = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else { return }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
        output.metadataObjectTypes = [.qr]

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview

        let captureSession = session
        DispatchQueue.global(qos: .userInitiated).async {
            captureSession.startRunning()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let captureSession = session
        DispatchQueue.global(qos: .userInitiated).async {
            if captureSession.isRunning { captureSession.stopRunning() }
        }
    }

    nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let code = obj.stringValue else { return }
        Task { @MainActor [weak self] in
            guard let self, !self.hasDelivered else { return }
            self.hasDelivered = true
            self.onFound?(code)
        }
    }
}

struct QRScannerView: UIViewControllerRepresentable {
    var onFound: (String) -> Void
    func makeUIViewController(context: Context) -> QRScannerController {
        let vc = QRScannerController()
        vc.onFound = onFound
        return vc
    }
    func updateUIViewController(_ uiViewController: QRScannerController, context: Context) {}
}

struct QRPairingSheet: View {
    @Environment(\.dismiss) private var dismiss
    var onPaired: (PairingPayload) -> Void
    @State private var pendingPair: PairingPayload?
    @State private var feedback = ""

    private var cameraAvailable: Bool {
        AVCaptureDevice.default(for: .video) != nil
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                if cameraAvailable {
                    QRScannerView { code in
                        if let payload = parsePairingString(code) {
                            if pendingPair == nil { pendingPair = payload }
                        } else {
                            feedback = "二维码格式无效，请扫描 Lumina 上传助手配对码。"
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: 360)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                    .padding(.horizontal)
                } else {
                    ContentUnavailableView(
                        "当前设备无可用相机",
                        systemImage: "qrcode.viewfinder",
                        description: Text("模拟器不支持扫码，可复制配对链接（lumina://transfer?endpoint=...&token=...）或 JSON 后点击下方导入。")
                    )
                }

                Button {
                    if let text = UIPasteboard.general.string, let payload = parsePairingString(text) {
                        pendingPair = payload
                    } else {
                        feedback = "剪贴板中未找到有效的 HTTPS 配对链接或 JSON。"
                    }
                } label: {
                    Label("从剪贴板导入配对信息", systemImage: "doc.on.clipboard")
                }
                .galleryPrimaryAction()

                if !feedback.isEmpty {
                    Text(feedback).font(.footnote).foregroundStyle(.red).padding(.horizontal)
                }
                Spacer()
            }
            .padding(.top)
            .navigationTitle("扫码 / 剪贴板配对")
            .alert("确认连接这台接收器？", isPresented: Binding(get: { pendingPair != nil }, set: { if !$0 { pendingPair = nil } }), presenting: pendingPair) { payload in
                Button("连接") { onPaired(payload); dismiss() }
                Button("取消", role: .cancel) { pendingPair = nil }
            } message: { payload in Text("请核对接收照片的服务器地址。\n" + payload.endpoint) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

// MARK: - App & Main View

@main
struct LuminaTransferApp: App {
    @UIApplicationDelegateAdaptor(TransferAppDelegate.self) private var delegate
    var body: some Scene {
        WindowGroup { GalleryRoot() }
            .commands {
                CommandMenu("图库") {
                    Button("照片") { GalleryStore.shared.selectTab(.photos) }
                        .keyboardShortcut("1", modifiers: .command)
                    Button("相册") { GalleryStore.shared.selectTab(.albums) }
                        .keyboardShortcut("2", modifiers: .command)
                    Button("探索") { GalleryStore.shared.selectTab(.discover) }
                        .keyboardShortcut("3", modifiers: .command)
                    Button("我的") { GalleryStore.shared.selectTab(.account) }
                        .keyboardShortcut("4", modifiers: .command)
                    Divider()
                    Button("搜索照片") { GalleryStore.shared.openSearch() }
                        .keyboardShortcut("f", modifiers: .command)
                    Button("照片备份") { GalleryStore.shared.backupPage = .home }
                        .keyboardShortcut("b", modifiers: .command)
                    Button("滑卡快速整理") {
                        GalleryStore.shared.selectTab(.photos)
                        GalleryStore.shared.commandTriageTick += 1
                    }
                    .keyboardShortcut("t", modifiers: [.command, .shift])
                    Divider()
                    Button("刷新图库") { GalleryStore.shared.commandRefreshTick += 1 }
                        .keyboardShortcut("r", modifiers: .command)
                }
            }
        WindowGroup("照片", id: "photo-window", for: UUID.self) { $identifier in
            PhotoWindowContent(id: identifier).id(identifier)
        }
    }
}

enum TransferTab: String, Identifiable {
    case home = "备份", upload = "上传", queue = "任务", settings = "备份设置"
    var id: String { rawValue }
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
                backupMetricTile(title: state.rawValue, count: counts.tasks[state, default: 0],
                                 tint: state == .failed ? .red : state == .paused ? .orange : .blue) {
                    showQueue(state)
                }
            }
            ForEach(ReceiptStage.allCases) { stage in
                backupMetricTile(title: stage.rawValue, count: counts.receipts[stage, default: 0],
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
            .background(Color.secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
    var followUpIDs = Set<String>()
    @State private var routed = false
    @Environment(\.dismiss) private var dismissReview
    private var reviewFailures: [FailedItem] {
        guard let reviewIDs else { return work.failures }
        return work.failures.filter { reviewIDs.contains($0.id) }
    }
    @Environment(\.openURL) private var openURL
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    @State private var tab: TransferTab = .home
    @State private var confirmUnlink = false
    @State private var sheet: Sheet?
    @State private var exclusions = BackupPlanSettings()
    @State private var selecting = false
    @State private var editURL = CredentialStore.loadEndpoint()
    @State private var editToken = CredentialStore.loadToken()
    @State private var editWeb = ""
    @State private var endpoint = CredentialStore.loadEndpoint()
    @State private var token = CredentialStore.loadToken()
    @State private var mode: SelectionMode = .albums
    @State private var selection: [PhotosPickerItem] = []
    private struct ManualReview {
        let plan: BackupPlanSettings
        let inspection: Bool?
        let identifiers: [String?]
        let review: SelectionReview
    }
    @State private var pendingSelection: ManualReview?
    @State private var selectionSummary: String?
    @State private var queueLimit = 60
    @State private var queueFilter: QueueFilter = .all
    @State private var minSize = 0
    @State private var videosOnly = false
    @State private var shotYear = 0
    @State private var keepRecent = true
    @State private var offeredEndpoint: String?
    @State private var discoveryScope: UUID?
    @State private var pairMessage = ""
    @State private var pairing = false
    @State private var discoveryAttempt = 0
    @State private var nasLogin = false
    @Environment(\.scenePhase) private var backupScenePhase
    @State private var devices: BackupDeviceList?
    @State private var revoking: BackupDeviceList.Device?
    @State private var deviceMessage = ""
    @State private var automaticSetup = false
    @State private var configureAuto = false
    @State private var shareUpload: ShareUpload?
    @State private var shareDiscard: ShareCopy?
    @State private var shareBatchDiscard: [ShareCopy]?
    @State private var shareProgress: (done: Int, total: Int, name: String)?
    @State private var excludedShares = Set<URL>()
    @State private var refreshing: Task<Void, Never>?
    @State private var receiptFilter: ReceiptFilter = .all
    @State private var visibleLimit = 80
    @State private var selectedCleanupIDs: Set<String> = []
    @State private var receiptInfo: Receipt?
    @State private var showBackupSample = false
    @State private var confirm: Receipt?
    @State private var confirmBatchCleanup = false
    @State private var openReceiptPage = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize


    private var busy: Bool { pairing || work.running || work.preflighting || work.preparingQueue || selecting || manager.autoRunning || manager.shareBusy }
    private var gallery: URL? { TransferRules.webURL(manager.rules.webLinks[endpoint] ?? "") }
    private var scopedReceipts: [Receipt] {
        if reviewIDs == nil && !videosOnly && minSize == 0 && shotYear == 0 { return work.results }
        return work.results.filter {
            (reviewIDs?.contains($0.id) ?? true) &&
            (!videosOnly || $0.isVideo) && $0.totalBytes >= minSize * 1_048_576 &&
                (shotYear == 0 || $0.createdAt.map { Calendar.current.component(.year, from: $0) } == shotYear)
        }
    }
    private var historicalCandidates: [Receipt] {
        let cutoff = Calendar.current.date(byAdding: .day, value: -30, to: Date()) ?? Date()
        return scopedReceipts.filter {
            $0.fromLocalCache && !$0.syntheticOnly && $0.receiptId != nil &&
                (!keepRecent || !$0.retainedForSafety(since: cutoff))
        }
    }

    private var cleanableReceipts: [Receipt] {
        let cutoff = Calendar.current.date(byAdding: .day, value: -30, to: Date()) ?? Date()
        return scopedReceipts.filter { $0.verifiedBackup && (!keepRecent || !$0.retainedForSafety(since: cutoff)) }
    }

    private var homeCleanableReceipts: [Receipt] {
        let cutoff = Calendar.current.date(byAdding: .day, value: -30, to: Date()) ?? Date()
        return work.results.filter { $0.verifiedBackup && (!keepRecent || !$0.retainedForSafety(since: cutoff)) }
    }

    private var selectedCleanableReceipts: [Receipt] {
        cleanableReceipts.filter { selectedCleanupIDs.contains($0.id) }
    }

    private var selectedCleanupBytes: Int64 {
        selectedCleanableReceipts.reduce(Int64(0)) { $0 + Int64($1.totalBytes) }
    }

    private var filteredReceipts: [Receipt] {
        switch receiptFilter {
        case .all: return scopedReceipts
        case .cleanable: return cleanableReceipts
        case .ingest, .pendingBackup, .verified, .ingestFailed, .unconfirmed:
            return scopedReceipts.filter { ReceiptFilter.forStage(.category($0)) == receiptFilter }
        case .skipped: return scopedReceipts.filter { $0.reused || $0.fromLocalCache }
        case .failed: return []
        }
    }

    private var canStartUpload: Bool {
        guard !busy else { return false }
        switch mode {
        case .allLibrary: return work.allLibraryCount > 0
        case .albums: return !work.selectedAlbumIDs.isEmpty && work.selectedAlbumsAssetCount > 0
        case .manual: return !selection.isEmpty
        }
    }

    private var uploadButtonTitle: String {
        switch mode {
        case .allLibrary: return work.allLibraryCount > 0 ? "核验并上传全部（\(work.allLibraryCount) 项）" : "核验并上传"
        case .albums: return work.selectedAlbumsAssetCount > 0 ? "核验并上传所选相册（\(work.selectedAlbumsAssetCount) 项）" : "核验并上传"
        case .manual: return selection.isEmpty ? "核验并上传" : "核验并上传（\(selection.count) 项）"
        }
    }


    var body: some View {
        NavigationStack {
            Group {
                if reviewIDs != nil { receiptPage }
                else { switch tab {
                case .home: home
                case .upload: upload
                case .queue: tasks
                case .settings: settings
                } }
            }
            .navigationTitle(reviewIDs == nil ? (automaticSetup && tab == .upload ? "开启自动备份" : tab.rawValue) : "待复核回执")
            .onChange(of: tab) { _, value in if value != .upload { automaticSetup = false } }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if startAt != nil {
                    ToolbarItem(placement: .confirmationAction) { Button("完成") { dismissReview() } }
                }
                if reviewIDs != nil {
                    ToolbarItem(placement: .topBarLeading) { Button("完成") { dismissReview() } }
                } else if tab != .home {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("备份概览", systemImage: "chevron.backward") { tab = .home }.accessibilityIdentifier("backup.home")
                    }
                }
                if reviewIDs == nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("选择上传范围", systemImage: "photo.stack") { tab = .upload }
                        Button("任务与回执", systemImage: "list.bullet") { tab = .queue }
                        Button("备份设置", systemImage: "gearshape") { tab = .settings }
                    } label: { Label("备份功能", systemImage: "ellipsis") }
                }
                }
            }
        }
        .onAppear {
            if let startAt, !routed { tab = startAt; routed = true }
        }
        .task {
            editWeb = manager.rules.webLinks[endpoint] ?? ""
            if !endpoint.isEmpty {
                do { token = try CredentialStore.readToken(); editToken = token }
                catch { manager.diagnostics = "无法读取钥匙串，请解锁设备后重试。"; return }
            }
            if manager.rules.automatic.enabled {
                let plan = manager.rules.automatic
                exclusions = plan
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
        .task(id: discoveryAttempt) {
            if endpoint.isEmpty && !pairing { await discover() }
        }
        .onChange(of: GalleryStore.shared.api?.session.scope) { _, _ in
            // Signing in from the pairing card can reveal a receiver to authorize.
            if endpoint.isEmpty && !pairing { discoveryAttempt &+= 1 }
        }
        .onChange(of: backupScenePhase) { _, phase in
            if phase == .active && endpoint.isEmpty && !pairing && !pairMessage.isEmpty {
                discoveryAttempt &+= 1
            }
        }
        .onChange(of: mode) { _, _ in work.preflight = nil; selectionSummary = nil; pendingSelection = nil }
        .onChange(of: work.mediaKindFilter) { _, _ in refreshCounts() }
        .onChange(of: work.dateRangeFilter) { _, _ in refreshCounts() }
        .onChange(of: work.selectedAlbumIDs) { _, _ in work.preflight = nil }
        .onChange(of: selection) { _, _ in work.preflight = nil; selectionSummary = nil; pendingSelection = nil }
        .onChange(of: exclusions) { _, _ in work.preflight = nil; selectionSummary = nil; pendingSelection = nil }
        .onChange(of: work.running) { _, active in if active { selectedCleanupIDs.removeAll() } }
        .sheet(item: $sheet) { item in
            switch item {
            case .albums: AlbumPickerSheet(work: work)
            case .pairing:
                QRPairingSheet { payload in
                    editURL = payload.endpoint
                    editToken = payload.token
                    editWeb = payload.gallery ?? ""
                    tab = .settings
                    saveConnection()
                }
            }
        }
    }

    private func refreshCounts() {
        work.preflight = nil
        Task { await work.refreshLibrary(requestAccess: false) }
    }

    private func useClient(_ action: (NASClient) -> Void) {
        do { try action(NASClient(endpoint: endpoint, token: token)) }
        catch { work.message = error.localizedDescription; tab = .settings }
    }

    private func unlinkReceiver() {
        guard !busy, !work.checkingStatus, !endpoint.isEmpty else { return }
        guard CredentialStore.deleteToken(account: endpoint), CredentialStore.deleteToken() else {
            manager.diagnostics = "钥匙串移除未完成，请解锁后重试。"
            return
        }
        manager.rules.automatic = BackupPlanSettings()
        manager.rules.endpoints.removeAll { $0 == endpoint }
        manager.rules.webLinks[endpoint] = nil
        CredentialStore.saveEndpoint("")
        endpoint = ""; token = ""; editToken = ""; editURL = ""; editWeb = ""
        devices = nil; deviceMessage = ""
        work.serverStatus = nil; work.statusError = nil
    }

    private func saveConnection() {
        guard !busy && !work.checkingStatus else { return }
        do {
            let client = try NASClient(endpoint: editURL, token: editToken)
            let key = client.base.absoluteString
            if !editWeb.isEmpty && TransferRules.webURL(editWeb) == nil {
                manager.diagnostics = "请填写有效的 HTTPS 网页相册地址。"
                return
            }
            if !endpoint.isEmpty && !token.isEmpty {
                guard CredentialStore.saveToken(token, account: endpoint) else {
                    manager.diagnostics = "无法保留原账户的钥匙串记录，请解锁后重试。"
                    return
                }
                if !manager.rules.endpoints.contains(endpoint) { manager.rules.endpoints.append(endpoint) }
            }
            guard CredentialStore.saveToken(client.token, account: key),
                  CredentialStore.loadToken(account: key) == client.token else {
                manager.diagnostics = "无法保存到钥匙串，请解锁后重试。"
                return
            }
            guard CredentialStore.saveToken(client.token), CredentialStore.loadToken() == client.token else {
                manager.diagnostics = "无法切换钥匙串账户。"
                return
            }
            if !manager.rules.endpoints.contains(key) { manager.rules.endpoints.append(key) }
            if endpoint != key || token != client.token {
                manager.rules.automatic = BackupPlanSettings()
                manager.rules.useMobile = false
                devices = nil
                deviceMessage = ""
            }
            CredentialStore.saveEndpoint(key)
            endpoint = key
            token = client.token
            editURL = key
            manager.rules.webLinks[key] = editWeb
            if let url = TransferRules.webURL(editWeb),
               var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                parts.path = ""
                parts.query = nil
                parts.fragment = nil
                UserDefaults.standard.set(parts.string, forKey: "gallery.address")
            }
            manager.diagnostics = ""
            selectedCleanupIDs.removeAll()
            work.restore(endpoint: key)
            Task { await work.testConnection(endpoint: key, token: client.token) }
        } catch { manager.diagnostics = error.localizedDescription }
    }

    private func perform(inspection: Bool? = nil, automatic: Bool = false, approved: ManualReview? = nil) {
        guard !busy else { return }
        useClient { client in
            selecting = true
            manager.userPreparing = true
            Task {
                defer { selecting = false; manager.userPreparing = false }
                do {
                    var plan = exclusions
                    plan.endpoint = endpoint
                    plan.allLibrary = mode == .allLibrary
                    plan.albumIDs = mode == .albums ? Array(work.selectedAlbumIDs) : []
                    plan.kind = work.mediaKindFilter.rawValue
                    plan.range = work.dateRangeFilter.rawValue
                    plan.iCloud = work.allowICloudDownload
                    if automatic {
                        let status = try await client.fetchStatus()
                        let scope = client.scope(for: status)
                        guard scope.stable else { throw TransferError.wrongReceipt }
                        plan.scope = scope.key
                        plan.identity = UUID().uuidString
                        manager.rules.suspended = false
                        manager.rules.automatic = plan
                        manager.foreground()
                        manager.enqueueAutomatic(delay: 1)
                        tab = .home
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
                        let review = await Task.detached {
                            let raw = selected.compactMap { $0 }.filter { !$0.isEmpty }.map { AssetUploadTarget(id: $0, albumName: nil) }
                            return TransferAutomation.review(raw, plan: snapshot, manual: true, missingIdentifiers: selected.count - raw.count)
                        }.value
                        guard mode == .manual, selection.map(\.itemIdentifier) == selected,
                              approved == nil || approved?.identifiers == selected else {
                            work.message = "所选项目已变化，请重新确认。"
                            return
                        }
                        selectionSummary = review.summary
                        guard review.eligible else {
                            work.message = review.unreadable > 0
                                ? "部分项目没有可用标识或已不可读，本次未开始。请重新选择或在系统设置中调整访问范围。"
                                : "已按条件排除全部项目，本次未开始。"
                            return
                        }
                        if review.needsConfirmation(approved: approved?.review.targets.map(\.id)) {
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
                    }
                    guard !targets.isEmpty else { work.message = "排除后没有可上传的项目。"; return }
                    if let inspection {
                        await work.inspect(targets: targets, client: client, accurate: inspection)
                    } else {
                        selectedCleanupIDs.removeAll()
                        work.transferConcurrency = manager.rules.maxParallel
                        work.start(targets: targets, client: client)
                        tab = .queue
                    }
                } catch { work.message = error.localizedDescription }
            }
        }
    }

    private struct Offer: Decodable { let endpoint: String? }
    private struct Enrollment: Decodable { let endpoint: String; let token: String }

    private func discover() async {
        offeredEndpoint = nil
        discoveryScope = nil
        pairMessage = ""
        guard let api = GalleryStore.shared.api else { return }
        do {
            let offer: Offer = try await api.get("ingest/backup-service")
            guard GalleryStore.shared.api?.session.scope == api.session.scope, !Task.isCancelled,
                  let url = offer.endpoint, TransferRules.webURL(url) != nil else { return }
            offeredEndpoint = url
            discoveryScope = api.session.scope
        } catch {
            let hint = await TransferRules.connectionHint(for: error, url: api.session.origin,
                                                         general: manager.networkPermissionHint)
            guard !Task.isCancelled, endpoint.isEmpty,
                  GalleryStore.shared.api?.session.scope == api.session.scope else { return }
            pairMessage = hint ?? "未找到可用的自动配对服务，可扫码连接。"
        }
    }

    private func enroll(_ url: String) async {
        guard let api = GalleryStore.shared.api, api.session.scope == discoveryScope,
              endpoint.isEmpty, !busy else { return }
        pairing = true
        var destination = api.session.origin
        defer { pairing = false }
        do {
            let payload = ["endpoint": url, "model": UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"]
            let data = try await api.mutate("ingest/backup-device", payload)
            let result = try JSONDecoder().decode(Enrollment.self, from: data)
            guard result.endpoint == url, GalleryStore.shared.api?.session.scope == discoveryScope else { return }
            let client = try NASClient(endpoint: url, token: result.token)
            destination = client.base
            let status = try await client.fetchStatus()
            guard client.scope(for: status).stable, GalleryStore.shared.api?.session.scope == discoveryScope,
                  CredentialStore.loadEndpoint().isEmpty, !Task.isCancelled else { throw TransferError.changedTarget }
            editURL = url
            editWeb = api.session.origin.absoluteString
            editToken = result.token
            pairing = false
            saveConnection()
            pairMessage = manager.diagnostics
        } catch GalleryError.unavailable(507) {
            pairMessage = "相册服务器空间不足，写入已暂停。请释放空间后重试配对。"
        } catch TransferError.insufficientStorage {
            pairMessage = TransferError.insufficientStorage.localizedDescription
        } catch {
            let hint = await TransferRules.connectionHint(for: error, url: destination,
                                                         general: manager.networkPermissionHint)
            guard !Task.isCancelled, GalleryStore.shared.api?.session.scope == discoveryScope else { return }
            pairMessage = hint ?? "配对失败，请检查权限和接收端，或使用扫码配对。"
        }
    }

    private func loadDevices(revoke id: String? = nil) async {
        let target = endpoint
        do {
            let client = try NASClient(endpoint: target, token: token)
            if let id { try await client.revokeDevice(id) }
            let list = try await client.registeredDevices()
            guard target == endpoint, !Task.isCancelled else { return }
            devices = list
            deviceMessage = id == nil ? "" : "已撤销设备，NAS 中的照片予以保留。"
        } catch { if target == endpoint { deviceMessage = error.localizedDescription } }
    }

    private var health: some View {
        List {
            Section("当前设备") {
                LabeledContent("接收端", value: clientTitle)
                LabeledContent("上次成功上传", value: work.lastSuccess?.formatted() ?? "暂无记录")
                LabeledContent("已核验独立备份", value: "\(work.confirmedCount) / \(work.results.count) 项")
                LabeledContent("待处理任务", value: "\(work.queue.count) 项")
                if let reason = manager.problem ?? work.statusError ?? manager.holdReason { Text(reason).foregroundStyle(.orange) }
                if let status = work.serverStatus {
                    LabeledContent("独立备份卷", value: status.syntheticOnly ? "测试环境" : status.backupMounted ? "已挂载" : "未挂载")
                    if let free = status.primaryFreeBytes { LabeledContent("主盘可用", value: formatByteSize(free)) }
                    if let free = status.backupFreeBytes { LabeledContent("备份卷可用", value: formatByteSize(free)) }
                    if let floor = status.minFreeBytes, [status.primaryFreeBytes, status.backupFreeBytes].compactMap({ $0 }).contains(where: { $0 <= floor }) {
                        Label("可用空间不足，请检查存储卷", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                    }
                }
                Button("重新检查连接和回执") {
                    useClient { client in Task {
                        await work.testConnection(endpoint: endpoint, token: token)
                        if !work.results.isEmpty && work.statusError == nil { await work.refreshReceipts(client: client) }
                        if work.serverStatus?.devicesSupported == true { await loadDevices() }
                    } }
                }.disabled(busy || work.checkingStatus)
                Text("仅统计本机已载入的回执。核验会读取 NAS，不会上传或删除照片。").font(.footnote)
            }
            Section("已配对设备") {
                if work.serverStatus?.devicesSupported == true {
                    if let devices {
                        if devices.devices.isEmpty { Text("尚无独立配对设备") }
                        ForEach(devices.devices) { device in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(device.model + " · " + String(device.id.suffix(6)) + (devices.current == device.id ? "（本机）" : ""))
                                Text("最近连接 " + Date(timeIntervalSince1970: Double(device.seen) / 1000).formatted() + " · 提交 \(device.commits) 次").font(.caption)
                                if device.id != devices.current {
                                    Button("撤销访问", role: .destructive) { revoking = device }.buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                    Button("刷新设备列表") { Task { await loadDevices() } }
                } else { Text("需在接收端启用独立设备配对。共用令牌的设备不会单独列出。").font(.footnote) }
                if !deviceMessage.isEmpty { Text(deviceMessage).font(.footnote) }
            }
            if !work.history.isEmpty { recentHistory }
        }
        .navigationTitle("备份健康报告")
        .galleryOLEDBackground()
        .task {
            if !busy && work.serverStatus == nil { await work.testConnection(endpoint: endpoint, token: token) }
            if work.serverStatus?.devicesSupported == true { await loadDevices() }
        }
        .confirmationDialog("撤销这台设备的备份权限？", isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }), presenting: revoking) { device in
            Button("撤销 \(device.model) · \(device.id.suffix(6))", role: .destructive) { Task { await loadDevices(revoke: device.id) } }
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
        let cleanableBytesText = bytes(homeCleanableReceipts)
        return List {
            Section {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 14) {
                        BackupRing(size: 52, idleSymbol: "icloud.and.arrow.up")
                        VStack(alignment: .leading, spacing: 4) {
                            Text(manager.phase.rawValue).font(.title3.bold()).accessibilityIdentifier("backup.phase")
                            Text(endpoint.isEmpty ? "通过相册登录授权，或扫描配对码" : clientTitle)
                                .font(.subheadline).foregroundStyle(.secondary)
                            if !endpoint.isEmpty {
                                BackupConnection(work: work, fallback: "等待连接").font(.caption)
                            }
                        }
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
                        .disabled(busy)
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
                        BackupStatusGrid(counts: BackupCounts(queue: work.queue, results: work.results)) { state in
                            queueLimit = 60
                            queueFilter = state
                            tab = .queue
                        } showReceipts: { stage in
                            minSize = 0
                            shotYear = 0
                            videosOnly = false
                            selectedCleanupIDs.removeAll()
                            receiptFilter = .forStage(stage)
                            openReceiptPage = true
                        }
                        Text("队列和已载入的回执分别统计，同一原件重试时可能同时出现在两处。独立备份仍需在清理前复核。")
                            .font(.caption).foregroundStyle(.secondary)
                        if work.running && work.progressTotal > 0 {
                            ProgressView(value: Double(work.progressDone), total: Double(work.progressTotal)) {
                                Text("已处理 \(work.progressDone) / \(work.progressTotal) 项").monospacedDigit()
                            }
                            if let eta = manager.estimate() { Text(eta).font(.footnote) }
                        }
                        if let reason = manager.problem ?? work.statusError ?? manager.holdReason, !work.running, manager.phase != .paused {
                            Text(reason).font(.subheadline).foregroundStyle(.secondary)
                            if TransferRules.isPermissionHint(reason) { NetworkSettingsButton() }
                        }
                        if !work.results.isEmpty {
                            LabeledContent("已核验独立备份", value: "\(work.confirmedCount) / \(work.results.count) 项")
                        }
                        if work.running && work.activeTask != nil {
                            Button("暂停备份") { pauseBackup() }
                        } else if !work.queue.isEmpty && !manager.rules.automatic.enabled {
                            Button("继续处理 \(work.queue.count) 项") { tab = .queue }
                        } else if !manager.rules.automatic.enabled {
                            Button { mode = .allLibrary; automaticSetup = true; tab = .upload } label: {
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
            if !manager.pendingShares.isEmpty { shareInbox }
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
                    Button { tab = .queue } label: {
                        LabeledContent("任务与回执", value: taskSummary)
                    }.accessibilityLabel("任务与回执").accessibilityValue(taskSummary).accessibilityIdentifier("backup.tasks")
                    releasePhotosLink
                    NavigationLink { receiptPage } label: {
                        HStack {
                            Label("回执与高级核验", systemImage: "internaldrive")
                            Spacer()
                            if !homeCleanableReceipts.isEmpty {
                                Text(cleanableBytesText)
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(.teal)
                            }
                        }
                    }
                        .accessibilityIdentifier("backup.storage")
                    NavigationLink { health } label: { Label("备份健康报告", systemImage: "heart.text.square") }
                        .accessibilityIdentifier("backup.health")
                } footer: { Text("仅统计已载入的回执。上传后还需核验独立备份，自动备份不会删除原件。") }
            }
            Section {
                Button { tab = .settings } label: { Label("备份设置", systemImage: "gearshape") }
                    .accessibilityIdentifier("backup.settings")
                if !endpoint.isEmpty {
                    Button { tab = .upload } label: { Label("选择范围或手动上传", systemImage: "photo.stack") }
                    if let gallery { Link("打开网页相册", destination: gallery) }
                }
            }
            if !work.history.isEmpty { DisclosureGroup("最近任务") { recentHistory } }
        }
        .galleryOLEDBackground()
        .navigationDestination(isPresented: $openReceiptPage) { receiptPage }
        .navigationDestination(isPresented: $nasLogin) { NASManager().environment(GalleryStore.shared) }
        .refreshable {
            manager.foreground()
            if !busy && !endpoint.isEmpty { await work.testConnection(endpoint: endpoint, token: token) }
        }
    }

    private func pauseBackup() {
        if manager.autoRunning { manager.setSuspended(true) }
        else { work.pause() }
    }

    private var shareInbox: some View {
        let files = manager.pendingShares
        let selected = files.filter { !excludedShares.contains($0) }
        let selectedBytes = selected.reduce(Int64(0)) { sum, url in
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            return sum + Int64(max(0, size))
        }
        return Section {
            if manager.shareBusy {
                VStack(alignment: .leading, spacing: 6) {
                    if let progress = shareProgress, progress.total > 0 {
                        ProgressView(value: Double(progress.done), total: Double(progress.total)) {
                            HStack {
                                Text("正在上传分享副本 \(progress.done)/\(progress.total)").monospacedDigit()
                                Spacer()
                                Text(Double(progress.done) / Double(progress.total), format: .percent.precision(.fractionLength(0)))
                                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                            }
                        }.tint(.teal)
                        if !progress.name.isEmpty {
                            Text(progress.name).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    } else {
                        ProgressView("正在核验分享副本…")
                    }
                }
                .padding(.vertical, 4)
            }
            ForEach(files, id: \.self) { file in
                let isSelected = !excludedShares.contains(file)
                let fileBytes = Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
                let isMovie = UTType(filenameExtension: file.pathExtension)?.conforms(to: .movie) == true
                HStack(spacing: 10) {
                    Button {
                        if !excludedShares.insert(file).inserted { excludedShares.remove(file) }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .font(.title3)
                                .foregroundStyle(isSelected ? Color.teal : Color.secondary)
                            ShareCopyThumbnail(url: file)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(file.lastPathComponent)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                HStack(spacing: 6) {
                                    Text(isMovie ? "视频" : "照片")
                                    if fileBytes > 0 {
                                        Text("· " + formatByteSize(fileBytes)).monospacedDigit()
                                    }
                                }
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .accessibilityValue(isSelected ? "已选择" : "未选择")
                    Spacer(minLength: 4)
                    Button(role: .destructive) {
                        do { shareDiscard = try ShareCopy(file) }
                        catch { manager.refreshShares(); work.message = error.localizedDescription }
                    } label: { Image(systemName: "trash").frame(width: 40, height: 40) }
                    .accessibilityLabel("丢弃暂存副本 " + file.lastPathComponent)
                }.buttonStyle(.borderless).disabled(busy)
            }
            HStack(spacing: 12) {
                Button(selected.isEmpty ? "全选" : "取消全选") {
                    excludedShares = selected.isEmpty ? [] : Set(files)
                }.disabled(busy)
                Spacer()
                if !selected.isEmpty {
                    Button("丢弃已选", role: .destructive) {
                        let copies = selected.compactMap { try? ShareCopy($0) }
                        if copies.isEmpty { manager.refreshShares() }
                        else { shareBatchDiscard = copies }
                    }.disabled(busy)
                }
            }.buttonStyle(.borderless)
            Button {
                useClient { client in
                    Task {
                        do { shareUpload = try await manager.prepareShares(selected, client: client) }
                        catch { manager.refreshShares(); work.message = error.localizedDescription }
                    }
                }
            } label: {
                HStack {
                    Label("核对并上传 \(selected.count) 项到 \(clientTitle)", systemImage: "icloud.and.arrow.up")
                    Spacer()
                    if selectedBytes > 0 {
                        Text(formatByteSize(selectedBytes)).font(.caption).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
            }.disabled(busy || endpoint.isEmpty || selected.isEmpty)
        } header: {
            Text("系统分享待确认 · \(files.count) 项")
        } footer: {
            Text("失败的副本会留在这里，可重新选择上传。丢弃副本不影响系统照片原件，分享副本不授予清理资格。")
        }
        .onChange(of: files) { _, current in excludedShares.formIntersection(current) }
        .confirmationDialog("丢弃暂存副本？", isPresented: Binding(get: { shareDiscard != nil },
            set: { if !$0 { shareDiscard = nil } }), titleVisibility: .visible, presenting: shareDiscard) { copy in
            Button("丢弃副本", role: .destructive) { manager.discardShare(copy) }
        } message: { copy in Text("仅移除「\(copy.id.lastPathComponent)」的暂存副本，保留系统原件。") }
        .confirmationDialog("丢弃已选的 \(shareBatchDiscard?.count ?? 0) 项暂存副本？",
            isPresented: Binding(get: { shareBatchDiscard != nil }, set: { if !$0 { shareBatchDiscard = nil } }),
            titleVisibility: .visible, presenting: shareBatchDiscard) { copies in
            Button("丢弃 \(copies.count) 项副本", role: .destructive) {
                _ = manager.discardShares(copies)
                shareBatchDiscard = nil
            }
        } message: { _ in Text("仅移除共享收件箱中的暂存副本，系统照片原件保持不变。") }
        .sheet(item: $shareUpload) { batch in
            let totalBytes = batch.copies.reduce(Int64(0)) { $0 + Int64($1.bytes) }
            NavigationStack {
                List {
                    Section("接收端") {
                        LabeledContent("目标", value: batch.client.base.host ?? batch.client.base.absoluteString)
                        LabeledContent("总计", value: "\(batch.copies.count) 项 · \(formatByteSize(totalBytes))")
                    }
                    Section("将上传 \(batch.copies.count) 项 · 保留系统原件") {
                        ForEach(batch.copies) { copy in
                            HStack(spacing: 10) {
                                ShareCopyThumbnail(url: copy.id)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(copy.id.lastPathComponent).lineLimit(1)
                                    Text(Int64(copy.bytes), format: .byteCount(style: .file))
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }.navigationTitle("确认分享副本").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("取消") { shareUpload = nil } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("确认上传") {
                            shareUpload = nil
                            guard let current = try? NASClient(endpoint: endpoint, token: token),
                                  current.base == batch.client.base, current.token == batch.client.token else {
                                work.message = TransferError.changedTarget.localizedDescription
                                return
                            }
                            shareProgress = (0, batch.copies.count, "")
                            Task {
                                await manager.sendShares(batch) { done, total, name in
                                    shareProgress = (done, total, name)
                                }
                                shareProgress = nil
                            }
                        }.disabled(busy)
                    }
                }
            }
        }
    }

    private var clientTitle: String { URL(string: endpoint)?.host ?? "NAS" }

    private var settings: some View {
        Form {
            Section {
                DisclosureGroup("连接与高级设置") {
                    ForEach(manager.rules.endpoints, id: \.self) { key in
                        Button {
                            editURL = key
                            do { editToken = try CredentialStore.readToken(account: key) }
                            catch {
                                editToken = ""
                                manager.diagnostics = "无法读取钥匙串，请解锁后重试。"
                                return
                            }
                            editWeb = manager.rules.webLinks[key] ?? ""
                            saveConnection()
                        } label: {
                            HStack { Text(key); Spacer(); if key == endpoint { Image(systemName: "checkmark") } }
                        }
                    }
                    TextField("接收端 HTTPS 地址", text: $editURL)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    SecureField("上传令牌", text: $editToken)
                    TextField("网页相册 HTTPS 地址（可选）", text: $editWeb)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    Button("保存并测试连接") { saveConnection() }
                    Button("扫码配对") { sheet = .pairing }
                    if !endpoint.isEmpty {
                        Button("解除本机配对", role: .destructive) { confirmUnlink = true }
                            .disabled(busy || work.checkingStatus)
                            .confirmationDialog("解除配对并移除本机保存的令牌？", isPresented: $confirmUnlink) {
                                Button("解除配对", role: .destructive) { unlinkReceiver() }
                            } message: {
                                Text("自动备份将停止。保留传输记录与所有照片。其他设备和服务器上的授权不变。")
                            }
                    }
                    Button("添加另一台 NAS") { editURL = ""; editToken = ""; editWeb = "" }
                    Button("测速（上传 1 MiB 测试数据）") { useClient { client in Task { await manager.speedTest(client: client) } } }
                        .disabled(endpoint.isEmpty)
                    if work.checkingStatus { ProgressView() }
                    if let error = work.statusError { Text(error).foregroundStyle(.red) }
                    if let status = work.serverStatus {
                        LabeledContent("主盘剩余", value: status.primaryFreeBytes.map(formatByteSize) ?? "未知")
                        LabeledContent("备份卷剩余", value: status.backupFreeBytes.map(formatByteSize) ?? "未知")
                        LabeledContent("自动入库", value: status.exportEnabled == true ? "已对接导出" : "未配置")
                        LabeledContent("已有原件索引", value: status.catalogConnected == true ? "已连接" : "未连接")
                    }
                    if !manager.diagnostics.isEmpty { Text(manager.diagnostics).font(.footnote) }
                    Text("令牌存入本机钥匙串。切换目标后需重新开启自动备份。").font(.footnote).foregroundStyle(.secondary)
                }
            }.disabled(busy || work.checkingStatus)
            Section("自动备份条件") {
                if manager.rules.automatic.enabled {
                    let p = manager.rules.automatic
                    let source = p.allLibrary ? "全部照片" : "\(p.albumIDs.count) 个相册"
                    Text([source, p.kind, p.range].filter { !$0.isEmpty }.joined(separator: " · "))
                    Text(manager.problem ?? manager.holdReason ?? manager.phase.rawValue).font(.caption)
                    Button(manager.rules.suspended == true ? "恢复自动备份" : "立即检查新增项目") { manager.setSuspended(false) }.disabled(busy)
                    Button("关闭自动备份", role: .destructive) { manager.rules.automatic = BackupPlanSettings() }
                } else {
                    Button("前往上传页选择备份范围") { tab = .upload }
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
                if !manager.rules.ssid.isEmpty {
                    Button("允许读取当前 Wi-Fi 名称") { manager.requestSSIDAccess() }
                    Text("无法取得网络名或名称不匹配时暂停自动备份。").font(.footnote)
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
                Toggle("后台会话传输", isOn: $work.useBackgroundSession)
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
            selectionSection.disabled(busy)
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
                        Button("先处理未完成的 \(work.queue.count) 项") { tab = .queue }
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

    private var selectionSection: some View {
        let selectedCount = selection.count
        return Section("上传范围") {
            Picker("选择方式", selection: $mode) {
                ForEach(SelectionMode.allCases.filter { !automaticSetup || $0 != .manual }) { item in
                    Text(item.rawValue).tag(item)
                }
            }.pickerStyle(.segmented).disabled(work.running)

            if mode == .allLibrary {
                HStack {
                    Label("整个照片图库（全部相册）", systemImage: "photo.stack")
                    Spacer()
                    if work.loadingLibrary {
                        ProgressView()
                    } else if work.authStatus == .notDetermined {
                        Text("待授权").foregroundStyle(.secondary)
                    } else {
                        Text("\(work.allLibraryCount) 项").foregroundStyle(.secondary)
                    }
                }
                Button {
                    Task { await work.refreshLibrary(requestAccess: true) }
                } label: {
                    if work.authStatus == .notDetermined {
                        Label("允许访问照片并统计数量", systemImage: "photo.badge.checkmark")
                    } else {
                        Label("刷新图库统计", systemImage: "arrow.clockwise")
                    }
                }.disabled(work.running || work.loadingLibrary)
            } else if mode == .albums {
                Button {
                    sheet = .albums
                    Task { await work.refreshLibrary(requestAccess: true) }
                } label: {
                    HStack {
                        Label("选择相册", systemImage: "rectangle.stack")
                        Spacer()
                        Text(work.authStatus == .notDetermined
                             ? "点击授权并选择"
                             : work.selectedAlbumIDs.isEmpty
                             ? "未选择（共 \(work.albums.count) 个相册）"
                             : "已选 \(work.selectedAlbumIDs.count) 个 · \(work.selectedAlbumsAssetCount) 项")
                            .foregroundStyle(Color(uiColor: .secondaryLabel))
                    }
                }.disabled(work.running)
                HStack {
                    Button(work.albums.isEmpty || work.selectedAlbumIDs.count < work.albums.count ? "一键全选所有相册" : "取消全选相册") {
                        if work.albums.isEmpty {
                            Task {
                                await work.refreshLibrary(requestAccess: true)
                                work.selectAllAlbums()
                            }
                        } else if work.selectedAlbumIDs.count < work.albums.count {
                            work.selectAllAlbums()
                        } else {
                            work.clearAlbumSelection()
                        }
                    }.disabled(work.running || work.loadingLibrary)
                    Spacer()
                    if !work.selectedAlbumIDs.isEmpty {
                        Text("自动去重").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            } else {
                PhotosPicker(selection: $selection, maxSelectionCount: nil, matching: .any(of: [.images, .videos]), photoLibrary: .shared()) {
                    Label("选择照片或视频（\(selectedCount)）", systemImage: "photo.on.rectangle")
                }.disabled(work.running)
                if let selectionSummary { Text(selectionSummary).font(.footnote) }
            }

            if mode != .manual {
                Picker("媒体类型", selection: $work.mediaKindFilter) {
                    ForEach(MediaKindFilter.allCases) { k in Text(k.rawValue).tag(k) }
                }
                Picker("拍摄时间", selection: $work.dateRangeFilter) {
                    ForEach(DateRangeFilter.allCases) { r in Text(r.rawValue).tag(r) }
                }
            }

            if !automaticSetup { Toggle("仅传增量（跳过本机已同步项）", isOn: $work.incrementalOnly) }
            Toggle("允许从 iCloud 拉取原件（仅 Wi-Fi）", isOn: $work.allowICloudDownload)

            Toggle("排除实况照片", isOn: Binding(get: { exclusions.omitLive == true }, set: { exclusions.omitLive = $0 }))
            Toggle("排除截图", isOn: $exclusions.omitScreenshots).accessibilityIdentifier("backup.screenshots")
            Toggle("排除录屏", isOn: $exclusions.omitRecordings)
            Toggle("排除隐藏照片", isOn: $exclusions.omitHidden)
            if work.authStatus == .denied || work.authStatus == .restricted {
                VStack(alignment: .leading, spacing: 6) {
                    Text("未授予照片图库权限，无法读取所选原件。").font(.footnote).foregroundStyle(.red)
                    Button("前往系统设置开启权限") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }.font(.footnote)
                }
            } else if work.authStatus == .limited {
                VStack(alignment: .leading, spacing: 6) {
                    Text("当前为受限访问，只能读取已授权的照片。可重新选择或在系统设置中调整可访问的项目。").font(.footnote).foregroundStyle(.secondary)
                    Button("前往系统设置调整照片权限") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }.font(.footnote)
                }
            }
        }
    }

    private var tasks: some View {
        List {
            Section("上传进度") {
                summary
                if work.running && work.activeTask != nil {
                    Button("暂停全部，保留断点") { pauseBackup() }
                }
                if work.paused && !work.running {
                    Button("继续等待中的任务") { useClient { work.resume(client: $0) } }.disabled(busy)
                }
                if !work.failures.isEmpty {
                    Button("仅重试失败的 \(work.failures.count) 项") { useClient { work.retryFailed(client: $0) } }.disabled(busy)
                }
                if !followUpIDs.isEmpty {
                    Button("单独复核这 \(followUpIDs.count) 项的入库和备份回执") {
                        useClient { client in
                            Task { await work.reviewReceipts(followUpIDs, client: client) }
                        }
                    }.disabled(busy || work.checkingStatus)
                }
                if work.cachedCount > work.loadedHistoryOffset && work.results.count < work.cachedCount {
                    Button(work.loadedHistoryOffset == 0 ? "读取此目标的历史回执" : "读取更多历史回执") {
                        useClient { client in Task { await work.loadSavedReceipts(client: client) } }
                    }.disabled(busy || work.checkingStatus)
                }
                if !work.results.isEmpty {
                    if let refreshing {
                        Button("停止刷新回执") { refreshing.cancel() }
                    } else {
                        Button("刷新入库和独立备份回执") {
                            useClient { client in
                                refreshing = Task {
                                    defer { refreshing = nil }
                                    await work.refreshReceipts(client: client)
                                }
                            }
                        }.disabled(busy)
                    }
                }
                if let gallery { Link("前往网页相册", destination: gallery) }
            }
            if !work.queue.isEmpty {
                let filteredQueue = work.queue.filter(queueFilter.matches)
                Section("\(queueFilter.rawValue) \(filteredQueue.count) 项 · 队列共 \(work.queue.count) 项") {
                    Picker("队列筛选", selection: $queueFilter) {
                        ForEach(QueueFilter.allCases) { option in
                            Text(option.rawValue).tag(option)
                        }
                    }
                    .pickerStyle(.menu)
                    .onChange(of: queueFilter) { _, _ in queueLimit = 60 }
                    if filteredQueue.isEmpty {
                        Text("当前筛选下暂无队列项目。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(Array(filteredQueue.prefix(queueLimit))) { item in
                            HStack {
                                AssetThumbnailView(assetID: item.id)
                                VStack(alignment: .leading) {
                                    Text(item.label).lineLimit(1)
                                    Label(LibrarySignal.queue(item.state).rawValue, systemImage: LibrarySignal.queue(item.state).icon)
                                        .font(.caption).foregroundStyle(LibrarySignal.queue(item.state).tint)
                                    if let reason = item.reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
                                }
                                Spacer()
                                Menu {
                                    if item.state == .failed {
                                        Button("重试") { useClient { work.retryOne(item.id, client: $0) } }.disabled(busy)
                                    } else {
                                        Button(item.state == .paused ? "放回等待队列" : "暂停该项") { work.togglePause(item.id) }
                                        if item.state == .waiting { Button("优先上传") { work.prioritize(item.id) } }
                                    }
                                    if item.state != .active { Button("移出队列，保留原件", role: .destructive) { work.discard(item.id) } }
                                } label: { Image(systemName: "ellipsis.circle").frame(width: 44, height: 44) }
                                .accessibilityLabel("管理 \(item.label)")
                            }
                        }
                        if filteredQueue.count > queueLimit { Button("显示更多") { queueLimit += 60 } }
                    }
                }
            }
            if !work.results.isEmpty || !work.failures.isEmpty {
                Section {
                    NavigationLink("核验结果与空间清理") { receiptPage }
                }
            }
            if !work.history.isEmpty { recentHistory }
            if work.queue.isEmpty && work.results.isEmpty && work.failures.isEmpty && work.history.isEmpty && !work.running {
                Section {
                    VStack(spacing: 12) {
                        Image(systemName: "checkmark.circle")
                            .font(.system(size: 40, weight: .light))
                            .foregroundStyle(.secondary)
                        Text("暂无备份任务")
                            .font(.headline)
                        Text("前往「上传」选择照片，或开启自动增量备份。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        Button { tab = .upload } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "photo.stack")
                                Text("选择上传范围")
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 20)
                            .padding(.vertical, 10)
                            .background(GalleryPalette.actionFill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 4)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                    .listRowBackground(Color.clear)
                }
            }
        }
        .galleryOLEDBackground()
    }

    @ViewBuilder private var summary: some View {
        if work.progressTotal > 0 {
            ProgressView(value: Double(work.progressDone), total: Double(work.progressTotal)) {
                HStack {
                    Text("\(work.progressDone) / \(work.progressTotal)").monospacedDigit()
                    Spacer()
                    if work.running && work.bytesPerSecond > 0 {
                        Text("\(formatByteSize(Int64(work.bytesPerSecond)))/s")
                    }
                }
            }
        }
        if let cloud = work.iCloudDownloadProgress { ProgressView("正在读取 iCloud 原件", value: cloud) }
        if let estimate = manager.estimate() { Text(estimate).font(.caption).foregroundStyle(.secondary) }
        LabeledContent("已传输", value: formatByteSize(work.uploadedBytes))
        LabeledContent("待处理", value: "\(work.queue.count) 项")
        LabeledContent("新传 / 已有 / 失败", value: "\(work.uploadedItemCount) / \(work.skippedRemoteCount + work.skippedCacheCount) / \(work.failures.count)")
        if !work.message.isEmpty { Text(work.message).font(.footnote).foregroundStyle(.secondary) }
    }

    private var recentHistory: some View {
        Section("最近任务") {
            ForEach(work.history.prefix(20)) { log in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(log.date.formatted(date: .abbreviated, time: .shortened))
                        Spacer()
                        Text(log.completed ? "已结束" : "未完成").font(.caption)
                    }
                    Text("新传 \(log.uploaded) · 跳过 \(log.skipped) · 失败 \(log.failed) · \(formatByteSize(log.bytes))")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func bytes(_ receipts: [Receipt]) -> String {
        formatByteSize(receipts.reduce(Int64(0)) { $0 + Int64($1.totalBytes) })
    }

    private func capacityMetricTile(title: String, size: String, count: Int, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(size)
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(count > 0 ? tint : Color.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text("\(count) 项")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(tint.opacity(count > 0 ? 0.1 : 0.05), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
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

    private var receiptPage: some View {
        let verifiedReceipts = scopedReceipts.filter { ReceiptStage.category($0) == .verified }
        let pendingBackupReceipts = scopedReceipts.filter { ReceiptStage.category($0) == .pendingBackup }
        let capacityColumns = Array(repeating: GridItem(.flexible(), spacing: 8), count: dynamicTypeSize.isAccessibilitySize ? 1 : 3)
        return List {
            if let reviewIDs {
                Section("智能整理 · 待复核 \(reviewIDs.count) 项") {
                    Button("读取并核验这些照片的回执", systemImage: "checkmark.shield") {
                        useClient { client in Task { await work.reviewReceipts(reviewIDs, client: client) } }
                    }.disabled(busy)
                    Text("仅核对当前备份目标，不上传或删除。没有回执的项目需先备份。历史缓存不能直接用于清理。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            Section {
                Button("抽样恢复备份", systemImage: "arrow.down.doc") { showBackupSample = true }
                    .disabled(busy || scopedReceipts.isEmpty).accessibilityIdentifier("backup.sample")
                Text(scopedReceipts.isEmpty ? "备份照片或读取历史回执后，可从独立副本抽样恢复。" : "使用临时目录核对独立副本，不影响照片和清理资格。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            Section("释放设备空间") {
                if reviewIDs == nil && !endpoint.isEmpty { releasePhotosLink }
                Text("此处保留收藏。需要调整收藏保护时，请使用「管理存储与释放空间」。").font(.caption).foregroundStyle(.secondary)
                Toggle("保留最近 30 天", isOn: $keepRecent).accessibilityIdentifier("backup.keepRecent")
                    .onChange(of: keepRecent) { selectedCleanupIDs.removeAll() }
                Text("开启后也保留日期未知的原件。启用 iCloud 照片时，系统删除会同步到其他设备。").font(.footnote)
                if !historicalCandidates.isEmpty {
                    Button("复核历史原件（\(historicalCandidates.count) 项）") {
                        let candidates = historicalCandidates
                        useClient { client in Task { await work.inspectHistory(candidates, client: client) } }
                    }.disabled(busy)
                    Text("只读取已下载的本机原件并核对 NAS，复核不会删除照片。").font(.footnote)
                }
                if work.cachedCount > work.results.count && work.loadedHistoryOffset < work.cachedCount {
                    Button("读取历史回执") { useClient { client in Task { await work.loadSavedReceipts(client: client) } } }.disabled(busy)
                }
            }
            Section("原件容量 · 已载入结果") {
                LazyVGrid(columns: capacityColumns, spacing: 8) {
                    capacityMetricTile(title: "已核验备份", size: bytes(verifiedReceipts), count: verifiedReceipts.count, tint: .green)
                    capacityMetricTile(title: "待独立备份", size: bytes(pendingBackupReceipts), count: pendingBackupReceipts.count, tint: .orange)
                    capacityMetricTile(title: "可清理原件", size: bytes(cleanableReceipts), count: cleanableReceipts.count, tint: .teal)
                }
                .padding(.vertical, 2)
                Text("原件合计与手机实际可释放空间可能不同。缓存记录和测试数据不参与清理。").font(.footnote).foregroundStyle(.secondary)
                Picker("原件大小", selection: $minSize) {
                    Text("全部").tag(0)
                    ForEach([10, 100, 500, 1024], id: \.self) { size in Text("至少 \(size) MiB").tag(size) }
                }
                Picker("拍摄年份", selection: $shotYear) {
                    Text("全部").tag(0)
                    ForEach(years, id: \.self) { year in Text(String(year)).tag(year) }
                }
                Toggle("仅视频", isOn: $videosOnly)
                Button("查看可清理的大视频") { minSize = 100; videosOnly = true; receiptFilter = .cleanable }
            }
            if !work.message.isEmpty { Text(work.message).font(.footnote) }
            receiptList
        }
        .galleryOLEDBackground()
        .navigationTitle("回执与清理")
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !selectedCleanableReceipts.isEmpty {
                VStack(spacing: 0) {
                    Divider()
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("已选 \(selectedCleanableReceipts.count) 项")
                                .font(.subheadline.weight(.semibold))
                                .monospacedDigit()
                            Text("原件约 \(formatByteSize(selectedCleanupBytes))")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .monospacedDigit()
                        }
                        Spacer(minLength: 8)
                        Button("清空") { selectedCleanupIDs.removeAll() }
                            .buttonStyle(.bordered)
                            .disabled(busy)
                        Button(role: .destructive) {
                            confirmBatchCleanup = true
                        } label: {
                            Label("复核并清理", systemImage: "trash")
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                        .disabled(busy)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(.regularMaterial)
                }
            }
        }
        .sheet(isPresented: $showBackupSample) {
            let endpoint = self.endpoint, token = self.token
            BackupSampleView(receipts: scopedReceipts) { receipt in
                try await NASClient(endpoint: endpoint, token: token).restoreSample(receipt)
            }
        }
        .sheet(item: $receiptInfo) { receipt in
            NavigationStack {
                List {
                    let state = LibrarySignal.receipt(receipt)
                    Section("这项原件的备份进度") {
                        let cutoff = Calendar.current.date(byAdding: .day, value: -30, to: Date()) ?? Date()
                        let historical = receipt.fromLocalCache && receipt.remoteChecked != true
                        LabeledContent("1  上传接收", value: historical ? "仅有历史记录" : receipt.reused ? "NAS 已有原件" : "已上传")
                        LabeledContent("2  正式图库", value: historical ? "请重新核验" : ingestLabel(receipt.ingestStatus))
                        LabeledContent("3  独立备份", value: receipt.independentlyBacked ? "已核验" : "尚未核验")
                        LabeledContent("4  释放空间", value: receipt.releaseStatus(retainingSince: keepRecent ? cutoff : nil))
                    }
                    LabeledContent("上次远端核验", value: receipt.lastVerified?.formatted() ?? "无准确时间记录")
                    LabeledContent("NAS 原件", value: receipt.originalStatus)
                    Text(receipt.resourceSummary)
                        .foregroundStyle(receipt.hasCompleteInventory ? Color.secondary : .orange)
                    if receipt.hasCompleteInventory && receipt.parts.contains(where: { $0.role.hasPrefix("adjust") }) {
                        Text("已记录编辑资源。能否继续修改历史步骤，取决于原编辑应用。")
                    }
                    Text(state.advice)
                    if receipt.fromLocalCache {
                        Text("历史回执不可直接清理。请在存储管理中复核本机原件。")
                    }
                }.navigationTitle("备份状态").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { receiptInfo = nil } }
            }.presentationDetents([.medium, .large])
        }
        .onChange(of: minSize) { selectedCleanupIDs.removeAll() }
        .onChange(of: videosOnly) { selectedCleanupIDs.removeAll() }
        .onChange(of: shotYear) { selectedCleanupIDs.removeAll() }
        .onChange(of: receiptFilter) { selectedCleanupIDs.removeAll() }
        .alert("从系统照片图库移除这一项？", isPresented: Binding(
            get: { confirm != nil }, set: { if !$0 { confirm = nil } }
        ), presenting: confirm) { r in
            Button("取消", role: .cancel) { confirm = nil }
            Button("重新核验并请求系统删除", role: .destructive) {
                do {
                    let client = try NASClient(endpoint: endpoint, token: token)
                    Task { _ = await work.removeVerified([r], client: client, keepRecent: keepRecent) }
                } catch { work.message = error.localizedDescription }
            }
        } message: { r in
            Text("只处理「" + r.label + "」。若已启用 iCloud 照片，删除会同步至 iCloud 和其他设备。NAS 文件不会被删除。")
        }
        .alert("复核并批量清理 \(selectedCleanableReceipts.count) 项？", isPresented: $confirmBatchCleanup) {
            Button("取消", role: .cancel) {}
            Button("逐项复核并请求系统删除", role: .destructive) {
                let chosen = selectedCleanableReceipts
                do {
                    let client = try NASClient(endpoint: endpoint, token: token)
                    Task {
                        let removed = await work.removeVerified(chosen, client: client, keepRecent: keepRecent)
                        selectedCleanupIDs.subtract(removed)
                    }
                } catch { work.message = error.localizedDescription }
            }
        } message: {
            Text("原件合计约 \(formatByteSize(selectedCleanupBytes))。清理前将逐项重新校验本地原件与 NAS 独立备份，仅对全部复核通过的项目发起一次系统删除确认。若已启用 iCloud 照片，删除将同步到 iCloud，NAS 文件不受影响。")
        }

    }

    private var years: [Int] {
        Set(work.results.compactMap { $0.createdAt.map { Calendar.current.component(.year, from: $0) } }).sorted(by: >)
    }

    private var receiptList: some View {
        Section("核验结果（\(work.results.count) 项 · 失败 \(reviewFailures.count)）") {
            if !work.results.isEmpty || !reviewFailures.isEmpty {
                Picker("状态筛选", selection: $receiptFilter) {
                    ForEach(ReceiptFilter.allCases) { f in
                        Text(f.rawValue).tag(f)
                    }
                }
                .pickerStyle(.menu)
                .onChange(of: receiptFilter) { _, _ in
                    visibleLimit = 80
                    selectedCleanupIDs.removeAll()
                }
                if [.pendingBackup, .ingest, .ingestFailed, .unconfirmed].contains(receiptFilter), !filteredReceipts.isEmpty {
                    Button("重新核验此组回执（\(filteredReceipts.count) 项）") {
                        let ids = Set(filteredReceipts.map(\.id))
                        useClient { client in Task { await work.refreshReceipts(client: client, limitedTo: ids) } }
                    }.disabled(busy)
                }
            }

            if !cleanableReceipts.isEmpty && [.all, .cleanable].contains(receiptFilter) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        let allCleanSelected = selectedCleanableReceipts.count == cleanableReceipts.count
                        Button(allCleanSelected ? "取消全选可清理" : "全选可清理（\(cleanableReceipts.count)）") {
                            if allCleanSelected {
                                selectedCleanupIDs.removeAll()
                            } else {
                                selectedCleanupIDs = Set(cleanableReceipts.map(\.id))
                            }
                        }
                        .font(.footnote)
                        .disabled(busy)

                        Spacer()

                        if !selectedCleanableReceipts.isEmpty {
                            Text("原件合计 \(formatByteSize(selectedCleanupBytes))")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    if !selectedCleanableReceipts.isEmpty {
                        Button(role: .destructive) {
                            confirmBatchCleanup = true
                        } label: {
                            Label("复核并批量清理（\(selectedCleanableReceipts.count) 项 · \(formatByteSize(selectedCleanupBytes))）", systemImage: "trash")
                        }
                        .disabled(busy)
                    }
                }
            }

            if receiptFilter == .failed {
                if reviewFailures.isEmpty {
                    Text("当前没有失败项。").font(.footnote).foregroundStyle(.secondary)
                } else {
                    ForEach(Array(reviewFailures.prefix(visibleLimit))) { failure in
                        HStack(alignment: .top, spacing: 10) {
                            AssetThumbnailView(assetID: failure.id)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(failure.label).font(.subheadline.weight(.medium))
                                Text(failure.reason).font(.caption).foregroundStyle(.red)
                            }
                        }
                    }
                    if reviewFailures.count > visibleLimit { Button("加载更多失败项") { visibleLimit += 100 } }
                }
            } else {
                let shown = Array(filteredReceipts.prefix(visibleLimit))
                if shown.isEmpty && (receiptFilter != .all || reviewFailures.isEmpty) {
                    Text(work.results.isEmpty ? "尚未执行核验。" : "该分组下暂无记录。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                ForEach(shown) { r in
                    let isCleanable = r.verifiedBackup && (!keepRecent || !r.retainedForSafety(since: Calendar.current.date(byAdding: .day, value: -30, to: Date()) ?? Date()))
                    let isChecked = selectedCleanupIDs.contains(r.id)
                    HStack(alignment: .top, spacing: 10) {
                        if isCleanable {
                            Button {
                                if isChecked { selectedCleanupIDs.remove(r.id) }
                                else { selectedCleanupIDs.insert(r.id) }
                            } label: {
                                Image(systemName: isChecked ? "checkmark.circle.fill" : "circle")
                                    .font(.title3)
                                    .foregroundStyle(isChecked ? Color.accentColor : Color.secondary)
                                    .frame(width: 44, height: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(isChecked ? "取消选择 \(r.label)" : "选择清理 \(r.label)")
                            .disabled(busy)
                        }
                        AssetThumbnailView(assetID: r.id)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(r.label).lineLimit(1)
                                Spacer()
                                Text(formatByteSize(Int64(r.totalBytes)))
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            if r.syntheticOnly {
                                Text("测试回执，不可清理").font(.caption)
                            } else {
                                let state = LibrarySignal.receipt(r)
                                Button { receiptInfo = r } label: {
                                    HStack(spacing: 4) {
                                        Label(r.fromLocalCache && r.remoteChecked != true ? "历史回执" : state.rawValue, systemImage: state.icon)
                                        Text("查看进度")
                                        Image(systemName: "chevron.right")
                                    }.font(.caption).foregroundStyle(state.tint)
                                }.buttonStyle(.borderless)
                            }
                            if r.fromLocalCache {
                                Text("历史记录 · 清理前需复核本机原件。").font(.caption)
                            } else {
                                if r.ingestStatus == "failed" { Text("请重试并保留本机原件").font(.caption) }
                                else if r.reused { Text("NAS 已有原件，本次未重传").font(.caption) }
                                if !r.cleanupAllowedByAsset { Text("仅支持备份，不可清理").font(.caption) }
                            }
                            Text(r.resourceSummary).font(.caption)
                                .foregroundStyle(r.hasCompleteInventory ? Color.secondary : .orange)
                            Text(ingestLabel(r.ingestStatus)).font(.caption).foregroundStyle(.secondary)
                            if isCleanable {
                                Button("核验并清理此项", role: .destructive) { confirm = r }
                                    .buttonStyle(.borderless)
                                    .font(.caption)
                                    .disabled(busy)
                            }
                        }
                    }
                    .font(.subheadline)
                }
                if filteredReceipts.count > visibleLimit {
                    Button("加载更多（剩余 \(filteredReceipts.count - visibleLimit) 项）") {
                        visibleLimit += 100
                    }
                    .font(.footnote)
                }
                if receiptFilter == .all && !reviewFailures.isEmpty {
                    ForEach(Array(reviewFailures.prefix(30))) { failure in
                        HStack(alignment: .top, spacing: 10) {
                            AssetThumbnailView(assetID: failure.id)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(failure.label).font(.subheadline.weight(.medium))
                                Text(failure.reason).font(.caption).foregroundStyle(.red)
                            }
                        }
                    }
                }
            }
        }

    }

    private func ingestLabel(_ status: String) -> String {
        switch status {
        case "pending": "等待图库入库"
        case "disabled": "仅存 NAS，未启用自动入库"
        case "imported": "已入库"
        case "duplicate": "图库已有"
        case "failed": "入库失败，请重试"
        default: "尚无入库回执"
        }
    }
}

struct PreflightSummary: View {
    let report: PreflightReport
    let status: ServerStatus?
    var body: some View {
        Section(report.accurate ? "完整预检" : "快速估算 · 基于本机缓存") {
            LabeledContent("选中 / 实况", value: "\(report.total) / \(report.live)")
            LabeledContent(report.accurate ? "NAS 已有" : "缓存命中", value: "\(report.existing)")
            LabeledContent("待传或待核验", value: "\(report.newCount)")
            LabeledContent("已知待传容量", value: formatByteSize(report.bytes))
            if report.unknownSize > 0 { LabeledContent("大小待确认", value: "\(report.unknownSize)") }
            if report.accurate {
                LabeledContent("需从 iCloud 下载", value: "\(report.cloud)")
                LabeledContent("异常或不支持", value: "\(report.unsupported)")
            }
            if let export = status?.exportFreeBytes { LabeledContent("收件箱可用", value: formatByteSize(export)) }
            if let maximum = status?.maxResourceBytes { LabeledContent("单个原件上限", value: formatByteSize(maximum)) }
            if let free = status?.primaryFreeBytes {
                LabeledContent("NAS 主盘可用", value: formatByteSize(free))
                if report.bytes > free - (status?.minFreeBytes ?? 0) { Text("空间可能不足，请先释放 NAS 空间。").foregroundStyle(.orange) }
            }
        }
    }
}

struct AlbumPickerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var work: UploadModel

    private var userAlbums: [AlbumChoice] { work.albums.filter { !$0.isSmartAlbum } }
    private var smartAlbums: [AlbumChoice] { work.albums.filter(\.isSmartAlbum) }
    private var allSelected: Bool { !work.albums.isEmpty && work.selectedAlbumIDs.count == work.albums.count }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack {
                        Button(allSelected ? "取消全选" : "全选所有相册（\(work.albums.count)）") {
                            if allSelected { work.clearAlbumSelection() }
                            else { work.selectAllAlbums() }
                        }.disabled(work.albums.isEmpty)
                        Spacer()
                        Text("去重后 \(work.selectedAlbumsAssetCount) 项")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                if work.loadingLibrary && work.albums.isEmpty {
                    HStack {
                        ProgressView()
                        Text("正在读取相册列表...").foregroundStyle(.secondary)
                    }
                } else if work.albums.isEmpty {
                    Text(work.authStatus == .authorized || work.authStatus == .limited
                         ? "当前筛选条件下没有非空相册。"
                         : "请先授予照片图库访问权限。").foregroundStyle(.secondary)
                } else {
                    if !userAlbums.isEmpty {
                        Section("我的相簿") {
                            ForEach(userAlbums) { album in albumRow(album) }
                        }
                    }
                    if !smartAlbums.isEmpty {
                        Section("系统与智能相簿") {
                            ForEach(smartAlbums) { album in albumRow(album) }
                        }
                    }
                }
            }
            .navigationTitle("选择相册")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("刷新") {
                        Task { await work.refreshLibrary(requestAccess: true) }
                    }.disabled(work.loadingLibrary)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }

    @ViewBuilder
    private func albumRow(_ album: AlbumChoice) -> some View {
        let checked = work.selectedAlbumIDs.contains(album.id)
        Button {
            work.toggleAlbum(album.id)
        } label: {
            HStack {
                Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(checked ? Color.accentColor : Color.secondary)
                Text(album.title).foregroundStyle(.primary)
                Spacer()
                Text("\(album.count)").foregroundStyle(.secondary)
            }
        }
    }
}


struct BackupConnection: View {
    @ObservedObject var work: UploadModel
    let fallback: String

    var body: some View {
        if let error = work.statusError {
            Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
        } else if let status = work.serverStatus {
            if status.syntheticOnly {
                Label("测试模式 · 禁止清理", systemImage: "testtube.2")
            } else if status.backupMounted {
                Label("独立备份卷在线", systemImage: "checkmark.circle").foregroundStyle(.teal)
            } else {
                Label("等待独立备份卷", systemImage: "externaldrive.badge.exclamationmark").foregroundStyle(.orange)
            }
        } else {
            Label(fallback, systemImage: "externaldrive").foregroundStyle(.secondary)
        }
    }
}

struct BackupRing: View {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    var size: CGFloat = 32
    var idleSymbol: String = "person.fill"
    private var color: Color {
        switch manager.phase {
        case .verified: .green
        case .attention: .orange
        case .unpaired, .paused, .off: .secondary
        default: .accentColor
        }
    }
    var body: some View {
        let progress = Double(work.progressDone) / Double(max(1, work.progressTotal))
        ZStack {
            Circle().stroke(color.opacity(0.18), lineWidth: 2.5)
            Circle().trim(from: 0, to: manager.phase == .sending ? min(1, max(0, progress)) : 1)
                .stroke(color, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
            Image(systemName: manager.phase == .attention ? "exclamationmark" :
                    manager.phase == .verified ? "checkmark.shield.fill" : idleSymbol)
                .font(.system(size: size * 0.44, weight: .medium)).foregroundStyle(color)
        }.frame(width: size, height: size).accessibilityHidden(true)
    }
}

/// iOS 26.1 shows backup progress in the tab bar accessory, like a now-playing bar,
/// instead of a strip inside the photo wall.
struct BackupAccessory: ViewModifier {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    let open: () -> Void

    static var supported: Bool {
        if #available(iOS 26.1, *) { true } else { false }
    }
    @MainActor static func visible(work: UploadModel, manager: TransferAutomation) -> Bool {
        #if targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "accessory" { return true }
        #endif
        return work.running || manager.phase == .attention || manager.phase == .paused
    }

    func body(content: Content) -> some View {
        if #available(iOS 26.1, *) {
            content.tabViewBottomAccessory(isEnabled: Self.visible(work: work, manager: manager)) {
                BackupAccessoryBar(open: open)
            }
        } else { content }
    }
}

@available(iOS 26, *)
private struct BackupAccessoryBar: View {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    @Environment(\.tabViewBottomAccessoryPlacement) private var placement
    let open: () -> Void

    var body: some View {
        let counting = work.running && work.progressTotal > 0
        Button(action: open) {
            HStack(spacing: 10) {
                BackupRing(size: 24, idleSymbol: "icloud.and.arrow.up")
                VStack(alignment: .leading, spacing: 1) {
                    Text(manager.phase.rawValue).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if counting && placement != .inline {
                        Text("\(work.progressDone) / \(work.progressTotal)").font(.caption).monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 4)
                if counting && placement == .inline {
                    Text("\(work.progressDone)/\(work.progressTotal)").font(.caption).monospacedDigit()
                } else if !work.failures.isEmpty {
                    Text("\(work.failures.count) 项失败").font(.caption.weight(.medium)).foregroundStyle(.orange)
                }
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("照片备份")
        .accessibilityValue(manager.phase.rawValue + (counting ? " \(work.progressDone) / \(work.progressTotal)" : ""))
        .accessibilityIdentifier("gallery.backup.accessory")
    }
}

struct BackupAvatar: View {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    let open: () -> Void
    var body: some View {
        Button(action: open) { BackupRing(size: 28).frame(width: 36, height: 36) }
            .accessibilityLabel("照片备份")
            .accessibilityValue(manager.phase.rawValue + (work.running ? " \(work.progressDone) / \(work.progressTotal)" : ""))
            .accessibilityIdentifier("gallery.backup")
    }
}

struct BackupStrip: View {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    /// The tab bar accessory already shows progress; skip the inline strip there.
    var suppressed = false
    let open: () -> Void
    var body: some View {
        if !suppressed && BackupAccessory.visible(work: work, manager: manager) {
            Button(action: open) {
                VStack(spacing: 6) {
                    HStack {
                        Text(manager.phase.rawValue)
                        Spacer()
                        if work.running && work.progressTotal > 0 { Text("\(work.progressDone) / \(work.progressTotal)").monospacedDigit() }
                        Image(systemName: "chevron.right")
                    }
                    if work.running && work.progressTotal > 0 {
                        ProgressView(value: Double(work.progressDone), total: Double(work.progressTotal))
                    }
                }.font(.footnote).padding(.horizontal).frame(minHeight: 44)
            }.accessibilityIdentifier("gallery.backup.progress")
        }
    }
}
