import SwiftUI
import MapKit
import Photos
import PhotosUI
import ImageIO
import AVKit
import os

@MainActor
final class ThumbnailMemoryCache {
    static let shared = ThumbnailMemoryCache()
    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 96 * 1024 * 1024
        c.countLimit = 800
        return c
    }()
    private var warningTask: Task<Void, Never>?

    private init() {
        warningTask = Task { @MainActor [weak self] in
            for await _ in NotificationCenter.default.notifications(named: UIApplication.didReceiveMemoryWarningNotification) {
                self?.clearAll()
            }
        }
    }

    func key(item: GalleryItem, scope: UUID?, large: Bool, cover: Bool) -> String {
        let tier = large ? "lg" : cover ? "cv" : "sm"
        let owner = item.local != nil ? "local" : (scope?.uuidString ?? "anon")
        return "\(owner)|\(tier)|\(item.revision)"
    }

    func remoteSmallKey(photo: RemotePhoto, scope: UUID) -> String {
        let item = GalleryItem(local: nil, remote: photo)
        return key(item: item, scope: scope, large: false, cover: false)
    }

    func image(for key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    func insert(_ image: UIImage, for key: String) {
        let cost: Int
        if let cg = image.cgImage {
            cost = max(1, cg.bytesPerRow * cg.height)
        } else {
            cost = max(1, Int(image.size.width * image.scale * image.size.height * image.scale * 4))
        }
        cache.setObject(image, forKey: key as NSString, cost: cost)
    }

    func clearAll() {
        cache.removeAllObjects()
        LargePreviewPool.shared.clear()
    }

    nonisolated static func decode(_ data: Data) async -> UIImage? {
        await Task.detached(priority: .userInitiated) {
            guard let img = UIImage(data: data) else { return nil }
            return img.preparingForDisplay() ?? img
        }.value
    }
}

// Keep adjacent large previews out of the thumbnail LRU. Active requests and
// neighbor warming share the same decode. Full-resolution originals never enter it.
@MainActor
final class LargePreviewPool {
    static let shared = LargePreviewPool()
    private let images = NSCache<NSString, UIImage>()
    private var jobs = [String: (UUID, Task<UIImage, Error>)]()
    private var order = [String]()

    private init() {
        images.countLimit = 3
        images.totalCostLimit = 40 * 1_048_576
    }

    func clear() {
        images.removeAllObjects()
        for (_, job) in jobs.values { job.cancel() }
        jobs.removeAll()
        order.removeAll()
    }

    func picture(_ photo: RemotePhoto, api: GalleryAPI) async throws -> UIImage {
        let key = "\(api.session.scope)-\(api.unlockEpoch)-\(photo.id)-\(photo.revision)"
        if let image = images.object(forKey: key as NSString) { return image }
        if let job = jobs[key] { return try await job.1.value }
        while order.count >= 5 { jobs.removeValue(forKey: order.removeFirst())?.1.cancel() }
        let token = UUID()
        let task = Task { () throws -> UIImage in
            let (data, reusable) = try await api.thumbnailData(photo, large: true)
            try Task.checkCancellation()
            guard let image = await ThumbnailMemoryCache.decode(data) else { throw GalleryError.invalid }
            try Task.checkCancellation()
            if reusable, api.unlockCookie == nil, let cg = image.cgImage {
                images.setObject(image, forKey: key as NSString, cost: cg.bytesPerRow * cg.height)
            }
            return image
        }
        order.append(key)
        jobs[key] = (token, task)
        defer {
            if jobs[key]?.0 == token {
                jobs[key] = nil
                order.removeAll { $0 == key }
            }
        }
        return try await task.value
    }
}

@MainActor
final class ThumbnailBatchCoalescer {
    static let shared = ThumbnailBatchCoalescer()

    private struct Waiter {
        let id: UUID
        let continuation: CheckedContinuation<UIImage, Error>
    }

    private struct PendingRequest {
        let photo: RemotePhoto
        var waiters: [Waiter]
    }

    private var pendingByScope = [UUID: [Int: PendingRequest]]()
    private var flushTasks = [UUID: Task<Void, Never>]()
    private var unsupportedScopes = Set<UUID>()

    func clear(scope: UUID) {
        flushTasks.removeValue(forKey: scope)?.cancel()
        if let dropped = pendingByScope.removeValue(forKey: scope) {
            for req in dropped.values {
                for waiter in req.waiters { waiter.continuation.resume(throwing: CancellationError()) }
            }
        }
        unsupportedScopes.remove(scope)
    }

    func fetch(_ photo: RemotePhoto, store: GalleryStore, api: GalleryAPI) async throws -> UIImage {
        guard api.matchesAccess(store.api) else { throw CancellationError() }
        let scope = api.session.scope
        let memKey = ThumbnailMemoryCache.shared.remoteSmallKey(photo: photo, scope: scope)
        if let cached = ThumbnailMemoryCache.shared.image(for: memKey) {
            return cached
        }
        if unsupportedScopes.contains(scope) {
            return try await fetchSingle(photo, store: store, api: api)
        }
        let waiterID = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if var existing = pendingByScope[scope]?[photo.id] {
                    existing.waiters.append(Waiter(id: waiterID, continuation: continuation))
                    pendingByScope[scope, default: [:]][photo.id] = existing
                } else {
                    pendingByScope[scope, default: [:]][photo.id] = PendingRequest(
                        photo: photo,
                        waiters: [Waiter(id: waiterID, continuation: continuation)]
                    )
                }
                if (pendingByScope[scope]?.count ?? 0) >= 48 {
                    flushTasks.removeValue(forKey: scope)?.cancel()
                    Task { @MainActor in await self.flush(scope: scope, store: store, api: api) }
                } else if flushTasks[scope] == nil {
                    flushTasks[scope] = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(18))
                        guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                        self.flushTasks[scope] = nil
                        await self.flush(scope: scope, store: store, api: api)
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in
                self.cancelWaiter(scope: scope, photoID: photo.id, waiterID: waiterID)
            }
        }
    }

    func prefetch(_ photos: [RemotePhoto], store: GalleryStore) async {
        guard !store.offline, let api = store.api else { return }
        let scope = api.session.scope
        let needed = photos.filter { photo in
            let memKey = ThumbnailMemoryCache.shared.remoteSmallKey(photo: photo, scope: scope)
            return ThumbnailMemoryCache.shared.image(for: memKey) == nil
        }.prefix(48)
        guard !needed.isEmpty else { return }
        if unsupportedScopes.contains(scope) {
            for photo in needed.prefix(8) {
                guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                _ = try? await fetchSingle(photo, store: store, api: api)
            }
            return
        }
        do {
            let batch = try await api.thumbnailBatch(needed.map(\.id))
            guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
            let cache = store.cache
            for photo in needed {
                guard let entry = batch.items[photo.id], entry.status == "ok", let blob = entry.data else { continue }
                if let decoded = await ThumbnailMemoryCache.decode(blob), api.matchesAccess(store.api) {
                    ThumbnailMemoryCache.shared.insert(
                        decoded, for: ThumbnailMemoryCache.shared.remoteSmallKey(photo: photo, scope: scope))
                    if batch.persistAllowed && store.cacheEnabled, let cache {
                        await cache.store(blob, key: photo.revision)
                    }
                }
            }
        } catch GalleryError.unavailable(404) {
            unsupportedScopes.insert(scope)
        } catch {
            return
        }
    }

    private func cancelWaiter(scope: UUID, photoID: Int, waiterID: UUID) {
        guard var req = pendingByScope[scope]?[photoID] else { return }
        guard let idx = req.waiters.firstIndex(where: { $0.id == waiterID }) else { return }
        let removed = req.waiters.remove(at: idx)
        if req.waiters.isEmpty {
            pendingByScope[scope]?.removeValue(forKey: photoID)
        } else {
            pendingByScope[scope]?[photoID] = req
        }
        removed.continuation.resume(throwing: CancellationError())
    }

    private func flush(scope: UUID, store: GalleryStore, api: GalleryAPI) async {
        guard api.matchesAccess(store.api), let all = pendingByScope[scope], !all.isEmpty else { return }
        let sliceKeys = Array(all.keys.prefix(48))
        var batchReqs = [Int: PendingRequest]()
        for id in sliceKeys {
            if let req = pendingByScope[scope]?.removeValue(forKey: id) {
                batchReqs[id] = req
            }
        }
        if let remaining = pendingByScope[scope], !remaining.isEmpty, flushTasks[scope] == nil {
            flushTasks[scope] = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(10))
                guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                self.flushTasks[scope] = nil
                await self.flush(scope: scope, store: store, api: api)
            }
        }
        do {
            let result = try await api.thumbnailBatch(sliceKeys)
            guard api.matchesAccess(store.api) else {
                for req in batchReqs.values {
                    for w in req.waiters { w.continuation.resume(throwing: GalleryError.expired) }
                }
                return
            }
            let cache = store.cache
            for (id, req) in batchReqs {
                guard let entry = result.items[id] else {
                    Task { @MainActor in await self.fallbackSingle(req, store: store, api: api) }
                    continue
                }
                switch entry.status {
                case "ok":
                    if let blob = entry.data, let decoded = await ThumbnailMemoryCache.decode(blob) {
                        guard api.matchesAccess(store.api) else {
                            for w in req.waiters { w.continuation.resume(throwing: GalleryError.expired) }
                            continue
                        }
                        let memKey = ThumbnailMemoryCache.shared.remoteSmallKey(photo: req.photo, scope: scope)
                        ThumbnailMemoryCache.shared.insert(decoded, for: memKey)
                        if result.persistAllowed && store.cacheEnabled, let cache {
                            await cache.store(blob, key: req.photo.revision)
                        }
                        for w in req.waiters { w.continuation.resume(returning: decoded) }
                    } else {
                        for w in req.waiters { w.continuation.resume(throwing: GalleryError.invalid) }
                    }
                case "denied":
                    for w in req.waiters { w.continuation.resume(throwing: GalleryError.access) }
                default:
                    // pending or missing on server: trigger single-item endpoint (generates on demand).
                    Task { @MainActor in await self.fallbackSingle(req, store: store, api: api) }
                }
            }
        } catch GalleryError.unavailable(404) {
            unsupportedScopes.insert(scope)
            for req in batchReqs.values {
                Task { @MainActor in await self.fallbackSingle(req, store: store, api: api) }
            }
        } catch {
            for req in batchReqs.values {
                for w in req.waiters { w.continuation.resume(throwing: error) }
            }
        }
    }

    private func fallbackSingle(_ req: PendingRequest, store: GalleryStore, api: GalleryAPI) async {
        do {
            let img = try await fetchSingle(req.photo, store: store, api: api)
            for w in req.waiters { w.continuation.resume(returning: img) }
        } catch {
            for w in req.waiters { w.continuation.resume(throwing: error) }
        }
    }

    private func fetchSingle(_ photo: RemotePhoto, store: GalleryStore, api: GalleryAPI) async throws -> UIImage {
        guard api.matchesAccess(store.api) else { throw CancellationError() }
        let scope = api.session.scope
        let (data, persistAllowed) = try await api.thumbnailData(photo, large: false)
        guard api.matchesAccess(store.api) else { throw GalleryError.expired }
        guard let picture = await ThumbnailMemoryCache.decode(data) else { throw GalleryError.invalid }
        guard api.matchesAccess(store.api) else { throw GalleryError.expired }
        ThumbnailMemoryCache.shared.insert(picture, for: ThumbnailMemoryCache.shared.remoteSmallKey(photo: photo, scope: scope))
        if persistAllowed && store.cacheEnabled, let cache = store.cache {
            await cache.store(data, key: photo.revision)
        }
        guard api.matchesAccess(store.api) else { throw CancellationError() }
        return picture
    }
}

@MainActor
enum PhoneMedia {
    static let manager = PHCachingImageManager()

    static func image(id: String, large: Bool, cover: Bool, allowNetwork: Bool = false,
                      smallSize: CGFloat = 360, progress: (@Sendable (Double) -> Void)? = nil) async -> UIImage? {
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { return nil }
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = allowNetwork
        options.deliveryMode = .highQualityFormat
        options.resizeMode = .fast
        if allowNetwork, let progress {
            options.progressHandler = { value, _, _, _ in progress(value) }
        }
        let size = large ? CGSize(width: 2800, height: 2800) : cover ? CGSize(width: 900, height: 900) : CGSize(width: smallSize, height: smallSize)
        let stream = AsyncStream<UIImage> { continuation in
            let request = manager.requestImage(for: asset, targetSize: size, contentMode: large ? .aspectFit : .aspectFill, options: options) { image, _ in
                if let image { continuation.yield(image) }
                continuation.finish()
            }
            continuation.onTermination = { @Sendable reason in
                if case .cancelled = reason { Task { @MainActor in manager.cancelImageRequest(request) } }
            }
        }
        for await image in stream { return image }
        return nil
    }

    static func player(id: String, allowNetwork: Bool = false,
                       progress: (@Sendable (Double) -> Void)? = nil) async -> AVPlayerItem? {
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { return nil }
        let options = PHVideoRequestOptions()
        options.isNetworkAccessAllowed = allowNetwork
        if allowNetwork, let progress {
            options.progressHandler = { value, _, _, _ in progress(value) }
        }
        return await withCheckedContinuation { callback in
            manager.requestPlayerItem(forVideo: asset, options: options) { item, _ in callback.resume(returning: item) }
        }
    }
}

struct GalleryImage: View {
    @Environment(GalleryStore.self) private var store
    let item: GalleryItem
    var large = false
    var cover = false
    var tapped: () -> Void = {}
    var zoomChanged: (Bool) -> Void = { _ in }
    var zoomGroup: ZoomGroup?
    var active = true
    var qualityChanged: (Bool) -> Void = { _ in }
    var presentationOnly = false
    @State private var pixels = false
    @State private var reading = false
    @State private var pixelIssue: String?
    @State private var reload = 0
    @State private var progress = ImageProgress()
    @State private var original: UIImage?
    struct RenderKey: Equatable { let image:ObjectIdentifier?; let version:Int }
    @State private var image: UIImage?
    @State private var failed = false
    @State private var adjusted: UIImage?
    @State private var allowCloud = false
    @State private var cloudProgress: Double?
    @AppStorage("gallery.hdrDisplay") private var hdrDisplay = true

    private var memoryKey: String {
        ThumbnailMemoryCache.shared.key(item: item, scope: store.visibleScope, large: large, cover: cover)
    }

    private var baseImage: UIImage? {
        if let image { return image }
        if !large { return ThumbnailMemoryCache.shared.image(for: memoryKey) }
        return nil
    }

    private var displayedImage: UIImage? {
        original ?? adjusted ?? baseImage
    }

    private var loadTaskID: String {
        "\(item.revision)-\(reload)-\(large)-\(store.offline)-\(store.cacheEnabled)-\(store.offlineGeneration)-\(allowCloud)"
    }

    var body: some View {
        ZStack {
            if let shown = displayedImage {
                if presentationOnly {
                    Image(uiImage: shown).resizable().scaledToFit()
                } else if large {
                    ZoomImage(image: shown, tapped: tapped, zoomChanged: { zoom in
                        zoomChanged(zoom)
                        if !zoom && reading { pixels = false }
                    }, group: zoomGroup, requestPixels: { if !item.video { pixels = true } },
                              fullResolution: original != nil || item.video,
                              enableLiveText: !item.video && active,
                              hdrDisplay: hdrDisplay)
                        .id(active)
                        .overlay(alignment: .top) {
                            if reading {
                                ProgressView(progress.label, value: progress.fraction)
                                    .frame(maxWidth: 210).padding().background(.thinMaterial, in: .rect(cornerRadius: 14))
                            } else if let pixelIssue {
                                Button(pixelIssue + " · 重试") { pixels = true }.font(.footnote)
                                    .padding(10).background(.thinMaterial, in: Capsule())
                            }
                        }
                } else {
                    Color.clear.overlay { Image(uiImage: shown).resizable().scaledToFill() }.clipped()
                }
            } else if presentationOnly {
                Color.black
            } else if failed {
                if large {
                    ContentUnavailableView {
                        Label("暂时无法显示", systemImage: "photo.badge.exclamationmark")
                    } description: {
                        Text(item.local != nil ? "照片可能仅保存在 iCloud，可按需下载查看。" : "请检查 NAS 连接后重试。")
                    } actions: {
                        if item.local != nil && !allowCloud {
                            Button("从 iCloud 下载查看", systemImage: "icloud.and.arrow.down") {
                                allowCloud = true
                                reload += 1
                            }.buttonStyle(.borderedProminent)
                        }
                        Button("重新载入", systemImage: "arrow.clockwise") { reload += 1 }
                            .buttonStyle(.bordered)
                    }
                } else {
                    Image(systemName: "icloud.slash").foregroundStyle(.secondary)
                }
            } else if large, let cloudProgress {
                ProgressView("正在从 iCloud 下载 · \(Int(cloudProgress * 100))%", value: cloudProgress)
                    .frame(maxWidth: 220)
            } else if large {
                ProgressView(allowCloud ? "正在从 iCloud 下载照片…" : "正在载入照片…")
            } else {
                Rectangle().fill(.quaternary).overlay { Image(systemName: "photo").foregroundStyle(.tertiary) }
            }
        }
        .task(id: pixels) { await loadPixels() }
        .onChange(of: store.editGeneration) { _, _ in pixels = false; original = nil }
        .onChange(of: original != nil) { _, loaded in qualityChanged(loaded) }
        .onChange(of: active) { _, current in
            if !current { pixels = false; original = nil; pixelIssue = nil; allowCloud = false; cloudProgress = nil }
        }
        .onDisappear {
            if original != nil { qualityChanged(false) }
            pixels = false
            original = nil
        }
        .background(large ? Color.black : Color(uiColor: .secondarySystemFill))
        .task(id: RenderKey(image: baseImage.map(ObjectIdentifier.init), version: store.editGeneration)) {
            await renderAdjusted()
        }
        .task(id: loadTaskID) { await loadImage() }
    }

    private func loadPixels() async {
        guard large, pixels, !item.video else { reading = false; return }
        reading = true
        pixelIssue = nil
        progress = ImageProgress()
        defer { if !Task.isCancelled { reading = false } }
        do {
            let input = try await PictureSource.read(item, store: store, original: false, allowCloud: allowCloud, progress: progress.report)
            let adjustments = Adjustments.read(Adjustments.key(item, store.visibleScope))
            let result = adjustments == Adjustments() ? input : try await PictureRenderer.shared.render(input, edit: adjustments)
            try Task.checkCancellation()
            original = result
        } catch {
            if !Task.isCancelled { pixelIssue = "原图不可用，正在显示预览"; pixels = false }
        }
    }

    private func renderAdjusted() async {
        adjusted = nil
        guard let base = baseImage, !item.video else { return }
        let edit = Adjustments.read(Adjustments.key(item, store.visibleScope))
        guard edit != Adjustments() else { return }
        let result = try? await PictureRenderer.shared.render(base, edit: edit)
        if !Task.isCancelled { adjusted = result }
    }

    private func loadImage() async {
        let memKey = memoryKey
        let cached = ThumbnailMemoryCache.shared.image(for: memKey)
        if let cached {
            image = cached
            failed = false
            if !large { return }
        } else {
            image = nil
            failed = false
        }
        cloudProgress = nil
        let allowNet = large && allowCloud
        let progressCallback: (@Sendable (Double) -> Void)? = allowNet ? { @Sendable (value: Double) in
            _ = Task { @MainActor in cloudProgress = value }
        } : nil
        if let local = item.local,
           let result = await PhoneMedia.image(id: local.id, large: large, cover: cover, allowNetwork: allowNet, progress: progressCallback) {
            if !Task.isCancelled {
                cloudProgress = nil
                image = result
                if !large { ThumbnailMemoryCache.shared.insert(result, for: memKey) }
            }
            return
        }
        cloudProgress = nil
        guard !Task.isCancelled, let photo = item.remote, let api = store.api, let cache = store.cache else {
            failed = image == nil
            return
        }
        if store.hasOfflineCopy(photo) {
            let thumb = await OfflineFiles.shared.file(photo, session: api.session, thumbnail: true)
            let origFile = photo.mediaType != "video" ? await OfflineFiles.shared.file(photo, session: api.session) : nil
            if let file = large ? origFile ?? thumb : thumb ?? origFile {
                let result = await Task.detached(priority: .userInitiated) { [large, cover] in
                    let options: [CFString: Any] = [
                        kCGImageSourceCreateThumbnailFromImageAlways: true,
                        kCGImageSourceCreateThumbnailWithTransform: true,
                        kCGImageSourceThumbnailMaxPixelSize: large ? 2800 : cover ? 900 : 360
                    ]
                    return CGImageSourceCreateWithURL(file as CFURL, nil)
                        .flatMap { CGImageSourceCreateThumbnailAtIndex($0, 0, options as CFDictionary) }
                        .map { img -> UIImage in
                            let ui = UIImage(cgImage: img)
                            return ui.preparingForDisplay() ?? ui
                        }
                }.value
                guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                if let result {
                    image = result
                    if !large { ThumbnailMemoryCache.shared.insert(result, for: memKey) }
                    return
                }
            }
        }
        let key = photo.revision
        if image == nil, let data = await cache.read(key), !Task.isCancelled,
           let decoded = await ThumbnailMemoryCache.decode(data), !Task.isCancelled, api.matchesAccess(store.api) {
            image = decoded
            if !large { ThumbnailMemoryCache.shared.insert(decoded, for: memKey) }
        }
        guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
        guard !store.offline, image == nil || large else { failed = image == nil; return }
        do {
            if large {
                let picture = try await LargePreviewPool.shared.picture(photo, api: api)
                guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                image = picture
            } else if !cover {
                let picture = try await ThumbnailBatchCoalescer.shared.fetch(photo, store: store, api: api)
                guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                image = picture
                ThumbnailMemoryCache.shared.insert(picture, for: memKey)
            } else {
                let (data, persistAllowed) = try await api.thumbnailData(photo, large: large)
                guard !Task.isCancelled, api.matchesAccess(store.api),
                      let picture = await ThumbnailMemoryCache.decode(data),
                      !Task.isCancelled, api.matchesAccess(store.api) else {
                    failed = image == nil
                    return
                }
                image = picture
                if !large {
                    ThumbnailMemoryCache.shared.insert(picture, for: memKey)
                    if persistAllowed { await cache.store(data, key: key) }
                }
            }
        } catch {
            guard api.matchesAccess(store.api) else { return }
            if case GalleryError.access = error { image = nil }
            failed = image == nil
            await store.handle(error, scope: api.session.scope)
        }
    }
}

func mediaDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appending(path: "lumina-gallery-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                            attributes: [.protectionKey: FileProtectionType.complete])
    return directory
}

struct ViewerSelection: Identifiable {
    let id: String
    let items: [GalleryItem]
    let index: Int
}

@MainActor
struct ViewerPaging {
    let snapshot: () -> GridSnapshot
    let available: (_ newer: Bool) -> Bool
    let load: (_ newer: Bool) async -> Void
}

struct GalleryViewer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(GalleryStore.self) private var store
    @State private var items: [GalleryItem]
    @State private var pageJob: Task<Void, Never>?
    @State private var pageIssue = false
    @State private var pageRequest = UUID()
    @State private var screenOwner = UUID()
    @State private var confirmScreen = false
    @State private var neighborCache = WallPreheater(large: true)
    @State private var lastDirection = 1
    @State private var priorID: String
    @State private var pageCenter: Int
    private let paging: ViewerPaging?
    @State private var index: Int
    @State private var restoring = false
    @State private var removal: RemovalPlan?
    @State private var confirm = false
    @State private var notice: String?
    @State private var queued: GalleryToast?
    @EnvironmentObject private var work: UploadModel
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var chrome = true
    @State private var zoomed = false
    @State private var fullIndex: Int?
    @State private var showInfo = false
    @State private var editing = false
    @State private var original = false
    @State private var similar = false
    @Environment(\.verticalSizeClass) private var vertical
    @State private var motion = false
    @State private var actions = GalleryActions()
    private var current: GalleryItem { items[index] }

    @State private var addToAlbum = false
    @State private var chooseCover = false
    @State private var showStatus = false
    @State private var shareLinkTarget: ShareTarget?
    @State private var showVaultImport = false
    @State private var copying = false
    @State private var dragOffset = CGSize.zero
    @State private var pullUpAmount: CGFloat = 0
    @GestureState private var heldItem: String?
    private var holdingLive: Bool { heldItem == current.id }
    private var playingLive: Bool { motion || holdingLive }
    @State private var scrubOrigin: Int?
    private let album: AlbumLink?
    private let moved: (String)->Void
    private let closeWindow: (() -> Void)?
    private let nativeZoomDismiss: Bool
    private let previewOnly: Bool

    init(selection: ViewerSelection, album: AlbumLink? = nil, paging: ViewerPaging? = nil, closeWindow: (() -> Void)? = nil,
         nativeZoomDismiss: Bool = false, previewOnly: Bool = false, moved: @escaping (String)->Void) {
        self.previewOnly = previewOnly
        self.closeWindow = closeWindow
        self.album = album
        self.nativeZoomDismiss = nativeZoomDismiss
        self.moved = moved
        self.paging = paging
        _items = State(initialValue: selection.items)
        _priorID = State(initialValue: selection.id)
        _index = State(initialValue: selection.index)
        _pageCenter = State(initialValue: selection.index)
    }

    private func adopt(_ snapshot: GridSnapshot) {
        let anchor = current
        guard let next = snapshot.index[anchor.id] ?? anchor.remote.flatMap({ photo in
            snapshot.items.firstIndex { $0.remote?.id == photo.id }
        }) else { return }
        let shift = next - index
        if let origin = scrubOrigin { scrubOrigin = origin + shift }
        if fullIndex == index { fullIndex = next }
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            items = snapshot.items
            // A page fetched before the HDR lookup may still have an unknown flag.
            // Keep the result only for a matching scan or a verified identical original.
            if let prior = anchor.remote, let known = prior.isHDR,
               let fresh = items[next].remote, fresh.isHDR == nil, fresh.isMissing != true, fresh.deletedAt == nil,
               prior.sourceVersion == fresh.sourceVersion, prior.sameMetadata(as: fresh),
               prior.sourceVersion != nil || prior.canRepresent(fresh) {
                items[next].remote?.isHDR = known
            }
            pageCenter = min(items.count - 1, max(0, pageCenter + shift))
            index = next
        }
        moved(snapshot.items[next].id)
    }

    private func requestPage() {
        guard let paging, pageJob == nil else { return }
        let grid = paging.snapshot()
        let direction = ViewerEdge.direction(index: index, count: items.count,
            first: grid.firstNAS, last: grid.lastNAS, forward: lastDirection >= 0,
            hasNewer: paging.available(true), hasOlder: paging.available(false))
        pageIssue = false
        guard let newer = direction else { return }
        let request = UUID()
        let requestedID = current.id
        pageRequest = request
        pageJob = Task {
            await paging.load(newer)
            guard !Task.isCancelled, request == pageRequest else { return }
            pageJob = nil
            let fresh = paging.snapshot()
            if fresh.revision != grid.revision { adopt(fresh) }
            else if paging.available(newer) { pageIssue = true }
            // A fast swipe or scrub may have crossed to the opposite edge
            // while this request was still in flight. Recheck the current page.
            if current.id != requestedID { requestPage() }
        }
    }

    private struct Page: Identifiable {
        let index: Int
        let item: GalleryItem
        var id: String { item.id }
    }

    // Keep the same neighbors throughout a swipe. Moving the whole ForEach
    // range during PageTabView's transition can make a reverse swipe snap
    // back to the same photo. Only the five nearest pages load media.
    private var photoPages: some View {
        let center = abs(index - pageCenter) > 14 ? index : pageCenter
        let visible = max(0, center - 16)..<min(items.count, center + 17)
        let pages = visible.map { Page(index: $0, item: items[$0]) }
        let selection = Binding<String>(get: { current.id }, set: { next in
            guard next != current.id else { return }
            if let page = pages.first(where: { $0.id == next }),
               items.indices.contains(page.index), items[page.index].id == next {
                index = page.index
            } else if let i = items.firstIndex(where: { $0.id == next }) {
                index = i
            }
        })
        return TabView(selection: selection) {
            ForEach(pages) { page in
                viewerPage(page).tag(page.id)
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
    }

    @ViewBuilder private func viewerPage(_ page: Page) -> some View {
        let active = current.id == page.id
        if abs(page.index - index) > 2 {
            Color.black
        } else if active && page.item.video {
            MoviePage(item: page.item, immersive: !chrome) { withAnimation(transition) { chrome.toggle() } }
        } else if active && playingLive {
            if let local = page.item.local { LivePlayback(id: local.id) }
            else { MoviePage(item: page.item, motion: true) }
        } else {
            GalleryImage(item: page.item, large: true, tapped: {
                if current.id == page.id { withAnimation(transition) { chrome.toggle() } }
            }, zoomChanged: { if current.id == page.id { zoomed = $0 } }, active: active, qualityChanged: { loaded in
                if loaded && current.id == page.id { fullIndex = index }
                else if fullIndex == page.index { fullIndex = nil }
            })
        }
    }

    private func closeViewer() {
        if let closeWindow { closeWindow() } else { dismiss() }
    }
    private var locked: Bool { restoring || actions.busy || copying }
    private var dismissProgress: CGFloat {
        dragOffset.height > 0 ? min(1, dragOffset.height / 240) : 0
    }
    private var draggingDown: Bool { dragOffset.height > 4 }
    private var visible: Bool { (chrome || locked) && !draggingDown }
    private var transition: Animation? { reduced ? nil : .easeInOut(duration: 0.22) }

    private var interactiveDismissGesture: some Gesture {
        DragGesture(minimumDistance: 16)
            .onChanged { value in
                guard !zoomed, !locked, !holdingLive else { return }
                let dx = value.translation.width
                let dy = value.translation.height
                if !previewOnly && dy < -16 && abs(dy) > abs(dx) * 1.35 && dragOffset == .zero {
                    pullUpAmount = min(64, -dy * 0.55)
                    return
                }
                if pullUpAmount > 0 { pullUpAmount = 0 }
                // On iOS 18+ zoom transition, let the system handle downward drag-to-dismiss cleanly.
                guard !nativeZoomDismiss else { return }
                if dragOffset == .zero {
                    guard abs(dy) > abs(dx) * 1.35 else { return }
                }
                if dy > 0 {
                    dragOffset = CGSize(width: dx * 0.35, height: dy)
                }
            }
            .onEnded { value in
                guard !zoomed, !locked else {
                    dragOffset = .zero
                    pullUpAmount = 0
                    return
                }
                let dy = value.translation.height
                let dx = value.translation.width
                if pullUpAmount > 0 {
                    withAnimation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.85)) {
                        pullUpAmount = 0
                    }
                }
                if !nativeZoomDismiss, dy > 105 || (dy > 40 && value.predictedEndTranslation.height > 200) {
                    closeViewer()
                    return
                }
                if !previewOnly && dy < -75 && abs(dy) > abs(dx) * 1.6 && dragOffset == .zero {
                    showInfo = true
                }
                if dragOffset != .zero {
                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.84)) {
                        dragOffset = .zero
                    }
                }
            }
    }

    // The photo itself belongs to VisionKit for text selection and subject lift.
    // Only this control can start a press-and-hold preview. GestureState also
    // resets on cancellation, including interruption and page changes.
    private var liveControl: some View {
        let hold = LongPressGesture(minimumDuration: 0.32)
            .sequenced(before: DragGesture(minimumDistance: 0))
        return Label(playingLive ? "停止实况" : "实况", systemImage: playingLive ? "stop.circle" : "livephoto")
            .font(.caption.weight(.semibold)).foregroundStyle(.white)
            .padding(.horizontal, 12).padding(.vertical, 7)
            .background(.black.opacity(0.65), in: Capsule())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .onTapGesture { motion.toggle() }
            .simultaneousGesture(hold.updating($heldItem) { phase, value, _ in
                if case .second(true, _) = phase { value = current.id }
            })
            .onChange(of: holdingLive) { _, holding in
                if holding { motion = false }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(playingLive ? "停止实况" : "播放实况")
            .accessibilityHint("轻点切换播放，或按住播放、松开停止。长按照片可选择文字或主体。")
            .accessibilityAction { motion.toggle() }
            .accessibilityIdentifier("viewer.live")
            .id(current.id)
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.opacity(max(0.06, 1 - Double(dismissProgress) * 0.88)).ignoresSafeArea()
                photoPages
                .offset(dragOffset)
                .scaleEffect(reduced ? 1 : max(0.76, 1 - dismissProgress * 0.22))
                .overlay(alignment: .topLeading) {
                    if current.live && !current.video && !locked && (visible || playingLive) {
                        liveControl.padding(.leading, 12).padding(.top, 4)
                    }
                }
                .overlay(alignment: .bottom) {
                    if pullUpAmount > 10 && !showInfo {
                        Label(pullUpAmount >= 40 ? "松手查看照片信息" : "上滑查看照片信息", systemImage: "chevron.up")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 14).padding(.vertical, 7)
                            .background(.ultraThinMaterial, in: Capsule())
                            .padding(.bottom, 14)
                            .allowsHitTesting(false)
                            .transition(.opacity)
                    }
                }
                .sensoryFeedback(.selection, trigger: pullUpAmount >= 40)
            }
            .ignoresSafeArea(.container, edges: visible ? [] : .all)
            .persistentSystemOverlays(visible ? .automatic : .hidden)
            .toolbarBackground(.ultraThinMaterial, for: .navigationBar)
            .onKeyPress(.escape) { guard !locked else { return .ignored }; closeViewer(); return .handled }
            .onChange(of:vertical,initial:true) { _, next in chrome = next != .compact }
            .focusable()
            .focusEffectDisabled()
            .onKeyPress(.leftArrow) {
                guard !locked, index > 0 else { return .ignored }
                index -= 1; return .handled
            }
            .onKeyPress(.rightArrow) {
                guard !locked, index+1 < items.count else { return .ignored }
                index += 1; return .handled
            }
            .onKeyPress(.space) {
                guard !locked, current.live, !current.video else { return .ignored }
                motion.toggle()
                return .handled
            }
            .onKeyPress(.delete) {
                guard !previewOnly, !locked, !store.changingPhotos else { return .ignored }
                motion = false
                removal = RemovalPlan([current], session: store.api?.session, queue: work.libraryQueue)
                return .handled
            }
            .onKeyPress(characters: CharacterSet(charactersIn: "fieFIE012345"), phases: .down) { press in
                guard !previewOnly, !locked, press.modifiers.isEmpty else { return .ignored }
                let ch = press.characters.lowercased()
                switch ch {
                case "f":
                    let favorite = store.favoriteState(for: current)
                    actions.favorite([current], value: !favorite.liked, store: store, work: work, both: favorite.paired)
                    return .handled
                case "i":
                    showInfo.toggle()
                    return .handled
                case "e":
                    guard !current.video else { return .ignored }
                    editing = true
                    return .handled
                case "0", "1", "2", "3", "4", "5":
                    guard let value = Int(ch), let remote = current.remote, store.api != nil, !store.offline else {
                        return .ignored
                    }
                    Task { await quickRate(remote.id, value: value) }
                    return .handled
                default:
                    return .ignored
                }
            }
            .allowsHitTesting(!locked)
            .accessibilityAction(.escape) { if !locked { closeViewer() } }
            .simultaneousGesture(interactiveDismissGesture)
            .onChange(of: index) { old, next in
                if items.indices.contains(old) && items[old].id == priorID { lastDirection = next - old }
                priorID = current.id
            }
            .onChange(of: current.id) { _, _ in
                zoomed = false; motion = false; pullUpAmount = 0
                moved(current.id)
            }
            .onChange(of: paging?.snapshot().revision) { _, _ in
                if let paging, pageJob == nil { adopt(paging.snapshot()) }
            }
            .onDisappear { pageRequest = UUID(); pageJob?.cancel(); pageJob = nil; neighborCache.stop() }
            .modifier(DisplayControls(owner: screenOwner, current: current, confirm: $confirmScreen, notice: $notice))
            .task(id: current.remote?.isHDR == nil ? current.revision : nil) { await resolveHDR() }
            .task(id: current.revision) {
                guard !ProcessInfo.processInfo.isLowPowerModeEnabled else { neighborCache.stop(); return }
                do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
                let order = lastDirection < 0 ? [index - 1, index + 1] : [index + 1, index - 1]
                let nearby = order.filter { items.indices.contains($0) }.map { items[$0] }
                await neighborCache.warm(nearby[...], store: store)
            }
            .overlay(alignment: .top) {
                if pageIssue {
                    Button("重试加载相邻照片", systemImage: "arrow.clockwise") { requestPage() }
                        .font(.caption).buttonStyle(.borderedProminent).padding(.top, 8)
                } else if pageJob != nil && (index == 0 || index == items.count - 1) {
                    ProgressView("加载相邻照片…").tint(.white).foregroundStyle(.white)
                }
            }
            .task(id: current.id) {
                requestPage()
                let photo = current, scope = store.visibleScope
                do { try await Task.sleep(for: .milliseconds(280)) } catch { return }
                if scope == store.visibleScope && !Task.isCancelled && current.id == photo.id {
                    if !previewOnly { store.remember([photo]) }
                    if abs(index - pageCenter) >= 8 && scrubOrigin == nil {
                        var tx = Transaction()
                        tx.disablesAnimations = true
                        withTransaction(tx) { pageCenter = index }
                    }
                }
            }
            .navigationTitle(current.date == .distantPast ? "日期未知" : current.date.formatted(date: .abbreviated, time: .shortened))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(visible ? .visible : .hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完成") { closeViewer() }.disabled(locked)
                }
                if locked {
                    ToolbarItem(placement: .topBarTrailing) { ProgressView() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    AirPlayButton().frame(width: 44, height: 44).accessibilityLabel("隔空播放")
                }
            }
            .removalSheet($removal, onChange: closeViewer)
            .onChange(of: store.changeGeneration) { _, _ in
                guard removal == nil else { return }
                if let id = current.remote?.id, store.trashedIDs.contains(id) { closeViewer() }
                else if let id = current.local?.id, !store.local.contains(where: { $0.id == id }) { closeViewer() }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if visible && previewOnly {
                    VStack(spacing: 8) {
                        if items.count > 1 && vertical != .compact { filmstrip }
                        Label("只读预览 · 返回清单后核验并移除", systemImage: "eye")
                            .font(.footnote).padding(.bottom, 8)
                            .accessibilityIdentifier("backup.previewOnly")
                    }
                } else if visible { bottom.transition(.opacity) }
            }
            .sheet(isPresented: $addToAlbum) { AlbumStudio(items: [current]) }
            .sheet(isPresented: $chooseCover) { CoverPicker(item: current) { queued = GalleryToast($0, .info) } }
            .sheet(isPresented: $showStatus) { StatusSheet(item: current) }
            .sheet(item: $shareLinkTarget) { CreateShareLinkSheet(target: $0) }
            .sheet(isPresented: $showVaultImport) {
                QuickVaultImportSheet(items: [current]) { queued = GalleryToast($0, .info) }
            }
            .fullScreenCover(isPresented:$editing) { PhotoStudio(item:current) }
            .fullScreenCover(isPresented:$original) { PhotoStudio(item:current,original:true) }
            .sheet(isPresented:$similar) { SimilarBrowser(reference:current) }
            .sheet(isPresented: $showInfo) {
                PhotoDetails(item: current).presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
            }
            .alert("保存原件到系统相册？", isPresented: $confirm) {
                Button("取消", role: .cancel) {}
                Button("保存") {
                    if let remote = current.remote { Task { await restore(remote) } }
                }
            } message: {
                Text("将从 NAS 下载「\(current.remote?.filename ?? "")」\(current.live ? "和实况视频" : "")，可能产生重复项目。")
            }
            .galleryToast($queued)
            .alert("保存到相册", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
                Button("好") { notice = nil }
            } message: { Text(notice ?? "") }
        }
        .preferredColorScheme(.dark).tint(Color(red:0.29,green:0.85,blue:0.8))
        .interactiveDismissDisabled(locked)
        #if targetEnvironment(simulator)
        .task {
            guard !previewOnly else { return }
            if let tab = ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"], ["editor", "wipe"].contains(tab) {
                try? await Task.sleep(for:.milliseconds(800))
                editing = true
            }
            if ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "info" {
                try? await Task.sleep(for: .milliseconds(950))
                if !Task.isCancelled { showInfo = true }
            }
        }
        #endif
        .statusBarHidden(!visible)
        .galleryPresentation(actions)
    }

    private var bottom: some View {
        let compactLandscape = vertical == .compact
        return VStack(spacing: compactLandscape ? 4 : 8) {
            if !compactLandscape {
                statusPill
            }
            if items.count > 1 && !compactLandscape {
                filmstrip
            }

            ViewerGlassContainer {
                HStack(spacing: compactLandscape ? 10 : 0) {
                    if compactLandscape {
                        statusPill
                        Spacer(minLength: 8)
                    }
                    // Share stands alone on the leading edge, like the system Photos viewer.
                    Button("分享", systemImage: "square.and.arrow.up") { actions.share([current], store: store) }
                        .viewerGroup(compact: compactLandscape)
                    if !compactLandscape { Spacer(minLength: 8) }
                    HStack(spacing: 0) {
                        favoriteControl
                        Button("信息", systemImage: "info.circle") { showInfo = true }
                        if !current.video {
                            Button("编辑", systemImage: "slider.horizontal.3") { editing = true }
                        }
                        if let remote = current.remote, current.local == nil {
                            Button("存到系统相册", systemImage: "square.and.arrow.down") { confirm = true }
                                .disabled(store.offline || remote.isMissing == true)
                        }
                    }.viewerGroup(compact: compactLandscape)
                    if !compactLandscape { Spacer(minLength: 8) }
                    HStack(spacing: 0) {
                        toolsMenu
                        Button {
                            motion = false
                            removal = RemovalPlan([current], session: store.api?.session, queue: work.libraryQueue)
                        } label: {
                            Label("删除", systemImage: "trash").foregroundStyle(Color(red: 1.0, green: 0.45, blue: 0.45))
                        }
                        .disabled(store.changingPhotos)
                    }.viewerGroup(compact: compactLandscape)
                }
            }.buttonStyle(ViewerActionStyle(compact: compactLandscape)).labelStyle(.iconOnly)
                .frame(maxWidth: compactLandscape ? .infinity : 460)
                .padding(.horizontal, compactLandscape ? 14 : 18)
        }
        .padding(.top, compactLandscape ? 6 : 14).padding(.bottom, compactLandscape ? 4 : 6)
        .disabled(locked)
        .background {
            LinearGradient(
                stops: [
                    .init(color: .clear, location: 0),
                    .init(color: .black.opacity(0.62), location: 0.35),
                    .init(color: .black.opacity(0.9), location: 1)
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .bottom)
        }
    }

    private func resolveHDR() async {
        guard !previewOnly, !current.video, !current.isHDR, let remote = current.remote,
              remote.isMissing != true, remote.deletedAt == nil, remote.isHDR == nil,
              let api = store.api else { return }
        // Older servers and offline catalogs may not have indexed this field.
        // Never download an original just to draw the badge.
        do {
            try await Task.sleep(for: .milliseconds(400))
            guard api.matchesAccess(store.api), remote.revision == current.remote?.revision else { return }
            var hasHDR: Bool?
            if let file = await OfflineFiles.shared.file(remote, session: api.session) {
                let gainMap = await Task.detached(priority: .utility) {
                    CaptureInfo(CGImageSourceCreateWithURL(file as CFURL, nil)).hasGainMap
                }.value
                if gainMap { hasHDR = true }
            }
            if hasHDR == nil && !store.offline {
                try Task.checkCancellation()
                let fresh: RemotePhoto = try await api.get("media/\(remote.id)/hdr")
                guard fresh.sameMetadata(as: remote), fresh.isMissing != true, fresh.deletedAt == nil,
                      remote.sourceVersion == nil || fresh.sourceVersion == remote.sourceVersion else { return }
                hasHDR = fresh.isHDR
            }
            guard !Task.isCancelled, api.matchesAccess(store.api), remote.revision == current.remote?.revision,
                  current.remote?.isHDR == nil, let hasHDR else { return }
            items[index].remote?.isHDR = hasHDR
        } catch {
            if !Task.isCancelled { await store.handle(error, scope: api.session.scope) }
        }
    }

    private var statusPill: some View {
        let signal = store.signal(current, work: work)
        // Reduced preview quality is worth a word; full detail stays one tap away in the status sheet.
        let preview = !current.video && !playingLive && fullIndex != index
            && current.local == nil && !store.hasOfflineCopy(current.remote)
        return HStack(spacing: 6) {
            Button { showStatus = true } label: {
                StatusGlyph(state: signal)
                if signal == .failed || signal == .missing { Text(signal.rawValue) }
            }.buttonStyle(.plain).accessibilityLabel("照片状态，\(signal.rawValue)").accessibilityHint("查看原件位置与备份状态")
            if preview { Text("NAS 预览") }
            if let badge = current.rawBadge, !current.video {
                Button { original = true } label: {
                    Text(badge).font(.caption2.bold())
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(.white.opacity(0.22), in: Capsule())
                }.buttonStyle(.plain).accessibilityLabel("查看 \(badge) 原图")
            }
            if current.isHDR && !current.video {
                Text("HDR").font(.caption2.bold())
                    .padding(.horizontal, 5).padding(.vertical, 1)
                    .background(.yellow.opacity(0.24), in: Capsule())
            }
            Text("\(index + 1)/\(items.count)").monospacedDigit().foregroundStyle(.white.opacity(0.7))
        }
        .font(.caption.weight(.medium))
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .foregroundStyle(.white.opacity(0.88))
        .padding(.horizontal, 12).padding(.vertical, 5)
        .background(.ultraThinMaterial, in: Capsule())
    }

    private var toolsMenu: some View {
        Menu {
            if !current.video {
                Button("编辑照片",systemImage:"slider.horizontal.3") { editing = true }
                Button("查看原图",systemImage:"photo") { original = true }
                if UIDevice.current.userInterfaceIdiom == .pad {
                    let display = PhotoPresentation.shared
                    if display.lease != nil {
                        Button("停止外接屏展示", systemImage: "display") { display.stop() }
                    } else {
                        Button("在外接屏展示", systemImage: "display") {
                            if display.connected { confirmScreen = true }
                            else { notice = "请连接一个独立外接屏，再开始展示。镜像模式下请先关闭镜像。" }
                        }.keyboardShortcut("p", modifiers: [.command, .shift])
                    }
                }
                WidgetExclusion(item: current)
                Button("查找相似照片",systemImage:"rectangle.stack") { similar = true }
                Button("复制图片", systemImage: "doc.on.doc") { copyPicture() }.keyboardShortcut("c")
            }
            Button("加入相册", systemImage: "rectangle.stack.badge.plus") { addToAlbum = true }
            Button("加入私密相册", systemImage: "lock.fill") { showVaultImport = true }
                .disabled(current.local == nil && (store.offline || current.remote?.isMissing == true))
            if let remote = current.remote, store.api != nil, !store.offline {
                Button("生成分享外链", systemImage: "link") {
                    shareLinkTarget = .selection([remote.id], title: remote.filename)
                }
            }
            Button("设为相册封面", systemImage: "photo.on.rectangle") {
                if let album, !album.locked, album.members == nil,
                   let lid = album.filter["libraryId"].flatMap(Int.init),
                   let remote = current.remote,
                   let api = store.api, !store.offline {
                    AlbumPreferences.cover(current, for: album, scope: store.visibleScope)
                    let path = album.filter["folderPath"] ?? ""
                    Task {
                        do {
                            try await api.setFolderCover(libraryId: lid, folderPath: path, coverMediaId: remote.id)
                            await store.refreshRemote()
                            queued = GalleryToast("已同步设为「\(album.title)」的服务端封面")
                        } catch {
                            queued = GalleryToast("已设为本机封面（服务端同步失败：\(error.localizedDescription)）", .warning)
                        }
                    }
                } else if let album, !album.locked, album.members == nil,
                          album.localID != nil || album.subset != nil || album.filter["albumId"] != nil {
                    AlbumPreferences.cover(current, for: album, scope: store.visibleScope)
                    queued = GalleryToast("已设为「\(album.title)」的封面")
                } else { chooseCover = true }
            }.disabled(current.video && current.local == nil && store.offline)
        } label: { Label("照片工具", systemImage: "ellipsis.circle") }
    }

    private var filmstrip: some View {
        let low = max(0, index - 60)
        let high = min(items.count, index + 61)
        return GeometryReader { geo in
            ScrollViewReader { proxy in
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 4) {
                        ForEach(low..<high, id: \.self) { i in
                            let selected = index == i
                            Button { index = i } label: {
                                GalleryImage(item: items[i])
                                    .frame(width: selected ? 50 : 44, height: 44)
                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .overlay {
                                        if selected {
                                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                .strokeBorder(.white, lineWidth: 2)
                                        }
                                    }
                                    .opacity(selected ? 1 : 0.65)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("第 \(i+1) 项").accessibilityAddTraits(selected ? .isSelected : [])
                            .id(i)
                        }
                    }
                    .padding(.horizontal, 16)
                    .frame(minWidth: geo.size.width)
                }
                .scrollIndicators(.hidden)
                .simultaneousGesture(
                    DragGesture(minimumDistance: 10)
                        .onChanged { value in
                            guard abs(value.translation.width) > abs(value.translation.height) * 1.4 else { return }
                            if scrubOrigin == nil { scrubOrigin = index }
                            let step = Int((-value.translation.width / 18).rounded())
                            let target = max(0, min(items.count - 1, (scrubOrigin ?? index) + step))
                            if target != index { index = target }
                        }
                        .onEnded { _ in scrubOrigin = nil }
                )
                .sensoryFeedback(.selection, trigger: scrubOrigin != nil ? index : -1)
                .onChange(of: index, initial: true) { _, next in
                    withAnimation(scrubOrigin == nil ? transition : nil) {
                        proxy.scrollTo(next, anchor: .center)
                    }
                }
            }
        }
        .frame(height: 44)
    }

    @ViewBuilder private var favoriteControl: some View {
        let favorite = store.favoriteState(for: current)
        let local = favorite.phone == true, nas = favorite.nas == true
        let hasBoth = favorite.paired, liked = favorite.liked
        Button(liked ? "取消收藏" : "收藏", systemImage: favorite.symbol) {
            actions.favorite([current], value: !liked, store: store, work: work, both: hasBoth)
        }
        .accessibilityValue(favorite.description)
        .foregroundStyle(liked ? Color.pink : .white)
        .symbolEffect(.bounce, value: liked)
        .contextMenu {
            if hasBoth {
                Button(liked ? "两端取消收藏" : "两端都收藏", systemImage: "arrow.triangle.2.circlepath") {
                    actions.favorite([current], value: !liked, store: store, work: work, both: true)
                }
                Button(local ? "仅取消本机收藏" : "仅本机收藏", systemImage: "iphone") {
                    actions.favorite([current], value: !local, store: store, work: work)
                }
                Button(nas ? "仅取消 NAS 收藏" : "仅 NAS 收藏", systemImage: "externaldrive") {
                    actions.favorite([current], value: !nas, store: store, work: work, nas: true)
                }
            }
        }
    }

    private func copyPicture() {
        guard !copying else { return }
        copying = true
        let item = current, scope = store.visibleScope, access = store.api
        Task {
            defer { copying = false }
            do {
                let input = try await PictureSource.read(item, store: store, original: false)
                let edit = Adjustments.read(Adjustments.key(item, scope))
                let output = try await PictureRenderer.shared.render(input, edit: edit)
                guard store.visibleScope == scope, access?.matchesAccess(store.api) != false, item.id == current.id else { return }
                UIPasteboard.general.image = output
                queued = GalleryToast("已复制当前图片")
            } catch { notice = error.localizedDescription }
        }
    }

    private func quickRate(_ mediaID: Int, value: Int) async {
        guard let api = store.api, !store.offline else { return }
        do {
            guard let remote = current.remote, remote.id == mediaID else { return }
            try await api.updateMetadata(mediaID, patch: MediaMetadataPatch(rating: value, expectedSourceVersion: remote.sourceVersion))
            guard api.matchesAccess(store.api) else { return }
            queued = GalleryToast(value == 0 ? "已清除评分" : "已评 \(value) 星")
        } catch {
            notice = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func restore(_ photo: RemotePhoto) async {
        guard let api = store.api, !restoring else { return }
        restoring = true
        defer { restoring = false }
        do {
            try await store.downloads.add([photo])
            queued = GalleryToast("已加入下载任务，可在相册页查看", .info)
        } catch {
            notice = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

/// Icon buttons inside a viewer action group. The group, not each button, draws the backdrop.
private struct ViewerActionStyle: ButtonStyle {
    var compact = false
    func makeBody(configuration: Configuration) -> some View {
        let side: CGFloat = compact ? 38 : 44
        configuration.label.font(compact ? .callout : .title3).frame(width: side, height: side)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

private struct ViewerGroupChrome: ViewModifier {
    let compact: Bool
    func body(content: Content) -> some View {
        let padded = content.padding(.horizontal, compact ? 2 : 4)
        if #available(iOS 26, *) {
            padded.glassEffect(.regular.interactive(), in: Capsule())
        } else {
            padded.background(.ultraThinMaterial, in: Capsule())
        }
    }
}

private extension View {
    func viewerGroup(compact: Bool) -> some View { modifier(ViewerGroupChrome(compact: compact)) }
}

/// Lets neighbouring Liquid Glass groups blend and morph together on iOS 26.
private struct ViewerGlassContainer<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        if #available(iOS 26, *) { GlassEffectContainer(spacing: 12) { content() } }
        else { content() }
    }
}

private struct LivePlayback: View {
    let id: String
    @State private var photo: PHLivePhoto?
    @State private var failed = false
    @State private var allowCloud = false
    @State private var cloudProgress: Double?
    @AppStorage("gallery.hdrDisplay") private var hdrDisplay = true
    var body: some View {
        Group {
            if let photo { LiveView(photo: photo) }
            else if failed {
                ContentUnavailableView {
                    Label("实况资源不在本机", systemImage: "livephoto.slash")
                } description: {
                    Text("实况视频可能仅保存在 iCloud。")
                } actions: {
                    if !allowCloud {
                        Button("从 iCloud 下载实况", systemImage: "icloud.and.arrow.down") {
                            failed = false
                            allowCloud = true
                        }.buttonStyle(.borderedProminent)
                    }
                }
            } else if let cloudProgress {
                ProgressView("正在下载实况 · \(Int(cloudProgress * 100))%", value: cloudProgress).frame(maxWidth: 220)
            } else { ProgressView() }
        }
        .task(id: "\(id)-\(allowCloud)") {
            guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { failed = true; return }
            let options = PHLivePhotoRequestOptions()
            options.deliveryMode = .highQualityFormat
            options.isNetworkAccessAllowed = allowCloud
            if allowCloud {
                options.progressHandler = { value, _, _, _ in
                    Task { @MainActor in cloudProgress = value }
                }
            }
            let stream = AsyncStream<PHLivePhoto> { continuation in
                let request = PhoneMedia.manager.requestLivePhoto(for: asset, targetSize: CGSize(width: 1920, height: 1920),
                                                                  contentMode: .aspectFit, options: options) { value, info in
                    if (info?[PHImageResultIsDegradedKey] as? Bool) == true { return }
                    if let value { continuation.yield(value) }
                    continuation.finish()
                }
                continuation.onTermination = { @Sendable reason in
                    if case .cancelled = reason { Task { @MainActor in PhoneMedia.manager.cancelImageRequest(request) } }
                }
            }
            for await result in stream { cloudProgress = nil; photo = result; return }
            cloudProgress = nil
            failed = true
        }
    }

    private struct LiveView: UIViewRepresentable {
        let photo: PHLivePhoto
        func makeUIView(context: Context) -> PHLivePhotoView {
            let view = PHLivePhotoView()
            view.contentMode = .scaleAspectFit
            view.livePhoto = photo
            view.startPlayback(with: .full)
            return view
        }
        func updateUIView(_ view: PHLivePhotoView, context: Context) {}
        static func dismantleUIView(_ view: PHLivePhotoView, coordinator: ()) { view.stopPlayback() }
    }
}

struct PhotoDetails: View {
    struct Detail: Decodable {
        var width: Int?
        var height: Int?
        var cameraModel: String?
        var lensModel: String?
        var focalLength: String?
        var shutterSpeed: String?
        var aperture: String?
        var iso: Int?
        var notes: String?
        var rating: Int?
        var tags: [MediaTag]?
        var estimatedDate: CaptureEstimate?
        var estimateBasis: String?
        var hasOriginalBackup: Bool?
        var colorSpace: String?
        var bitDepth: Int?
        var hasGainMap: Bool?
        var isHDR: Bool?
        var formatLabel: String?
        mutating func update(_ info: CaptureInfo) {
            cameraModel = info.camera ?? cameraModel
            lensModel = info.lens ?? lensModel
            focalLength = info.focalLength ?? focalLength
            shutterSpeed = info.shutter ?? shutterSpeed
            aperture = info.aperture ?? aperture
            iso = info.iso ?? iso
            colorSpace = info.colorSpace ?? colorSpace
            bitDepth = info.bitDepth ?? bitDepth
            if info.hasGainMap { hasGainMap = true }
            formatLabel = info.formatLabel ?? formatLabel
        }
        var gpsLat: Double?
        var gpsLng: Double?
    }
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    let item: GalleryItem
    @State private var detail = Detail()
    @State private var name: String?
    @State private var bytes: Int64?
    @State private var sizeHint = "计算中"
    @State private var showingStatus = false
    @State private var editingNotes = false
    @State private var editingTags = false
    @State private var editingDate = false
    @State private var savingMeta = false
    @State private var metaRefresh = 0
    @State private var metaNotice: String?
    @State private var histogram: HistogramData?
    private var status: LibrarySignal { store.signal(item, work: work) }
    private var canEditNAS: Bool { item.remote != nil && store.api != nil && !store.offline }
    private var canEditDate: Bool { canEditNAS || (item.local != nil && store.canRead) }

    private var statusValue: some View {
        HStack(spacing: 5) {
            StatusGlyph(state: status)
            Text(status.rawValue).multilineTextAlignment(.leading)
            Image(systemName: "chevron.forward").font(.caption)
        }.foregroundStyle(.secondary)
    }

    var body: some View {
        List {
            Section {
                if let name = name ?? item.remote?.filename {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(name)
                            .font(.headline)
                            .lineLimit(2)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                        if (item.rawBadge ?? detail.formatLabel) != nil || item.isHDR || detail.isHDR == true || detail.hasGainMap == true {
                            HStack(spacing: 6) {
                                if let badge = item.rawBadge ?? detail.formatLabel {
                                    Text(badge).font(.caption2.bold())
                                        .padding(.horizontal, 6).padding(.vertical, 2)
                                        .background(.secondary.opacity(0.16), in: Capsule())
                                }
                                if item.isHDR || detail.isHDR == true || detail.hasGainMap == true {
                                    Text("HDR").font(.caption2.bold())
                                        .padding(.horizontal, 6).padding(.vertical, 2)
                                        .background(.yellow.opacity(0.22), in: Capsule())
                                }
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
            if let lat = item.local?.latitude ?? detail.gpsLat, let lng = item.local?.longitude ?? detail.gpsLng {
                Section("拍摄地点") {
                    PlacePreview(lat:lat,lng:lng,title:item.remote?.locationName)
                }
            }
            Section("收藏状态") {
                if let local = item.local {
                    let state = store.local.first { $0.id == local.id }?.favorite ?? local.favorite
                    LabeledContent("本机", value: state ? "已收藏" : "未收藏")
                }
                if let remote = item.remote {
                    let pending = store.favorites.changes.desired(remote) != nil
                    let value = store.favorites.value(remote, sync: store.sync)
                    LabeledContent("NAS", value: (value ? "已收藏" : "未收藏") + (pending ? " · 待同步" : ""))
                    if pending {
                        Button("重试同步收藏") { Task { await store.favorites.flush(store) } }
                            .disabled(store.offline || store.favorites.sending)
                    }
                }
            }
            if canEditNAS {
                Section("评分、备注与标签") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("评分")
                        StarRatingControl(rating: detail.rating ?? 0, disabled: savingMeta) { next in
                            Task { await saveRating(next) }
                        }
                    }
                    Button { editingNotes = true } label: {
                        HStack(alignment: .top) {
                            Text("备注").foregroundStyle(.primary)
                            Spacer(minLength: 12)
                            Text((detail.notes ?? "").isEmpty ? "添加备注…" : (detail.notes ?? ""))
                                .foregroundStyle((detail.notes ?? "").isEmpty ? .tertiary : .secondary)
                                .multilineTextAlignment(.trailing)
                                .lineLimit(3)
                        }
                    }
                    Button { editingTags = true } label: {
                        HStack(alignment: .top) {
                            Text("标签").foregroundStyle(.primary)
                            Spacer(minLength: 12)
                            let tagList = detail.tags ?? []
                            if tagList.isEmpty {
                                Text("添加标签…").foregroundStyle(.tertiary)
                            } else {
                                Text(tagList.map(\.path).joined(separator: "、"))
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.trailing)
                                    .lineLimit(2)
                            }
                        }
                    }
                    if let metaNotice {
                        Text(metaNotice).font(.footnote).foregroundStyle(.orange)
                    }
                }
            }
            if let histogram, !item.video {
                Section("色彩直方图") {
                    RGBHistogramView(data: histogram)
                        .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))
                }
            }
            Section("详细信息") {
                HStack(alignment: .center, spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("拍摄时间")
                        Text(item.date == .distantPast ? "未知" : item.date.formatted(date: .numeric, time: .shortened))
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                        if let est = detail.estimatedDate ?? item.remote?.estimatedDate {
                            Text("估算年代：" + WallDate.title(est.key) + (detail.estimateBasis.map { " · " + $0 } ?? ""))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 4)
                    if canEditDate {
                        Button("修改") { editingDate = true }
                            .font(.caption.weight(.medium))
                            .buttonStyle(.bordered)
                    }
                }
                if let w = detail.width, let h = detail.height { LabeledContent("尺寸", value: "\(w) × \(h)") }
                if let spec = formatSpec { LabeledContent("格式与色域", value: spec) }
                if let camera = detail.cameraModel { LabeledContent("设备", value: camera) }
                if let lens = detail.lensModel { LabeledContent("镜头", value: lens) }
                if let focal = detail.focalLength { LabeledContent("焦距", value: focal) }
                if let aperture = detail.aperture { LabeledContent("光圈", value: aperture) }
                if let shutter = detail.shutterSpeed { LabeledContent("快门", value: shutter) }
                if let iso = detail.iso { LabeledContent("ISO", value: String(iso)) }
                if let location = item.remote?.locationName { LabeledContent("地点", value: location) }
                else if let lat = detail.gpsLat, let lng = detail.gpsLng {
                    LabeledContent("位置", value: String(format: "%.4f, %.4f", lat, lng))
                }
                LabeledContent(item.live ? "静态原件" : "文件大小", value: (bytes ?? item.remote?.fileSize).map(formatByteSize) ?? sizeHint)
                Button { showingStatus = true } label: {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) {
                            Text("照片状态").fixedSize()
                            Spacer(minLength: 4)
                            statusValue.fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            Text("照片状态")
                            statusValue
                        }
                    }.accessibilityElement(children: .ignore)
                        .accessibilityLabel("照片状态").accessibilityValue(status.rawValue)
                }.sheet(isPresented: $showingStatus) { StatusSheet(item: item) }
            }
        }
        .sheet(isPresented: $editingNotes) {
            PhotoNotesSheet(text: detail.notes ?? "", saving: savingMeta) { value in
                await saveNotes(value)
            }
        }
        .sheet(isPresented: $editingTags) {
            if let remote = item.remote {
                TagPickerSheet(targets: [remote], selectedPaths: Set((detail.tags ?? []).map(\.path))) { _ in
                    metaRefresh += 1
                }
            }
        }
        .sheet(isPresented: $editingDate) {
            SingleDateEditorSheet(
                item: item,
                initialEstimate: detail.estimatedDate ?? item.remote?.estimatedDate,
                initialBasis: detail.estimateBasis
            ) {
                metaRefresh += 1
            }
        }
        .task(id: "\(item.id)-\(metaRefresh)") {
            if let remote = item.remote, let api = store.api, !store.offline {
                do { detail = try await api.get("media/\(remote.id)") }
                catch { await store.handle(error, scope: api.session.scope) }
            }
            if let remote = item.remote, !item.video, let api = store.api,
               let file = await OfflineFiles.shared.file(remote, session: api.session) {
                let metadata = await Task.detached { CaptureInfo(CGImageSourceCreateWithURL(file as CFURL, nil)) }.value
                if !Task.isCancelled { detail.update(metadata) }
            }
            guard let local = item.local else { sizeHint = "未知"; return }
            let authorization = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            guard authorization == .authorized || authorization == .limited,
                  let asset = PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).firstObject else {
                sizeHint = "暂无权限"
                return
            }
            detail.width = asset.pixelWidth
            detail.height = asset.pixelHeight
            detail.gpsLat = asset.location?.coordinate.latitude
            detail.gpsLng = asset.location?.coordinate.longitude
            guard let resource = PHAssetResource.assetResources(for: asset).first(where: { $0.type == (local.video ? .video : .photo) }) else {
                sizeHint = "未知"; return
            }
            name = UploadModel.resourceFilename(resource)
            if !local.video {
                let opts = PHImageRequestOptions()
                opts.isNetworkAccessAllowed = false
                opts.version = .original
                let metadata: (Int, CaptureInfo)? = await withCheckedContinuation { continuation in
                    PhoneMedia.manager.requestImageDataAndOrientation(for: asset, options: opts) { data, _, _, _ in
                        guard let data else { continuation.resume(returning: nil); return }
                        let source = CGImageSourceCreateWithData(data as CFData, nil)
                        continuation.resume(returning: (data.count, CaptureInfo(source)))
                    }
                }
                if let metadata { bytes = Int64(metadata.0); detail.update(metadata.1) }
            } else if item.remote == nil {
                let options = PHVideoRequestOptions()
                options.version = .original
                options.isNetworkAccessAllowed = false
                bytes = await withCheckedContinuation { continuation in
                    PhoneMedia.manager.requestAVAsset(forVideo: asset, options: options) { asset, _, _ in
                        let size = (asset as? AVURLAsset).flatMap { try? $0.url.resourceValues(forKeys: [.fileSizeKey]).fileSize }
                        continuation.resume(returning: size.map(Int64.init))
                    }
                }
            }
            sizeHint = "本机原件不可用"
        }
        .task(id: item.revision) {
            guard !item.video else { histogram = nil; return }
            let scope = store.visibleScope
            var sample: UIImage?
            let smallKey = ThumbnailMemoryCache.shared.key(item: item, scope: scope, large: false, cover: false)
            let coverKey = ThumbnailMemoryCache.shared.key(item: item, scope: scope, large: false, cover: true)
            sample = ThumbnailMemoryCache.shared.image(for: coverKey) ?? ThumbnailMemoryCache.shared.image(for: smallKey)
            if sample == nil, let local = item.local {
                sample = await PhoneMedia.image(id: local.id, large: false, cover: false)
            }
            if sample == nil, let remote = item.remote, let cache = store.cache,
               let cachedData = await cache.read(remote.revision) {
                sample = await ThumbnailMemoryCache.decode(cachedData)
            }
            guard let sample, !Task.isCancelled else { return }
            let computed = await Task.detached(priority: .utility) {
                HistogramData.compute(image: sample, maxEdge: 192)
            }.value
            if !Task.isCancelled { histogram = computed }
        }
    }

    private var formatSpec: String? {
        var parts = [String]()
        if let badge = item.rawBadge ?? detail.formatLabel { parts.append(badge) }
        if let cs = detail.colorSpace { parts.append(cs) }
        if let depth = detail.bitDepth { parts.append("\(depth)-bit") }
        if detail.hasGainMap == true { parts.append("HDR Gain Map") }
        else if item.isHDR || detail.isHDR == true { parts.append("HDR") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func saveRating(_ value: Int) async {
        guard let remote = item.remote, let api = store.api, !store.offline else { return }
        savingMeta = true
        metaNotice = nil
        defer { savingMeta = false }
        do {
            try await api.updateMetadata(remote.id, patch: MediaMetadataPatch(rating: value, expectedSourceVersion: remote.sourceVersion))
            guard api.matchesAccess(store.api) else { return }
            detail.rating = value
        } catch {
            metaNotice = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func saveNotes(_ value: String) async -> String? {
        guard let remote = item.remote, let api = store.api, !store.offline else { return "当前未连接 NAS。" }
        savingMeta = true
        defer { savingMeta = false }
        do {
            let trimmed = value.isEmpty ? nil : value
            try await api.updateMetadata(remote.id, patch: MediaMetadataPatch(notes: .some(trimmed), expectedSourceVersion: remote.sourceVersion))
            guard api.matchesAccess(store.api) else { return "相册会话已变化。" }
            detail.notes = trimmed
            return nil
        } catch {
            await store.handle(error, scope: api.session.scope)
            return error.localizedDescription
        }
    }
}

extension GalleryStore {
    func saveOriginal(_ photo: RemotePhoto, api: GalleryAPI,
                      progress: @escaping ResourceProgress.Handler,
                      willCommit: @MainActor () throws -> Void) async throws -> Int64 {
            let directory = try mediaDirectory()
            defer { try? FileManager.default.removeItem(at: directory) }
            var asset = photo
            if photo.identity == nil {
                guard let checked = try await api.verifyIdentity(photo),
                      checked.mediaType == photo.mediaType && checked.hasLivePhoto == photo.hasLivePhoto
                else { throw GalleryError.mismatch }
                asset = checked
            }
            let primary = try await api.original(asset, motion: false, directory: directory, progress: progress)
            let pair = photo.hasLivePhoto ? try await api.original(asset, motion: true, directory: directory) { received, total in
                progress(photo.fileSize + received, photo.fileSize + total)
            } : nil
            guard self.api?.session.scope == api.session.scope, api.session.expires > Date() else { throw GalleryError.expired }
            let bytes = photo.fileSize + Int64((try pair?.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            try Task.checkCancellation()
            try willCommit()
            let identifier = OSAllocatedUnfairLock<String?>(initialState: nil)
            try await PHPhotoLibrary.shared().performChanges {
                let request = PHAssetCreationRequest.forAsset()
                let createdID = request.placeholderForCreatedAsset?.localIdentifier
                identifier.withLock { $0 = createdID }
                request.creationDate = photo.date
                let options = PHAssetResourceCreationOptions()
                options.originalFilename = (photo.filename as NSString).lastPathComponent
                request.addResource(with: photo.mediaType == "video" ? .video : .photo, fileURL: primary, options: options)
                if let pair { request.addResource(with: .pairedVideo, fileURL: pair, options: nil) }
            }
            if let id = identifier.withLock({ $0 }) {
                await indexRestored(id, expected: asset)
            }
            return bytes
    }
}
