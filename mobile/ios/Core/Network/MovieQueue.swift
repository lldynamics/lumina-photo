import AVFoundation
import CryptoKit
import Foundation
import Network
import os

// AVPlayerItem reads a finite duration for FFmpeg's empty-moov MP4. Queue a
// longer view of the same file, already positioned at the old end. Keep at
// most one future item plus the latest snapshot while the user pauses.
@MainActor
final class MovieQueue {
    let player = AVQueuePlayer()
    private var pending: AVPlayerItem?
    private var boundary = CMTime.zero
    private(set) var received = 0.0
    private(set) var finished = false
    var failure: Error?
    private var started = false
    private let url: URL

    init(url: URL) {
        self.url = url
        player.actionAtItemEnd = .pause
    }

    var waitingForData: Bool {
        guard !finished, let current = player.currentItem, player.items().count == 1 else { return false }
        return current.status == .readyToPlay && current.currentTime().seconds >= boundary.seconds - 0.02
    }

    func append(final: Bool) async throws {
        let asset = AVURLAsset(url: url)
        let duration = try await asset.load(.duration)
        try Task.checkCancellation()
        guard duration.seconds.isFinite, duration.seconds > 0 else { throw GalleryError.invalid }
        finished = final
        if duration.seconds > received {
            received = duration.seconds
            pending = AVPlayerItem(asset: asset)
        }
        advance()
    }

    func advance() {
        let items = player.items()
        guard items.count < 2 else { return }
        player.actionAtItemEnd = .pause
        guard let next = pending else { return }
        pending = nil
        let previous = items.first
        let ended = started && (previous == nil || (player.rate == 0 && player.currentTime().seconds >= boundary.seconds - 0.02))
        if started {
            next.seek(to: boundary, toleranceBefore: .zero, toleranceAfter: .zero, completionHandler: nil)
        }
        boundary = CMTime(seconds: received, preferredTimescale: 60_000)
        player.insert(next, after: previous)
        if previous != nil {
            if ended { player.advanceToNextItem() }
            else { player.actionAtItemEnd = .advance }
        }
        if !started || ended { player.playImmediately(atRate: player.defaultRate) }
        started = true
    }
}

// Only validated Live Photo movies enter this short-lived memory cache.
// Per-playback files still belong to their individual temporary directories.
@MainActor
final class LiveMotionCache {
    private struct Key: Hashable {
        let scope: UUID
        let access: UUID
        let id: Int
        let library: Int?
        let revision: String
        let version: String?
    }
    private struct Entry {
        let data: Data
        let expiry: ContinuousClock.Instant
    }
    private var entries = [Key: Entry]()
    private var generation = UUID()
    private var eviction: Task<Void, Never>?
    private let limit: Int
    private let lifetime: Duration

    init(limit: Int = 24 * 1024 * 1024, lifetime: Duration = .seconds(60)) {
        self.limit = limit
        self.lifetime = lifetime
    }

    func clear() {
        generation = UUID()
        eviction?.cancel()
        eviction = nil
        entries.removeAll()
    }

    private func key(_ photo: RemotePhoto, api: GalleryAPI) -> Key? {
        guard !api.session.isLocked, api.unlockCookie == nil, photo.identity != nil,
              photo.hasLivePhoto, photo.deletedAt == nil else { return nil }
        return Key(scope: api.session.scope, access: api.unlockEpoch, id: photo.id,
                   library: photo.libraryId, revision: photo.revision, version: photo.sourceVersion)
    }

    private func expire() {
        entries = entries.filter { $0.value.expiry > .now }
        eviction?.cancel()
        if let next = entries.values.map(\.expiry).min() {
            eviction = Task { [weak self] in
                do { try await Task.sleep(until: next, clock: .continuous) } catch { return }
                self?.expire()
            }
        }
    }

    private nonisolated static func read(_ file: URL, limit: Int) async throws -> Data? {
        guard let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize,
              size > 0, size <= limit else { return nil }
        return try Data(contentsOf: file)
    }

    private nonisolated static func restore(_ data: Data, to url: URL, photo: RemotePhoto) async throws {
        try Task.checkCancellation()
        try data.write(to: url, options: .withoutOverwriting)
        try GalleryAPI.validate(url, photo: photo, motion: true)
    }

    func file(_ selected: RemotePhoto, api: GalleryAPI, directory: URL, progress: ResourceProgress.Handler?,
              current: () -> Bool) async throws -> URL {
        let ticket = generation
        guard current(), !api.session.isLocked else { throw GalleryError.expired }
        let photo: RemotePhoto
        if selected.identity != nil { photo = selected }
        else if let fresh = try await api.verifyIdentity(selected) { photo = fresh }
        else { throw GalleryError.mismatch }
        try Task.checkCancellation()
        guard current(), !api.session.isLocked else { throw GalleryError.expired }
        let identifier = key(photo, api: api)
        if let identifier, let cached = entries[identifier], cached.expiry > .now {
            let url = directory.appending(path: "motion.mov")
            try await Self.restore(cached.data, to: url, photo: photo)
            try Task.checkCancellation()
            guard current(), !api.session.isLocked else { throw GalleryError.expired }
            return url
        }
        let file = try await api.original(photo, motion: true, directory: directory, progress: progress)
        let data = identifier == nil ? nil : try? await Self.read(file, limit: limit)
        try Task.checkCancellation()
        guard current(), !api.session.isLocked else { throw GalleryError.expired }
        if let identifier, let data, ticket == generation {
            entries[identifier] = Entry(data: data, expiry: .now + lifetime)
            while entries.count > 3 || entries.values.reduce(0, { $0 + $1.data.count }) > limit {
                guard let oldest = entries.min(by: { $0.value.expiry < $1.value.expiry }) else { break }
                entries[oldest.key] = nil
            }
            expire()
        }
        return file
    }
}
