import AVFoundation
import CoreImage
import CryptoKit
import Photos
import SwiftUI

enum PhotoOrientation {
    static let pairs: [(UIImage.Orientation, CGImagePropertyOrientation)] = [
        (.up, .up), (.right, .right), (.left, .left), (.down, .down),
        (.upMirrored, .upMirrored), (.downMirrored, .downMirrored),
        (.leftMirrored, .leftMirrored), (.rightMirrored, .rightMirrored),
    ]
}

actor PictureRenderer {
    static let shared = PictureRenderer()
    #if targetEnvironment(simulator)
        private let context = CIContext(options: [.cacheIntermediates: false, .useSoftwareRenderer: true])
    #else
        private let context = CIContext(options: [.cacheIntermediates: false])
    #endif

    func render(_ source: UIImage, edit: Adjustments, small: Bool = false, applyCrop: Bool = true) throws -> UIImage {
        try Task.checkCancellation()
        guard let pixels = source.cgImage else { throw GalleryError.invalid }
        let orientation = PhotoOrientation.pairs.first { $0.0 == source.imageOrientation }?.1 ?? .up
        var frame = CIImage(cgImage: pixels).oriented(orientation)
        frame = edit.orientAndStraighten(frame)
        let size = frame.extent
        let activeBox: CGRect
        if applyCrop {
            let norm = edit.normalizedCropBox(imageWidth: size.width, imageHeight: size.height)
            let width = size.width * norm.width
            let height = size.height * norm.height
            activeBox = CGRect(
                x: size.minX + size.width * norm.minX,
                y: size.minY + size.height * (1 - norm.maxY),
                width: width,
                height: height
            ).integral.intersection(size)
            frame = frame.cropped(to: activeBox)
        } else {
            activeBox = size
        }
        frame = edit.tone(frame)
        if small {
            let scale = min(1, 1920 / max(activeBox.width, activeBox.height))
            frame = frame.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        }
        let wantsP3 = pixels.colorSpace?.isWideGamutRGB == true || pixels.bitsPerComponent > 8
        let rendered: CGImage?
        if wantsP3, let p3 = CGColorSpace(name: CGColorSpace.displayP3) {
            rendered = context.createCGImage(frame, from: frame.extent, format: .RGBA8, colorSpace: p3)
        } else {
            rendered = context.createCGImage(frame, from: frame.extent)
        }
        guard let output = rendered else { throw GalleryError.invalid }
        return UIImage(cgImage: output)
    }

    func jpeg(_ image: UIImage, edit: Adjustments, compact: Bool, url: URL) throws {
        let output = try render(image, edit: edit, small: compact)
        guard let data = output.jpegData(compressionQuality: compact ? 0.76 : 0.96) else { throw GalleryError.invalid }
        try data.write(to: url, options: [.atomic, .completeFileProtection])
    }
}

enum ShareStyle { case original, current, compact }

@MainActor
enum PictureSource {
    private nonisolated static func decodeHDR(data: Data, fallbackOrientation: CGImagePropertyOrientation? = nil) -> UIImage? {
        var config = UIImageReader.Configuration()
        config.prefersHighDynamicRange = true
        if let decoded = UIImageReader(configuration: config).image(data: data),
           decoded.size.width > 0 && decoded.size.height > 0 {
            return decoded
        }
        guard let pixels = UIImage(data: data)?.cgImage else { return nil }
        let orientation = fallbackOrientation.flatMap { angle in
            PhotoOrientation.pairs.first { $0.1 == angle }?.0
        } ?? .up
        return UIImage(cgImage: pixels, scale: 1, orientation: orientation)
    }

    private nonisolated static func decodeHDR(file: URL) -> UIImage? {
        var config = UIImageReader.Configuration()
        config.prefersHighDynamicRange = true
        if let decoded = UIImageReader(configuration: config).image(contentsOf: file),
           decoded.size.width > 0 && decoded.size.height > 0 {
            return decoded
        }
        return UIImage(contentsOfFile: file.path)
    }

    static func read(_ item: GalleryItem, store: GalleryStore, original: Bool,
                     allowCloud: Bool = false,
                     progress: ResourceProgress.Handler? = nil) async throws -> UIImage {
        if let id = item.local?.id, let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject {
            let options = PHImageRequestOptions()
            options.version = original ? .original : .current
            options.isNetworkAccessAllowed = allowCloud
            options.deliveryMode = .highQualityFormat
            if allowCloud, let progress {
                options.progressHandler = { value, _, _, _ in
                    progress(Int64(value * 1000), 1000)
                }
            }
            let result: (Data, CGImagePropertyOrientation)? = await withCheckedContinuation { continuation in
                PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, _, angle, _ in
                    continuation.resume(returning: data.map { ($0, angle) })
                }
            }
            if let (bytes, angle) = result,
               let decoded = await Task.detached(priority: .userInitiated, operation: { Self.decodeHDR(data: bytes, fallbackOrientation: angle) }).value {
                return decoded
            }
            if !original { throw TransferError.unavailable }
        }
        guard let api = store.api, let selected = item.remote else { throw TransferError.unavailable }
        let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: store.offline)
        if let file = try await OfflineFiles.shared.validatedFile(remote, session: api.session),
           let image = await Task.detached(priority: .userInitiated, operation: { Self.decodeHDR(file: file) }).value,
           store.visibleScope == api.session.scope { return image }
        guard !store.offline else { throw TransferError.unavailable }
        let directory = try mediaDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = try await api.original(remote, motion: false, directory: directory, progress: progress)
        guard store.visibleScope == api.session.scope,
              let image = await Task.detached(priority: .userInitiated, operation: { Self.decodeHDR(file: file) }).value else {
            throw TransferError.unavailable
        }
        return image
    }

    static func movie(_ item: GalleryItem, store: GalleryStore, compact: Bool, url: URL) async throws {
        let source: AVAsset
        let folder = try mediaDirectory()
        defer { try? FileManager.default.removeItem(at: folder) }
        if let id = item.local?.id, let local = await PhoneMedia.player(id: id) {
            source = local.asset
        } else if let selected = item.remote, let api = store.api {
            let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: store.offline)
            if let file = try await OfflineFiles.shared.validatedFile(remote, session: api.session) {
                source = AVURLAsset(url: file)
            } else {
                guard !store.offline else { throw TransferError.unavailable }
                source = AVURLAsset(url: try await api.original(remote, motion: false, directory: folder))
            }
        } else {
            throw TransferError.unavailable
        }
        guard
            let export = AVAssetExportSession(
                asset: source, presetName: compact ? AVAssetExportPresetMediumQuality : AVAssetExportPresetHighestQuality)
        else { throw TransferError.unsupported }
        export.metadata = []
        export.metadataItemFilter = .forSharing()
        if #available(iOS 18, *) {
            try await export.export(to: url, as: .mp4)
        } else {
            export.outputURL = url
            export.outputFileType = .mp4
            await export.export()
            guard export.status == .completed else { throw export.error ?? TransferError.unavailable }
        }
        let movie = AVURLAsset(url: url)
        let tags = try await movie.load(.metadata)
        guard
            !tags.contains(where: {
                $0.commonKey == .commonKeyLocation || $0.identifier?.rawValue.lowercased().contains("location") == true
            })
        else { throw TransferError.unsupported }
    }
}

struct PhotoStudio: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: GalleryItem
    var original = false
    var batch: [GalleryItem] = []
    var applied: (BatchAdjustments) -> Void = { _ in }
    @State private var showingVersions = false
    @State private var editingKey: String?
    @State private var editingScope: UUID?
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
    @State private var aligned: UIImage?
    @State private var progress = ImageProgress()
    @State private var exportingCopy = false
    @State private var toast: String?
    @State private var confirmServerAction: ServerAction?
    @State private var showHistogram = false
    @State private var liveHistogram: HistogramData?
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

    private var hasServerTransform: Bool {
        edit.turn != 0 || edit.flipH || edit.flipV || edit.crop < 0.999 || edit.ratio != "原比例"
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
                Image(uiImage: output).resizable().allowedDynamicRange(hdrDisplay ? .high : .standard)
                    .scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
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
                        Task { await saveCopyToPhotos() }
                    }
                    if let remote = item.remote, store.api != nil, !store.offline {
                        Divider()
                        Button("写入 NAS 裁剪/旋转（另存副本）", systemImage: "doc.on.doc") {
                            confirmServerAction = .transformCopy
                        }.disabled(!hasServerTransform)
                        if !remote.hasLivePhoto {
                            Button("写入 NAS 裁剪/旋转（替换原图）", systemImage: "externaldrive.badge.checkmark") {
                                confirmServerAction = .transformReplace
                            }.disabled(!hasServerTransform)
                        }
                        Button("恢复 NAS 原图备份", systemImage: "arrow.uturn.backward") {
                            confirmServerAction = .revertOriginal
                        }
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
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(showHistogram ? "隐藏直方图" : "直方图", systemImage: "chart.bar.xaxis") {
                            withAnimation(.easeInOut(duration: 0.18)) { showHistogram.toggle() }
                        }.disabled(output == nil)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(comparing ? "结束对比" : "对比", systemImage: "rectangle.split.2x1") {
                            comparing.toggle()
                        }.disabled(output == nil)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(batch.isEmpty ? "完成" : "套用") {
                            if batch.isEmpty { save() } else { confirmBatch = true }
                        }.disabled(output == nil || rendering || issue != nil || exportingCopy)
                            .accessibilityIdentifier("studio.commit")
                    }
                }
            }
            .galleryToast($toast)
            .confirmationDialog(confirmServerAction?.title ?? "",
                                isPresented: Binding(get: { confirmServerAction != nil }, set: { if !$0 { confirmServerAction = nil } }),
                                titleVisibility: .visible, presenting: confirmServerAction) { action in
                Button("确认执行", role: action == .transformReplace ? .destructive : nil) {
                    Task { await runServerAction(action) }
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
                Button("确认套用") { save() }
            } message: { Text("这会替换对应的 Lumina 调整，原件会保留。完成后可撤销本次批量调整。") }
            .task {
                do {
                    if !original {
                        let key = Adjustments.key(item, store.visibleScope, includeHistory: true)
                        editingScope = store.visibleScope
                        editingKey = key
                        edit = Adjustments.read(key)
                    }
                    if original {
                        output = try await PictureSource.read(item, store: store, original: true, progress: progress.report)
                    } else {
                        if let id = item.local?.id, let photo = await PhoneMedia.image(id: id, large: true, cover: false) {
                            input = photo
                        } else {
                            let photo = try await PictureSource.read(item, store: store, original: false)
                            input = await photo.byPreparingThumbnail(ofSize: CGSize(width: 1600, height: 1600)) ?? photo
                        }
                        if let base = input {
                            Task { await generateFilterPreviews(from: base) }
                        }
                        #if targetEnvironment(simulator)
                            if let tab = ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"], ["editor", "wipe"].contains(tab) {
                                comparing = tab == "wipe"
                                edit.ratio = "方形"
                                edit.filter = "黑白"
                            }
                        #endif
                    }
                } catch { issue = error.localizedDescription }
            }
            .task(id: PreviewKey(edit: edit, ready: input != nil, comparing: comparing, cropping: category == 2)) {
                guard let input else { return }
                rendering = true
                defer { if !Task.isCancelled { rendering = false } }
                do {
                    try await Task.sleep(for: .milliseconds(category == 2 ? 25 : 55))
                    let settings = edit
                    let result = try await PictureRenderer.shared.render(input, edit: settings, applyCrop: true)
                    try Task.checkCancellation()
                    let fullCanvas = category == 2 ? try await PictureRenderer.shared.render(input, edit: settings, applyCrop: false) : nil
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
                        uncroppedOutput = fullCanvas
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
        if !Task.isCancelled { filterPreviews = built }
    }

    private func saveCopyToPhotos() async {
        guard !exportingCopy else { return }
        exportingCopy = true
        defer { exportingCopy = false }
        do {
            let permission = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard permission == .authorized || permission == .limited else { throw TransferError.permission }
            let fullSource = try await PictureSource.read(item, store: store, original: false)
            let dir = try mediaDirectory()
            defer { try? FileManager.default.removeItem(at: dir) }
            let dest = dir.appending(path: "Lumina-Edit.jpg")
            try await PictureRenderer.shared.jpeg(fullSource, edit: edit, compact: false, url: dest)
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: dest)
            }
            store.scheduleRefresh(work: TransferAutomation.shared.work)
            toast = "已另存副本到系统相册"
        } catch {
            issue = error.localizedDescription
        }
    }

    private func runServerAction(_ action: ServerAction) async {
        guard let remote = item.remote, let api = store.api, !store.offline else { return }
        exportingCopy = true
        defer { exportingCopy = false }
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
                    saveMode: action == .transformCopy ? "copy" : "replace"
                )
                try await api.transformPhoto(remote.id, payload: payload)
                await store.refreshRemote()
                toast = action == .transformCopy ? "已在 NAS 另存变换副本" : "已写入 NAS 并保留原图备份"
            case .revertOriginal:
                try await api.revertOriginalPhoto(remote.id)
                await store.refreshRemote()
                toast = "已恢复 NAS 原图备份"
            case .splitLive:
                try await api.splitLivePhoto(remote.id)
                await store.refreshRemote()
                toast = "已拆分 NAS 实况照片"
            }
        } catch {
            await store.handle(error, scope: api.session.scope)
            issue = error.localizedDescription
        }
    }

    private func save() {
        do {
            guard let editingKey, editingKey == Adjustments.key(item, store.visibleScope),
                  editingScope == store.visibleScope || (item.local != nil && batch.allSatisfy({ $0.local != nil }))
            else { throw GalleryError.expired }
            if batch.isEmpty { try edit.store(editingKey) }
            else {
                let receipt = try BatchAdjustments.apply(edit, to: batch, scope: store.visibleScope, framing: includeFrame)
                applied(receipt)
            }
            store.sync.track(batch.isEmpty ? [item] : batch)
            store.remember(batch.isEmpty ? [item] : batch, editing: true)
            store.editGeneration += 1
            dismiss()
        } catch { issue = error.localizedDescription }
    }
    struct PreviewKey: Equatable {
        let edit: Adjustments
        let ready: Bool
        let comparing: Bool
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
        case 0: [.init("曝光", \.exposure, -2...2), .init("高光", \.highlights), .init("阴影", \.shadows),
                 .init("亮度", \.brightness), .init("对比度", \.contrast, 0...2)]
        case 1: [.init("饱和度", \.saturation, 0...2), .init("白平衡", \.warmth),
                 .init("锐化", \.sharpness, 0...1), .init("暗角", \.vignette, 0...1)]
        case 2: [.init("拉直", \.angle, -45...45)]
        default: [.init("垂直", \.vertical), .init("水平", \.horizontal)]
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
                Button("还原") { edit = Adjustments() }.padding(.leading, 6)
            }
            .onChange(of: category) { selected = 0 }
            if category == 1 {
                ScrollView(.horizontal) {
                    HStack(spacing: 10) {
                        ForEach(filterNames, id: \.self) { name in
                            let active = edit.filter == name
                            Button { edit.filter = name } label: {
                                VStack(spacing: 4) {
                                    Group {
                                        if let preview = filterPreviews[name] {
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
                                    Text(name)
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
                    ForEach(["原比例", "自由", "方形", "横幅", "竖幅"], id: \.self) { Text($0) }
                }.pickerStyle(.segmented)
            }
            let list = parameters
            let index = min(selected, list.count - 1)
            if list.count > 1 {
                ScrollView(.horizontal) {
                    HStack(spacing: 6) {
                        ForEach(list.indices, id: \.self) { i in
                            Button(list[i].title) { selected = i }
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
