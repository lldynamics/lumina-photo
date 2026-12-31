import Foundation
import Observation
import Photos
import Vision
import CoreML
import UIKit
import os

private actor TopicAnalyzer {
    private let url = URL.cachesDirectory.appending(path: "LuminaTopics-v1.json")
    private struct Cache: Codable { let photos: [String: TopicRecord]; var petIndex: Bool }
    private var saved: [String: TopicRecord]?
    private var generation = 0
    private let manager = PHCachingImageManager()

    func restore(_ local: [LocalPhoto], token: Int) -> [String: TopicRecord] {
        guard !Task.isCancelled, token >= generation else { return [:] }
        generation = token
        let cache = saved ?? (try? JSONDecoder().decode(Cache.self, from: Data(contentsOf: url)).photos) ?? [:]
        var records = [String: TopicRecord]()
        for item in local where item.modified != nil {
            if let cached = cache[item.id], cached.applies(to: item) { records[item.id] = cached }
        }
        saved = records
        if records.count != cache.count { save() }
        return records
    }

    func clear(token: Int) {
        guard token >= generation else { return }
        generation = token
        saved = [:]
        save()
    }

    func commit(_ updates: [String: TopicRecord], token: Int) {
        guard token == generation else { return }
        saved?.merge(updates) { _, new in new }
        save()
    }

    private func save() {
        guard let records = saved else { return }
        if records.isEmpty { try? FileManager.default.removeItem(at: url); return }
        try? JSONEncoder().encode(Cache(photos: records, petIndex:true)).write(to: url, options: [.atomic,.completeFileProtection])
    }

    func analyze(_ photo: LocalPhoto) throws -> [SceneTopic] {
        try Task.checkCancellation()
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [photo.id], options: nil).firstObject,
              !asset.isHidden, asset.modificationDate?.timeIntervalSince1970 == photo.modified else { throw TransferError.changedAsset }
        // This synchronous PhotoKit request runs on the analyzer actor, never the UI actor.
        let options = PHImageRequestOptions()
        options.isSynchronous = true
        options.isNetworkAccessAllowed = false
        options.deliveryMode = .highQualityFormat
        options.resizeMode = .fast
        let box = OSAllocatedUnfairLock<UIImage?>(initialState: nil)
        manager.requestImage(for: asset, targetSize: CGSize(width: 512, height: 512), contentMode: .aspectFit, options: options) { @Sendable value, _ in
            box.withLock { $0 = value }
        }
        guard let image = box.withLock({ $0 }), let cg = image.cgImage else { throw TransferError.unavailable }
        let orientation: CGImagePropertyOrientation
        switch image.imageOrientation {
        case .left: orientation = .left
        case .right: orientation = .right
        case .down: orientation = .down
        case .upMirrored: orientation = .upMirrored
        case .leftMirrored: orientation = .leftMirrored
        case .rightMirrored: orientation = .rightMirrored
        case .downMirrored: orientation = .downMirrored
        default: orientation = .up
        }
        return try classify(cg, orientation: orientation)
    }

    func analyze(_ data: Data) throws -> [SceneTopic] {
        guard let cg = UIImage(data: data)?.cgImage else { throw GalleryError.invalid }
        return try classify(cg, orientation: .up)
    }

    #if targetEnvironment(simulator)
    private var baseline: [String: Float]?

    // Some simulator runtimes return the same scores for every input, even a blank frame.
    private func matchesBlank(_ labels: [(String, Float)]) -> Bool {
        if baseline == nil {
            guard let context = CGContext(data: nil, width: 256, height: 256, bitsPerComponent: 8, bytesPerRow: 0,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
                  let blank = context.makeImage(), let scores = try? predictions(blank, orientation: .up) else { return true }
            baseline = Dictionary(uniqueKeysWithValues: scores)
        }
        guard let baseline else { return false }
        return labels.prefix(8).allSatisfy { abs((baseline[$0.0] ?? -1) - $0.1) < 0.035 }
    }

    private func colorTheme(_ image: CGImage) throws -> SceneTopic {
        let side = 48
        var rgba = [UInt8](repeating: 0, count: side * side * 4)
        try rgba.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8,
                bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
            else { throw GalleryError.invalid }
            context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
        }
        var weights = [SceneTopic: Int]()
        for i in stride(from: 0, to: rgba.count, by: 4) {
            let r = Int(rgba[i]), g = Int(rgba[i+1]), b = Int(rgba[i+2])
            let chroma = max(r, g, b) - min(r, g, b)
            guard chroma > 30 else { continue }
            let hue: SceneTopic
            if g >= max(r, b) { hue = .green }
            else if b > r && g >= r { hue = .blue }
            else if b > g { hue = .pink }
            else { hue = .warm }
            weights[hue, default: 0] += chroma
        }
        guard weights.values.reduce(0, +) > side * side * 8 else { return .muted }
        return weights.max { $0.value < $1.value }?.key ?? .muted
    }
    #endif

    private func classify(_ image: CGImage, orientation: CGImagePropertyOrientation) throws -> [SceneTopic] {
        let labels = try predictions(image, orientation: orientation)
        #if targetEnvironment(simulator)
        if matchesBlank(labels) { return [try colorTheme(image)] }
        #endif
        return SceneTopic.classify(labels)
    }

    private func predictions(_ image: CGImage, orientation: CGImagePropertyOrientation) throws -> [(String, Float)] {
        try Task.checkCancellation()
        let request = VNClassifyImageRequest()
        #if targetEnvironment(simulator)
        request.regionOfInterest = CGRect(x: 0.01, y: 0.01, width: 0.98, height: 0.98)
        for device in try request.supportedComputeStageDevices[.main] ?? [] {
            if case .cpu = device {
                request.setComputeDevice(device, for: .main)
                break
            }
        }
        #endif
        try VNImageRequestHandler(cgImage: image, orientation: orientation).perform([request])
        return (request.results ?? []).map { ($0.identifier, $0.confidence) }
    }
}

struct TopicAlbum: Identifiable, Sendable {
    let topic: SceneTopic
    var id: String { topic.rawValue }
    let link: AlbumLink
    let cover: GalleryItem
}

@MainActor @Observable
final class VisionIndex {
    private let analyzer = TopicAnalyzer()
    private var revocation: Task<Void, Never>?
    private var remoteRecords = [String: [SceneTopic]]()
    private var scope: UUID?
    private var generation = 0
    var topics = [TopicAlbum]()
    var localTopics = [TopicAlbum]()
    var completed = 0
    var total = 0
    var skipped = 0
    var failed = 0
    var running = false
    var issue: String?
    var retry = 0
    var includeNAS = false

    func resetRemote(keepingPreference: Bool = false) {
        generation += 1
        remoteRecords.removeAll()
        topics = []
        if !keepingPreference { includeNAS = false }
        running = false
        scope = nil
    }

    func revokeLocal() {
        generation += 1
        topics = []
        running = false
        localTopics = []
        completed = 0; total = 0; skipped = 0; failed = 0; issue = nil
        // The analyzer serializes synchronous Vision work and disk writes. Drain
        // that queue and clear before a new grant can restore any old records.
        revocation = Task { [analyzer, token = generation] in await analyzer.clear(token: token) }
    }

    func rebuild(store: GalleryStore, enabled: Bool) async {
        generation += 1
        let token = generation
        let api = store.api
        if scope != store.visibleScope || !includeNAS {
            remoteRecords.removeAll()
            scope = store.visibleScope
        }
        running = false
        skipped = 0; failed = 0; completed = 0; issue = nil
        let local = store.local
        let remote = includeNAS && !store.offline && store.canSaveRemote ? store.remote : []
        await revocation?.value
        guard !Task.isCancelled, generation == token else { return }
        revocation = nil
        let cached = await analyzer.restore(local, token: token)
        guard !Task.isCancelled, generation == token else { return }
        if !enabled && cached.isEmpty && remoteRecords.isEmpty {
            topics = []; localTopics = []
            total = local.lazy.filter { !$0.video }.count + remote.lazy.filter { $0.mediaType != "video" }.count
            return
        }
        let rows = await Task.detached {
            GalleryItem.merged(local: local, remote: remote).filter { !$0.video && ($0.local != nil || $0.remote?.isMissing != true) }
        }.value
        guard !Task.isCancelled, generation == token else { return }
        var ids = [SceneTopic: [String]]()
        var localIDs = [SceneTopic: [String]]()
        var localCovers = [SceneTopic: GalleryItem]()
        var covers = [SceneTopic: GalleryItem]()
        var todo = [GalleryItem]()
        var retained = [String: [SceneTopic]]()
        func collect(_ item: GalleryItem, _ labels: [SceneTopic]) {
            for label in labels {
                ids[label, default: []].append(item.id)
                if includeNAS && item.local != nil {
                    localIDs[label, default: []].append(item.id)
                    if localCovers[label] == nil { localCovers[label] = item }
                }
                if covers[label] == nil { covers[label] = item }
            }
        }
        for item in rows {
            if let p = item.local, let record = cached[p.id] { collect(item, record.topics) }
            else if let p = item.remote, item.local == nil, let labels = remoteRecords[p.revision] {
                retained[p.revision] = labels
                collect(item, labels)
            } else { todo.append(item) }
        }
        remoteRecords = retained
        total = rows.count
        completed = total - todo.count
        func albums(_ ids: [SceneTopic: [String]], _ covers: [SceneTopic: GalleryItem]) -> [TopicAlbum] {
            SceneTopic.allCases.compactMap { topic in
                guard let members = ids[topic], let cover = covers[topic] else { return nil }
                let link = AlbumLink(id: "topic-" + topic.rawValue, title: topic.rawValue, count: members.count,
                                     symbol: topic.symbol, members: Set(members))
                return TopicAlbum(topic: topic, link: link, cover: cover)
            }
        }
        func publish() {
            topics = albums(ids, covers)
            localTopics = includeNAS ? albums(localIDs, localCovers) : topics
        }
        publish()
        guard enabled, !todo.isEmpty else { return }
        running = true
        defer { if generation == token { running = false } }
        var pending = [String: TopicRecord]()
        var nextUpdate = Date()
        for (offset, item) in todo.enumerated() {
            if Task.isCancelled || generation != token { break }
            do {
                let labels: [SceneTopic]
                if let p = item.local {
                    labels = try await analyzer.analyze(p)
                    guard generation == token else { return }
                    pending[p.id] = TopicRecord(stamp: p.modified, topics: labels)
                } else if let p = item.remote, let api, store.visibleScope == api.session.scope {
                    let (data, persist) = try await api.thumbnailData(p, large: false)
                    guard api.matchesAccess(store.api), generation == token else { return }
                    guard persist else { throw TransferError.unavailable }
                    labels = try await analyzer.analyze(data)
                    guard generation == token && api.matchesAccess(store.api) else { return }
                    remoteRecords[p.revision] = labels
                } else { throw TransferError.unavailable }
                collect(item, labels)
            } catch {
                if Task.isCancelled || generation != token { break }
                skipped += 1
                if case TransferError.unavailable = error {} else { failed += 1 }
                if let api { await store.handle(error, scope: api.session.scope) }
                if generation != token { return }
                issue = error.localizedDescription
            }
            if Date() >= nextUpdate || offset == todo.count - 1 {
                completed = total - todo.count + offset + 1
                publish()
                nextUpdate = Date().addingTimeInterval(1.5)
            }
            if !pending.isEmpty && (offset == 0 || (offset + 1).isMultiple(of: 512)) {
                await analyzer.commit(pending, token: token)
                pending.removeAll(keepingCapacity: true)
            }
        }
        if generation == token && !pending.isEmpty { await analyzer.commit(pending, token: token) }
    }
}
