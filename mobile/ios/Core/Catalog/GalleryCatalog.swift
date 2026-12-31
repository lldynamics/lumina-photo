import Foundation
import CoreGraphics
import CryptoKit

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
    static let singlePrefix = "offline-item:"
    var isSingleDownload: Bool { id.hasPrefix(Self.singlePrefix) }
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
    var tagSpace: MediaTag.Space?

    // GalleryWall uses its album for share titles, drafts, scene restoration and saved positions.
    var wallAlbum: Self? { tagSpace == .personal || tagSpace == .protected ? nil : self }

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

/// A parent wall includes descendants. Only the direct join rows may be sent to
/// removeFromAlbum, in the same order as the edit-version pages.
struct DirectAlbumMembers: Sendable {
    let photos: [RemotePhoto]
    let skipped: Int

    init(selected: [GalleryItem], direct: GalleryPage) throws {
        guard direct.filter["includeSubAlbums"] == "0", let id = direct.filter["albumId"].flatMap(Int.init),
              id > 0, !selected.isEmpty else { throw GalleryError.invalid }
        let members = Set(direct.ids)
        var seen = Set<Int>()
        var included = [RemotePhoto]()
        for item in selected {
            guard let photo = item.remote, photo.id > 0, seen.insert(photo.id).inserted else { throw GalleryError.mismatch }
            if members.contains(photo.id) { included.append(photo) }
        }
        photos = included
        skipped = selected.count - included.count
    }
}

struct NASCollectionDeletion: Identifiable, Sendable {
    enum Kind: String, Sendable { case album = "albums", tag = "tags" }
    struct Preview: Decodable, Sendable {
        let id: Int
        let title: String
        let childCount: Int
        let mediaCount: Int
        let shareCount: Int
        let version: String
    }
    enum Failure: LocalizedError {
        case unavailable, changed
        var errorDescription: String? {
            switch self {
            case .unavailable: String(localized: "无法核对删除范围。请刷新列表，若仍无法核对，请升级 NAS 相册服务。")
            case .changed: String(localized: "删除范围已变化，请刷新后重新确认。")
            }
        }
    }
    let kind: Kind
    let id: Int
    let title: String
    let api: GalleryAPI
    var tagSpace: MediaTag.Space?

    var path: String {
        kind == .tag && tagSpace != nil ? "tags/spaces/\(id)" : "\(kind.rawValue)/\(id)"
    }

    func validate(_ preview: Preview) throws {
        guard id > 0, preview.id == id, preview.title == title else { throw Failure.changed }
        guard preview.childCount >= 0, preview.mediaCount >= 0, preview.shareCount >= 0,
              kind == .album || preview.shareCount == 0,
              AssetPart.hasDigestFormat(preview.version) else { throw GalleryError.invalid }
    }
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
    var displayTitle: String {
        switch self {
        case .year: String(localized: "年")
        case .month: String(localized: "月")
        case .day: String(localized: "日")
        case .all: String(localized: "全部")
        }
    }
}

struct Period: Identifiable, Sendable {
    // Relevance and custom-order results can revisit a day in a later run.
    var id: Int { range.lowerBound }
    let date: Date
    let range: Range<Int>

    static func make(_ rows: [GalleryItem], scale: LibraryScale, calendar: Calendar = .current) -> [Period] {
        guard scale != .all else { return [] }
        let component: Calendar.Component = scale == .year ? .year : scale == .month ? .month : .day
        var periods = [Period]()
        var first = 0
        while first < rows.count {
            let date = rows[first].date
            let interval = date == .distantPast ? nil : calendar.dateInterval(of: component, for: date)
            var end = first + 1
            while end < rows.count {
                let next = rows[end].date
                if let interval {
                    guard next != .distantPast, next >= interval.start, next < interval.end else { break }
                } else if next != date { break }
                end += 1
            }
            periods.append(Period(date: interval?.start ?? date, range: first..<end))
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
        case .year(let year): return photo.date != .distantPast && SearchConditions.gregorian(calendar).component(.year, from: photo.date) == year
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
    case receiptUnavailable = "备份状态暂不可用"
    case missing = "NAS 原件缺失", failed = "上传或入库失败", waiting = "等待上传"
    case paused = "上传已暂停", sending = "上传中", uploaded = "已上传", verified = "已独立备份"
    case matched = "已匹配 NAS", phone = "仅本机", nas = "仅 NAS", offline = "离线可用"

    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }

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
        if local.receiptUnavailable { return .receiptUnavailable }
        if local.backed { return .verified }
        if local.uploaded { return .uploaded }
        return row.remote == nil ? .phone : .matched
    }
}

enum MarkerStyle: String, CaseIterable, Sendable {
    case minimal = "极简", standard = "标准", complete = "完整"
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
    func shows(_ state: LibrarySignal) -> Bool {
        switch self {
        case .minimal: return [.missing, .failed, .sending, .receiptUnavailable].contains(state)
        case .standard: return ![.phone, .uploaded, .verified, .matched].contains(state)
        case .complete: return true
        }
    }
}

enum BackupFilter: String, CaseIterable, Sendable {
    case all = "全部状态", new = "未上传", waiting = "等待上传", sending = "上传中"
    case failed = "上传或入库失败", pending = "待独立备份", verified = "已核验", missing = "原件缺失", saved = "已离线"
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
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
        let calendar = SearchConditions.gregorian(calendar)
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
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }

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
    // A single offline item keeps the exact selected version across pauses and restarts.
    // Legacy system jobs did not record which button created them.
    var offlinePhoto: RemotePhoto?
    var systemSaveConfirmed: Bool?
    var phase = Phase.waiting
    var error: String?
    var isAlbum: Bool { source != nil }
    var needsConfirmation: Bool {
        !isAlbum && total == 1 && completed == 0 && !committing && phase != .finished && systemSaveConfirmed != true
    }

    var recovered: Self {
        var next = self
        if committing {
            next.phase = .failed
            next.error = "系统写入时中断。请检查系统相册后取消此任务，避免重复保存。"
        } else if needsConfirmation {
            next.phase = .paused
            next.error = "旧版单项任务将写入系统相册，请确认后继续。只想离线查看时，请取消并在照片状态页重新选择。"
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
