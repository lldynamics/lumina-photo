import Foundation
import CryptoKit

struct LocalFingerprint: Codable, Sendable {
    var modified: TimeInterval
    var key: String
    var primaryBytes: Int64?
    // Backup receipts have their own durable store. Never recreate a cleared analysis index from them.
    var fromReceipt: Bool?
}

actor FingerprintCache {
    private let url: URL
    private var lastWrite = -1

    init(directory: URL = .cachesDirectory) { url = directory.appending(path: "LuminaPhotoKeys.json") }

    func read() -> [String: LocalFingerprint] {
        guard let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: LocalFingerprint].self, from: data)) ?? [:]
    }

    @discardableResult
    func replace(_ values: [String: LocalFingerprint], generation: Int) throws -> Bool {
        guard generation > lastWrite else { return false }
        lastWrite = generation
        let retained = values.filter { $0.value.fromReceipt != true }
        if retained.isEmpty {
            do { try FileManager.default.removeItem(at: url) }
            catch let error as CocoaError where error.code == .fileNoSuchFile { return false }
        } else {
            do {
                try JSONEncoder().encode(retained).write(to: url, options: [.atomic, .completeFileProtection])
            } catch {
                // A stale file may contain items no longer granted by limited access.
                try? FileManager.default.removeItem(at: url)
                throw error
            }
        }
        return !retained.isEmpty
    }
}

enum MediaFormatBadge {
    static let rawExtensions: Set<String> = [
        "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2",
        "raf", "orf", "rw2", "pef", "srw", "raw", "3fr", "iiq", "x3f"
    ]

    static func rawLabel(filename: String?) -> String? {
        guard let filename, !filename.isEmpty else { return nil }
        let ext = (filename as NSString).pathExtension.lowercased()
        guard rawExtensions.contains(ext) else { return nil }
        return ext.uppercased()
    }
}

struct RemotePhoto: Codable, Identifiable, Sendable {
    let id: Int
    let filename: String
    let mediaType: String
    let takenAtTs: Double
    let fileSize: Int64
    let mtimeMs: Double?
    let hasLivePhoto: Bool
    var isFavorite: Bool
    let durationMs: Int?
    let locationName: String?
    let contentKey: String?
    let isMissing: Bool?
    var isScreenshot: Bool?
    var isHDR: Bool?
    var width: Int?
    var height: Int?
    var libraryId: Int?
    var deletedAt: String?
    var estimatedDate: CaptureEstimate?
    var wallDay: String?
    var wallTime: Double?
    var wallOrder: String?
    var searchTags: [String]?
    /// Opaque scan revision. Unlike contentKey, it is already available before hashing.
    var sourceVersion: String?

    var date: Date { Date(timeIntervalSince1970: takenAtTs / 1000) }
    var rawLabel: String? { MediaFormatBadge.rawLabel(filename: filename) }
    var identity: String? {
        guard isMissing != true, let contentKey else { return nil }
        return PhotoIdentity.key(video: mediaType == "video", live: hasLivePhoto, content: contentKey)
    }
    func sameMetadata(as other: RemotePhoto) -> Bool {
        id == other.id && filename == other.filename && mediaType == other.mediaType &&
        hasLivePhoto == other.hasLivePhoto && fileSize == other.fileSize && mtimeMs == other.mtimeMs &&
        (libraryId == nil || other.libraryId == nil || libraryId == other.libraryId)
    }

    func canRepresent(_ other: RemotePhoto) -> Bool {
        sameMetadata(as: other) && identity != nil && other.identity == identity
    }

    func acceptsVerification(_ other: RemotePhoto) -> Bool {
        !isUnavailable && sameMetadata(as: other) && other.identity != nil &&
        (sourceVersion == nil || sourceVersion == other.sourceVersion) &&
        (contentKey == nil || identity == other.identity)
    }

    private var isUnavailable: Bool { isMissing == true || deletedAt != nil }
    var unverifiedRevision: String { "\(id)-\(mtimeMs ?? takenAtTs)-\(fileSize)-" }
    var legacyRevision: String { unverifiedRevision + (contentKey ?? "") }
    // The image cache follows bytes. Personal settings follow the scan even during lazy hashing.
    var revision: String { contentKey == nil ? preferenceRevision : legacyRevision }
    var preferenceRevision: String { sourceVersion.map { unverifiedRevision + "scan." + $0 } ?? legacyRevision }

    var preferenceRevisions: [String] {
        var result = [preferenceRevision]
        if !result.contains(legacyRevision) { result.append(legacyRevision) }
        if !result.contains(unverifiedRevision) { result.append(unverifiedRevision) }
        return result
    }
}

// Contains only the intended mark and the existing scan identity. Never retain
// thumbnails, paths, session credentials or media in pending edits.
struct FavoriteChange: Codable, Equatable, Sendable, Identifiable {
    let id: Int
    let token: UUID
    let value: Bool
    let revision: String
    let library: Int?

    init(_ photo: RemotePhoto, value: Bool) {
        id = photo.id
        token = UUID()
        self.value = value
        revision = photo.preferenceRevision
        library = photo.libraryId
    }

    func matches(_ photo: RemotePhoto) -> Bool {
        id == photo.id && photo.isMissing != true && photo.deletedAt == nil &&
        (library == nil || library == photo.libraryId) && revision == photo.preferenceRevision
    }
}

struct FavoriteLedger: Codable, Sendable {
    private(set) var pending = [Int: FavoriteChange]()

    mutating func put(_ photos: [RemotePhoto], value: Bool) {
        for photo in photos {
            pending[photo.id] = FavoriteChange(photo, value: value)
        }
    }

    mutating func acknowledge(_ item: FavoriteChange) {
        if pending[item.id]?.token == item.token { pending[item.id] = nil }
    }

    func desired(_ photo: RemotePhoto) -> Bool? {
        guard let item = pending[photo.id], item.matches(photo) else { return nil }
        return item.value
    }
}

enum PhotoIdentity {
    static func key(video: Bool, live: Bool, content: String) -> String? {
        let parts = content.split(separator: ":", omittingEmptySubsequences: false)
        guard !(video && live), parts.count == (live ? 2 : 1),
              parts.allSatisfy({ $0.utf8.count == 64 && $0.allSatisfy(\.isHexDigit) })
        else { return nil }
        return (video ? "video:" : "photo:") + content.lowercased()
    }

    // An adjusted version, RAW pair or partial Live Photo never matches a single still.
    static func key(video: Bool, live: Bool, parts: [AssetPart]) -> String? {
        let roles = live ? ["live-photo", "live-video"] : [video ? "video" : "photo"]
        guard parts.map(\.role) == roles else { return nil }
        return key(video: video, live: live, content: parts.map(\.sha256).joined(separator: ":"))
    }
}

struct LocalPhoto: Identifiable, Sendable {
    let id: String
    let date: Date
    let modified: TimeInterval?
    let video: Bool
    let live: Bool
    let duration: Double
    var favorite: Bool
    var identity: String?
    var uploaded = false
    var backed = false
    var latitude: Double?
    var longitude: Double?
    var screenshot = false
    var ingestFailed = false
    var aspect = 1.0
    var burst: String?
    var added: Date?
    var pixels = 0
    var checkedAt: Date?
    var originalBytes: Int64?
    var originalName: String?
    var isHDR = false
    var isRAW = false
}

// PhotoKit reports removals in the old order and replacements in the new
// order. Reuse untouched values without retrieving those PHAssets again.
enum LocalChanges {
    static func apply(_ source: [LocalPhoto], removed: Set<String>, updated: [Int: LocalPhoto],
                      count: Int) -> [LocalPhoto]? {
        guard count >= 0, updated.keys.allSatisfy({ $0 >= 0 && $0 < count }) else { return nil }
        if removed.isEmpty, source.count == count, updated.allSatisfy({ source[$0.key].id == $0.value.id }) {
            var result = source
            for (index, photo) in updated { result[index] = photo }
            return result
        }
        let replacements = Set(updated.values.map(\.id))
        guard replacements.count == updated.count else { return nil }
        let skip = removed.union(replacements)
        var unchanged = source.lazy.filter { !skip.contains($0.id) }.makeIterator()
        var result = [LocalPhoto]()
        result.reserveCapacity(count)
        for index in 0..<count {
            guard let value = updated[index] ?? unchanged.next() else { return nil }
            result.append(value)
        }
        return unchanged.next() == nil ? result : nil
    }
}

struct GalleryItem: Identifiable, Sendable {
    let local: LocalPhoto?
    var remote: RemotePhoto?

    var id: String { local.map { "p:" + $0.id } ?? "n:\(remote?.id ?? 0)" }
    var date: Date { local?.date ?? remote?.date ?? .distantPast }
    var video: Bool { local?.video ?? (remote?.mediaType == "video") }
    var live: Bool { local?.live ?? (remote?.hasLivePhoto == true) }
    var favorite: Bool { local?.favorite == true || remote?.isFavorite == true }
    var duration: Double { local?.duration ?? Double(remote?.durationMs ?? 0) / 1000 }
    var isHDR: Bool {
        !video && (local?.isHDR == true || (remote?.isHDR == true && remote?.isMissing != true))
    }
    var rawBadge: String? { remote?.rawLabel ?? (local?.isRAW == true ? "RAW" : nil) }
    var isRAW: Bool { rawBadge != nil }
    var revision: String { "\(id):\(local?.modified ?? 0):\(remote?.revision ?? "")" }

    // Capture time is a hint for offering verification, never a key for merging.
    static func mayOverlap(local: [LocalPhoto], remote: [RemotePhoto]) -> Bool {
        guard !local.isEmpty, !remote.isEmpty else { return false }
        struct Capture: Hashable {
            let second: Double
            let video: Bool
            let live: Bool
        }
        var candidates: [Capture: Bool] = [:]
        for (i, photo) in remote.enumerated() {
            if i.isMultiple(of: 256) && Task.isCancelled { return false }
            guard photo.isMissing != true, photo.deletedAt == nil,
                  photo.takenAtTs.isFinite, photo.takenAtTs > 0 else { continue }
            let key = Capture(second: (photo.takenAtTs / 1000).rounded(.down),
                              video: photo.mediaType == "video", live: photo.hasLivePhoto)
            candidates[key] = candidates[key] == true || photo.contentKey == nil
        }
        for (i, photo) in local.enumerated() {
            if i.isMultiple(of: 256) && Task.isCancelled { return false }
            guard photo.identity != nil || photo.modified != nil else { continue }
            let key = Capture(second: photo.date.timeIntervalSince1970.rounded(.down),
                              video: photo.video, live: photo.live)
            if let needsVerification = candidates[key], needsVerification || photo.identity == nil { return true }
        }
        return false
    }

    // One-to-one matching preserves intentional copies in either library.
    static func merged(local: [LocalPhoto], remote: [RemotePhoto]) -> [Self] {
        combined(local: local, remote: remote, sort: true, check: {})
    }

    static func combined(local: [LocalPhoto], remote: [RemotePhoto], sort: Bool,
                         check: () throws -> Void) rethrows -> [Self] {
        var rows = [Self]()
        rows.reserveCapacity(local.count + remote.count)
        var byKey: [String: [Int]] = [:]
        for (offset, photo) in local.enumerated() {
            if offset.isMultiple(of: 256) { try check() }
            rows.append(Self(local: photo))
        }
        if !remote.isEmpty {
            for (offset, photo) in local.enumerated().reversed() {
                if offset.isMultiple(of: 256) { try check() }
                if let key = photo.identity { byKey[key, default: []].append(offset) }
            }
        }
        var seen = Set<Int>()
        for (offset, photo) in remote.enumerated() {
            if offset.isMultiple(of: 256) { try check() }
            guard seen.insert(photo.id).inserted else { continue }
            if let key = photo.identity, let offset = byKey[key]?.popLast() {
                rows[offset].remote = photo
            } else {
                rows.append(Self(local: nil, remote: photo))
            }
        }
        if sort {
            var comparisons = 0
            try rows.sort {
                comparisons += 1
                if comparisons.isMultiple(of: 1024) { try check() }
                return $0.date == $1.date ? $0.id < $1.id : $0.date > $1.date
            }
        }
        return rows
    }
}

struct TriageDeck: Sendable {
    enum Decision: String, Equatable, Sendable {
        case keep = "k", favorite = "f", trash = "t", skip = "s"
    }

    let items: [GalleryItem]
    private(set) var cursor = 0
    private(set) var decisions = [Decision]()

    var current: GalleryItem? { items.indices.contains(cursor) ? items[cursor] : nil }
    var remaining: Int { max(0, items.count - cursor) }
    var finished: Bool { cursor >= items.count }
    private(set) var keptCount = 0
    private(set) var skippedCount = 0
    private(set) var trashItems = [GalleryItem]()
    private(set) var favoriteItems = [GalleryItem]()
    private(set) var appliedThrough = 0
    private var favoritesThrough = 0
    private var trashThrough = 0

    mutating func freezePreviousActions() { appliedThrough = cursor }

    func savedDecision(at index: Int) -> Decision {
        switch decisions[index] {
        case .favorite where index < favoritesThrough: return .keep
        case .trash where index < trashThrough: return .skip
        default: return decisions[index]
        }
    }
    var canUndo: Bool { cursor > appliedThrough }

    mutating func decide(_ action: Decision) {
        guard let item = current else { return }
        switch action {
        case .keep: keptCount += 1
        case .favorite: keptCount += 1; favoriteItems.append(item)
        case .trash: trashItems.append(item)
        case .skip: skippedCount += 1
        }
        decisions.append(action)
        cursor += 1
    }

    // An undo can only change marks. Never imply it reversed an external edit.
    mutating func finishFavorites() {
        appliedThrough = cursor
        favoritesThrough = cursor
        favoriteItems.removeAll()
    }

    mutating func finishTrashReview() {
        appliedThrough = cursor
        trashThrough = cursor
        trashItems.removeAll()
    }

    @discardableResult
    mutating func undo() -> Decision? {
        guard canUndo, let last = decisions.popLast() else { return nil }
        cursor -= 1
        switch last {
        case .keep: keptCount -= 1
        case .favorite: keptCount -= 1; favoriteItems.removeLast()
        case .trash: trashItems.removeLast()
        case .skip: skippedCount -= 1
        }
        return last
    }
}

enum GalleryError: LocalizedError {
    case address, login, expired, unavailable(Int), invalid, mismatch, access, emptyCollection
    case credentials, incompleteSession, loginRejected(UUID, Date), differentAccount, noExtension
    var errorDescription: String? {
        switch self {
        case .address: return "请输入主相册的 HTTPS 地址，例如 https://photos.example.com。"
        case .login: return "请先登录 NAS 相册。"
        case .credentials: return "相册账号或密码不正确。已设置管理员账号时，请填写完整账号。"
        case .incompleteSession: return "未收到完整的登录会话，请检查相册地址和 HTTPS 代理设置。"
        case .expired, .loginRejected: return "NAS 已锁定，请在「我的」重新验证身份。"
        case .differentAccount: return "账号、图库权限或登录状态已变化，无法沿用原有离线内容。请检查账号和访问权限。"
        case .noExtension: return "服务没有延长有效期，请稍后再试。原到期时间不变。"
        case .unavailable(429): return "请求过于频繁，请稍后再试。"
        case .unavailable(let code): return "相册服务暂时不可用（HTTP \(code)）。"
        case .invalid: return "主相册返回的数据无效，请检查地址和服务版本。"
        case .mismatch: return "原件与图库记录不一致，请刷新后再试。"
        case .access: return "当前账号无权查看此内容。"
        case .emptyCollection: return "此相册暂无可保存的内容，已有离线副本会保留。"
        }
    }
}

struct GallerySession: Codable, Sendable, Equatable {
    let origin: URL
    let displayName: String
    let cookie: String
    let proof: String
    let expires: Date
    let scope: UUID
    var username: String?
    var role: String?
    var account: NASAccount?

    var isLocked: Bool { cookie.isEmpty || expires <= Date() }

    var locked: Self {
        Self(origin: origin, displayName: displayName, cookie: "", proof: "", expires: expires,
             scope: scope, username: username, role: role, account: account)
    }

    var isGlobalAdmin: Bool {
        guard role == "admin" else { return false }
        if let account {
            if let accRole = account.role, accRole != "admin" { return false }
            if account.allowedLibraryIds != nil { return false }
        }
        return true
    }

    func invalidated(by error: Error, now: Date = Date()) -> Bool {
        switch error {
        case GalleryError.loginRejected(let id, let end): return scope == id && expires == end
        case GalleryError.expired: return expires <= now
        default: return false
        }
    }

    static func origin(_ input: String) throws -> URL {
        guard let url = URL(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", url.host?.isEmpty == false, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/" else {
            throw GalleryError.address
        }
        return url
    }

    /// Parses either a direct HTTPS web gallery URL (stripping path/query/fragment)
    /// or a Lumina pairing QR payload (JSON/URL containing a `gallery` field).
    static func parseScannedOrigin(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        func normalizeOrigin(_ candidate: String) -> String? {
            guard let url = URL(string: candidate.trimmingCharacters(in: .whitespacesAndNewlines)),
                  url.scheme == "https", let host = url.host, !host.isEmpty,
                  url.user == nil, url.password == nil else { return nil }
            var comps = URLComponents()
            comps.scheme = "https"
            comps.host = host
            comps.port = url.port
            guard let normalized = comps.url, (try? Self.origin(normalized.absoluteString)) != nil else { return nil }
            return normalized.absoluteString
        }
        if trimmed.hasPrefix("{"), let data = trimmed.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let gallery = obj["gallery"] as? String, let resolved = normalizeOrigin(gallery) {
                return resolved
            }
            return nil
        }
        if let comps = URLComponents(string: trimmed),
           let gallery = comps.queryItems?.first(where: { $0.name == "gallery" })?.value,
           let resolved = normalizeOrigin(gallery) {
            return resolved
        }
        return normalizeOrigin(trimmed)
    }

    func request(_ path: String, query: [String: String] = [:], extraCookie: String? = nil) throws -> URLRequest {
        guard !isLocked else { throw GalleryError.expired }
        var url = origin.appending(path: "api/" + path)
        if !query.isEmpty {
            url.append(queryItems: query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) })
            // Fastify treats a literal plus as a space in search terms and folder names.
            guard let encoded = URL(string: url.absoluteString.replacingOccurrences(of: "+", with: "%2B")) else {
                throw GalleryError.address
            }
            url = encoded
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        let combinedCookie = if let extraCookie, !extraCookie.isEmpty { "\(cookie); \(extraCookie)" } else { cookie }
        request.setValue(combinedCookie, forHTTPHeaderField: "Cookie")
        request.setValue(proof, forHTTPHeaderField: "X-Lumina-Session-Proof")
        request.httpShouldHandleCookies = false
        return request
    }
}

struct GalleryPage: Sendable {
    let ids: [Int]
    let filter: [String: String]
    var cursor = 0
    var start = 0
    mutating func center(on id: Int?) {
        guard let id, let offset = ids.firstIndex(of: id), offset >= 256 else { return }
        start = max(0, offset - 128)
        cursor = start
    }
    var newer: GalleryPage {
        let begin = max(0, start - 256)
        return GalleryPage(ids: Array(ids[begin..<start]), filter: filter)
    }
    var months: [String: Int] = [:]
    var next: [Int] { Array(ids.dropFirst(cursor).prefix(256)) }
    var remaining: Int { max(0, ids.count - cursor) }

    // Albums and searches retain their server ID order, but not every row
    // ever opened. Do not advance either cursor on an incomplete response.
    mutating func merge(_ batch: [RemotePhoto], with prior: [RemotePhoto], newer: Bool) throws -> [RemotePhoto] {
        guard start >= 0, start <= cursor, cursor <= ids.count else { throw GalleryError.invalid }
        let request = newer ? self.newer.next : next
        guard batch.count == request.count, Set(batch.map(\.id)) == Set(request),
              prior.count == cursor - start else { throw GalleryError.invalid }
        var first = newer ? start - batch.count : start
        var last = newer ? cursor : cursor + batch.count
        if newer { last = min(last, first + WallWindow.limit) }
        else { first = max(first, last - WallWindow.limit) }
        var rows = [Int: RemotePhoto]()
        for photo in prior + batch {
            guard rows.updateValue(photo, forKey: photo.id) == nil else { throw GalleryError.invalid }
        }
        let result = ids[first..<last].compactMap { rows.removeValue(forKey: $0) }
        guard result.count == last - first else { throw GalleryError.invalid }
        start = first
        cursor = last
        return result
    }
}

struct AlbumLink: Identifiable, Sendable {
    let id: String
    let title: String
    let count: Int
    let symbol: String
    var filter: [String: String] = [:]
    var localID: String?
    var preview: [RemotePhoto]?
    var depth = 0
    var locked = false
    var unlocked = false
    var subset: LocalSubset?
    var members: Set<String>?
    var ids: [Int]?
    var editable = false
    var smart: SmartRule?
    var preserveOrder = false
    var serverCoverID: Int?

    func gallery(local: [LocalPhoto], remote: [RemotePhoto]) -> [GalleryItem] {
        guard preserveOrder, let ids else {
            return GalleryItem.merged(local: local, remote: remote).filter { item in
                item.remote != nil || (item.local.map { subset?.includes($0) == true } ?? false)
            }
        }
        // A family project can span pages. Retain the chosen cover and the shared
        // sequence even if the media API returns pages in timestamp order.
        let keys = Set(remote.compactMap(\.identity))
        let matches = keys.isEmpty ? [] : local.filter { $0.identity.map(keys.contains) ?? false }
        let merged = GalleryItem.merged(local: matches, remote: remote)
        var byID = [Int: GalleryItem]()
        for item in merged {
            if let id = item.remote?.id { byID[id] = item }
        }
        return ids.compactMap { byID.removeValue(forKey: $0) }
    }
}

struct AlbumTree: Decodable {
    struct Node: Decodable {
        let id: Int
        let name: String
        let itemCount: Int
        let children: [Node]
        func links(_ depth: Int) -> [AlbumLink] {
            [AlbumLink(id: "a\(id)", title: name, count: itemCount, symbol: "rectangle.stack",
                       filter: ["albumId": String(id)], depth: depth)] + children.flatMap { $0.links(depth + 1) }
        }
    }
    let albums: [Node]
}

struct FolderTree: Decodable {
    struct Node: Decodable {
        let libraryId: Int
        let libraryName: String?
        let name: String?
        let folderPath: String?
        let totalCount: Int
        let coverMediaId: Int?
        let isLocked: Bool?
        let effectiveLocked: Bool?
        let isUnlocked: Bool?
        let isExcluded: Bool?
        let effectiveExcluded: Bool?
        let children: [Node]
        func links(_ depth: Int) -> [AlbumLink] {
            if isExcluded == true || effectiveExcluded == true { return [] }
            let path = folderPath ?? ""
            let unlockedNow = isUnlocked == true
            let sealed = (isLocked == true || effectiveLocked == true) && !unlockedNow
            let symbol = sealed ? "lock.fill" : (unlockedNow ? "lock.open.fill" : (depth == 0 ? "externaldrive" : "folder"))
            let link = AlbumLink(id: "f\(libraryId):\(path)", title: libraryName ?? name ?? path, count: totalCount,
                                 symbol: symbol,
                                 filter: ["libraryId": String(libraryId), "folderPath": path, "includeSubfolders": "1"],
                                 depth: depth, locked: sealed, unlocked: unlockedNow, serverCoverID: coverMediaId)
            return [link] + (sealed ? [] : children.flatMap { $0.links(depth + 1) })
        }
    }
    let libraries: [Node]
}

struct Discovery: Sendable {
    struct People: Decodable {
        struct Person: Decodable { let id: Int; let displayName: String; let mediaCount: Int; let isHidden: Bool; var coverFaceId: Int? }
        let people: [Person]
    }
    struct Places: Decodable {
        struct City: Decodable { let locationName: String; let count: Int }
        let cities: [City]
    }
    struct Memories: Decodable {
        struct Group: Decodable { let year: Int; let dayBucket: String; let items: [RemotePhoto] }
        let memories: [Group]
        var isNearbyFallback: Bool?
    }
    struct Results: Decodable {
        struct Hit: Decodable { let media: RemotePhoto }
        let items: [Hit]
    }
    var nearby = false
    var people = [AlbumLink]()
    var cities = [AlbumLink]()
    var memories = [AlbumLink]()
}

enum LibraryScale: String, CaseIterable, Sendable {
    case year = "年", month = "月", day = "日", all = "全部"
}

struct Period: Identifiable, Sendable {
    let id: Date
    let range: Range<Int>

    static func make(_ rows: [GalleryItem], scale: LibraryScale, calendar: Calendar = .current) -> [Period] {
        guard scale != .all else { return [] }
        let component: Calendar.Component = scale == .year ? .year : scale == .month ? .month : .day
        var periods = [Period]()
        var first = 0
        while first < rows.count {
            let date = rows[first].date
            let start = calendar.dateInterval(of: component, for: date)?.start ?? date
            var end = first + 1
            while end < rows.count && rows[end].date >= start { end += 1 }
            periods.append(Period(id: start, range: first..<end))
            first = end
        }
        return periods
    }
}

enum LocalSubset: Hashable, Sendable {
    case recent, videos, live, screenshots, photos, favorites, search(String), year(Int)

    func includes(_ photo: LocalPhoto, calendar: Calendar = .current) -> Bool {
        switch self {
        case .recent: return true
        case .year(let year): return photo.date != .distantPast && calendar.component(.year, from: photo.date) == year
        case .videos: return photo.video
        case .live: return photo.live
        case .screenshots: return photo.screenshot
        case .photos: return !photo.video
        case .favorites: return photo.favorite
        case .search(let query):
            let parts = calendar.dateComponents([.year, .month, .day], from: photo.date)
            var keywords = photo.video ? "视频" : "照片 图片"
            if photo.live { keywords += " 实况 Live" }
            if photo.screenshot { keywords += " 截图 屏幕快照" }
            if photo.favorite { keywords += " 收藏 喜爱" }
            if photo.date != .distantPast, let y = parts.year, let m = parts.month, let d = parts.day {
                keywords += String(format: " %04d-%02d-%02d %d年%d月%d日", y,m,d,y,m,d)
            }
            return query.split(whereSeparator: \.isWhitespace).allSatisfy { keywords.localizedCaseInsensitiveContains(String($0)) }
        }
    }
}

enum LibrarySignal: String, Sendable {
    case missing = "NAS 原件缺失", failed = "上传或入库失败", waiting = "等待上传"
    case paused = "上传已暂停", sending = "上传中", uploaded = "已上传", verified = "已独立备份"
    case matched = "已匹配 NAS", phone = "仅本机", nas = "仅 NAS", offline = "离线可用"

    static func queue(_ state: QueueState) -> Self {
        switch state {
        case .waiting: .waiting
        case .paused: .paused
        case .active: .sending
        case .failed: .failed
        }
    }

    static func receipt(_ value: Receipt) -> Self {
        if value.ingestStatus == "failed" { return .failed }
        return value.independentlyBacked
            ? .verified : .uploaded
    }

    static func resolve(_ row: GalleryItem, queue: QueueState? = nil, saved: Bool = false) -> Self {
        if row.remote?.isMissing == true { return .missing }
        if queue == .failed || row.local?.ingestFailed == true { return .failed }
        if let queue { return Self.queue(queue) }
        guard let local = row.local else { return saved ? .offline : .nas }
        if local.backed { return .verified }
        if local.uploaded { return .uploaded }
        return row.remote == nil ? .phone : .matched
    }
}

enum MarkerStyle: String, CaseIterable, Sendable {
    case minimal = "极简", standard = "标准", complete = "完整"
    func shows(_ state: LibrarySignal) -> Bool {
        switch self {
        case .minimal: return [.missing, .failed, .sending].contains(state)
        case .standard: return ![.phone, .uploaded, .verified, .matched].contains(state)
        case .complete: return true
        }
    }
}

enum BackupFilter: String, CaseIterable, Sendable {
    case all = "全部状态", new = "未上传", waiting = "等待上传", sending = "上传中"
    case failed = "上传或入库失败", pending = "待独立备份", verified = "已核验", missing = "原件缺失", saved = "已离线"
    var dependsOnQueue: Bool { self != .all && self != .saved && self != .missing }

    func allows(_ row: GalleryItem, failedIDs: Set<String>, running: Set<String>, queue: QueueState? = nil, saved: Bool = false) -> Bool {
        if self == .all { return true }
        let id = row.local?.id ?? ""
        let state = LibrarySignal.resolve(row, queue: failedIDs.contains(id) ? .failed : running.contains(id) ? .active : queue, saved: saved)
        switch self {
        case .all: return true
        case .failed: return state == .failed
        case .new: return state == .phone
        case .waiting: return state == .waiting || state == .paused
        case .sending: return state == .sending
        case .verified: return state == .verified
        case .pending: return state == .uploaded
        case .missing: return state == .missing
        case .saved: return saved
        }
    }
}

struct PhotoQuery: Sendable {
    var conditions = SearchConditions()
    private let calendar: Calendar
    var terms = [String]()
    var filter = [String:String]()
    var topics = [[SceneTopic]]()
    var keywords = [String]()
    static func phrase(_ input:String) -> String {
        var text = input.trimmingCharacters(in:.whitespacesAndNewlines)
        for prefix in ["帮我找一下","帮我找","找一下","找出","看看","搜索"] where text.hasPrefix(prefix) && text.count > prefix.count {
            text = String(text.dropFirst(prefix.count)).trimmingCharacters(in:.whitespaces)
            break
        }
        for token in ["去年","前年","今年","本月","上个月","今天","昨天","前天"] where text.hasPrefix(token) {
            text = token + " " + text.dropFirst(token.count)
        }
        if text.count >= 5, Int(text.prefix(4)) != nil, text.dropFirst(4).first == "年" {
            text = String(text.prefix(5)) + " " + text.dropFirst(5)
        }

        if text.contains("拍的") || text.contains("拍摄的") || text.contains("拍下的") || text.contains("的照片") || text.contains("的日落") {
            for token in ["拍摄的","拍下的","拍的","的"] { text = text.replacingOccurrences(of:token,with:" ") }
            text = text.split(whereSeparator: \.isWhitespace).map { s in
                s.first == "在" && s.count > 1 ? String(s.dropFirst()) : String(s)
            }.joined(separator:" ")
        }
        return SearchConditions.normalize(text)
    }
    init(_ input: String, today: Date = Date(), calendar: Calendar = .current) {
        self.calendar = calendar
        var words = [String]()
        for part in Self.phrase(input).split(whereSeparator: \.isWhitespace) {
            var word = String(part)
            if conditions.accept(word) { continue }
            if let dates = SearchConditions.dates(word, today: today, calendar: calendar) {
                filter["dateFrom"] = dates.0
                filter["dateTo"] = dates.1
                continue
            }
            if ["今天","昨天","前天","本月","上个月"].contains(word) {
                let month = word=="本月" || word=="上个月"
                let delta = (word=="本月" || word=="今天") ? 0 : word=="前天" ? -2 : -1
                if let date=calendar.date(byAdding:month ? .month:.day,value:delta,to:today) {
                    let parts=calendar.dateComponents([.year,.month,.day],from:date)
                    if let y=parts.year,let m=parts.month,let d=parts.day {
                        word=String(format:"%04d-%02d",y,m)+(month ? "":String(format:"-%02d",d))
                    }
                }
            }
            if ["今年","去年","前年"].contains(word) {
                word = String(calendar.component(.year, from: today) - (word == "去年" ? 1 : word == "前年" ? 2 : 0))
            }
            if word.hasSuffix("年以前"), let y = Int(word.dropLast(3)), (1001...9999).contains(y) {
                filter["dateFrom"] = "1000-01-01"; filter["dateTo"] = "\(y - 1)-12-31"
                terms.append(word)
                continue
            }
            let year = word.hasSuffix("年") ? String(word.dropLast()) : word
            if year.count == 4, let y = Int(year), (1000...9999).contains(y) {
                filter["dateFrom"] = year + "-01-01"; filter["dateTo"] = year + "-12-31"
                terms.append(year + "年")
                continue
            }
            let parts = word.split(separator: "-")
            if (parts.count == 2 || parts.count == 3), parts[0].count == 4, let y = Int(parts[0]), let m = Int(parts[1]), (1...12).contains(m),
               let date = Calendar(identifier: .gregorian).date(from: DateComponents(year:y,month:m,day:1)),
               let days = Calendar(identifier: .gregorian).range(of: .day, in: .month, for: date) {
                let day = parts.count == 3 ? Int(parts[2]) : nil
                if parts.count == 2 || days.contains(day ?? 0) {
                    let prefix = String(format:"%04d-%02d",y,m)
                    filter["dateFrom"] = prefix + String(format:"-%02d",day ?? 1)
                    filter["dateTo"] = prefix + String(format:"-%02d",day ?? days.count)
                    terms.append(day == nil ? prefix : filter["dateFrom"]!)
                    continue
                }
            }
            switch word {
            case "1星", "2星", "3星", "4星", "5星": filter["minRating"] = String(word.prefix(1))
            case "RAW", "raw": filter["rawOnly"] = "1"
            case "待整理": filter["inbox"] = "1"
            case "视频": filter["type"] = "video"
            case "照片","图片": filter["type"] = "photo"
            case "收藏","喜爱": filter["favorite"] = "1"
            case "实况","Live": filter["hasLivePhotoOnly"] = "1"
            case "截图","屏幕快照": filter["screenshots"] = "1"
            default:
                words.append(word)
                let matches = SceneTopic.allCases.filter { $0.matches(word) }
                if !matches.isEmpty { topics.append(matches); continue }
                keywords.append(word); continue
            }
            terms.append(word)
        }
        if !words.isEmpty { filter["search"] = words.joined(separator: " ") }
    }

    func localIDs(_ photos: [LocalPhoto], albums: [SceneTopic:Set<String>], index: [String: PhotoInsight] = [:],
                  membership: AlbumMembership? = nil) -> Set<String> {
        guard !nasOnly else { return [] }
        let period = SearchConditions.interval(filter, calendar)
        let video = filter["type"].map { $0 == "video" }
        let favorite = filter["favorite"] == "1", live = filter["hasLivePhotoOnly"] == "1"
        let screenshot = filter["screenshots"] == "1"
        return Set(photos.compactMap { photo in
            let id = "p:" + photo.id
            let record = index[photo.id].flatMap { $0.modified == photo.modified ? $0 : nil }
            guard period?.contains(photo.date) != false, video == nil || photo.video == video,
                  !favorite || photo.favorite, !live || photo.live, !screenshot || photo.screenshot,
                  conditions.includes(photo, record, membership: membership, calendar: calendar),
                  keywords.allSatisfy({ record?.matches($0) == true || photo.originalName?.localizedStandardContains($0) == true }),
                  topics.allSatisfy({ group in group.contains { albums[$0]?.contains(id) == true || record?.scenes.contains($0) == true } }) else { return nil }
            return id
        })
    }
}

enum OfflineAvailability: String, Sendable {
    case original = "离线原图", preview = "仅缩略图", network = "需联网"

    static func resolve(_ photo: RemotePhoto, saved: [Int:RemotePhoto], preview: Bool) -> Self {
        if saved[photo.id]?.canRepresent(photo) == true { return .original }
        return preview ? .preview : .network
    }
}

extension PhotoQuery {
    var nasOnly: Bool { filter["minRating"] != nil || filter["rawOnly"] != nil || filter["inbox"] != nil }
    var requiresNAS: Bool { nasOnly || conditions.needsFaces || conditions.filed != nil || conditions.family }

    func offline(cached: [RemotePhoto], saved: [Int:RemotePhoto], trashed: Set<Int>,
                 location: String? = nil, pending: FavoriteLedger = FavoriteLedger()) throws -> [RemotePhoto] {
        guard !requiresNAS, conditions.backup == nil else { throw GalleryError.invalid }
        let period = SearchConditions.interval(filter, calendar)
        let words = (filter["search"] ?? "").split(whereSeparator: \.isWhitespace).map(String.init)
        var records = saved
        for photo in cached {
            try Task.checkCancellation()
            var fresh = photo
            if let copy = saved[photo.id], copy.canRepresent(photo), photo.searchTags == nil {
                fresh.searchTags = copy.searchTags
            }
            records[photo.id] = fresh
        }
        for edit in pending.pending.values {
            guard let photo = records[edit.id], edit.matches(photo) else { continue }
            records[edit.id]?.isFavorite = edit.value
        }
        return try records.values.filter { photo in
            try Task.checkCancellation()
            guard !trashed.contains(photo.id), photo.deletedAt == nil,
                  period?.contains(photo.date) != false,
                  filter["type"].map({ $0 == photo.mediaType }) != false,
                  filter["favorite"] != "1" || photo.isFavorite,
                  !conditions.unfavorited || !photo.isFavorite,
                  filter["hasLivePhotoOnly"] != "1" || photo.hasLivePhoto,
                  filter["screenshots"] != "1" || photo.isScreenshot == true,
                  !conditions.night || SearchConditions.atNight(photo.date, calendar: calendar),
                  conditions.minimumBytes.map({ photo.fileSize >= $0 }) != false,
                  location == nil || location == photo.locationName,
                  !conditions.screenshotsOrChat || (photo.mediaType == "photo" &&
                    (photo.isScreenshot == true || AlbumMembership.isWeChat(photo.filename))) else { return false }
            let place = photo.locationName ?? ""
            if let city = conditions.city, !SearchConditions.matchesCity(city, in: place) { return false }
            let text = [photo.filename, place] + (photo.searchTags ?? [])
            return words.allSatisfy { word in text.contains { $0.localizedStandardContains(word) } }
        }.sorted { $0.date == $1.date ? $0.id < $1.id : $0.date > $1.date }
    }
}

struct PhotoInsight: Sendable, Codable {
    let modified: Double?
    var digest: String?
    var bytes: Int64 = 0
    var light = 0.5
    var sharpness = 10.0
    var filename: String?
    var closed = false
    var ocrReady = false
    var faceReady = false
    var faceCount: Int?
    var text = ""
    var signature: UInt64?
    var scenes = [SceneTopic]()
    var labels = [String]()
    var problems: [String] {
        var values = [String]()
        if light < 0.17 { values.append("过暗") }
        if sharpness < 4.2 { values.append("模糊") }
        if closed { values.append("闭眼") }
        return values
    }
    func matches(_ term:String) -> Bool {
        let needle = term.replacingOccurrences(of:" ",with:"")
        return text.replacingOccurrences(of:" ",with:"").localizedStandardContains(needle)
            || labels.contains(term) || problems.contains(term) || filename?.localizedStandardContains(term) == true
    }
}

struct ReviewSet: Identifiable, Sendable {
    let kind: String
    let photos: [LocalPhoto]
    let id: String

    init(kind: String, photos: [LocalPhoto]) {
        self.kind = kind
        self.photos = photos
        // Ranking and favorite changes must not change the group's identity.
        let key = photos.map(\.id).sorted().joined(separator: "\u{0}")
        id = kind + SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func reasons(for photo: LocalPhoto, records: [String: PhotoInsight]) -> [String] {
        var labels = [String]()
        if photo.favorite { labels.append("已收藏") }
        if let info = records[photo.id] {
            if info.sharpness >= 4.2 && info.sharpness == photos.compactMap({ records[$0.id]?.sharpness }).max() {
                labels.append("组内清晰度最高")
            }
            if info.faceReady && !info.closed && photos.contains(where: { records[$0.id]?.closed == true }) {
                labels.append("未检出闭眼")
            }
            if info.light >= 0.17 && photos.contains(where: { (records[$0.id]?.light ?? 1) < 0.17 }) {
                labels.append("曝光较好")
            }
        }
        if photo.pixels > 0 && photo.pixels == photos.map(\.pixels).max() { labels.append("组内像素最高") }
        if photo.backed { labels.append("有独立备份记录") }
        if labels.isEmpty { labels.append(kind == "完全重复" ? "原件摘要一致" : "综合评分优先，请人工确认") }
        return labels
    }

    func estimate(keeping id: String, records: [String: PhotoInsight]) -> (bytes: Int64, unknown: Int) {
        var size: Int64 = 0, unknown = 0
        for item in photos where item.id != id {
            let bytes = records[item.id]?.bytes ?? item.originalBytes ?? 0
            if bytes > 0 { size += bytes } else { unknown += 1 }
        }
        return (size, unknown)
    }
    static func groups(_ photos:[LocalPhoto], _ records:[String:PhotoInsight]) -> [Self] {
        var exact = [String:[LocalPhoto]](), bursts = exact
        var buckets = [UInt64:[Int]]()
        var clusters = [[LocalPhoto]]()
        var sums = [UInt64]()
        func quality(_ p:LocalPhoto) -> Double {
            let record = records[p.id]
            let pixels = min(40.0,Double(p.pixels)/1e6)
            let score = min(24.0, record?.sharpness ?? 0) - Double(record?.problems.count ?? 0)*25
            return (p.favorite ? 100 : 0) + (p.backed ? 1 : 0) + pixels + score
        }
        for p in photos {
            guard let record = records[p.id], record.modified == p.modified else { continue }
            if let key = record.digest { exact[key, default:[]].append(p) }
            if let key = p.burst { bursts[key, default:[]].append(p) }
            guard let sig = record.signature, sig.nonzeroBitCount > 5, sig.nonzeroBitCount < 59 else { continue }
            let keys: [UInt64] = (0..<4).map { ((sig >> ($0 * 16)) & 65535) | (UInt64($0) << 16) }
            var hit: Int?
            for key in keys {
                if let i = buckets[key]?.suffix(96).first(where: { (sums[$0] ^ sig).nonzeroBitCount <= 6 &&
                    abs((records[clusters[$0][0].id]?.light ?? 0) - record.light) < 0.16 }) {
                    hit = i; break
                }
            }
            if let hit { clusters[hit].append(p) }
            else {
                for key in keys { buckets[key, default:[]].append(clusters.count) }
                sums.append(sig); clusters.append([p])
            }
        }
        func sets(_ kind:String,_ values:[[LocalPhoto]]) -> [Self] {
            values.filter { $0.count > 1 }.map { group in
                Self(kind:kind, photos:group.sorted {
                    let left = quality($0), right = quality($1)
                    return left == right ? $0.id < $1.id : left > right
                })
            }.sorted { $0.photos[0].date > $1.photos[0].date }
        }
        let distinct = clusters.filter { group in
            guard group.count>1 else { return false }
            let first = records[group[0].id]?.digest
            return first == nil || group.contains { records[$0.id]?.digest != first }
        }
        return sets("完全重复",Array(exact.values)) + sets("连拍",Array(bursts.values)) + sets("相似",distinct)
    }
}

struct SearchPreset: Hashable, Codable, Sendable {
    struct Facet: Hashable, Codable, Sendable {
        let label: String
        let name: String
        let value: String
    }
    var text = ""
    var mode = 0
    var facets = [Facet]()
    var title: String { (facets.map(\.label) + [text]).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines) }
    var tokens: [String] { PhotoQuery.phrase(text).split(whereSeparator: \.isWhitespace).map(String.init) }
    var filter: [String: String] {
        var result = PhotoQuery(text).filter
        if mode == 1 || mode == 3 {
            for facet in facets where ["personId", "location"].contains(facet.name) { result[facet.name] = facet.value }
        }
        return result
    }
    mutating func replaceToken(at index: Int, with replacement: String?) {
        var values = tokens
        guard values.indices.contains(index) else { return }
        if let replacement { values[index] = replacement }
        else { values.remove(at: index) }
        text = values.joined(separator: " ")
    }

    func canPreview(offline: Bool) -> Bool { mode == 0 || (offline && mode != 2) }
    var submitLabel: String {
        switch mode {
        case 1: "在 NAS 搜索"
        case 2: "用 NAS 的 AI 搜索"
        case 3 where localScope: "搜索本机和 NAS"
        case 3: "在 NAS 搜索"
        default: "搜索本机"
        }
    }
    var localScope: Bool { (mode == 0 || mode == 3) && facets.isEmpty }
    var relaxed: Self? {
        var result = self
        guard tokens.count + facets.count > 1 else { return nil }
        if !facets.isEmpty { result.facets.removeLast() }
        else { result.text = tokens.dropLast().joined(separator: " ") }
        return result.title.isEmpty ? nil : result
    }
    var scopeLabel: String {
        switch mode {
        case 3: "全部"
        case 2: "AI 语义"
        case 1: "NAS"
        default: "本机"
        }
    }
}

struct SearchHistory: Codable, Sendable {
    var recent = [SearchPreset]()
    var saved = [SearchPreset]()
    mutating func record(_ value: SearchPreset) {
        guard !value.title.isEmpty else { return }
        recent.removeAll { $0 == value }
        recent.insert(value, at: 0)
        recent = Array(recent.prefix(24))
    }
    mutating func pin(_ value: SearchPreset) {
        if saved.contains(value) { saved.removeAll { $0 == value } }
        else if !value.title.isEmpty { saved.insert(value, at: 0) }
    }
}

struct OCRHit: Sendable {
    let before: String
    let match: String
    let after: String
    static func find(_ text: String, words: [String]) -> Self? {
        guard !words.isEmpty, !text.isEmpty else { return nil }
        let clean = text.filter { !$0.isWhitespace }
        for word in words where !word.isEmpty {
            if let hit = clean.range(of: word, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]) {
                return Self(before: String(clean[..<hit.lowerBound].suffix(6)), match: String(clean[hit]),
                            after: String(clean[hit.upperBound...].prefix(10)))
            }
        }
        return nil
    }
}

struct SearchBatch: Sendable {
    let results: [GalleryItem]
    let excerpts: [String: OCRHit]
    static func combine(local: [LocalPhoto], localHits: Set<String>, remote: [RemotePhoto],
                        mode: Int, index: [String: PhotoInsight], keywords: [String]) -> Self {
        if mode == 2 {
            var seen = Set<Int>()
            return Self(results: remote.filter { seen.insert($0.id).inserted }.map { GalleryItem(local: nil, remote: $0) }, excerpts: [:])
        }
        let photos = GalleryItem.merged(local: local, remote: remote).filter { row in
            (mode != 1 && localHits.contains(row.id)) || (mode != 0 && row.remote != nil)
        }
        var hits = [String: OCRHit]()
        if mode != 1 && !keywords.isEmpty {
            for photo in photos {
                guard let local = photo.local, let value = index[local.id], value.modified == local.modified,
                      let hit = OCRHit.find(value.text, words: keywords) else { continue }
                hits[photo.id] = hit
            }
        }
        return Self(results: photos, excerpts: hits)
    }
}

struct DownloadStats: Sendable {
    var total: Int
    var done = 0
    var reused = 0
    var known: Int64 = 0
    var measured = 0
    var completedBytes: Int64 = 0
    var network: Int64 = 0
    var current: Int64 = 0
    var estimate: Int64 {
        guard measured > 0, total > 0 else { return known }
        return max(known, Int64(min(Double(Int64.max / 2), Double(known) * Double(total) / Double(measured))))
    }
    func remaining(at speed: Double) -> Int? {
        let remaining = estimate - completedBytes - current
        guard speed.isFinite, speed > 0, remaining > 0 else { return nil }
        return Int(min(31_536_000.0, (Double(remaining) / speed).rounded(.up)))
    }
}

struct DownloadJob: Identifiable, Codable, Sendable {
    enum Phase: String, Codable { case waiting = "等待下载", running = "下载中", paused = "已暂停", failed = "下载失败", finished = "已完成" }
    let id: UUID
    let title: String
    let source: String?
    let filter: [String: String]
    var total: Int
    var bytes: Int64
    var completed = 0
    var reused = 0
    var committing = false
    var approval: TravelApproval?
    var phase = Phase.waiting
    var error: String?
    var isAlbum: Bool { source != nil }

    var recovered: Self {
        var next = self
        if committing {
            next.phase = .failed
            next.error = "系统写入时中断。请检查系统相册后取消此任务，避免重复保存。"
        } else if phase == .running { next.phase = .waiting }
        return next
    }
}

struct ReviewDecisions: Codable, Sendable {
    var picks = [String: String]()
    var hidden = Set<String>()
    var pending = [String: TimeInterval]()
    // Category-specific so "ignore blurry" never suppresses a backup warning.
    // Optional to keep previously saved decisions decodable.
    var ignoredSuggestions: [String:TimeInterval]?

    mutating func ignore(_ photo: LocalPhoto, in category: OrganizationCategory) {
        guard let stamp = photo.modified else { return }
        if ignoredSuggestions == nil { ignoredSuggestions = [:] }
        ignoredSuggestions?[category.key(photo)] = stamp
    }

    func keeper(_ group: ReviewSet) -> LocalPhoto? {
        if let pick = picks[group.id], let item = group.photos.first(where: { $0.id == pick }) { return item }
        return group.photos.first
    }
    mutating func choose(_ photo: LocalPhoto, in group: ReviewSet) {
        guard group.photos.contains(where: { $0.id == photo.id }) else { return }
        picks[group.id] = photo.id
        pending[photo.id] = nil
    }
    mutating func dismiss(_ group: ReviewSet) {
        guard ["相似", "完全重复", "连拍"].contains(group.kind) else { return }
        hidden.insert(group.id)
        picks[group.id] = nil
        for photo in group.photos { pending[photo.id] = nil }
    }
    mutating func queue(_ photo: LocalPhoto, in group: ReviewSet) {
        guard !hidden.contains(group.id), keeper(group)?.id != photo.id,
              group.photos.contains(where: { $0.id == photo.id }), let stamp = photo.modified else { return }
        if pending[photo.id] == stamp { pending[photo.id] = nil } else { pending[photo.id] = stamp }
    }
    mutating func prune(_ photos: [LocalPhoto]) {
        let valid = Set(photos.compactMap { p in pending[p.id] != nil && pending[p.id] == p.modified ? p.id : nil })
        pending = pending.filter { valid.contains($0.key) }
    }
}
