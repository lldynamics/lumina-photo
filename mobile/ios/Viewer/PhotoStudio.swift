import AVFoundation
import CoreImage
import CoreLocation
import CryptoKit
import Photos
import SwiftUI

struct PhotoStudio: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.scenePhase) private var scenePhase
    let item: GalleryItem
    var original = false
    var batch: [GalleryItem] = []
    var applied: (BatchAdjustments) -> Void = { _ in }
    @State private var showingVersions = false
    @State private var editingKey: String?
    @State private var editingScope: UUID?
    @State private var editingAccess: GalleryEditorAccess?
    @State private var replacement: RemotePhoto?
    @State private var adjustmentBase: ReplicaEntry?
    @State private var checkedPhotoEdits = false

    // When a paired original changes on the NAS, the local PhotoKit asset is
    // still the unmodified original. Do not reuse its image or adjustment key.
    private var activeItem: GalleryItem {
        replacement.map { GalleryItem(local: nil, remote: $0) } ?? item
    }

    private var actionAccess: GalleryAPI? {
        editingAccess?.forNewAction(store.api, relockID: store.relockID)
    }

    private var loadEpoch: UUID? {
        item.remote == nil || scenePhase == .background ? nil : store.api?.unlockEpoch
    }

    private func canSaveCopy(_ api: GalleryAPI?) -> Bool {
        activeItem.remote == nil || (api?.unlockCookie == nil && api?.session.isLocked == false
            && api?.matchesAccess(store.api) == true)
    }

    private var waitingForSync: Bool {
        adjustmentBase != nil && store.sync.enabled && store.sync.running
    }

    @State private var includeFrame = false
    @State private var confirmBatch = false
    @State private var edit = Adjustments()
    @State private var history = AdjustmentHistory()
    private var draft: Binding<Adjustments> {
        Binding(get: { edit }, set: { next in history.record(edit, next); edit = next })
    }
    private func adjusting(_ active: Bool) { history.gesture(active, current: edit) }
    @State private var category = 0
    @State private var input: UIImage?
    @State private var output: UIImage?
    @State private var uncroppedOutput: UIImage?
    @State private var filterPreviews = [String: UIImage]()
    @State private var issue: String?
    @State private var rendering = false
    @State private var comparing = false
    @GestureState private var peekingOriginal = false
    @State private var aligned: UIImage?
    @State private var progress = ImageProgress()
    @State private var exportingCopy = false
    @State private var toast: String?
    @State private var confirmServerAction: ServerAction?
    @State private var showHistogram = false
    @State private var liveHistogram: HistogramData?
    @State private var hasOriginalBackup: Bool?
    @AppStorage("gallery.hdrDisplay") private var hdrDisplay = true

    private enum ServerAction: Identifiable {
        case transformCopy, transformReplace, revertOriginal, splitLive
        var id: Self { self }
        var title: String {
            switch self {
            case .transformCopy: "将几何变换另存为 NAS 新照片？"
            case .transformReplace: "用几何变换替换 NAS 原图？"
            case .revertOriginal: "恢复 NAS 原图备份？"
            case .splitLive: "拆分 NAS 实况照片？"
            }
        }
        var detail: String {
            switch self {
            case .transformCopy: "将在 NAS 同一目录中生成旋转、翻转和裁剪后的新照片副本，原图不受影响。"
            case .transformReplace: "将在 NAS 原地更新照片并保留原图备份（仅写入旋转/翻转/裁剪，不含调色）。"
            case .revertOriginal: "将把 NAS 照片恢复为服务端保存的原图备份。"
            case .splitLive: "将把该 NAS 实况照片拆分为独立的静态照片与短视频文件。"
            }
        }
    }

    private var editWithoutCrop: Adjustments {
        var copy = edit
        copy.crop = 1.0
        copy.cropHeight = nil
        copy.x = 0.5
        copy.y = 0.5
        copy.ratio = AdjustmentCropRatio.original.legacyValue
        return copy
    }

    private var hasServerTransform: Bool {
        if edit.turn != 0 || edit.flipH || edit.flipV { return true }
        if edit.ratio == "自由" {
            return edit.crop < 0.999 || (edit.cropHeight ?? edit.crop) < 0.999
        }
        return edit.crop < 0.999 || edit.ratio != "原比例"
    }

    @ViewBuilder private var previewCanvas: some View {
        if let issue {
            ContentUnavailableView("无法处理照片", systemImage: "photo.badge.exclamationmark", description: Text(issue))
        } else if let output {
            if original {
                ZoomImage(image: output, tapped: {}, zoomChanged: { _ in }, hdrDisplay: hdrDisplay)
            } else if comparing, let input {
                EditWipe(before: aligned ?? input, after: output, matchingCrop: aligned != nil)
            } else if category == 2, let full = uncroppedOutput ?? output as UIImage? {
                InteractiveCropCanvas(image: full, edit: draft, changing: adjusting)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                let showingOriginal = peekingOriginal && edit != Adjustments()
                let shown = showingOriginal ? (aligned ?? input ?? output) : output
                let peekGesture = LongPressGesture(minimumDuration: 0.25)
                    .sequenced(before: DragGesture(minimumDistance: 0))
                    .updating($peekingOriginal) { value, state, _ in
                        if case .second(true, _) = value { state = true }
                    }
                Image(uiImage: shown).resizable().allowedDynamicRange(hdrDisplay ? .high : .standard)
                    .scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(Rectangle())
                    .gesture(peekGesture)
                    .overlay(alignment: .topLeading) {
                        if showingOriginal {
                            Text("原图")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10).padding(.vertical, 5)
                                .background(.black.opacity(0.65), in: Capsule())
                                .padding(10)
                                .transition(.opacity)
                        }
                    }
                    .overlay(alignment: .topTrailing) {
                        if showHistogram, let liveHistogram {
                            RGBHistogramView(data: liveHistogram, compact: true)
                                .frame(width: 170)
                                .padding(10)
                                .transition(.opacity.combined(with: .scale(scale: 0.94, anchor: .topTrailing)))
                        }
                    }
            }
        } else {
            ProgressView(original ? progress.label : "正在读取照片…", value: progress.fraction)
                .frame(maxWidth: 220, maxHeight: .infinity)
        }
    }

    @ViewBuilder private var footerActions: some View {
        HStack(spacing: 16) {
            Button("版本与预设", systemImage: "clock.arrow.circlepath") { showingVersions = true }
                .font(.subheadline.weight(.medium)).disabled(input == nil || editingKey == nil)
                .accessibilityIdentifier("studio.versions")
            if batch.isEmpty {
                Menu {
                    Button("另存副本到系统相册", systemImage: "square.and.arrow.down") {
                        Task { [api = actionAccess] in await saveCopyToPhotos(api: api) }
                    }.disabled(!canSaveCopy(actionAccess))
                    if let remote = activeItem.remote, !store.offline, actionAccess?.session.isReadOnly == false {
                        Divider()
                        Button("写入 NAS 裁剪/旋转（另存副本）", systemImage: "doc.on.doc") {
                            confirmServerAction = .transformCopy
                        }.disabled(!hasServerTransform || !checkedPhotoEdits)
                        if !remote.hasLivePhoto {
                            Button("写入 NAS 裁剪/旋转（替换原图）", systemImage: "externaldrive.badge.checkmark") {
                                confirmServerAction = .transformReplace
                            }.disabled(!hasServerTransform || !checkedPhotoEdits)
                        }
                        Button("恢复 NAS 原图备份", systemImage: "arrow.uturn.backward") {
                            confirmServerAction = .revertOriginal
                        }.disabled(hasOriginalBackup != true || !checkedPhotoEdits)
                        if remote.hasLivePhoto {
                            Button("拆分 NAS 实况为静态与视频", systemImage: "livephoto.slash") {
                                confirmServerAction = .splitLive
                            }
                        }
                    }
                } label: {
                    Label(exportingCopy ? "处理中…" : "导出与同步", systemImage: "ellipsis.circle")
                        .font(.subheadline.weight(.medium))
                }.disabled(output == nil || exportingCopy)
            }
        }
        .padding(.bottom, 4)
    }

    var body: some View {
        NavigationStack {
            GeometryReader { geo in
                let wideSideBySide = !original && geo.size.width > geo.size.height && geo.size.width >= 680
                if wideSideBySide {
                    HStack(spacing: 0) {
                        previewCanvas
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        Divider()
                        VStack(spacing: 10) {
                            StudioControls(edit: draft, changing: adjusting, framing: $includeFrame, category: $category,
                                           count: batch.count, filterPreviews: filterPreviews)
                            Spacer(minLength: 0)
                            footerActions
                        }
                        .padding(.top, 10)
                        .frame(width: min(350, max(296, geo.size.width * 0.36)))
                    }
                } else {
                    VStack(spacing: 8) {
                        previewCanvas
                        if !original {
                            StudioControls(edit: draft, changing: adjusting, framing: $includeFrame, category: $category,
                                           count: batch.count, filterPreviews: filterPreviews)
                                .frame(maxWidth: 640)
                            footerActions
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .safeAreaInset(edge: .bottom) {
                if original, let output {
                    Text("原图 · \(Int(output.size.width * output.scale)) × \(Int(output.size.height * output.scale)) · 双击查看实际像素")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            .navigationTitle(original ? "原图" : batch.isEmpty ? "编辑照片" : "批量调整 · \(batch.count) 张").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(original ? "关闭" : "取消") { dismiss() } }
                if !original {
                    ToolbarItemGroup(placement: .topBarLeading) {
                        Button("撤销", systemImage: "arrow.uturn.backward") { edit = history.step(edit, forward: false) }
                            .disabled(history.past.isEmpty).accessibilityIdentifier("studio.undo")
                        Button("重做", systemImage: "arrow.uturn.forward") { edit = history.step(edit, forward: true) }
                            .disabled(history.future.isEmpty).accessibilityIdentifier("studio.redo")
                    }
                    // Keep the confirmation action visible when large controls
                    // leave room for just one other trailing item.
                    ToolbarItemGroup(placement: dynamicType.isAccessibilitySize ? .secondaryAction : .topBarTrailing) {
                        Button(showHistogram ? "隐藏直方图" : "直方图", systemImage: "chart.bar.xaxis") {
                            if reduceMotion { showHistogram.toggle() }
                            else { withAnimation(.easeInOut(duration: 0.18)) { showHistogram.toggle() } }
                        }.disabled(output == nil)
                        Button(comparing ? "结束对比" : "对比", systemImage: "rectangle.split.2x1") {
                            comparing.toggle()
                        }.disabled(output == nil)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(batch.isEmpty ? "完成" : "套用") {
                            if batch.isEmpty { Task { [api = actionAccess] in await save(api: api) } }
                            else { confirmBatch = true }
                        }.disabled(output == nil || rendering || issue != nil || exportingCopy || waitingForSync)
                            .accessibilityIdentifier("studio.commit")
                    }
                }
            }
            .disabled(exportingCopy)
            .interactiveDismissDisabled(exportingCopy)
            .galleryToast($toast)
            .sensoryFeedback(.selection, trigger: history.past.count)
            .confirmationDialog(confirmServerAction?.title ?? "",
                                isPresented: Binding(get: { confirmServerAction != nil }, set: { if !$0 { confirmServerAction = nil } }),
                                titleVisibility: .visible, presenting: confirmServerAction) { action in
                Button("确认执行", role: action == .transformReplace ? .destructive : nil) {
                    Task { [api = actionAccess] in await runServerAction(action, api: api) }
                }
                Button("取消", role: .cancel) {}
            } message: { action in Text(action.detail) }
            .sheet(isPresented: $showingVersions) {
                if let editingKey, let input {
                    VersionStudio(key: editingKey, image: input, draft: edit, batch: !batch.isEmpty) { value, colorsOnly in
                        draft.wrappedValue = value
                        if colorsOnly { includeFrame = false }
                    }
                }
            }
            .confirmationDialog("将\(includeFrame ? "调色和构图" : "调色")套用到 \(batch.count) 张照片？",
                                isPresented: $confirmBatch, titleVisibility: .visible) {
                Button("确认套用") { Task { [api = actionAccess] in await save(api: api) } }
            } message: { Text("这会替换对应的 Lumina 调整，原件会保留。完成后可撤销本次批量调整。") }
            .task(id: loadEpoch) { [api = store.api, relockID = store.relockID] in
                await loadInput(api: api, relockID: relockID)
            }
            .task(id: ServerSettingsKey(key: editingKey, epoch: loadEpoch)) { [api = actionAccess] in
                await loadServerSettings(api: api)
            }
            .task(id: UncroppedKey(edit: editWithoutCrop, ready: input.map(ObjectIdentifier.init), cropping: category == 2)) {
                guard let input, category == 2 else { return }
                do {
                    try await Task.sleep(for: .milliseconds(25))
                    let settings = editWithoutCrop
                    let fullCanvas = try await PictureRenderer.shared.render(input, edit: settings, applyCrop: false)
                    try Task.checkCancellation()
                    uncroppedOutput = fullCanvas
                    if output == nil { output = fullCanvas }
                    issue = nil
                } catch { if !Task.isCancelled { issue = error.localizedDescription } }
            }
            .task(id: PreviewKey(edit: edit, ready: input.map(ObjectIdentifier.init), comparing: comparing, active: category != 2 || comparing || output == nil)) {
                guard let input, category != 2 || comparing || output == nil else { return }
                rendering = true
                defer { if !Task.isCancelled { rendering = false } }
                do {
                    try await Task.sleep(for: .milliseconds(55))
                    let settings = edit
                    let result = try await PictureRenderer.shared.render(input, edit: settings, applyCrop: true)
                    try Task.checkCancellation()
                    var neutral: UIImage?
                    if comparing, settings.colors(from: Adjustments()) != settings {
                        let framing = settings.colors(from: Adjustments())
                        if framing != Adjustments() {
                            neutral = try await PictureRenderer.shared.render(input, edit: framing)
                        }
                    }
                    if !Task.isCancelled {
                        aligned = neutral
                        output = result
                        issue = nil
                    }
                } catch { if !Task.isCancelled { issue = error.localizedDescription } }
            }
            .task(id: "\(showHistogram)-\(output.map { ObjectIdentifier($0).hashValue } ?? 0)") {
                guard showHistogram, let currentImage = output else {
                    if !showHistogram { liveHistogram = nil }
                    return
                }
                let result = await Task.detached(priority: .utility) {
                    HistogramData.compute(image: currentImage, maxEdge: 160)
                }.value
                if !Task.isCancelled { liveHistogram = result }
            }
        }.preferredColorScheme(.dark).tint(Color(red: 0.29, green: 0.85, blue: 0.8))
    }

    private func loadInput(api: GalleryAPI?, relockID: UUID) async {
        do {
            guard input == nil, output == nil, !Task.isCancelled else { return }
            let item = activeItem
            if editingAccess == nil {
                editingAccess = GalleryEditorAccess(api: api, relockID: relockID)
            }
            if item.remote != nil, scenePhase != .background, actionAccess == nil {
                issue = GalleryError.expired.localizedDescription
                return
            }
            func current() -> Bool {
                !Task.isCancelled && (item.remote == nil ||
                    (scenePhase != .background && api?.matchesAccess(actionAccess) == true))
            }
            guard current() else { return }
            if !original && editingKey == nil {
                let key = Adjustments.key(item, store.visibleScope, includeHistory: true)
                editingScope = store.visibleScope
                editingKey = key
                edit = Adjustments.read(key)
            }
            issue = nil
            if original {
                let photo = try await PictureSource.read(item, store: store, original: true, progress: progress.report)
                guard current() else { return }
                output = photo
            } else {
                let photo: UIImage
                if let id = item.local?.id, let local = await PhoneMedia.image(id: id, large: true, cover: false) {
                    photo = local
                } else {
                    guard current() else { return }
                    photo = try await PictureSource.read(item, store: store, original: false, preferHDR: replacement == nil)
                }
                let base = await photo.byPreparingThumbnail(ofSize: CGSize(width: 1600, height: 1600)) ?? photo
                guard current() else { return }
                input = base
                Task { await generateFilterPreviews(from: base) }
                #if targetEnvironment(simulator)
                    if let tab = ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"], ["editor", "wipe"].contains(tab) {
                        comparing = tab == "wipe"
                        edit.ratio = "方形"
                        edit.filter = "黑白"
                    }
                #endif
            }
        } catch {
            guard !Task.isCancelled, item.remote == nil || api?.matchesAccess(store.api) == true else { return }
            issue = error.localizedDescription
        }
    }

    private func generateFilterPreviews(from source: UIImage) async {
        guard let thumb = await source.byPreparingThumbnail(ofSize: CGSize(width: 144, height: 144)) else { return }
        let names = ["原色", "黑白", "鲜明", "怀旧", "冷调"]
        var built = [String: UIImage]()
        for name in names {
            guard !Task.isCancelled else { return }
            var sample = Adjustments()
            sample.filter = name
            if let img = try? await PictureRenderer.shared.render(thumb, edit: sample) {
                built[name] = img
            }
        }
        if !Task.isCancelled, input === source { filterPreviews = built }
    }

    private func loadServerSettings(api: GalleryAPI?) async {
        guard !Task.isCancelled, scenePhase != .background,
              let key = editingKey, let remote = activeItem.remote, let api, !store.offline,
              api.matchesAccess(store.api), !api.session.isLocked, replacement == nil else { return }
        struct BackupMeta: Decodable { let hasOriginalBackup: Bool?; let checkedPhotoEdits: Bool? }
        if let meta: BackupMeta = try? await api.get("media/\(remote.id)") {
            guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked, key == editingKey else { return }
            hasOriginalBackup = meta.hasOriginalBackup ?? false
            checkedPhotoEdits = meta.checkedPhotoEdits == true && remote.sourceVersion?.isEmpty == false
        }
        struct SyncedAdjustResponse: Decodable {
            let photo: RemotePhoto
            let entry: ReplicaEntry?
        }
        guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked, key == editingKey,
              batch.isEmpty, api.unlockCookie == nil, edit == Adjustments(),
              let synced: SyncedAdjustResponse = try? await api.get("mobile/adjust/\(remote.id)"),
              let entry = synced.entry, entry.kind == "adjust", entry.item == remote.id,
              remote.sameMetadata(as: synced.photo), remote.sourceVersion == synced.photo.sourceVersion,
              let value: Adjustments = try? entry.value(), editingKey == key, !Task.isCancelled, !exportingCopy,
              api.matchesAccess(store.api), !api.session.isLocked, edit == Adjustments(), history.past.isEmpty,
              Adjustments.read(key) == Adjustments() else { return }
        adjustmentBase = entry
        edit = value
    }

    private func saveCopyToPhotos(api: GalleryAPI?) async {
        guard !exportingCopy, canSaveCopy(api), !Task.isCancelled else { return }
        let item = activeItem
        exportingCopy = true
        defer { exportingCopy = false }
        do {
            let permission = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard permission == .authorized || permission == .limited else { throw TransferError.permission }
            guard canSaveCopy(api), !Task.isCancelled else { throw GalleryError.expired }
            let fullSource = try await PictureSource.read(item, store: store, original: false, preferHDR: false)
            guard canSaveCopy(api), !Task.isCancelled else { throw GalleryError.expired }
            let dir = try mediaDirectory()
            defer { try? FileManager.default.removeItem(at: dir) }
            let dest = dir.appending(path: "Lumina-Edit.jpg")
            try await PictureRenderer.shared.jpeg(fullSource, edit: edit, compact: false, url: dest)
            let captureDate = item.date > Date.distantPast.addingTimeInterval(86400) ? item.date : nil
            let captureLocation: CLLocation? = {
                if let lat = item.local?.latitude, let lng = item.local?.longitude {
                    return CLLocation(latitude: lat, longitude: lng)
                }
                return nil
            }()
            guard canSaveCopy(api), !Task.isCancelled else { throw GalleryError.expired }
            try await PHPhotoLibrary.shared().performChanges {
                let request = PHAssetCreationRequest.forAsset()
                request.addResource(with: .photo, fileURL: dest, options: nil)
                if let captureDate { request.creationDate = captureDate }
                if let captureLocation { request.location = captureLocation }
            }
            guard canSaveCopy(api), !Task.isCancelled else { return }
            store.scheduleRefresh(work: TransferAutomation.shared.work)
            toast = "已另存副本到系统相册"
        } catch {
            toast = error.localizedDescription
        }
    }

    private func runServerAction(_ action: ServerAction, api: GalleryAPI?) async {
        guard !Task.isCancelled, !exportingCopy, let remote = activeItem.remote, let api, !store.offline,
              !api.session.isReadOnly, !api.session.isLocked, api.matchesAccess(store.api), input != nil,
              action == .splitLive || checkedPhotoEdits else { return }
        exportingCopy = true
        defer { exportingCopy = false }
        func current() -> Bool {
            !Task.isCancelled && api.matchesAccess(store.api) && !api.session.isLocked
        }
        do {
            switch action {
            case .transformCopy, .transformReplace:
                let baseW = CGFloat(input?.size.width ?? CGFloat(remote.width ?? 1000))
                let baseH = CGFloat(input?.size.height ?? CGFloat(remote.height ?? 1000))
                let turns = ((edit.turn % 4) + 4) % 4
                let rotatedW = turns % 2 == 1 ? baseH : baseW
                let rotatedH = turns % 2 == 1 ? baseW : baseH
                let box = edit.normalizedCropBox(imageWidth: rotatedW, imageHeight: rotatedH)
                let needsCrop = box.width < 0.999 || box.height < 0.999 || box.minX > 0.001 || box.minY > 0.001
                let crop = needsCrop ? ServerCropRect(
                    x: Double(box.minX), y: Double(box.minY), width: Double(box.width), height: Double(box.height)
                ) : nil
                let payload = ServerTransformPayload(
                    rotate: turns * 90,
                    flipH: edit.flipH,
                    flipV: edit.flipV,
                    crop: crop,
                    saveMode: action == .transformCopy ? "copy" : "replace",
                    expectedSourceVersion: remote.sourceVersion
                )
                let fresh = try await api.transformPhoto(remote.id, payload: payload)
                guard current() else { return }
                if action == .transformReplace {
                    try await reloadOriginal(fresh, previous: remote, api: api, hasBackup: true)
                } else {
                    await store.refreshRemote()
                }
                guard current() else { return }
                toast = action == .transformCopy ? "已在 NAS 另存变换副本" : "已写入 NAS 并保留原图备份"
            case .revertOriginal:
                guard let version = remote.sourceVersion else { throw GalleryError.mismatch }
                let fresh = try await api.revertOriginalPhoto(remote.id, expectedSourceVersion: version)
                try await reloadOriginal(fresh, previous: remote, api: api, hasBackup: false)
                guard current() else { return }
                toast = "已恢复 NAS 原图备份"
            case .splitLive:
                try await api.splitLivePhoto(remote.id)
                guard current() else { return }
                await store.refreshRemote()
                guard current() else { return }
                dismiss()
            }
        } catch {
            guard current() else { return }
            await store.handle(error, scope: api.session.scope)
            guard current() else { return }
            issue = error.localizedDescription
        }
    }

    private func reloadOriginal(_ fresh: RemotePhoto, previous: RemotePhoto, api: GalleryAPI, hasBackup: Bool) async throws {
        guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked else { throw GalleryError.expired }
        input = nil
        output = nil
        aligned = nil
        uncroppedOutput = nil
        filterPreviews = [:]
        history = AdjustmentHistory()
        adjustmentBase = nil
        hasOriginalBackup = hasBackup
        ThumbnailMemoryCache.shared.clearAll()
        guard fresh.id == previous.id, previous.libraryId == nil || fresh.libraryId == previous.libraryId,
              fresh.sourceVersion?.isEmpty == false, fresh.mediaType == "photo", fresh.isMissing != true,
              fresh.deletedAt == nil else { throw GalleryError.mismatch }
        replacement = fresh
        let updated = GalleryItem(local: nil, remote: fresh)
        let key = Adjustments.key(updated, api.session.scope, includeHistory: true)
        editingKey = key
        // Only the operations sent to the server were baked into the bytes.
        edit.turn = 0
        edit.flipH = false
        edit.flipV = false
        edit.crop = 1
        edit.cropHeight = nil
        edit.ratio = AdjustmentCropRatio.original.legacyValue
        edit.x = 0.5
        edit.y = 0.5
        try edit.store(key)
        store.editGeneration += 1
        store.sync.track([updated], access: api)
        await store.refreshRemote()
        guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked else { throw GalleryError.expired }
        let source = try await PictureSource.read(updated, store: store, original: false, preferHDR: false)
        let scaled = await source.byPreparingThumbnail(ofSize: CGSize(width: 1600, height: 1600)) ?? source
        guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked else { throw GalleryError.expired }
        input = scaled
        await generateFilterPreviews(from: scaled)
    }

    private func save(api: GalleryAPI?) async {
        guard !Task.isCancelled, !exportingCopy, !waitingForSync else { return }
        exportingCopy = true
        defer { exportingCopy = false }
        let item = activeItem
        do {
            if item.remote != nil || batch.contains(where: { $0.remote != nil }) {
                guard let api, api.matchesAccess(store.api), !api.session.isLocked else { throw GalleryError.expired }
            }
            guard let editingKey, editingKey == Adjustments.key(item, store.visibleScope, includeHistory: true),
                  editingScope == store.visibleScope || (item.local != nil && batch.allSatisfy({ $0.local != nil }))
            else { throw GalleryError.expired }
            if batch.isEmpty {
                if let base = adjustmentBase, let api, store.sync.enabled {
                    guard api.matchesAccess(store.api), api.unlockCookie == nil, !api.session.isLocked,
                          try await store.sync.recordAdjustmentBase(base, scope: api.session.scope),
                          !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked else { throw GalleryError.mismatch }
                }
                try edit.store(editingKey)
            } else {
                let receipt = try BatchAdjustments.apply(edit, to: batch, scope: store.visibleScope, framing: includeFrame)
                applied(receipt)
            }
            store.sync.track(batch.isEmpty ? [item] : batch, access: api)
            store.remember(batch.isEmpty ? [item] : batch, editing: true)
            store.editGeneration += 1
            dismiss()
        } catch { toast = error.localizedDescription }
    }
    private struct ServerSettingsKey: Equatable {
        let key: String?
        let epoch: UUID?
    }
    struct PreviewKey: Equatable {
        let edit: Adjustments
        let ready: ObjectIdentifier?
        let comparing: Bool
        let active: Bool
    }
    struct UncroppedKey: Equatable {
        let edit: Adjustments
        let ready: ObjectIdentifier?
        let cropping: Bool
    }
}

private struct InteractiveCropCanvas: View {
    let image: UIImage
    @Binding var edit: Adjustments
    let changing: (Bool) -> Void
    @State private var panStart: (x: Double, y: Double)?
    @State private var pinchStart: Adjustments?
    @State private var cornerStart: Adjustments?

    private enum Corner: CaseIterable { case topLeft, topRight, bottomLeft, bottomRight }

    var body: some View {
        GeometryReader { geo in
            let fitted = fitRect(imageSize: image.size, in: geo.size)
            let norm = edit.normalizedCropBox(imageWidth: fitted.width, imageHeight: fitted.height)
            let cropRect = CGRect(
                x: fitted.minX + norm.minX * fitted.width,
                y: fitted.minY + norm.minY * fitted.height,
                width: norm.width * fitted.width,
                height: norm.height * fitted.height
            )
            ZStack {
                Image(uiImage: image)
                    .resizable()
                    .frame(width: fitted.width, height: fitted.height)
                    .position(x: fitted.midX, y: fitted.midY)

                Path { path in
                    path.addRect(fitted)
                    path.addRect(cropRect)
                }
                .fill(Color.black.opacity(0.56), style: FillStyle(eoFill: true))
                .allowsHitTesting(false)

                cropGrid(cropRect)
                    .allowsHitTesting(false)

                Rectangle()
                    .fill(.clear)
                    .contentShape(Rectangle())
                    .frame(width: max(44, cropRect.width - 36), height: max(44, cropRect.height - 36))
                    .position(x: cropRect.midX, y: cropRect.midY)
                    .accessibilityElement()
                    .accessibilityLabel("裁剪区域")
                    .accessibilityValue("比例 \(edit.ratio)，缩放 \(Int((edit.crop * 100).rounded()))%")
                    .accessibilityHint("上下轻扫可放大或缩小裁剪范围")
                    .accessibilityAdjustableAction { direction in
                        changing(true)
                        let step = direction == .increment ? -0.05 : 0.05
                        edit.crop = min(1, max(0.25, edit.crop + step))
                        if edit.ratio == "自由" {
                            edit.cropHeight = min(1, max(0.25, (edit.cropHeight ?? edit.crop) + step))
                        }
                        changing(false)
                    }
                    .gesture(
                        DragGesture(minimumDistance: 2)
                            .onChanged { value in
                                if panStart == nil { changing(true); panStart = (edit.x, edit.y) }
                                guard let start = panStart else { return }
                                let availX = max(1, fitted.width - cropRect.width)
                                let availY = max(1, fitted.height - cropRect.height)
                                edit.x = min(1, max(0, start.x + Double(value.translation.width / availX)))
                                edit.y = min(1, max(0, start.y + Double(value.translation.height / availY)))
                            }
                            .onEnded { _ in panStart = nil; changing(false) }
                    )

                ForEach(Corner.allCases, id: \.self) { corner in
                    let pt = cornerPoint(corner, in: cropRect)
                    Circle()
                        .fill(.white)
                        .frame(width: 14, height: 14)
                        .shadow(color: .black.opacity(0.6), radius: 2)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                        .position(pt)
                        .accessibilityLabel(cornerLabel(corner))
                        .accessibilityHint("拖动以调整裁剪框边角")
                        .gesture(
                            DragGesture(minimumDistance: 1)
                                .onChanged { value in
                                    if cornerStart == nil { changing(true); cornerStart = edit }
                                    guard let start = cornerStart else { return }
                                    edit = start.resizeCorner(in: fitted.size, translation: value.translation,
                                        left: corner == .topLeft || corner == .bottomLeft,
                                        top: corner == .topLeft || corner == .topRight)
                                }
                                .onEnded { _ in cornerStart = nil; changing(false) }
                        )
                }
            }
            .simultaneousGesture(
                MagnifyGesture()
                    .onChanged { value in
                        if pinchStart == nil { changing(true); pinchStart = edit }
                        guard let start = pinchStart else { return }
                        let scale = max(0.2, value.magnification)
                        edit.crop = min(1, max(0.25, start.crop / scale))
                        if edit.ratio == "自由" { edit.cropHeight = min(1, max(0.25, (start.cropHeight ?? start.crop) / scale)) }
                    }
                    .onEnded { _ in pinchStart = nil; changing(false) }
            )
        }
    }

    private func fitRect(imageSize: CGSize, in container: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0, container.width > 0, container.height > 0 else { return .zero }
        let scale = min(container.width / imageSize.width, container.height / imageSize.height)
        let w = imageSize.width * scale
        let h = imageSize.height * scale
        return CGRect(x: (container.width - w) / 2, y: (container.height - h) / 2, width: w, height: h)
    }

    private func cornerLabel(_ corner: Corner) -> String {
        switch corner {
        case .topLeft: "左上裁剪角"
        case .topRight: "右上裁剪角"
        case .bottomLeft: "左下裁剪角"
        case .bottomRight: "右下裁剪角"
        }
    }

    private func cornerPoint(_ corner: Corner, in rect: CGRect) -> CGPoint {
        switch corner {
        case .topLeft: CGPoint(x: rect.minX, y: rect.minY)
        case .topRight: CGPoint(x: rect.maxX, y: rect.minY)
        case .bottomLeft: CGPoint(x: rect.minX, y: rect.maxY)
        case .bottomRight: CGPoint(x: rect.maxX, y: rect.maxY)
        }
    }

    private func cropGrid(_ rect: CGRect) -> some View {
        Path { path in
            path.addRect(rect)
            for step in [1.0 / 3.0, 2.0 / 3.0] {
                let x = rect.minX + rect.width * step
                path.move(to: CGPoint(x: x, y: rect.minY))
                path.addLine(to: CGPoint(x: x, y: rect.maxY))
                let y = rect.minY + rect.height * step
                path.move(to: CGPoint(x: rect.minX, y: y))
                path.addLine(to: CGPoint(x: rect.maxX, y: y))
            }
        }
        .stroke(.white.opacity(0.85), lineWidth: 1)
    }
}

private struct StudioControls: View {
    @Binding var edit: Adjustments
    let changing: (Bool) -> Void
    @Binding var framing: Bool
    @Binding var category: Int
    let count: Int
    let filterPreviews: [String: UIImage]
    @State private var selected = 0
    private struct Parameter {
        let title: String
        let key: WritableKeyPath<Adjustments, Double>
        let range: ClosedRange<Double>
        init(_ title: String, _ key: WritableKeyPath<Adjustments, Double>, _ range: ClosedRange<Double> = -1...1) {
            self.title = title
            self.key = key
            self.range = range
        }
    }
    private var parameters: [Parameter] {
        switch category {
        case 0: [.init(String(localized: "曝光"), \.exposure, -2...2),
                 .init(String(localized: "高光"), \.highlights),
                 .init(String(localized: "阴影"), \.shadows),
                 .init(String(localized: "亮度"), \.brightness),
                 .init(String(localized: "对比度"), \.contrast, 0...2)]
        case 1: [.init(String(localized: "饱和度"), \.saturation, 0...2),
                 .init(String(localized: "白平衡"), \.warmth),
                 .init(String(localized: "锐化"), \.sharpness, 0...1),
                 .init(String(localized: "暗角"), \.vignette, 0...1)]
        case 2: [.init(String(localized: "拉直"), \.angle, -45...45)]
        default: [.init(String(localized: "垂直"), \.vertical),
                  .init(String(localized: "水平"), \.horizontal)]
        }
    }
    private let filterNames = ["原色", "黑白", "鲜明", "怀旧", "冷调"]

    var body: some View {
        VStack(spacing: 8) {
            HStack {
                Picker("调整项目", selection: $category) {
                    Text("光效").tag(0)
                    Text("色彩").tag(1)
                    Text("裁剪").tag(2)
                    Text("透视").tag(3)
                }.pickerStyle(.segmented)
                Button("还原") { edit = Adjustments() }
                    .disabled(edit == Adjustments())
                    .padding(.leading, 6)
            }
            .onChange(of: category) { selected = 0 }
            .sensoryFeedback(.selection, trigger: edit.filter)
            .sensoryFeedback(.selection, trigger: edit.ratio)
            .sensoryFeedback(.impact(weight: .light), trigger: edit.turn)
            .sensoryFeedback(.selection, trigger: edit.flipH)
            .sensoryFeedback(.selection, trigger: edit.flipV)
            if category == 1 {
                ScrollView(.horizontal) {
                    HStack(spacing: 10) {
                        ForEach(AdjustmentFilter.allCases, id: \.self) { preset in
                            let active = edit.filterPreset == preset
                            Button { edit.filterPreset = preset } label: {
                                VStack(spacing: 4) {
                                    Group {
                                        if let preview = filterPreviews[preset.legacyValue] {
                                            Image(uiImage: preview).resizable().scaledToFill()
                                        } else {
                                            Color.secondary.opacity(0.25)
                                        }
                                    }
                                    .frame(width: 58, height: 58)
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay {
                                        if active {
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .strokeBorder(Color(red: 0.29, green: 0.85, blue: 0.8), lineWidth: 2.5)
                                        }
                                    }
                                    Text(preset.displayTitle)
                                        .font(.caption2.weight(active ? .semibold : .regular))
                                        .foregroundStyle(active ? Color(red: 0.29, green: 0.85, blue: 0.8) : .secondary)
                                }
                            }.buttonStyle(.plain)
                        }
                    }.padding(.vertical, 2)
                }.scrollIndicators(.hidden).fixedSize(horizontal: false, vertical: true)
            } else if category == 2 {
                HStack(spacing: 8) {
                    Button { edit.turn = (edit.turn + 3) % 4 } label: {
                        Image(systemName: "rotate.left")
                    }.buttonStyle(.bordered).accessibilityLabel("向左旋转")
                    Button { edit.turn = (edit.turn + 1) % 4 } label: {
                        Image(systemName: "rotate.right")
                    }.buttonStyle(.bordered).accessibilityLabel("向右旋转")
                    Button { edit.flipH.toggle() } label: {
                        Image(systemName: "arrow.left.and.right.righttriangle.left.righttriangle.right")
                    }
                    .buttonStyle(.bordered)
                    .tint(edit.flipH ? .teal : .secondary)
                    .accessibilityLabel("水平翻转")
                    Button { edit.flipV.toggle() } label: {
                        Image(systemName: "arrow.up.and.down.righttriangle.up.righttriangle.down")
                    }
                    .buttonStyle(.bordered)
                    .tint(edit.flipV ? .teal : .secondary)
                    .accessibilityLabel("垂直翻转")
                    Spacer(minLength: 0)
                }
                Picker("裁剪比例", selection: $edit.ratio) {
                    ForEach(AdjustmentCropRatio.allCases, id: \.self) { preset in
                        Text(preset.displayTitle).tag(preset.legacyValue)
                    }
                }.pickerStyle(.segmented)
            }
            let list = parameters
            let index = min(selected, list.count - 1)
            if list.count > 1 {
                ScrollView(.horizontal) {
                    HStack(spacing: 6) {
                        let defaults = Adjustments()
                        ForEach(list.indices, id: \.self) { i in
                            let modified = abs(edit[keyPath: list[i].key] - defaults[keyPath: list[i].key]) > 0.005
                            Button { selected = i } label: {
                                HStack(spacing: 5) {
                                    Text(list[i].title)
                                    if modified {
                                        Circle()
                                            .fill(Color(red: 0.29, green: 0.85, blue: 0.8))
                                            .frame(width: 5, height: 5)
                                    }
                                }
                            }
                            .buttonStyle(.bordered).tint(i == index ? .accentColor : .secondary)
                        }
                    }
                }.scrollIndicators(.hidden).fixedSize(horizontal: false, vertical: true)
            }
            let p = list[index]
            control(p.title, $edit[dynamicMember: p.key], p.range, normal: Adjustments()[keyPath: p.key],
                    suffix: category == 2 ? "°" : "", fraction: category == 2 ? 1 : 2)
                .id(p.title)
            if count > 0 {
                Toggle("同时套用裁剪、旋转与透视", isOn: $framing).font(.footnote)
                    .accessibilityHint("关闭时仅套用调色，每张照片保留自己的构图。")
            } else {
                Text("Lumina 调色为无损记录；可在「导出与同步」另存副本或写入 NAS。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }.padding(.horizontal).padding(.bottom, 6)
    }

    private func control(_ title: String, _ value: Binding<Double>, _ range: ClosedRange<Double> = -1...1,
                         normal: Double = 0, suffix: String = "", fraction: Int = 2) -> some View {
        HStack {
            Text(title).font(.subheadline).frame(minWidth: 52, alignment: .leading)
            Slider(value: value, in: range, step: fraction == 1 ? 0.5 : 0.01, onEditingChanged: changing).accessibilityLabel(title)
            Button { value.wrappedValue = normal } label: {
                Text(value.wrappedValue.formatted(.number.precision(.fractionLength(fraction))) + suffix)
                    .font(.footnote.monospacedDigit()).frame(minWidth: 52, minHeight: 36)
            }.accessibilityLabel("复位" + title)
        }
    }
}

struct BatchStudio: View {
    @Environment(GalleryStore.self) private var store
    let photos: [GalleryItem]
    var applied: (BatchAdjustments) -> Void
    var body: some View {
        if let first = photos.first(where: { Adjustments.read(Adjustments.key($0, store.visibleScope)) != Adjustments() }) ?? photos.first {
            PhotoStudio(item: first, batch: photos, applied: applied)
        }
    }
}
