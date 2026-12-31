import CryptoKit
import Foundation

private actor FixtureService: OfflineService {
    let session: GallerySession
    var revision = [1: 1, 2: 1, 3: 1]
    var ids = [1, 2, 3]
    var transfers: [String] = []
    var interrupted = false
    var delay = false
    var omitIdentities = false
    var modifiedInPlace = Set<Int>()
    var verified: [Int] = []
    var afterTransfer: [Int]?
    var selections = 0
    func changeDuringTransfer(_ next: [Int]) { afterTransfer = next }

    func simulateInPlaceChange(_ id: Int) {
        omitIdentities = true
        modifiedInPlace.insert(id)
        verified = []
    }

    init(_ scope: UUID) {
        session = GallerySession(origin: URL(string: "https://offline.example")!, displayName: "Offline",
                                 cookie: "synthetic=1", proof: "fixture", expires: Date().addingTimeInterval(600), scope: scope)
    }
    func configure(_ ids: [Int], changed: [Int] = [], interrupt: Bool = false, slow: Bool = false) {
        self.ids = ids
        for key in changed { revision[key, default: 0] += 1 }
        transfers.removeAll()
        interrupted = interrupt
        delay = slow
    }
    func selection(_ filter: [String: String]) async throws -> GalleryPage {
        selections += 1
        return GalleryPage(ids: ids, filter: filter)
    }
    func payload(_ id: Int, motion: Bool = false) -> Data {
        let change = modifiedInPlace.contains(id) ? 11 : 0
        return Data(repeating: UInt8(id + (motion ? 20 : 0) + (revision[id] ?? 0) + change), count: motion ? 53 : 91)
    }
    func items(_ page: GalleryPage) async throws -> [RemotePhoto] {
        page.next.map { record($0, includeIdentity: !omitIdentities) }
    }
    func record(_ id: Int, includeIdentity: Bool) -> RemotePhoto {
        func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
        let key = digest(payload(id)) + (id == 2 ? ":" + digest(payload(id, motion: true)) : "")
        return RemotePhoto(id: id, filename: id == 3 ? "movie.mp4" : "image.heic",
                           mediaType: id == 3 ? "video" : "photo", takenAtTs: 1_710_000_000_000, fileSize: 91,
                           mtimeMs: Double(revision[id] ?? 0), hasLivePhoto: id == 2, isFavorite: false,
                           durationMs: nil, locationName: nil, contentKey: includeIdentity ? key : nil, isMissing: false)
    }
    func verifyIdentity(_ photo: RemotePhoto) async throws -> RemotePhoto? {
        verified.append(photo.id)
        return record(photo.id, includeIdentity: true)
    }
    func original(_ photo: RemotePhoto, motion: Bool, directory: URL, progress: ResourceProgress.Handler?) async throws -> URL {
        transfers.append("\(photo.id)" + (motion ? "m" : "p"))
        if let afterTransfer { ids = afterTransfer; self.afterTransfer = nil }
        if interrupted && motion { throw GalleryError.mismatch }
        if delay { try await Task.sleep(for: .seconds(5)) }
        let path = directory.appending(path: motion ? "motion.mov" : "original.heic")
        let data = payload(photo.id, motion: motion)
        try data.write(to: path)
        try GalleryAPI.validate(path, photo: photo, motion: motion)
        progress?(Int64(data.count), Int64(data.count))
        return path
    }
    func motionBytes(_ photo: RemotePhoto) async throws -> Int64? { photo.hasLivePhoto ? 53 : nil }
    func thumbnail(_ photo: RemotePhoto, large: Bool) async throws -> Data { Data([2]) }
}

enum OfflineFixtures {
    static func travelAndBallot() async throws {
        let directory = URL.temporaryDirectory.appending(path: "travel-fixtures-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let scope = UUID(), disk = OfflineFiles(directory: directory)
        let cache = GalleryCache(scope: scope, enabled: true, directory: directory)
        let api = FixtureService(scope)
        let album = AlbumLink(id: "a1", title: "Travel", count: 3, symbol: "photo.stack", filter: ["albumId": "1"])
        let first = await api.record(1, includeIdentity: true)
        await cache.store(Data([1]), key: first.revision)
        let before = try await disk.travel(album, api: api, cache: cache, offline: false)
        precondition(before.count == 3 && before.verified == 0 && before.previews == 1 && before.livePhotos == 1 && before.videos == 1)
        precondition(before.gaps.map(\.state) == [.thumbnail, .absent, .absent] && before.bytes == 91*3+53)
        precondition(TravelPack.space([before], free: 100) == .short && TravelPack.space([before], free: nil) == .unknown)
        precondition(TravelPack.space([before], free: before.required) == .enough)
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        let date = cal.date(from: DateComponents(year: 2027, month: 3, day: 14))!
        let end = cal.date(byAdding: .day, value: 1, to: date)!
        precondition(TravelPack.covers(date, expires: end, calendar: cal))
        precondition(!TravelPack.covers(date, expires: end.addingTimeInterval(-1), calendar: cal))
        try await disk.save(album, api: api, taskID: UUID()) { _ in }
        let after = try await disk.travel(album, api: api, cache: cache, offline: true)
        precondition(after.ready && !after.canRepair && after.bytes == 0 && after.verified == 3 && after.gaps.isEmpty)
        let catalog = try await disk.catalog(scope)
        let manifest = try await disk.list(scope)[0].directory.appending(path: "album.json")
        let untouched = try Data(contentsOf: manifest)
        var queue = FavoriteLedger()
        queue.put([first], value: true)
        let pending = try PhotoQuery("收藏").offline(cached: [first], saved: catalog, trashed: [], pending: queue)
        precondition(pending.map(\.id) == [first.id])
        try await disk.markFavorites(queue.pending, scope: scope)
        let reopened = try await OfflineFiles(directory: directory).catalog(scope)
        precondition(reopened[first.id]?.isFavorite == true)
        let otherUser = try await disk.catalog(UUID())
        precondition(otherUser.isEmpty)
        var replaced = first
        replaced.sourceVersion = "another-original"
        queue.put([replaced], value: false)
        try await disk.markFavorites(queue.pending, scope: scope)
        let kept = try await disk.catalog(scope)
        precondition(kept[first.id]?.isFavorite == true)
        let original = try Data(contentsOf: manifest)
        precondition(original == untouched)
        print("Offline favorites: pending search, durable receipt, changed original, account isolation and unmodified album manifest passed")
        let motion = await disk.file(catalog[2]!, session: api.session, motion: true)!
        try FileManager.default.removeItem(at: motion)
        let video = await disk.file(catalog[3]!, session: api.session)!
        try Data(repeating: 42, count: 91).write(to: video)
        let damaged = try await disk.travel(album, api: api, cache: cache, offline: false)
        precondition(damaged.gaps.map(\.id) == [2,3] && damaged.gaps.allSatisfy { $0.state == .damaged })
        await api.configure([1,2,3])
        try await disk.save(album, api: api, taskID: UUID()) { _ in }
        let transferred = await api.transfers
        precondition(transferred == ["2p","2m","3p"])
        let repaired = try await disk.travel(album, api: api, cache: cache, offline: false)
        precondition(repaired.ready && repaired.required == 0)
        await api.configure([1, 2, 3, 4])
        let expanded = try await disk.travel(album, api: api, cache: cache, offline: false)
        guard let approval = expanded.approval else { preconditionFailure("missing confirmation") }
        var job = DownloadJob(id: UUID(), title: album.title, source: album.id, filter: album.filter,
                              total: expanded.count, bytes: expanded.bytes, approval: approval)
        job.phase = .running
        let reloaded = try JSONDecoder().decode(DownloadJob.self, from: JSONEncoder().encode(job)).recovered
        precondition(reloaded.phase == .waiting && reloaded.approval == approval)
        await api.configure([5, 2, 3, 4])
        do {
            try await disk.save(album, api: api, taskID: job.id, approval: reloaded.approval) { _ in }
            preconditionFailure("same-count substitution")
        } catch TravelFailure.changed {}
        let staleTransfers = await api.transfers
        let originalIDs = try await disk.catalog(scope).keys.sorted()
        precondition(staleTransfers.isEmpty && originalIDs == [1, 2, 3])
        let replacement = try await disk.travel(album, api: api, cache: nil, offline: false)
        precondition(replacement.retired == 1 && replacement.retiredNames.count == 1)
        await api.configure([1, 2, 3, 4], changed: [4])
        do {
            try await disk.save(album, api: api, taskID: job.id, approval: approval) { _ in }
            preconditionFailure("changed media revision")
        } catch TravelFailure.changed {}
        let refreshed = try await disk.travel(album, api: api, cache: nil, offline: false)
        precondition(refreshed.approval != approval)
        await api.changeDuringTransfer([5, 2, 3, 4])
        do {
            try await disk.save(album, api: api, taskID: job.id, approval: refreshed.approval) { _ in }
            preconditionFailure("membership changed during transfer")
        } catch TravelFailure.changed {}
        let retained = try await disk.catalog(scope).keys.sorted()
        precondition(retained == [1, 2, 3])
        await api.configure([1, 2, 3, 4])
        try await disk.save(album, api: api, taskID: job.id, approval: refreshed.approval) { _ in }
        let expandedIDs = try await disk.catalog(scope).keys.sorted()
        precondition(expandedIDs == [1, 2, 3, 4])
        print("Travel queue: same-count substitution, changed version and mid-transfer change rejected; exact resume passed")
        let picks = FamilyBallot(poll: nil, now: 0, owner: true, edit: true, participants: 2, items: [
            .init(id: 3, video: true, count: 2, mine: true), .init(id: 1, video: false, count: 1, mine: false),
            .init(id: 2, video: false, count: 2, mine: true)
        ], projects: [], restricted: [])
        precondition(picks.votes == 5 && picks.leaders == [3,2])
        precondition(picks.project(.trip, album: "A").ids == [3,2,1])
        let trip = AlbumLink(id: "shared", title: "A", count: 3, symbol: "photo", ids: [3,2,1], preserveOrder: true)
        let scrambled = [catalog[1]!,catalog[3]!,catalog[2]!]
        let ordered = trip.gallery(local: [], remote: scrambled)
        precondition(ordered.compactMap { $0.remote?.id } == [3,2,1])
        precondition(trip.gallery(local: [], remote: [catalog[2]!,catalog[3]!]).compactMap { $0.remote?.id } == [3,2])
        let film = picks.project(.movie, album: "A")
        precondition(film.ids == [2,1])
        let draft = try film.movie([catalog[1]!,catalog[2]!])
        precondition(draft.slides.compactMap { $0.remote?.id } == [2,1])
        do { _ = try film.movie([catalog[1]!]); preconditionFailure("missing slide") }
        catch GalleryError.mismatch {}
        print("Travel packs: preview only, digest, Live motion, video, repair, low space and DST passed")
        print("Family picks: tied leaders, video exclusion, trip cover and order, shared movie order and missing slide guard passed")
    }

    private static func singleItem() async throws {
        let directory = URL.temporaryDirectory.appending(path: "single-offline-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let scope = UUID(), disk = OfflineFiles(directory: directory)
        let api = FixtureService(scope)
        let live = await api.record(2, includeIdentity: false)
        let task = DownloadJob(id: UUID(), title: live.filename, source: live.offlineSource, filter: [:],
                               total: 1, bytes: live.fileSize, offlinePhoto: live, phase: .running)
        let job = try JSONDecoder().decode(DownloadJob.self, from: JSONEncoder().encode(task)).recovered
        precondition(job.isAlbum && job.phase == .waiting && job.offlinePhoto?.id == 2)
        let link = AlbumLink(id: job.source!, title: job.title, count: 1, symbol: "photo")
        do {
            try await disk.save(link, api: api, taskID: task.id) { _ in }
            preconditionFailure("a damaged single-item job must not select all media")
        } catch GalleryError.invalid {}
        await api.configure([1, 2, 3], interrupt: true)
        do {
            try await disk.save(link, api: api, taskID: task.id, single: job.offlinePhoto) { _ in }
            preconditionFailure("a partial Live Photo must not become visible")
        } catch GalleryError.mismatch {}
        let partial = try await disk.list(scope)
        precondition(partial.isEmpty)
        await api.configure([1, 2, 3])
        try await disk.save(link, api: api, taskID: task.id, single: job.offlinePhoto) { _ in }
        let catalog = try await disk.catalog(scope)
        let full = await api.record(2, includeIdentity: true)
        let transfers = await api.transfers
        let selections = await api.selections
        precondition(selections == 0 && transfers == ["2p", "2m"])
        precondition(catalog.count == 1 && catalog[2]?.canRepresent(full) == true)
        let primary = try await disk.validatedFile(full, session: api.session, motion: false)
        let motion = try await disk.validatedFile(full, session: api.session, motion: true)
        let other = await disk.file(full, session: FixtureService(UUID()).session)
        precondition(primary != nil && motion != nil && other == nil)
        await api.simulateInPlaceChange(2)
        do {
            try await disk.save(link, api: api, taskID: UUID(), single: full) { _ in }
            preconditionFailure("must not replace saved content with a different version")
        } catch GalleryError.mismatch {}
        let preserved = try await disk.catalog(scope)
        precondition(preserved[2]?.canRepresent(full) == true)
        await disk.lock(scope)
        let locked = try await disk.catalog(scope)
        precondition(locked.isEmpty)
        await disk.unlock(scope)
        let restored = try await disk.catalog(scope)
        precondition(restored[2]?.canRepresent(full) == true)
        try await disk.erase(scope)
        let remaining = try await disk.list(scope)
        precondition(remaining.isEmpty && !FileManager.default.fileExists(atPath: primary!.path)
                     && !FileManager.default.fileExists(atPath: motion!.path))
        var legacy = DownloadJob(id: UUID(), title: "legacy", source: nil, filter: [:], total: 1, bytes: 91)
        let old = try JSONDecoder().decode(DownloadJob.self, from: JSONEncoder().encode(legacy)).recovered
        precondition(old.phase == .paused && old.needsConfirmation)
        legacy.phase = .running
        precondition(legacy.recovered.needsConfirmation && legacy.recovered.phase == .paused)
        legacy.systemSaveConfirmed = true
        precondition(!legacy.recovered.needsConfirmation && legacy.recovered.phase == .waiting)
        legacy.committing = true
        precondition(legacy.recovered.phase == .failed && !legacy.recovered.needsConfirmation)
        print("Single offline item: exact selection, Live pair, restart, identity, lock, erase and legacy consent passed")
    }

    static func check() async throws {
        try await singleItem()
        let directory = URL.temporaryDirectory.appending(path: "offline-fixtures-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let scope = UUID(), disk = OfflineFiles(directory: directory)
        let api = FixtureService(scope)
        let album = AlbumLink(id: "a1", title: "Sample", count: 3, symbol: "photo.stack", filter: ["albumId": "1"])
        let first = UUID()
        try await disk.save(album, api: api, taskID: first) { _ in }
        let original = try await disk.list(scope)
        let catalog = try await disk.catalog(scope)
        precondition(original.count == 1 && original[0].entries.count == 3 && original[0].bytes == 326)
        let notice = await disk.shareInfo([catalog[1]!, catalog[2]!], session: api.session)
        precondition(notice == .saved(count: 2, earliest: original[0].date, latest: original[0].date))
        precondition(notice?.notice.contains("NAS 已离线") == true)
        let otherNotice = await disk.shareInfo([catalog[1]!], session: FixtureService(UUID()).session)
        precondition(otherNotice == .unavailable)
        let calls = await api.transfers
        precondition(calls == ["1p", "2p", "2m", "3p"])
        let movie = await disk.file(catalog[2]!, session: api.session, motion: true)
        let still = await disk.file(catalog[2]!, session: api.session)
        let wrong = await disk.file(catalog[2]!, session: FixtureService(UUID()).session)
        precondition(movie != nil && still != nil && wrong == nil)
        let share = directory.appending(path: "share")
        try FileManager.default.createDirectory(at: share, withIntermediateDirectories: false)
        let liveCopy = try await disk.export(catalog[2]!, session: api.session, motion: true, directory: share)
        let stillCopy = try await disk.export(catalog[2]!, session: api.session, motion: false, directory: share)
        precondition(liveCopy != movie && stillCopy != still && liveCopy != nil && stillCopy != nil)
        try FileManager.default.removeItem(at: share)
        precondition(FileManager.default.fileExists(atPath: movie!.path) && FileManager.default.fileExists(atPath: still!.path))
        let bad = directory.appending(path: "invalid")
        try Data(repeating: 77, count: 91).write(to: bad)
        do {
            try GalleryAPI.validate(bad, photo: catalog[2]!, motion: false)
            fatalError("same size but different hash was accepted")
        } catch GalleryError.mismatch {}
        await api.configure([1, 2, 3])
        try await disk.save(album, api: api, taskID: UUID()) { _ in }
        let reused = await api.transfers
        precondition(reused.isEmpty)
        let stable = try await disk.list(scope)
        await api.configure([1, 2], changed: [1, 2], interrupt: true)
        let next = UUID()
        do {
            try await disk.save(album, api: api, taskID: next) { _ in }
            fatalError("partial Live Photo published")
        } catch GalleryError.mismatch {}
        let failed = try await disk.list(scope)
        precondition(failed.count == 1 && failed.first?.id == stable.first?.id)
        await api.configure([1, 2])
        try await disk.save(album, api: api, taskID: next) { _ in }
        let resumed = await api.transfers
        let updated = try await disk.catalog(scope)
        precondition(resumed == ["2p", "2m"] && updated.count == 2 && updated[3] == nil)
        let stale = await disk.file(catalog[2]!, session: api.session)
        precondition(stale == nil)
        let corrupt = await disk.file(updated[1]!, session: api.session)
        try Data(repeating: 99, count: 91).write(to: corrupt!)
        await api.configure([1, 2])
        try await disk.save(album, api: api, taskID: UUID()) { _ in }
        let repaired = await api.transfers
        precondition(repaired == ["1p"])
        await api.configure([1, 2])
        await api.simulateInPlaceChange(2)
        let restoredIndex = try await disk.catalog(scope)
        precondition(restoredIndex[2]?.identity == updated[2]?.identity)
        let withoutDigest = await api.record(2, includeIdentity: false)
        let unverifiedShare = await disk.shareInfo([withoutDigest], session: api.session)
        precondition(unverifiedShare == .unavailable)
        let staleCopy = try await disk.export(withoutDigest, session: api.session, motion: false, directory: directory)
        precondition(staleCopy == nil && !updated[2]!.canRepresent(withoutDigest))
        let confirmed = try await disk.exportVersion(withoutDigest, api: api, offline: false)
        precondition(confirmed.identity != updated[2]?.identity)
        let oldMotion = try await disk.export(confirmed, session: api.session, motion: true, directory: directory)
        precondition(oldMotion == nil)
        do { _ = try await disk.exportVersion(updated[2]!, api: api, offline: false); preconditionFailure() }
        catch GalleryError.mismatch {}
        do { _ = try await disk.playbackFile(updated[2]!, api: api, offline: false, motion: true); preconditionFailure() }
        catch GalleryError.mismatch {}
        let savedPair = try await disk.playbackFile(updated[2]!, api: api, offline: true, motion: true)
        precondition(savedPair != nil)
        for bytes in [0, 1, 53] {
            try Data(repeating: 80, count: bytes).write(to: bad)
            for candidate in [withoutDigest, confirmed, updated[1]!] {
                do { try GalleryAPI.validate(bad, photo: candidate, motion: true); preconditionFailure() }
                catch GalleryError.mismatch {}
            }
        }
        await api.simulateInPlaceChange(2)
        try await disk.save(album, api: api, taskID: UUID()) { _ in }
        let rechecked = await api.verified
        let replaced = await api.transfers
        let refreshed = try await disk.catalog(scope)
        precondition(Set(rechecked) == Set([1, 2]) && replaced == ["2p", "2m"])
        precondition(updated[2]?.mtimeMs == refreshed[2]?.mtimeMs && updated[2]?.identity != refreshed[2]?.identity)
        await api.configure([1, 2, 3], slow: true)
        let paused = UUID()
        let task = Task { try await disk.save(album, api: api, taskID: paused) { _ in } }
        for _ in 0..<200 {
            if !(await api.transfers).isEmpty { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        task.cancel()
        do { try await task.value; fatalError("cancelled download published") } catch is CancellationError {}
        try await disk.discard(paused, scope: scope)
        let afterCancel = try await disk.list(scope)
        precondition(afterCancel.count == 1 && afterCancel[0].entries.count == 2)
        try await disk.remove(afterCancel[0], scope: scope)
        let afterRemoval = await disk.file(refreshed[1]!, session: api.session)
        precondition(afterRemoval == nil)
        try await disk.erase(scope)
        let cleared = try await disk.list(scope)
        precondition(cleared.isEmpty)
        do {
            try await disk.save(album, api: api, taskID: UUID()) { _ in }
            fatalError("signed-out scope accepted")
        } catch GalleryError.expired {}
        print("Offline share timestamps, account changes and unverified versions passed")
        print("Offline originals, exported copies, digest rejection, incremental reuse, same-mtime content change, interrupted Live pair, resume, corrupt copy repair, cancel and logout passed")
    }
}
