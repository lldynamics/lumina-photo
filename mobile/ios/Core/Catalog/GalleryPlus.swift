import Foundation
import CryptoKit

struct SmartRule: Identifiable, Codable, Hashable, Sendable {
    var id = UUID()
    var title = ""
    var search = SearchPreset()
    var recent = 0

    func matches(_ photos: [LocalPhoto], topics: [SceneTopic: Set<String>], index: [String: PhotoInsight],
                 now: Date = Date(), calendar: Calendar = .current, membership: AlbumMembership? = nil) -> Set<String> {
        let candidates: [LocalPhoto]
        if recent > 0, let start = calendar.date(byAdding: .day, value: 1 - recent, to: calendar.startOfDay(for: now)) {
            candidates = photos.filter { $0.date >= start && $0.date <= now }
        } else { candidates = photos }
        return PhotoQuery(search.text, today: now, calendar: calendar).localIDs(candidates, albums: topics, index: index, membership: membership)
    }

    var networkFilter: [String: RuleValue] {
        var result = [String: RuleValue]()
        for (name, value) in search.filter {
            switch name {
            case "favorite": result["favoriteOnly"] = .flag(true)
            case "screenshots": result["screenshotsOnly"] = .flag(true)
            case "hasLivePhotoOnly", "rawOnly", "groupPhotosOnly", "outsideAlbumsOnly",
                 "includeSubfolders", "includeSubAlbums":
                result[name] = .flag(value != "0" && value.lowercased() != "false")
            case "inbox":
                result["inboxOnly"] = .flag(value != "0" && value.lowercased() != "false")
            case "personId", "minRating", "albumId", "libraryId", "minFileSizeBytes", "maxFileSizeBytes":
                if let id = Int(value) { result[name] = .integer(id) }
            case "type": result["mediaType"] = .text(value)
            case "dateFrom", "dateTo", "search", "location", "city", "tagPath", "folderPath":
                result[name] = .text(value)
            default: break
            }
        }
        let conditions = PhotoQuery(search.text).conditions
        if let city = conditions.city, result["city"] == nil { result["city"] = .text(city) }
        if conditions.group { result["groupPhotosOnly"] = .flag(true) }
        if conditions.filed == false { result["outsideAlbumsOnly"] = .flag(true) }
        if let minBytes = conditions.minimumBytes, let intBytes = Int(exactly: minBytes),
           result["minFileSizeBytes"] == nil {
            result["minFileSizeBytes"] = .integer(intBytes)
        }
        if recent > 0 { result["recentDays"] = .integer(recent) }
        return result
    }
}

enum RuleValue: Codable, Sendable, Equatable {
    case text(String), flag(Bool), integer(Int)
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let flag = try? value.decode(Bool.self) { self = .flag(flag) }
        else if let number = try? value.decode(Int.self) { self = .integer(number) }
        else { self = .text(try value.decode(String.self)) }
    }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .flag(let flag): try value.encode(flag)
        case .integer(let number): try value.encode(number)
        case .text(let text): try value.encode(text)
        }
    }
}

struct RemoteRules: Decodable, Sendable {
    struct Album: Identifiable, Decodable, Sendable {
        let id: Int, name: String, itemCount: Int, filter: [String: RuleValue]
        var query: [String: String] {
            let aliases = ["mediaType": "type", "favoriteOnly": "favorite", "screenshotsOnly": "screenshots",
                           "inboxOnly": "inbox", "trashedOnly": "trashed"]
            let supported: Set<String> = ["matchNone", "mediaType", "favoriteOnly", "inboxOnly", "minRating", "albumId",
                "includeSubAlbums", "tagPath", "libraryId", "folderPath", "includeSubfolders", "search", "trashedOnly",
                "screenshotsOnly", "minFileSizeBytes", "maxFileSizeBytes", "rawOnly", "hasLivePhotoOnly", "location",
                "dateFrom", "dateTo", "recentDays", "personId", "groupPhotosOnly", "outsideAlbumsOnly", "city"]
            var result = [String: String]()
            for (key, value) in filter {
                guard supported.contains(key) else { return ["matchNone": "1"] }
                let name = aliases[key] ?? key
                switch value {
                case .text(let text): result[name] = text
                case .integer(let n): result[name] = String(n)
                case .flag(let flag): result[name] = flag ? "1" : "0"
                }
            }
            return result
        }
    }
    var smartAlbums: [Album]
}

/// Canonical, locale-independent slideshow soundtrack modes with backward-compatible Chinese decoding.
enum StorySound: String, CaseIterable, Codable, Sendable {
    case calm = "calm"
    case bright = "bright"
    case none = "none"
    case custom = "custom"

    init?(anyValue: String) {
        if let direct = Self(rawValue: anyValue) {
            self = direct
            return
        }
        switch anyValue {
        case "舒缓": self = .calm
        case "轻快": self = .bright
        case "无配乐": self = .none
        case "自选音频": self = .custom
        default: return nil
        }
    }

    var isBuiltIn: Bool { self != .custom }

    var legacyValue: String {
        switch self {
        case .calm: "舒缓"
        case .bright: "轻快"
        case .none: "无配乐"
        case .custom: "自选音频"
        }
    }

    var displayTitle: String {
        switch self {
        case .calm: String(localized: "舒缓")
        case .bright: String(localized: "轻快")
        case .none: String(localized: "无配乐")
        case .custom: String(localized: "自选音频")
        }
    }
}

struct StoryDraft: Sendable {
    var id = UUID()
    var trackID: UUID?
    var title: String
    var slides: [GalleryItem]
    var seconds = 3
    var portrait = false
    var hd = true
    var sound = StorySound.calm.legacyValue
    var fade = true
    var soundMode: StorySound {
        get { StorySound(anyValue: sound) ?? .calm }
        set { sound = newValue.legacyValue }
    }
    var duration: Int { seconds * slides.count }
    var size: CGSize {
        let width: CGFloat = hd ? 1920 : 1280, height: CGFloat = hd ? 1080 : 720
        return portrait ? CGSize(width: height, height: width) : CGSize(width: width, height: height)
    }
    mutating func cover(_ id: String) {
        guard let index = slides.firstIndex(where: { $0.id == id }) else { return }
        slides.insert(slides.remove(at: index), at: 0)
    }
    mutating func choose(_ items: [GalleryItem]) {
        var seen = Set<String>()
        slides = items.filter { !$0.video && seen.insert($0.id).inserted }
    }
}

struct LibraryReport: Decodable, Sendable {
    struct Month: Decodable, Identifiable, Sendable {
        let month: String, type: String
        var count: Int
        var bytes: Int64
        var measured: Int?
        var id: String { month + type }
    }
    struct Device: Decodable, Identifiable, Sendable {
        let name: String, count: Int
        var id: String { name }
    }
    struct Visit: Decodable, Identifiable, Sendable {
        let day: String, city: String
        var count: Int
        var latitude, longitude: Double?
        var taken: Double
        var members: Set<String>?
        var id: String { day + ":" + city }
        var named: Bool { !city.hasPrefix("坐标 ") }
        var region: String {
            guard named else { return "未命名地区" }
            let parts = city.components(separatedBy: " · ")
            return parts.count > 1 ? parts.dropLast().joined(separator: " · ") : "其他地区"
        }
        func link(year: String? = nil, exactDay: Bool = false) -> AlbumLink {
            var query = ["location": city]
            if exactDay { query["dateFrom"] = day; query["dateTo"] = day }
            else if let year { query["dateFrom"] = year + "-01-01"; query["dateTo"] = year + "-12-31" }
            return AlbumLink(id: "visit." + (exactDay ? id : city) + (year ?? ""), title: city,
                             count: count, symbol: "map", filter: members == nil ? query : [:], members: members)
        }
    }
    var months = [Month]()
    var devices = [Device]()
    var visits = [Visit]()
    var largeVideoIDs: Set<String>?
    var measured: Int { months.reduce(0) { $0 + ($1.measured ?? $1.count) } }
    var photos: Int { months.filter { $0.type == "photo" }.reduce(0) { $0 + $1.count } }
    var videos: Int { months.filter { $0.type == "video" }.reduce(0) { $0 + $1.count } }
    var years: [String] { Set(months.map { String($0.month.prefix(4)) }.filter { Int($0) != nil && $0 != "0000" }).sorted(by: >) }

    func cities(in year: String? = nil) -> [Visit] {
        var totals = [String: Visit]()
        for visit in visits where year == nil || visit.day.hasPrefix(year! + "-") {
            if totals[visit.city] == nil { totals[visit.city] = visit }
            else {
                totals[visit.city]?.count += visit.count
                if let ids = visit.members { totals[visit.city]?.members?.formUnion(ids) }
            }
        }
        return totals.values.sorted { $0.count == $1.count ? $0.city < $1.city : $0.count > $1.count }
    }

    static func local(_ photos: [LocalPhoto], records: [String: PhotoInsight], calendar: Calendar = Calendar(identifier: .gregorian),
                      threshold: Int64 = 500_000_000, includePlaces: Bool = true) -> Self {
        var slots = [String: Month]()
        var visits = [String: Visit]()
        var large = Set<String>()
        for p in photos {
            if Task.isCancelled { break }
            let date = calendar.dateComponents([.year, .month, .day], from: p.date)
            let month = p.date == .distantPast ? "未知日期" : String(format: "%04d-%02d", date.year ?? 0, date.month ?? 0)
            let type = p.video ? "video" : "photo"
            let key = month + type
            var bucket = slots[key] ?? Month(month: month, type: type, count: 0, bytes: 0, measured: 0)
            bucket.count += 1
            let record = records[p.id]
            let bytes = record?.modified == p.modified && (record?.bytes ?? 0) > 0 ? record?.bytes ?? 0 : p.originalBytes ?? 0
            if bytes > 0 { bucket.bytes += bytes; bucket.measured? += 1 }
            if p.video && bytes >= threshold { large.insert("p:" + p.id) }
            slots[key] = bucket
            guard includePlaces, let lat = p.latitude, let lng = p.longitude, abs(lat) <= 90, abs(lng) <= 180,
                  lat != 0 || lng != 0, p.date != .distantPast else { continue }
            let city = CityIndex.lookup(lat, lng) ?? String(format: "坐标 %.2f°, %.2f°", lat, lng)
            let day = month + String(format: "-%02d", date.day ?? 0)
            let id = day + ":" + city
            let taken = p.date.timeIntervalSince1970 * 1000
            if visits[id] == nil {
                visits[id] = Visit(day: day, city: city, count: 0, latitude: lat, longitude: lng,
                                   taken: taken, members: [])
            }
            visits[id]?.count += 1
            visits[id]?.members?.insert("p:" + p.id)
            if taken < (visits[id]?.taken ?? .infinity) {
                visits[id]?.latitude = lat
                visits[id]?.longitude = lng
                visits[id]?.taken = taken
            }
        }
        return Self(months: slots.values.sorted { $0.id > $1.id },
                    visits: visits.values.sorted { $0.taken < $1.taken }, largeVideoIDs: large)
    }
}

struct WidgetFilter: Sendable {
    let source: String
    let skipScreenshots: Bool
    var excluded: Set<String>
    private var components: [Substring] { source.split(separator: ":", omittingEmptySubsequences: false) }
    var person: Int? { resource("person") }
    var album: Int? { resource("nasAlbum") }
    private func resource(_ kind: String) -> Int? {
        let fields = components
        guard fields.count == 3, fields[0] == kind, UUID(uuidString: String(fields[1])) != nil,
              let id = Int(fields[2]), id > 0 else { return nil }
        return id
    }
    var scope: UUID? {
        guard person != nil || album != nil else { return nil }
        return UUID(uuidString: String(components[1]))
    }
    var query: [String: String]? {
        if let person { return ["personId": String(person), "type": "photo"] }
        if let album { return ["albumId": String(album), "type": "photo"] }
        return nil
    }
    static func keys(_ item: GalleryItem, scope: UUID?) -> Set<String> {
        var ids = [String]()
        if let local = item.local { ids.append("local." + local.id) }
        if let photo = item.remote, let scope { ids.append("\(scope.uuidString).\(photo.id)") }
        if let identity = item.local?.identity ?? item.remote?.identity { ids.append(identity) }
        return Set(ids.map { SHA256.hash(data: Data($0.utf8)).map { String(format: "%02x", $0) }.joined() })
    }
    func accepts(_ item: GalleryItem, scope: UUID?) -> Bool {
        guard !item.video, item.date != .distantPast, item.remote?.isMissing != true,
              !skipScreenshots || (item.local?.screenshot ?? item.remote?.isScreenshot) == false else { return false }
        return excluded.isEmpty || Self.keys(item, scope: scope).isDisjoint(with: excluded)
    }

    struct Route: Codable, Sendable {
        let token: UUID
        let id: String
        let scope: UUID?
        let source: String
        let expires: Date
        var fingerprint: String?
        func matches(_ url: URL, filter: WidgetFilter, scope: UUID?, now: Date = Date()) -> Bool {
            now < expires && source == filter.source && self.scope == filter.scope && (self.scope == nil || self.scope == scope) &&
            url.absoluteString == "luminagallery://card/" + token.uuidString
        }
    }
}
