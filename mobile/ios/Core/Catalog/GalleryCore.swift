import Foundation
import CoreGraphics
import CryptoKit

struct LocalFingerprint: Codable, Sendable {
    var modified: TimeInterval
    var key: String
    var primaryBytes: Int64?
    // Backup receipts have their own durable store. Never recreate a cleared analysis index from them.
    var fromReceipt: Bool?

    // A refresh can run between hashing and publishing. Only fill missing
    // identities on unchanged, still-visible assets. Never replace a receipt.
    @discardableResult
    static func merge(_ entries: [String: LocalFingerprint], into photos: inout [LocalPhoto],
                      offsets: [String: Int], keys: inout [String: LocalFingerprint]) -> Int {
        var count = 0
        for (id, entry) in entries {
            guard entry.fromReceipt != true, let i = offsets[id], photos.indices.contains(i),
                  photos[i].id == id, photos[i].modified == entry.modified, photos[i].identity == nil,
                  keys[id]?.fromReceipt != true else { continue }
            photos[i].identity = entry.key
            if !photos[i].live { photos[i].originalBytes = entry.primaryBytes }
            keys[id] = entry
            count += 1
        }
        return count
    }
}

// A checkpoint replaces the complete protected index. Grow the interval with
// the index so fast scans do not rewrite it once per 64 matching photos.
struct FingerprintCheckpoints {
    private(set) var pending = 0
    private var threshold = 64
    private var deadline = ContinuousClock.now.advanced(by: .seconds(120))

    mutating func record(_ added: Int, total: Int, now: ContinuousClock.Instant = .now) -> Bool {
        pending += added
        guard pending > 0 && (pending >= threshold || now >= deadline) else { return false }
        threshold = max(64, total / 4)
        deadline = now.advanced(by: .seconds(120))
        pending = 0
        return true
    }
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
    var offlineSource: String { AlbumLink.singlePrefix + String(id) }
    var systemSaveNotice: String {
        "将从 NAS 下载「\(filename)」\(hasLivePhoto ? "和实况视频" : "")，可能产生重复项目。退出账号不会清除系统相册中的原件。"
    }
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

    func fillingDigest(from verified: RemotePhoto) -> RemotePhoto? {
        guard contentKey == nil, isMissing != true,
              case .available(var merged) = OriginalCheck.resolve(self, found: verified) else { return nil }
        merged.isFavorite = isFavorite
        merged.searchTags = searchTags
        return merged
    }
}

// Rechecking a missing item is deliberately separate from acceptsVerification.
// A stale missing row must never authorize an export, offline save or deletion.
enum OriginalCheck: Sendable {
    case available(RemotePhoto), missing, changed, notVisible, unverified

    static func resolve(_ selected: RemotePhoto, found: RemotePhoto?) -> Self {
        guard selected.deletedAt == nil, let found, found.deletedAt == nil else { return .notVisible }
        guard found.id == selected.id, selected.libraryId == nil || selected.libraryId == found.libraryId else {
            return .changed
        }
        if found.isMissing == true { return .missing }
        guard selected.sameMetadata(as: found),
              selected.sourceVersion == nil || selected.sourceVersion == found.sourceVersion else { return .changed }
        guard found.identity != nil else { return .unverified }
        if let expected = selected.contentKey, expected.lowercased() != found.contentKey?.lowercased() { return .changed }
        // Single-item verification has no wall position. Keep the selected
        // row's ordering, including when the viewer is outside the loaded page.
        var verified = found
        verified.wallDay = selected.wallDay
        verified.wallTime = selected.wallTime
        verified.wallOrder = selected.wallOrder
        return .available(verified)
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
    enum ReceiptIssue: Sendable { case storage, receiver }
    var receiptIssue: ReceiptIssue?
    var receiptUnavailable: Bool { receiptIssue != nil }
    var historicalReceipt: LibrarySignal?
    var latitude: Double?
    var longitude: Double?
    var screenshot = false
    var ingestFailed = false
    var aspect = 1.0
    var burst: String?
    var added: Date?
    var pixels = 0
    var checkedAt: Date?
    var releaseProofAt: Date?
    var originalBytes: Int64?
    var originalName: String?
    var isHDR = false
    var isRAW = false
}

enum GalleryReceipts {
    // An unverified receiver is not an empty receipt database. Never infer
    // which target the user means from an endpoint alone, even after restart.
    enum Source: Equatable, Sendable {
        case unpaired, unresolved, receiver(String)

        init(endpoint: String, queueEndpoint: String, serverId: String?, targetId: String?) {
            guard !endpoint.isEmpty else { self = .unpaired; return }
            let target = TransferScope(endpoint: endpoint, serverId: serverId, targetId: targetId)
            self = endpoint == queueEndpoint && target.stable ? .receiver(target.key) : .unresolved
        }
    }

    // Only the status label and timestamp can survive a read error. Never use
    // old backup authority or an old receipt fingerprint for a current photo.
    private static func markUnknown(_ item: inout LocalPhoto, previous: LocalPhoto?) {
        item.receiptIssue = .storage
        guard let previous, previous.id == item.id, let stamp = item.modified, previous.modified == stamp else { return }
        item.checkedAt = previous.checkedAt
        if previous.receiptUnavailable { item.historicalReceipt = previous.historicalReceipt }
        else if previous.ingestFailed { item.historicalReceipt = .failed }
        else if previous.backed { item.historicalReceipt = .verified }
        else if previous.uploaded { item.historicalReceipt = .uploaded }
    }

    static func link(_ record: CachedSyncRecord, to item: inout LocalPhoto, keys: inout [String: LocalFingerprint]) {
        let receipt = record.receipt
        guard let stamp = item.modified, record.modificationTime == stamp else { return }
        let key = PhotoIdentity.key(video: item.video, live: item.live, parts: receipt.parts)
        item.identity = key
        item.ingestFailed = receipt.ingestStatus == "failed"
        item.uploaded = receipt.ingestStatus != "failed"
        item.backed = LibrarySignal.receipt(receipt) == .verified
        item.releaseProofAt = receipt.verifiedBackup ? receipt.releaseProofAt : nil
        item.originalBytes = Int64(receipt.totalBytes)
        item.originalName = receipt.parts.first?.filename
        if !receipt.syntheticOnly && (!receipt.fromLocalCache || receipt.remoteChecked == true) {
            item.checkedAt = receipt.lastVerified ?? record.syncedAt
        }
        if let key, let primary = receipt.parts.first {
            keys[receipt.id] = LocalFingerprint(modified: stamp, key: key, primaryBytes: Int64(primary.bytes), fromReceipt: true)
        } else { keys[receipt.id] = nil }
    }

    // PhotoKit closures can capture the whole snapshot in one Swift access box.
    // Take values so a caller never needs simultaneous inout access to its fields.
    static func applying(_ changes: TransferGalleryChanges, scope: Source, transfers: TransferStore,
                         photos: [LocalPhoto], offsets: [String: Int], keys: [String: LocalFingerprint])
        -> (photos: [LocalPhoto], keys: [String: LocalFingerprint])? {
        guard changes.hasReceipts else { return (photos, keys) }
        guard !changes.reloadReceipts, case .receiver(let key) = scope, changes.scope == key else { return nil }
        // Validate the entire batch before copying either collection. Missing or
        // stale rows require the full reader's recovery and must not leak a partial patch.
        var updates = [(Int, CachedSyncRecord)]()
        do {
            for id in changes.receiptIDs {
                guard let index = offsets[id] else { continue }
                guard photos.indices.contains(index), photos[index].id == id, let stamp = photos[index].modified,
                      let record = try transfers.cached(id, scope: key), record.receipt.id == id,
                      record.receipt.scope == key, record.modificationTime == stamp else { return nil }
                updates.append((index, record))
            }
        } catch { return nil }
        var photos = photos
        var keys = keys
        for (index, record) in updates {
            photos[index].receiptIssue = nil
            photos[index].historicalReceipt = nil
            photos[index].checkedAt = nil
            link(record, to: &photos[index], keys: &keys)
        }
        return (photos, keys)
    }

    static func read(scope: Source, transfers: TransferStore, photos: inout [LocalPhoto],
                     offsets: [String: Int], keys: inout [String: LocalFingerprint],
                     previous: (String) -> LocalPhoto?) -> Bool {
        guard case .receiver(let scope) = scope else {
            if scope == .unpaired { return true }
            for i in photos.indices { photos[i].receiptIssue = .receiver }
            return photos.isEmpty
        }
        var complete = true
        var cursor = ""
        do {
            while true {
                let batch = try transfers.galleryRecords(scope: scope, after: cursor)
                for row in batch {
                    guard let index = offsets[row.asset] else { continue }
                    if let record = row.record { link(record, to: &photos[index], keys: &keys) }
                    else {
                        markUnknown(&photos[index], previous: previous(row.asset))
                        complete = false
                    }
                }
                guard batch.count == 512, let last = batch.last else { break }
                guard cursor.utf8.lexicographicallyPrecedes(last.asset.utf8) else { throw QueueStorageError.unavailable }
                cursor = last.asset
            }
        } catch {
            // The remaining SQL range was never read. A missing record cannot be inferred.
            for (id, index) in offsets where cursor.utf8.lexicographicallyPrecedes(id.utf8) {
                markUnknown(&photos[index], previous: previous(id))
            }
            complete = false
        }
        return complete
    }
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

// Decide once at the drag threshold. A page turn or interrupted pinch must
// never become a vertical action later in the same touch sequence.
struct ViewerSwipe: Sendable {
    enum Action { case dismiss, details }
    private static let detailsThreshold: CGFloat = 75
    private var origin: String?
    private var action: Action?
    private(set) var offset = CGSize.zero
    private(set) var pullUp: CGFloat = 0
    var readyForDetails: Bool { pullUp > Self.detailsThreshold * 0.55 }

    private static func vertical(_ distance: CGSize, ratio: CGFloat = 1.35) -> Bool {
        abs(distance.height) > abs(distance.width) * ratio
    }

    mutating func interrupt() {
        action = nil
        offset = .zero
        pullUp = 0
    }

    mutating func update(_ distance: CGSize, item: String, blocked: Bool, nativeDismiss: Bool, previewOnly: Bool) {
        if origin == nil {
            origin = item
            if Self.vertical(distance) {
                if distance.height > 0 && !nativeDismiss { action = .dismiss }
                if distance.height < 0 && !previewOnly { action = .details }
            }
        }
        guard !blocked, origin == item else { interrupt(); return }
        switch action {
        case .dismiss:
            offset = distance.height > 0 && Self.vertical(distance)
                ? CGSize(width: distance.width * 0.35, height: distance.height) : .zero
        case .details:
            pullUp = distance.height < 0 && Self.vertical(distance, ratio: 1.6) ? min(64, -distance.height * 0.55) : 0
        case nil: break
        }
    }

    func finish(_ distance: CGSize, predicted: CGSize, item: String, blocked: Bool) -> Action? {
        guard !blocked, origin == item else { return nil }
        switch action {
        case .dismiss:
            guard Self.vertical(distance) else { return nil }
            let flick = distance.height > 40 && predicted.height > 200 && Self.vertical(predicted)
            return distance.height > 105 || flick ? .dismiss : nil
        case .details:
            return distance.height < -Self.detailsThreshold && Self.vertical(distance, ratio: 1.6) ? .details : nil
        case nil: return nil
        }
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
        case .address: return String(localized: "请输入主相册的 HTTPS 地址，例如 https://photos.example.com。")
        case .login: return String(localized: "请先登录 NAS 相册。")
        case .credentials: return String(localized: "相册账号或密码不正确。已设置管理员账号时，请填写完整账号。")
        case .incompleteSession: return String(localized: "未收到完整的登录会话，请检查相册地址和 HTTPS 代理设置。")
        case .expired, .loginRejected: return String(localized: "NAS 已锁定，请在「我的」重新验证身份。")
        case .differentAccount: return String(localized: "账号、图库权限或登录状态已变化，无法沿用原有离线内容。请检查账号和访问权限。")
        case .noExtension: return String(localized: "服务没有延长有效期，请稍后再试。原到期时间不变。")
        case .unavailable(429): return String(localized: "请求过于频繁，请稍后再试。")
        case .unavailable(507): return TransferRules.nasStorageError
        case .unavailable(let code): return String(localized: "相册服务暂时不可用（HTTP \(code)）。")
        case .invalid: return String(localized: "主相册返回的数据无效，请检查地址和服务版本。")
        case .mismatch: return String(localized: "原件与图库记录不一致，请刷新后再试。")
        case .access: return String(localized: "当前账号无权查看此内容。")
        case .emptyCollection: return String(localized: "此相册暂无可保存的内容，已有离线副本会保留。")
        }
    }
}
