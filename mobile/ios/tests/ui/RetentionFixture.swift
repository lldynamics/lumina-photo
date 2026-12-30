#if targetEnvironment(simulator)
import CryptoKit
import Photos
import UIKit

// Each run uses its own scope, generated original and isolated keychain service.
private struct RetentionFixture: View {
    let studio: Bool
    @State private var status = "准备临时离线相册"
    @State private var store: GalleryStore?
    @State private var item: GalleryItem?

    var body: some View {
        Group {
            if let store, let item, studio {
                PhotoStudio(item: item).environment(store)
            } else {
                Text(status).accessibilityIdentifier("fixture.retention")
            }
        }.task { await exercise() }
    }

    private func verifyThumbnails(_ library: GalleryStore, saved: RemotePhoto) async throws {
        let traffic = FixtureRequests.traffic, batch = ThumbnailBatchCoalescer.shared
        let photo = FixtureRequests.photo
        guard let api = library.api, let cache = library.cache else { throw GalleryError.login }
        await library.setCache(true)
        await cache.store(FixtureRequests.pixel, key: photo(701).revision)
        func timelineRow(missing: Bool) -> RemotePhoto {
            RemotePhoto(id: saved.id, filename: saved.filename, mediaType: saved.mediaType, takenAtTs: saved.takenAtTs,
                fileSize: saved.fileSize, mtimeMs: saved.mtimeMs, hasLivePhoto: saved.hasLivePhoto, isFavorite: saved.isFavorite,
                durationMs: saved.durationMs, locationName: nil, contentKey: nil, isMissing: missing,
                libraryId: saved.libraryId, sourceVersion: saved.sourceVersion)
        }
        var lazyRow = timelineRow(missing: false)
        guard library.offlinePreview(lazyRow)?.identity == saved.identity else { throw GalleryError.invalid }
        await batch.prefetch([saved, lazyRow, photo(701), photo(701)], store: library)
        for version in [nil, "", "new-scan"] {
            lazyRow.sourceVersion = version
            guard !library.hasOfflineCopy(lazyRow) else { throw GalleryError.mismatch }
        }
        guard !library.hasOfflineCopy(timelineRow(missing: true)) else { throw GalleryError.mismatch }
        guard traffic.count("batch") == 0 else { throw GalleryError.invalid }

        // Cancel one cell and the original prefetch while another cell needs the same image.
        let gate = traffic.hold("thumb-710")
        let warm = Task { await batch.prefetch([photo(710), photo(710)], store: library) }
        try await traffic.waitFor("thumb-710")
        let cell = Task { try await batch.fetch(photo(710), store: library, api: api) }
        let cancelled = Task { try await batch.fetch(photo(710), store: library, api: api) }
        try await Task.sleep(for: .milliseconds(45))
        cancelled.cancel()
        warm.cancel()
        gate.signal()
        await warm.value
        do { _ = try await cancelled.value; throw GalleryError.invalid } catch is CancellationError {}
        let image = try await cell.value
        guard image.size.width == 1, traffic.count("batch") == 1, traffic.count("thumb-710") == 1,
              await cache.hasPreview(photo(710).revision) else { throw GalleryError.invalid }
        ThumbnailMemoryCache.shared.clearAll()
        await batch.prefetch([photo(710)], store: library)
        guard traffic.count("batch") == 1 else { throw GalleryError.invalid }

        var nextScan = photo(711)
        nextScan.sourceVersion = String(repeating: "b", count: 64)
        await batch.prefetch([photo(711), nextScan], store: library)
        guard traffic.count("thumb-711") == 2, await cache.hasPreview(photo(711).revision),
              await cache.hasPreview(nextScan.revision) else { throw GalleryError.mismatch }

        await batch.prefetch([photo(712), photo(713), photo(714), photo(715)], store: library)
        guard traffic.count("/api/media/713/thumb/sm") == 0,
              !(await cache.hasPreview(photo(715).revision)) else { throw GalleryError.access }
        do { _ = try await batch.fetch(photo(712), store: library, api: api); throw GalleryError.invalid }
        catch GalleryError.access {}
        do { _ = try await batch.fetch(photo(714), store: library, api: api); throw GalleryError.invalid }
        catch GalleryError.mismatch {}
        _ = try await batch.fetch(photo(713), store: library, api: api)
        _ = try await batch.fetch(photo(717), store: library, api: api)
        guard traffic.count("/api/media/713/thumb/sm") == 1,
              traffic.count("/api/media/717/thumb/sm") == 1,
              traffic.count("/api/media/712/thumb/sm") == 0 else { throw GalleryError.access }

        // 719 is reserved for the old receiver's 404 fallback below.
        let disconnect = traffic.hold("thumb-721")
        let late = Task { try await batch.fetch(photo(721), store: library, api: api) }
        try await traffic.waitFor("thumb-721")
        library.offline = true
        library.offline = false
        disconnect.signal()
        do { _ = try await late.value; throw GalleryError.invalid } catch is CancellationError {}
        guard !(await cache.hasPreview(photo(721).revision)) else { throw GalleryError.invalid }
        _ = try await batch.fetch(photo(721), store: library, api: api)
        guard traffic.count("thumb-721") == 2 else { throw GalleryError.invalid }

        let lock = traffic.hold("thumb-716")
        let stale = Task { try await batch.fetch(photo(716), store: library, api: api) }
        try await traffic.waitFor("thumb-716")
        library.backgroundPrivacyLock()
        lock.signal()
        do { _ = try await stale.value; throw GalleryError.invalid } catch is CancellationError {}
        guard let current = library.api, !api.matchesAccess(current),
              !(await cache.hasPreview(photo(716).revision)) else { throw GalleryError.access }
        _ = try await batch.fetch(photo(716), store: library, api: current)
        guard traffic.count("thumb-716") == 2 else { throw GalleryError.access }
        library.offline = true
        await batch.prefetch([photo(718)], store: library)
        library.offline = false
        guard traffic.count("thumb-718") == 0 else { throw GalleryError.invalid }

        await batch.prefetch((800...854).map(photo), store: library)
        guard (800...847).allSatisfy({ traffic.count("thumb-\($0)") == 1 }),
              traffic.count("thumb-848") == 0 else { throw GalleryError.invalid }
        _ = try await batch.fetch(photo(719), store: library, api: current)
        _ = try await batch.fetch(photo(720), store: library, api: current)
        await batch.prefetch((900...915).map(photo), store: library)
        guard traffic.count("/api/media/719/thumb/sm") == 1, traffic.count("/api/media/720/thumb/sm") == 1,
              (900...907).allSatisfy({ traffic.count("/api/media/\($0)/thumb/sm") == 1 }),
              traffic.count("/api/media/908/thumb/sm") == 0,
              traffic.count("thumb-720") == 0, traffic.count("timeout") == 0 else { throw GalleryError.invalid }
    }

    private func verifyForeground(_ library: GalleryStore, renewalFails: Bool) async throws {
        let traffic = FixtureRequests.traffic
        let renew = traffic.hold("/api/auth/renew")
        let foreground = Task { await library.refreshForForeground() }
        try await traffic.waitFor("/api/auth/renew")
        let timer = Task { await library.renewIfNeeded() }
        await Task.yield()
        renew.signal()
        await foreground.value
        await timer.value
        guard traffic.count("/api/auth/renew") == 1, traffic.count("catalog") == 1,
              traffic.count("window") == 1, library.remote.count == 3, !library.loadingRemote,
              library.savedOriginals[1] != nil else { throw GalleryError.invalid }
        if renewalFails { return }

        let gate = traffic.hold("catalog")
        let refresh = Task { await library.refreshForForeground() }
        try await traffic.waitFor("catalog", 2)
        let concurrent = Task { await library.refreshForForeground() }
        try await Task.sleep(for: .milliseconds(30))
        gate.signal()
        await concurrent.value
        await refresh.value
        guard traffic.count("catalog") == 2, traffic.count("window") == 2 else { throw GalleryError.invalid }

        let lock = traffic.hold("catalog")
        let stale = Task { await library.refreshForForeground() }
        try await traffic.waitFor("catalog", 3)
        library.backgroundPrivacyLock()
        lock.signal()
        await stale.value
        guard traffic.count("window") == 2, !library.loadingRemote else { throw GalleryError.access }
        await library.refreshForForeground()
        guard traffic.count("catalog") == 4, traffic.count("window") == 3, library.canSaveRemote,
              traffic.count("timeout") == 0 else { throw GalleryError.invalid }

        // A completed edit requires a newer generation even while the same
        // account's automatic refresh is waiting for the catalog.
        let change = traffic.hold("catalog")
        let previous = Task { await library.refreshForForeground() }
        try await traffic.waitFor("catalog", 5)
        Task { @MainActor in change.signal() }
        await library.refreshRemote()
        await previous.value
        guard traffic.count("catalog") == 6, traffic.count("window") == 4,
              traffic.count("timeout") == 0, library.remote.count == 3 else { throw GalleryError.invalid }
    }

    private func exercise() async {
        do {
            let scope = UUID()
            let account = NASAccount(id: 8, username: "fixture", displayName: "合成图库", role: "member")
            let session = GallerySession(origin: URL(string: "https://synthetic.invalid")!, displayName: account.displayName,
                cookie: "lumina_user_session=synthetic", proof: "fixture", expires: Date().addingTimeInterval(3600),
                scope: scope, username: account.username, role: account.role, account: account)
            let bytes = UIGraphicsImageRenderer(size: CGSize(width: 320, height: 240)).jpegData(withCompressionQuality: 0.8) { ctx in
                UIColor.systemTeal.setFill()
                ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 240))
            }
            let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            let photo = RemotePhoto(id: 1, filename: "fixture.jpg", mediaType: "photo", takenAtTs: 1000,
                fileSize: Int64(bytes.count), mtimeMs: 100, hasLivePhoto: false, isFavorite: false, durationMs: nil,
                locationName: nil, contentKey: digest, isMissing: false, libraryId: 1,
                sourceVersion: ProcessInfo.processInfo.arguments.contains("-ThumbnailRequests") ? "same-scan" : nil)
            let id = UUID()
            let dir = URL.applicationSupportDirectory.appending(path: "SavedAlbums/\(scope)/\(id)")
            let file = dir.appending(path: "1/original.jpg")
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try bytes.write(to: file)
            let album = SavedAlbum(id: id, title: "合成离线相册", date: Date(), source: "", bytes: photo.fileSize,
                entries: [.init(id: 1, video: false, original: "original.jpg", motion: nil, photo: photo)], directory: dir)
            try JSONEncoder().encode(album).write(to: dir.appending(path: "album.json"))
            let switching = ProcessInfo.processInfo.arguments.contains("-SwitchRetention")
            try GalleryKeychain.save(.init(sessions: [session], selected: switching ? nil : scope))
            let library = GalleryStore()
            if switching {
                guard library.api == nil, let saved = library.profiles.sessions.first else { throw GalleryError.invalid }
                await library.selectProfile(saved)
            }
            await library.reloadOffline()
            guard library.savedOriginals[1] != nil else { throw GalleryError.invalid }
            if studio {
                library.offline = true
                store = library
                item = GalleryItem(local: nil, remote: photo)
                return
            }
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("-ThumbnailRequests") {
                try await verifyThumbnails(library, saved: photo)
                await library.forget(session)
                status = "缩略图缓存、合并、取消、重锁和回退通过"
                return
            }
            if arguments.contains("-ForegroundRefresh") {
                let failed = arguments.contains("-RenewUnavailable")
                try await verifyForeground(library, renewalFails: failed)
                if failed {
                    guard library.api?.session == session else { throw GalleryError.expired }
                    await library.forget(session)
                    status = "续期不可用，原会话刷新一次"
                    return
                }
            } else {
                if !switching { await library.renewIfNeeded() }
                guard FixtureRequests.traffic.count("/api/auth/renew") == 1,
                      FixtureRequests.traffic.count("catalog") == 1, FixtureRequests.traffic.count("window") == 1
                else { throw GalleryError.invalid }
            }
            guard let current = library.api?.session, current.expires > session.expires,
                  current.scope == scope else { throw GalleryError.noExtension }
            await library.forget(current, expired: true)
            let locked = try GalleryKeychain.read()
            guard library.api == nil, library.savedOriginals.isEmpty, locked.active == current.locked,
                  await OfflineFiles.shared.file(photo, session: current) == nil,
                  try Data(contentsOf: file) == bytes else { throw GalleryError.access }
            let restored = GalleryStore()
            guard restored.api == nil else { throw GalleryError.access }
            try await restored.renew(current.locked, passcode: "fixture")
            await restored.reloadOffline()
            guard restored.visibleScope == scope, restored.savedOriginals[1]?.identity == photo.identity,
                  let fresh = restored.api?.session, try Data(contentsOf: file) == bytes else { throw GalleryError.mismatch }
            await restored.forget(fresh)
            guard restored.api == nil, !FileManager.default.fileExists(atPath: file.path) else { throw GalleryError.invalid }
            status = "续期、锁定、重启、重验、退出通过"
        } catch { status = error.localizedDescription }
    }
}
#endif
