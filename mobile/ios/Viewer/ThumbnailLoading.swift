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
    private let coverCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 32 * 1024 * 1024
        c.countLimit = 120
        return c
    }()
    private var warningTask: Task<Void, Never>?

    private init() {
        warningTask = Task { @MainActor [weak self] in
            for await _ in NotificationCenter.default.notifications(named: UIApplication.didReceiveMemoryWarningNotification) {
                self?.clearAll()
                GalleryStore.shared.motionCache.clear()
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

    private func isCoverKey(_ key: String) -> Bool {
        key.contains("|cv|")
    }

    func image(for key: String) -> UIImage? {
        (isCoverKey(key) ? coverCache : cache).object(forKey: key as NSString)
    }

    func insert(_ image: UIImage, for key: String) {
        let cost: Int
        if let cg = image.cgImage {
            cost = max(1, cg.bytesPerRow * cg.height)
        } else {
            cost = max(1, Int(image.size.width * image.scale * image.size.height * image.scale * 4))
        }
        (isCoverKey(key) ? coverCache : cache).setObject(image, forKey: key as NSString, cost: cost)
    }

    func clearAll() {
        cache.removeAllObjects()
        coverCache.removeAllObjects()
        LargePreviewPool.shared.clear()
    }

    nonisolated static func decodeAnimated(source: CGImageSource, maxPixelSize: Int = 1600) -> UIImage? {
        let count = CGImageSourceGetCount(source)
        guard count > 1 else { return nil }
        let limit = min(count, 120)
        var frames = [UIImage]()
        frames.reserveCapacity(limit)
        var totalDuration = 0.0
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            kCGImageSourceShouldCacheImmediately: true
        ]
        for idx in 0..<limit {
            guard let cg = CGImageSourceCreateThumbnailAtIndex(source, idx, options as CFDictionary) else { continue }
            var delay = 0.1
            if let props = CGImageSourceCopyPropertiesAtIndex(source, idx, nil) as? [CFString: Any] {
                if let gif = props[kCGImagePropertyGIFDictionary] as? [CFString: Any] {
                    delay = (gif[kCGImagePropertyGIFUnclampedDelayTime] as? Double)
                        ?? (gif[kCGImagePropertyGIFDelayTime] as? Double) ?? 0.1
                } else if let webp = props[kCGImagePropertyWebPDictionary] as? [CFString: Any] {
                    delay = (webp[kCGImagePropertyWebPUnclampedDelayTime] as? Double)
                        ?? (webp[kCGImagePropertyWebPDelayTime] as? Double) ?? 0.1
                }
            }
            if delay < 0.02 { delay = 0.1 }
            totalDuration += delay
            frames.append(UIImage(cgImage: cg))
        }
        guard frames.count > 1 else { return frames.first }
        return UIImage.animatedImage(with: frames, duration: max(0.1, totalDuration))
    }

    nonisolated static func decode(_ data: Data, hdr: Bool = false, animated: Bool = false, maxPixelSize: CGFloat? = nil) async -> UIImage? {
        await Task.detached(priority: .userInitiated) {
            if animated, let src = CGImageSourceCreateWithData(data as CFData, nil),
               CGImageSourceGetCount(src) > 1,
               let anim = decodeAnimated(source: src) {
                return anim
            }
            if hdr {
                var cfg = UIImageReader.Configuration()
                cfg.prefersHighDynamicRange = true
                if let decoded = UIImageReader(configuration: cfg).image(data: data),
                   decoded.size.width > 0 && decoded.size.height > 0 {
                    return decoded
                }
            }
            if let maxPixelSize, let src = CGImageSourceCreateWithData(data as CFData, nil) {
                let options: [CFString: Any] = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
                    kCGImageSourceShouldCacheImmediately: true
                ]
                if let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, options as CFDictionary) {
                    return UIImage(cgImage: cg)
                }
            }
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
        images.countLimit = 5
        images.totalCostLimit = 140 * 1_048_576
    }

    func clear() {
        images.removeAllObjects()
        for (_, job) in jobs.values { job.cancel() }
        jobs.removeAll()
        order.removeAll()
    }

    private func localKey(_ photo: LocalPhoto) -> NSString {
        "local:\(photo.id):\(photo.modified ?? 0)" as NSString
    }

    func cachedLocal(_ photo: LocalPhoto) -> UIImage? {
        images.object(forKey: localKey(photo))
    }

    func storeLocal(_ image: UIImage, photo: LocalPhoto) {
        let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        images.setObject(image, forKey: localKey(photo), cost: max(1, cost))
    }

    func cached(_ photo: RemotePhoto, api: GalleryAPI) -> UIImage? {
        let key = "\(api.session.scope)-\(api.unlockEpoch)-\(photo.id)-\(photo.revision)"
        return images.object(forKey: key as NSString)
    }

    func picture(_ photo: RemotePhoto, api: GalleryAPI, diskCache: GalleryCache? = nil) async throws -> UIImage {
        let key = "\(api.session.scope)-\(api.unlockEpoch)-\(photo.id)-\(photo.revision)"
        if let image = images.object(forKey: key as NSString) { return image }
        if let job = jobs[key] { return try await job.1.value }
        while order.count >= 5 { jobs.removeValue(forKey: order.removeFirst())?.1.cancel() }
        let token = UUID()
        let diskKey = "lg:" + photo.revision
        let isAnimatedExt = ["gif", "webp"].contains((photo.filename as NSString).pathExtension.lowercased())
        let task = Task { () throws -> UIImage in
            let data: Data
            let reusable: Bool
            if api.unlockCookie == nil, let diskCache, let hit = await diskCache.read(diskKey) {
                data = hit
                reusable = true
            } else {
                let fetched = try await api.thumbnailData(photo, large: true)
                data = fetched.0
                reusable = fetched.1
                if reusable, api.unlockCookie == nil, let diskCache {
                    await diskCache.store(data, key: diskKey)
                }
            }
            try Task.checkCancellation()
            guard let image = await ThumbnailMemoryCache.decode(data, hdr: true, animated: isAnimatedExt) else {
                throw GalleryError.invalid
            }
            try Task.checkCancellation()
            if reusable, api.unlockCookie == nil {
                let cost: Int
                if let cg = image.cgImage {
                    cost = max(1, cg.bytesPerRow * cg.height)
                } else {
                    cost = max(1, Int(image.size.width * image.scale * image.size.height * image.scale * 4))
                }
                images.setObject(image, forKey: key as NSString, cost: cost)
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

    private struct Key: Hashable {
        let scope: UUID
        let epoch: UUID
        let revision: String
    }

    private struct Waiter {
        let prefetch: Bool
        let continuation: CheckedContinuation<UIImage, Error>
    }

    private final class Request {
        let key: Key
        let photo: RemotePhoto
        var waiters = [UUID: Waiter]()
        var task: Task<Void, Never>?

        init(_ photo: RemotePhoto, key: Key) {
            self.photo = photo
            self.key = key
        }
    }

    // Keep the same request discoverable through dispatch, decode, cache writes
    // and single-image fallback. Only the waiting-to-dispatch bucket is drained.
    private var requests = [Key: Request]()
    private var pending = [UUID: [Int: Request]]()
    private var flushTasks = [UUID: Task<Void, Never>]()
    private var unsupportedScopes = Set<UUID>()

    func clear(scope: UUID) {
        for request in requests.values where request.key.scope == scope {
            let epoch = request.key.epoch
            flushTasks.removeValue(forKey: epoch)?.cancel()
            pending[epoch] = nil
            request.task?.cancel()
            finish(request, .failure(CancellationError()))
        }
        unsupportedScopes.remove(scope)
    }

    func fetch(_ photo: RemotePhoto, store: GalleryStore, api: GalleryAPI, prefetch: Bool = false) async throws -> UIImage {
        try Task.checkCancellation()
        guard canLoad(store, api) else { throw CancellationError() }
        let scope = api.session.scope
        let memKey = ThumbnailMemoryCache.shared.remoteSmallKey(photo: photo, scope: scope)
        if let cached = ThumbnailMemoryCache.shared.image(for: memKey) { return cached }
        let key = Key(scope: scope, epoch: api.unlockEpoch, revision: photo.revision)
        let id = UUID()
        let image = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UIImage, Error>) in
                let waiter = Waiter(prefetch: prefetch, continuation: continuation)
                if let existing = requests[key] {
                    existing.waiters[id] = waiter
                    return
                }
                let request = Request(photo, key: key)
                request.waiters[id] = waiter
                requests[key] = request
                if unsupportedScopes.contains(scope) {
                    // A parallel batch may have discovered an old server as
                    // this speculative group was starting. Never fan it out.
                    if prefetch { finish(request, .failure(CancellationError())) }
                    else { fetchSingle(request, store: store, api: api) }
                    return
                }
                // The wire format contains just an ID. Different revisions of
                // one ID must never share a response or overwrite a waiter.
                if pending[key.epoch]?[photo.id] != nil { flush(store: store, api: api) }
                pending[key.epoch, default: [:]][photo.id] = request
                if pending[key.epoch]?.count == 48 {
                    flush(store: store, api: api)
                } else if flushTasks[key.epoch] == nil {
                    flushTasks[key.epoch] = Task { @MainActor in
                        do { try await Task.sleep(for: .milliseconds(18)) } catch { return }
                        self.flush(store: store, api: api)
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in self.cancelWaiter(id, key: key) }
        }
        try Task.checkCancellation()
        guard canLoad(store, api) else { throw CancellationError() }
        return image
    }

    func prefetch(_ photos: [RemotePhoto], store: GalleryStore) async {
        guard let api = store.api, canLoad(store, api) else { return }
        let scope = api.session.scope
        let singles = unsupportedScopes.contains(scope)
        var seen = Set<String>(), needed = [RemotePhoto]()
        for photo in photos {
            guard !Task.isCancelled, self.canLoad(store, api) else { return }
            guard seen.insert(photo.revision).inserted, !store.hasOfflineCopy(photo) else { continue }
            let key = ThumbnailMemoryCache.shared.remoteSmallKey(photo: photo, scope: scope)
            guard ThumbnailMemoryCache.shared.image(for: key) == nil else { continue }
            // An on-screen cell reads and decodes its own disk hit. Speculative
            // work should neither read the whole file nor request another copy.
            if store.cacheEnabled, let cache = store.cache, await cache.hasPreview(photo.revision) { continue }
            needed.append(photo)
            if needed.count == (singles ? 8 : 48) { break }
        }
        if unsupportedScopes.contains(scope) {
            for photo in needed.prefix(8) {
                guard !Task.isCancelled, self.canLoad(store, api) else { return }
                _ = try? await fetch(photo, store: store, api: api)
            }
        } else {
            await withTaskGroup(of: Void.self) { group in
                for photo in needed {
                    group.addTask {
                        _ = try? await self.fetch(photo, store: store, api: api, prefetch: true)
                    }
                }
            }
        }
    }

    private func finish(_ request: Request, _ result: Result<UIImage, Error>) {
        guard requests[request.key] === request else { return }
        requests[request.key] = nil
        request.task = nil
        for waiter in request.waiters.values { waiter.continuation.resume(with: result) }
        request.waiters.removeAll()
    }

    private func cancelWaiter(_ id: UUID, key: Key) {
        guard let request = requests[key], let waiter = request.waiters.removeValue(forKey: id) else { return }
        waiter.continuation.resume(throwing: CancellationError())
        // Once sent, keep the in-flight result available to a cell that scrolls
        // into view, even if the original prefetch task was cancelled.
        if request.waiters.isEmpty && request.task == nil {
            pending[key.epoch]?[request.photo.id] = nil
            requests[key] = nil
            if pending[key.epoch]?.isEmpty == true {
                pending[key.epoch] = nil
                flushTasks.removeValue(forKey: key.epoch)?.cancel()
            }
        }
    }

    private func flush(store: GalleryStore, api: GalleryAPI) {
        let epoch = api.unlockEpoch
        flushTasks.removeValue(forKey: epoch)?.cancel()
        guard let batch = pending.removeValue(forKey: epoch), !batch.isEmpty else { return }
        let task = Task { @MainActor in
            do {
                guard !Task.isCancelled, self.canLoad(store, api) else { throw CancellationError() }
                let result = try await api.thumbnailBatch(Array(batch.keys))
                var decodeQueue = [(Int, Request, Data)]()
                for (id, request) in batch {
                    guard self.isCurrent(request, store: store, api: api) else { continue }
                    let entry = result.items[id]
                    if entry?.status == "denied" {
                        self.finish(request, .failure(GalleryError.access))
                    } else if let entry, entry.status == "ok" {
                        if let stamp = request.photo.mtimeMs, entry.mtimeMs != stamp {
                            self.finish(request, .failure(GalleryError.mismatch))
                            continue
                        }
                        if let data = entry.data {
                            decodeQueue.append((id, request, data))
                        } else {
                            self.finish(request, .failure(GalleryError.invalid))
                        }
                    } else {
                        self.fallback(request, store: store, api: api)
                    }
                }
                guard !decodeQueue.isEmpty else { return }
                let persist = result.persistAllowed && store.cacheEnabled
                let cache = persist ? store.cache : nil
                let requestsById = Dictionary(uniqueKeysWithValues: decodeQueue.map { ($0.0, $0.1) })
                let jobs = decodeQueue.map { ($0.0, $0.2) }
                let maxConcurrent = min(5, jobs.count)
                await withTaskGroup(of: (Int, UIImage?, Data).self) { group in
                    var nextIndex = 0
                    func enqueueNext() {
                        guard nextIndex < jobs.count else { return }
                        let (id, data) = jobs[nextIndex]
                        nextIndex += 1
                        group.addTask(priority: .userInitiated) {
                            let img = await ThumbnailMemoryCache.decode(data, maxPixelSize: 420)
                            return (id, img, data)
                        }
                    }
                    for _ in 0..<maxConcurrent { enqueueNext() }
                    for await (id, image, data) in group {
                        enqueueNext()
                        guard let request = requestsById[id], self.isCurrent(request, store: store, api: api) else { continue }
                        guard let image else {
                            self.finish(request, .failure(GalleryError.invalid))
                            continue
                        }
                        let key = ThumbnailMemoryCache.shared.remoteSmallKey(photo: request.photo, scope: request.key.scope)
                        ThumbnailMemoryCache.shared.insert(image, for: key)
                        self.finish(request, .success(image))
                        if let cache {
                            let rev = request.photo.revision
                            Task.detached(priority: .utility) { await cache.store(data, key: rev) }
                        }
                    }
                }
            } catch GalleryError.unavailable(404) {
                if !Task.isCancelled, self.canLoad(store, api) { self.unsupportedScopes.insert(api.session.scope) }
                for request in batch.values { self.fallback(request, store: store, api: api) }
            } catch {
                for request in batch.values { self.finish(request, .failure(error)) }
            }
        }
        for request in batch.values { request.task = task }
    }

    private func canLoad(_ store: GalleryStore, _ api: GalleryAPI) -> Bool {
        !store.offline && !api.session.isLocked && api.matchesAccess(store.api)
    }

    private func isCurrent(_ request: Request, store: GalleryStore, api: GalleryAPI) -> Bool {
        guard requests[request.key] === request else { return false }
        guard !Task.isCancelled, canLoad(store, api) else {
            finish(request, .failure(CancellationError()))
            return false
        }
        return true
    }

    private func fallback(_ request: Request, store: GalleryStore, api: GalleryAPI) {
        guard isCurrent(request, store: store, api: api) else { return }
        // Do not trigger server-side generation for an off-screen pending item.
        guard request.waiters.values.contains(where: { !$0.prefetch }) else {
            finish(request, .failure(CancellationError()))
            return
        }
        fetchSingle(request, store: store, api: api)
    }

    private func fetchSingle(_ request: Request, store: GalleryStore, api: GalleryAPI) {
        request.task = Task { @MainActor in
            do {
                guard self.isCurrent(request, store: store, api: api) else { return }
                let (data, persistAllowed) = try await api.thumbnailData(request.photo, large: false)
                await self.decode(data, persist: persistAllowed, request: request, store: store, api: api)
            } catch { self.finish(request, .failure(error)) }
        }
    }

    private func decode(_ data: Data?, persist: Bool, request: Request, store: GalleryStore, api: GalleryAPI) async {
        guard isCurrent(request, store: store, api: api) else { return }
        guard let data, let image = await ThumbnailMemoryCache.decode(data, maxPixelSize: 420) else {
            finish(request, .failure(GalleryError.invalid))
            return
        }
        guard isCurrent(request, store: store, api: api) else { return }
        let key = ThumbnailMemoryCache.shared.remoteSmallKey(photo: request.photo, scope: request.key.scope)
        ThumbnailMemoryCache.shared.insert(image, for: key)
        finish(request, .success(image))
        if persist && store.cacheEnabled, let cache = store.cache {
            let rev = request.photo.revision
            Task.detached(priority: .utility) { await cache.store(data, key: rev) }
        }
    }
}
