import Foundation

// Older receivers return complete albums. Newer ones return lightweight summaries
// and use a second cursor for the contents of the album the user actually opens.
struct FamilyCatalog: Codable, Sendable {
    struct Member: Codable, Identifiable, Sendable {
        var username, role: String
        var id: String { username }
    }

    struct Album: Codable, Identifiable, Sendable {
        var id: Int
        var name, role: String
        var ids: [Int]
        var members: [Member]
        var coverId: Int?
        var activity: Bool?
        var picks: Bool?
        var annual: Bool?
        var itemCount: Int?
        var count: Int { itemCount ?? ids.count }

        struct Cursor: Decodable, Sendable { let ts: Int64, id: Int }
        struct Page: Decodable, Sendable { let ids: [Int], next: Cursor? }

        func detailed(_ api: GalleryAPI) async throws -> Self {
            try await detailed { cursor in
                let query = cursor.map { ["beforeTs": String($0.ts), "beforeId": String($0.id)] } ?? [:]
                return try await api.get("family/\(id)/items", query)
            }
        }

        func detailed(fetch: (Cursor?) async throws -> Page) async throws -> Self {
            guard count != ids.count else { return self }
            var seen = Set<Int>(), ordered = [Int]()
            var cursor: Cursor?
            repeat {
                try Task.checkCancellation()
                let page = try await fetch(cursor)
                for id in page.ids {
                    guard id > 0, seen.insert(id).inserted else { throw GalleryError.mismatch }
                    ordered.append(id)
                }
                guard ordered.count <= count else { throw GalleryError.mismatch }
                if let next = page.next {
                    guard next.id == page.ids.last else { throw GalleryError.mismatch }
                    if let cursor, (next.ts, next.id) >= (cursor.ts, cursor.id) { throw GalleryError.mismatch }
                }
                cursor = page.next
            } while cursor != nil
            guard ordered.count == count else { throw GalleryError.mismatch }
            var album = self
            album.ids = ordered
            return album
        }
    }

    var canCreate: Bool
    var albums: [Album]
    var nextBefore: Int?

    static func list(_ api: GalleryAPI) async throws -> Self {
        try await list { before in
            var query = ["summary": "1"]
            if let before { query["before"] = String(before) }
            return try await api.get("family", query)
        }
    }

    static func list(fetch: (Int?) async throws -> Self) async throws -> Self {
        var result = Self(canCreate: false, albums: [])
        var seen = Set<Int>(), before: Int?
        repeat {
            try Task.checkCancellation()
            let page = try await fetch(before)
            result.canCreate = page.canCreate
            for album in page.albums {
                guard album.id > 0, album.count >= album.ids.count, seen.insert(album.id).inserted,
                      album.ids.allSatisfy({ $0 > 0 }), Set(album.ids).count == album.ids.count,
                      before.map({ album.id < $0 }) ?? true else { throw GalleryError.mismatch }
                result.albums.append(album)
            }
            if let next = page.nextBefore, page.albums.last?.id != next { throw GalleryError.mismatch }
            before = page.nextBefore
        } while before != nil
        return result
    }
}

struct FamilyBallot: Decodable, Sendable {
    struct Poll: Decodable, Sendable {
        let id: Int
        let closes: Int64
        var end: Date { Date(timeIntervalSince1970: Double(closes) / 1000) }
    }
    struct Item: Identifiable, Decodable, Sendable {
        let id: Int
        let video: Bool
        let count: Int
        let mine: Bool
    }
    struct Vote: Encodable, Sendable { let poll: Int, mediaId: Int, selected: Bool }
    struct Rebuild: Decodable, Sendable { let version: Int, stamp: String }
    struct Deadline: Encodable, Sendable { let closes: Int64, previous: Int64 }
    enum Kind: String, Codable, Identifiable, CaseIterable, Sendable {
        case trip, movie
        var id: String { rawValue }
        var title: String { self == .trip ? "旅行相册" : "回忆视频" }
        var icon: String { self == .trip ? "photo.on.rectangle.angled" : "film.stack" }
        var limit: Int { self == .trip ? 1000 : 120 }
    }
    struct Project: Identifiable, Codable, Equatable, Sendable {
        var id: String { kind.rawValue }
        let kind: Kind
        var title: String
        var version = 0
        var ids: [Int]
        var rebuildStamp: String?
        var seconds = 3
        var sound = "舒缓"
        var portrait = false
        var fade = true
        var hd = true

        func movie(_ photos: [RemotePhoto]) throws -> StoryDraft {
            var byID = [Int: GalleryItem]()
            for photo in photos where photo.mediaType == "photo" && photo.isMissing != true {
                byID[photo.id] = GalleryItem(local: nil, remote: photo)
            }
            let selected = ids.compactMap { byID[$0] }
            guard kind == .movie, !ids.isEmpty, selected.count == ids.count, Set(ids).count == ids.count,
                  ids.count <= kind.limit, (2...8).contains(seconds),
                  let resolvedSound = StorySound(anyValue: sound), resolvedSound.isBuiltIn
            else { throw GalleryError.mismatch }
            return StoryDraft(title: title, slides: selected, seconds: seconds, portrait: portrait, hd: hd,
                              sound: resolvedSound.legacyValue, fade: fade)
        }
    }

    let poll: Poll?
    let now: Int64
    let owner: Bool, edit: Bool
    let participants: Int
    let items: [Item]
    let projects: [Project]
    let restricted: [Kind]
    var rebuild: [String: Rebuild]?

    var votes: Int { items.reduce(0) { $0 + $1.count } }
    var ranked: [Item] { items.filter { $0.count > 0 }.sorted { $0.count > $1.count } }
    var leaders: [Int] {
        let list = ranked
        guard let best = list.first?.count else { return [] }
        return list.prefix(while: { $0.count == best }).map(\.id)
    }

    func project(_ kind: Kind, album: String) -> Project {
        if let existing = projects.first(where: { $0.kind == kind }) { return existing }
        let selected = ranked.lazy.filter { kind == .trip || !$0.video }.prefix(kind.limit).map(\.id)
        let prior = owner && edit && !restricted.contains(kind) ? rebuild?[kind.rawValue] : nil
        return Project(kind: kind, title: String((album + " · " + kind.title).prefix(60)),
                       version: prior?.version ?? 0, ids: Array(selected), rebuildStamp: prior?.stamp)
    }
}

struct FamilyYears: Decodable, Sendable {
    struct Year: Decodable, Identifiable, Sendable {
        let year: Int
        let ids: [Int]
        var id: Int { year }
    }
    let years: [Year]

    func validated() throws -> [Year] {
        var photos = Set<Int>(), yearsSeen = Set<Int>()
        for page in years {
            guard (1000...9999).contains(page.year), yearsSeen.insert(page.year).inserted,
                  !page.ids.isEmpty, page.ids.allSatisfy({ $0 > 0 && photos.insert($0).inserted })
            else { throw GalleryError.mismatch }
        }
        return years.sorted { $0.year > $1.year }
    }
}
