import Foundation

struct PhotoFavoriteState: Equatable, Sendable {
    let phone: Bool?
    let nas: Bool?
    var paired: Bool { phone != nil && nas != nil }
    var partial: Bool { paired && phone != nas }
    var liked: Bool { !partial && (phone == true || nas == true) }
    var symbol: String { partial ? "heart.lefthalf.filled" : liked ? "heart.fill" : "heart" }
    var description: String {
        if partial { return phone == true ? String(localized: "仅本机已收藏") : String(localized: "仅 NAS 已收藏") }
        return liked ? String(localized: "已收藏") : ""
    }
}

enum PhotoSource: String, CaseIterable, Sendable {
    case all = "全部", phone = "本机", nas = "NAS"
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }
    var title: String { self == .all ? String(localized: "全部来源") : displayTitle }
}

extension AlbumLink {
    func allowsMemberRemoval(writableNAS: Bool) -> Bool {
        guard !locked, members == nil else { return false }
        if filter["albumId"] != nil { return writableNAS }
        return localID != nil && editable
    }

    var folderDestination: Bool {
        localID == nil && filter["albumId"] == nil && filter["folderPath"] != nil &&
            (Int(filter["libraryId"] ?? "") ?? 0) > 0
    }

    func acceptsDrop(online: Bool) -> Bool {
        !locked && (localID == nil ? online && (filter["albumId"] != nil || folderDestination) : editable)
    }
}

extension GalleryItem {
    private var wallSeconds: Int { Int(exactly: duration.rounded(.down)).map { max(0, $0) } ?? 0 }
    var wallDuration: String {
        let seconds = wallSeconds
        return "\(seconds / 60):" + String(format: "%02d", seconds % 60)
    }
    var wallMediaLabel: String {
        if !video { return live ? "实况照片" : "照片" }
        let seconds = wallSeconds
        if seconds == 0 { return "视频" }
        if seconds < 60 { return "视频 \(seconds) 秒" }
        return "视频 \(seconds / 60) 分 \(seconds % 60) 秒"
    }
}

struct WallFilter: Equatable, Sendable {
    var source: PhotoSource
    var favorites: Bool
    var status: BackupFilter

    init(source: PhotoSource, favorites: Bool, status: BackupFilter) {
        self.source = source
        self.favorites = favorites
        self.status = status
    }

    init(savedSource: String, favorites: Bool, status: BackupFilter) {
        self.init(source: PhotoSource(rawValue: savedSource) ?? .all,
                  favorites: favorites || savedSource == "收藏", status: status)
    }

    var count: Int { (source == .all ? 0 : 1) + (favorites ? 1 : 0) + (status == .all ? 0 : 1) }
    var pagesNAS: Bool { source != .phone && status != .saved }
    var bookmark: String {
        // Keep the original unfiltered and favorites-only positions across upgrades.
        let scope = favorites ? (source == .all ? "收藏" : source.rawValue + ".收藏") : source.rawValue
        return scope + status.rawValue
    }

    func includes(_ item: GalleryItem, queue: QueueState?, saved: Bool) -> Bool {
        if source == .phone && item.local == nil || source == .nas && item.remote == nil { return false }
        if favorites {
            switch source {
            case .phone: guard item.local?.favorite == true else { return false }
            case .nas: guard item.remote?.isFavorite == true else { return false }
            case .all: guard item.favorite else { return false }
            }
        }
        return status.allows(item, failedIDs: [], running: [], queue: queue, saved: saved)
    }
}

extension BackupFilter {
    var label: String {
        switch self {
        case .new: "仅本机，未匹配"
        case .waiting: "等待或已暂停"
        case .pending: "已上传，待核验"
        case .verified: "独立备份已核验"
        case .saved: "已存离线原件"
        default: rawValue
        }
    }
}

// Keep contiguous runs. Never sort again or move photos relative to a selection or bookmark.
struct TimelineDay: Identifiable, Sendable {
    var id: String { stamp }
    var stamp = ""
    var videos = 0
    var events = [Int]()
    var stacks = [Range<Int>]()
    var best = 0
    var score = 0
    var remoteCount = 0
    let date: Date
    let month: Date
    var range: Range<Int>
    var startsMonth: Bool
    var place: String?
    var latitude: Double?
    var longitude: Double?
    var locatedRemoteID: Int?

    enum MapTarget: Equatable {
        case phone(Double, Double)
        case nas(Int)
    }

    func mapTarget(source: PhotoSource) -> MapTarget? {
        if source != .nas, let latitude, let longitude, MapBounds.world.contains(latitude, longitude) {
            return .phone(latitude, longitude)
        }
        if source != .phone, let locatedRemoteID { return .nas(locatedRemoteID) }
        return nil
    }

    // Vertical keyboard navigation respects partially filled rows at a day boundary.
    static func step(from index: Int, by distance: Int, in days: [Self], total: Int) -> Int {
        let columns = abs(distance)
        let clamped = min(max(0, total - 1), max(0, index + distance))
        guard columns > 1, !days.isEmpty else { return clamped }
        var low = 0, high = days.count
        while low < high {
            let middle = low + (high - low) / 2
            if days[middle].range.upperBound <= index { low = middle + 1 } else { high = middle }
        }
        guard days.indices.contains(low) else { return clamped }
        let range = days[low].range
        let column = (index - range.lowerBound) % columns
        let row = index - column
        if distance > 0 {
            if row + columns < range.upperBound { return min(index + columns, range.upperBound - 1) }
            guard low + 1 < days.count else { return index }
            let next = days[low + 1].range
            return min(next.lowerBound + column, next.upperBound - 1)
        }
        if row > range.lowerBound { return index - columns }
        guard low > 0 else { return index }
        let previous = days[low - 1].range
        let last = previous.lowerBound + (previous.count - 1) / columns * columns
        return min(last + column, previous.upperBound - 1)
    }
}

struct PhotoAvailability: Equatable, Sendable {
    let original: String
    let nas: String
    let upload: String
    let backup: String
    let offline: String

    init(_ item: GalleryItem, queue: QueueState?, saved: Bool) {
        original = item.local == nil ? "未匹配" : "可访问"
        nas = item.remote?.isMissing == true ? "原件缺失" :
            item.remote == nil ? "未匹配" : item.local == nil ? "有图库记录" : "已匹配原件"
        if queue == .failed || item.local?.ingestFailed == true { upload = "上传或入库失败" }
        else if let queue { upload = LibrarySignal.queue(queue).rawValue }
        else if item.local?.receiptIssue == .receiver { upload = "接收端未核实" }
        else if item.local?.receiptIssue == .storage { upload = "回执读取失败" }
        else if item.local?.uploaded == true { upload = "有上传回执" }
        else { upload = item.local == nil ? "无本机记录" : "未取得上传回执" }
        if item.remote?.isMissing == true { backup = "原件缺失，请重新核对" }
        else if item.local?.receiptUnavailable == true { backup = "暂时无法确认" }
        else if item.local?.backed == true { backup = "上次核验已通过" }
        else { backup = "尚未核验" }
        offline = saved ? "已保存" : "未保存"
    }
}

struct LibraryAlerts: Sendable {
    var missing = [RemotePhoto]()
    var ingest = Set<String>()
    init(local: [LocalPhoto] = [], remote: [RemotePhoto] = []) {
        missing = remote.filter { $0.isMissing == true }
        ingest = Set(local.lazy.filter(\.ingestFailed).map(\.id))
    }
}

struct PhotoSelection: Sendable {
    let items: [GalleryItem]
    let stills: [GalleryItem]
    let downloads: [GalleryItem]
    let videos: Int
    let unavailable: Int
    let canAdd: Bool
    var canCompare: Bool { (items.count == 2 || items.count == 4) && stills.count == items.count }

    init(_ items: [GalleryItem], online: Bool, saved: [Int: RemotePhoto] = [:]) {
        self.items = items
        var photos = [GalleryItem](), remote = [GalleryItem]()
        var movies = 0, skipped = 0
        for item in items {
            if item.local == nil {
                guard let photo = item.remote, photo.isMissing != true,
                      online || saved[photo.id]?.canRepresent(photo) == true else { skipped += 1; continue }
                if online { remote.append(item) }
            }
            if item.video { movies += 1 } else { photos.append(item) }
        }
        stills = photos
        downloads = remote
        videos = movies
        unavailable = skipped
        canAdd = !items.isEmpty && (items.allSatisfy { $0.local != nil } ||
            online && items.allSatisfy { $0.remote != nil && $0.remote?.isMissing != true })
    }

    var note: String? {
        guard !items.isEmpty else { return nil }
        var parts = [String]()
        if videos > 0 && !stills.isEmpty { parts.append("可编辑 \(stills.count) 张照片，跳过 \(videos) 个视频") }
        if stills.isEmpty && videos > 0 { parts.append("视频不支持照片调整、对比或制作回忆") }
        if unavailable > 0 { parts.append("\(unavailable) 项缺少可用原件或连接") }
        if !canAdd && unavailable == 0 { parts.append("请按所在图库分别加入相册") }
        return parts.isEmpty ? nil : parts.joined(separator: "。")
    }
}

enum ExploreModule: String, CaseIterable, Identifiable, Sendable {
    case viewed = "最近浏览", edits = "继续编辑", drafts = "最近制作的回忆"
    case featured = "今日精选与往年今日", travel = "年度与旅行", ai = "AI 分类", people = "人物与识别"
    case memories = "NAS 回忆", years = "按年回顾", categories = "本机精选", cities = "地点"
    var id: String { rawValue }
}

struct ExploreLayout: Sendable {
    let ordered: [ExploreModule]
    let hidden: Set<ExploreModule>
    let pinned: Set<ExploreModule>
    var visible: [ExploreModule] {
        let list = ordered.filter { !hidden.contains($0) }
        return list.filter(pinned.contains) + list.filter { !pinned.contains($0) }
    }
    static func encode(_ values: [ExploreModule]) -> String { values.map(\.rawValue).joined(separator: "|") }
    init(order: String, hiding: String, pins: String) {
        func decode(_ value: String) -> [ExploreModule] {
            value.split(separator: "|").compactMap { ExploreModule(rawValue: String($0)) }
        }
        var seen = Set<ExploreModule>()
        ordered = (decode(order) + ExploreModule.allCases).filter { seen.insert($0).inserted }
        let suppressed = Set(decode(hiding))
        hidden = suppressed.count == ordered.count ? [] : suppressed
        pinned = Set(decode(pins)).subtracting(hidden)
    }
}

struct LocationPoint: Equatable, Sendable {
    let latitude: Double
    let longitude: Double
    init?(_ lat: String, _ lon: String) {
        guard let y = Double(lat.trimmingCharacters(in: .whitespacesAndNewlines)),
              let x = Double(lon.trimmingCharacters(in: .whitespacesAndNewlines)),
              y.isFinite, x.isFinite, (-90...90).contains(y), (-180...180).contains(x) else { return nil }
        latitude = y
        longitude = x
    }
}

/// A presentation belongs to one viewer, user's scope and connected screen.
/// Reconnection always requires a new explicit request by the user.
struct DisplayLease: Sendable {
    let owner: UUID
    let scope: UUID?
    let screen: String

    func allows(_ photo: GalleryItem, on screen: String, current: UUID?, expires: Date?,
                canRead: Bool, unlocked: Bool, now: Date = Date()) -> Bool {
        guard screen == self.screen, scope == current, !photo.video else { return false }
        if photo.local != nil && !canRead { return false }
        guard let remote = photo.remote else { return photo.local != nil }
        return !unlocked && current != nil && (expires ?? .distantPast) > now &&
            remote.deletedAt == nil && remote.isMissing != true
    }
}
