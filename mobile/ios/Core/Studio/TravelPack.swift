import Foundation

enum TravelFailure: LocalizedError {
    case changed
    var errorDescription: String? {
        "旅行包清单、原件或离线副本已变化，原副本未替换。请取消此任务，重新检查并确认。"
    }
}

/// Persist compact, ordered fingerprints rather than every filename in the progress journal.
struct TravelApproval: Codable, Sendable, Equatable {
    let scope: UUID
    let source: String
    let filter: [String: String]
    let previous: [UUID]
    let members: String
    let retired: String
    let repairs: String
    let versions: [String]
    let bytes: Int64
    let unknownSizes: Int

    static func ids(_ values: [Int]) -> String {
        ReplicaState.digest(values.map(String.init).joined(separator: ","))
    }

    static func page(_ photos: [RemotePhoto]) throws -> String {
        struct File: Encodable {
            let id: Int
            let library: Int?
            let revision: String
            let identity: String?
            let name: String
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(photos.map {
            File(id: $0.id, library: $0.libraryId, revision: $0.preferenceRevision, identity: $0.identity, name: $0.filename)
        })
        return ReplicaState.digest(String(decoding: data, as: UTF8.self))
    }

    func matches(_ link: AlbumLink, scope: UUID, ids: [Int], previous albums: [SavedAlbum]) -> Bool {
        guard self.scope == scope, link.id == source, link.filter == filter,
              members == Self.ids(ids), previous == albums.map(\.id) else { return false }
        return retired == Self.ids(Self.removed(from: albums, keeping: Set(ids)))
    }

    static func removed(from albums: [SavedAlbum], keeping: Set<Int>) -> [Int] {
        Set(albums.flatMap { $0.entries.map(\.id) }).subtracting(keeping).sorted()
    }
}

struct TravelPack: Sendable {
    enum State: String, Sendable {
        case ready = "已验证"
        case thumbnail = "仅有缩略图"
        case absent = "未离线"
        case damaged = "原件不完整或有变更"
        case missing = "NAS 原件不可用"
        case unknown = "无法核对原件"
    }
    struct Item: Identifiable, Sendable {
        let id: Int
        let name: String
        let state: State
        let video: Bool
        let live: Bool
    }
    let link: AlbumLink
    let offline: Bool
    private(set) var count = 0
    private(set) var videos = 0
    private(set) var livePhotos = 0
    private(set) var previews = 0
    private(set) var gaps = [Item]()
    private(set) var blocked = false
    var bytes: Int64 = 0
    var unknownSizes = 0
    var retired = 0
    var retiredNames = [String]()
    var approval: TravelApproval?

    // Only unresolved rows need to retain filenames for the detail list.
    mutating func append(_ item: Item) {
        count += 1
        if item.video { videos += 1 }
        if item.live { livePhotos += 1 }
        if item.state == .thumbnail { previews += 1 }
        if item.state == .missing || item.state == .unknown { blocked = true }
        if item.state != .ready { gaps.append(item) }
    }

    var verified: Int { count - gaps.count }
    var ready: Bool { count > 0 && gaps.isEmpty }
    var canRepair: Bool { !offline && !blocked && !gaps.isEmpty }
    var required: Int64 {
        guard canRepair else { return 0 }
        // Reserve space for the staged catalog, downloaded previews and filesystem overhead.
        return Self.sum(bytes, Self.sum(16 * 1024 * 1024, Int64(gaps.count) * 128 * 1024))
    }

    static func sum(_ a: Int64, _ b: Int64) -> Int64 {
        let (result, overflow) = a.addingReportingOverflow(b)
        return overflow ? .max : result
    }

    static func covers(_ date: Date, expires: Date, calendar: Calendar = .current) -> Bool {
        guard let end = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: date)) else { return false }
        return expires >= end
    }

    enum Space: Equatable {
        case enough, short, unknown
    }
    static func space(_ packs: [Self], free: Int64?) -> Space {
        let needed = packs.reduce(Int64(0)) { sum($0, $1.required) }
        if let free, needed > free { return .short }
        if free == nil || packs.contains(where: { $0.unknownSizes > 0 && $0.canRepair }) { return .unknown }
        return .enough
    }
}

extension OfflineFiles {
    // Inspect the copy belonging to this album. A thumbnail in the preview cache,
    // a catalog hit or an original in another removable album is not a complete travel pack.
    func travel(_ link: AlbumLink, api: any OfflineService, cache: GalleryCache?, offline: Bool,
                progress: @escaping @Sendable (Int, Int) -> Void = { _, _ in }) async throws -> TravelPack {
        try check(api.session)
        guard !link.locked else { throw GalleryError.access }
        let previous = try list(api.session.scope).filter { $0.source == link.id }
        let old = previous.first
        let entries = Dictionary((old?.entries ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var result = TravelPack(link: link, offline: offline)
        var page: GalleryPage
        if offline {
            guard let old else { throw GalleryError.emptyCollection }
            page = GalleryPage(ids: old.entries.map(\.id), filter: [:])
        } else {
            guard !link.filter.isEmpty else { throw GalleryError.access }
            page = try await api.selection(link.filter)
        }
        let expected = Set(page.ids)
        guard expected.count == page.ids.count else { throw GalleryError.mismatch }
        let retired = TravelApproval.removed(from: previous, keeping: expected)
        result.retired = retired.count
        result.retiredNames = retired.map { entries[$0]?.photo?.filename ?? "项目 \($0)" }
        var versions = [String]()
        let fm = FileManager.default
        while page.remaining > 0 {
            try check(api.session)
            let batch = offline ? page.next.compactMap { entries[$0]?.photo } : try await api.items(page)
            var verifiedPage = [RemotePhoto]()
            var mapped = [Int: RemotePhoto]()
            for value in batch {
                guard mapped.updateValue(value, forKey: value.id) == nil else { throw GalleryError.mismatch }
            }
            for id in page.next {
                try check(api.session)
                let index = result.count
                if index % 10 == 0 { progress(index, page.ids.count) }
                guard let candidate = mapped[id] else {
                    result.append(.init(id: id, name: "项目 \(id)", state: .unknown, video: false, live: false))
                    continue
                }
                func append(_ state: TravelPack.State) {
                    result.append(.init(id: id, name: candidate.filename, state: state,
                                              video: candidate.mediaType == "video", live: candidate.hasLivePhoto))
                }
                guard candidate.isMissing != true, candidate.fileSize > 0 else { append(.missing); continue }
                let photo: RemotePhoto
                if offline {
                    guard candidate.identity != nil else { append(.unknown); continue }
                    photo = candidate
                } else {
                    do { photo = try await verified(candidate, api: api) }
                    catch GalleryError.mismatch { append(.unknown); continue }
                }
                try check(api.session)
                if !offline { verifiedPage.append(photo) }
                var thumbnail = false
                var onDisk = false
                if let entry = entries[id], let old {
                    let dir = old.directory.appending(path: String(id))
                    if reusable(entry, photo: photo, at: dir) { append(.ready); continue }
                    let files = [entry.original, entry.motion].compactMap { $0 }
                    onDisk = files.contains { $0 == ($0 as NSString).lastPathComponent && fm.fileExists(atPath: dir.appending(path: $0).path) }
                    thumbnail = fm.fileExists(atPath: dir.appending(path: "thumb").path)
                }
                if !onDisk && !thumbnail, let cache {
                    thumbnail = await cache.hasPreview(candidate.revision)
                }
                append(onDisk ? .damaged : thumbnail ? .thumbnail : .absent)
                result.bytes = TravelPack.sum(result.bytes, photo.fileSize)
                if photo.hasLivePhoto && !offline {
                    if let bytes = try await api.motionBytes(photo), bytes > 0 {
                        result.bytes = TravelPack.sum(result.bytes, bytes)
                    } else { result.unknownSizes += 1 }
                }
            }
            if !offline { versions.append(try TravelApproval.page(verifiedPage)) }
            page.cursor += page.next.count
        }
        try check(api.session)
        if result.canRepair {
            result.approval = TravelApproval(scope: api.session.scope, source: link.id, filter: link.filter,
                previous: previous.map(\.id), members: TravelApproval.ids(page.ids), retired: TravelApproval.ids(retired),
                repairs: TravelApproval.ids(result.gaps.map(\.id)), versions: versions, bytes: result.bytes, unknownSizes: result.unknownSizes)
        }
        progress(page.ids.count, page.ids.count)
        return result
    }
}
