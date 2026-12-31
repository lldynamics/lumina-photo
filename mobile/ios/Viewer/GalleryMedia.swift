import SwiftUI
import MapKit
import Photos
import PhotosUI
import ImageIO
import AVKit
import os

@MainActor
enum PhoneMedia {
    static let manager = PHCachingImageManager()
    private static let assetCache: NSCache<NSString, PHAsset> = {
        let cache = NSCache<NSString, PHAsset>()
        cache.countLimit = 4000
        return cache
    }()

    static func invalidateAssets() {
        assetCache.removeAllObjects()
    }

    static func resolveAsset(id: String, preloaded: PHAsset? = nil) -> PHAsset? {
        if let preloaded {
            assetCache.setObject(preloaded, forKey: id as NSString)
            return preloaded
        }
        if let cached = assetCache.object(forKey: id as NSString) { return cached }
        guard let fetched = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { return nil }
        assetCache.setObject(fetched, forKey: id as NSString)
        return fetched
    }

    static func image(id: String, large: Bool, cover: Bool, allowNetwork: Bool = false,
                      smallSize: CGFloat = 360, asset preloaded: PHAsset? = nil,
                      progress: (@Sendable (Double) -> Void)? = nil) async -> UIImage? {
        guard let asset = resolveAsset(id: id, preloaded: preloaded) else { return nil }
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

    static func player(id: String, allowNetwork: Bool = false, asset preloaded: PHAsset? = nil,
                       progress: (@Sendable (Double) -> Void)? = nil) async -> AVPlayerItem? {
        guard let asset = resolveAsset(id: id, preloaded: preloaded) else { return nil }
        let options = PHVideoRequestOptions()
        options.isNetworkAccessAllowed = allowNetwork
        if allowNetwork, let progress {
            options.progressHandler = { value, _, _, _ in progress(value) }
        }
        let stream = AsyncStream<AVPlayerItem> { continuation in
            let request = manager.requestPlayerItem(forVideo: asset, options: options) { item, _ in
                if let item { continuation.yield(item) }
                continuation.finish()
            }
            continuation.onTermination = { @Sendable reason in
                if case .cancelled = reason { Task { @MainActor in manager.cancelImageRequest(request) } }
            }
        }
        for await item in stream { return item }
        return nil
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
        // Instant placeholder from hot grid/cover RAM cache so opening a photo never flashes black.
        if let local = item.local, let hotLocal = LargePreviewPool.shared.cachedLocal(local) {
            return hotLocal
        }
        if let remote = item.remote, let api = store.api,
           let hotLarge = LargePreviewPool.shared.cached(remote, api: api) {
            return hotLarge
        }
        let smKey = ThumbnailMemoryCache.shared.key(item: item, scope: store.visibleScope, large: false, cover: false)
        if let hotSm = ThumbnailMemoryCache.shared.image(for: smKey) { return hotSm }
        let cvKey = ThumbnailMemoryCache.shared.key(item: item, scope: store.visibleScope, large: false, cover: true)
        return ThumbnailMemoryCache.shared.image(for: cvKey)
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
                              isActive: active,
                              hdrDisplay: hdrDisplay)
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
                Color(uiColor: .secondarySystemFill)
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
        guard let edit = Adjustments.fastRead(item, store.visibleScope) else { return }
        let result = try? await PictureRenderer.shared.render(base, edit: edit)
        if !Task.isCancelled { adjusted = result }
    }

    private func loadImage() async {
        let memKey = memoryKey
        if large, let local = item.local, let hotLocal = LargePreviewPool.shared.cachedLocal(local) {
            image = hotLocal
            failed = false
            return
        }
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
        let generation = store.localGeneration
        if let local = item.local,
           let result = await PhoneMedia.image(id: local.id, large: large, cover: cover, allowNetwork: allowNet,
                                               asset: store.localAsset(for: local.id), progress: progressCallback) {
            if generation != store.localGeneration {
                guard let index = store.localOffsets?[local.id], store.local.indices.contains(index),
                      store.local[index].modified == local.modified else { return }
            }
            if !Task.isCancelled, store.canRead {
                cloudProgress = nil
                image = result
                if large { LargePreviewPool.shared.storeLocal(result, photo: local) }
                else { ThumbnailMemoryCache.shared.insert(result, for: memKey) }
            }
            return
        }
        cloudProgress = nil
        guard !Task.isCancelled, let photo = item.remote, let api = store.api, let cache = store.cache else {
            failed = image == nil
            return
        }
        if let saved = store.offlinePreview(photo) {
            let thumb = await OfflineFiles.shared.file(saved, session: api.session, thumbnail: true)
            let origFile = photo.mediaType != "video" ? await OfflineFiles.shared.file(saved, session: api.session) : nil
            if let file = large ? origFile ?? thumb : thumb ?? origFile {
                let isAnimatedExt = ["gif", "webp"].contains((photo.filename as NSString).pathExtension.lowercased())
                let result = await Task.detached(priority: .userInitiated) { [large, cover, isAnimatedExt] () -> UIImage? in
                    if large {
                        if isAnimatedExt, let src = CGImageSourceCreateWithURL(file as CFURL, nil),
                           CGImageSourceGetCount(src) > 1,
                           let anim = ThumbnailMemoryCache.decodeAnimated(source: src) {
                            return anim
                        }
                        var cfg = UIImageReader.Configuration()
                        cfg.prefersHighDynamicRange = true
                        if let hdr = UIImageReader(configuration: cfg).image(contentsOf: file),
                           hdr.size.width > 0 && hdr.size.height > 0 {
                            return hdr
                        }
                    }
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
                guard !Task.isCancelled, !api.session.isLocked, api.matchesAccess(store.api) else { return }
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
                let picture = try await LargePreviewPool.shared.picture(photo, api: api, diskCache: cache)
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
                      let picture = await ThumbnailMemoryCache.decode(data, maxPixelSize: cover ? 900 : 420),
                      !Task.isCancelled, api.matchesAccess(store.api) else {
                    failed = image == nil
                    return
                }
                image = picture
                if !large {
                    ThumbnailMemoryCache.shared.insert(picture, for: memKey)
                    if persistAllowed {
                        Task.detached(priority: .utility) { await cache.store(data, key: key) }
                    }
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

private let cleanGalleryTempOnce: Void = {
    let fm = FileManager.default
    let candidates = ((try? fm.contentsOfDirectory(at: fm.temporaryDirectory,
                                                   includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey])) ?? [])
        .filter { dir in
            guard dir.lastPathComponent.hasPrefix("lumina-gallery-"),
                  UUID(uuidString: String(dir.lastPathComponent.dropFirst("lumina-gallery-".count))) != nil,
                  let info = try? dir.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                  info.isDirectory == true, info.isSymbolicLink == false else { return false }
            return true
        }
    guard !candidates.isEmpty else { return }
    Task.detached(priority: .utility) {
        for dir in candidates { try? FileManager.default.removeItem(at: dir) }
    }
}()

func cleanInterruptedGalleryTemp() { _ = cleanGalleryTempOnce }

func mediaDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appending(path: "lumina-gallery-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    return directory
}
