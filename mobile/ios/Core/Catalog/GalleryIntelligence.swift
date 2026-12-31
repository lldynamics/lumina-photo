import Foundation

enum SceneTopic: String, Codable, CaseIterable, Sendable {
    case landscape = "风景", plants = "花草", water = "江河湖海", architecture = "建筑"
    case food = "美食", animals = "动物与宠物", vehicles = "交通工具", sports = "运动", documents = "文档"

    case pets = "宠物"
    case pink = "粉紫调", warm = "暖色调", green = "青绿调", blue = "蓝色调", muted = "低饱和"

    var palette: Bool {
        switch self {
        case .pink, .warm, .green, .blue, .muted: true
        default: false
        }
    }

    var symbol: String {
        switch self {
        case .landscape: "mountain.2"
        case .plants: "leaf"
        case .water: "water.waves"
        case .architecture: "building.2"
        case .food: "fork.knife"
        case .animals, .pets: "pawprint"
        case .vehicles: "car"
        case .sports: "figure.run"
        case .documents: "doc.text"
        case .pink, .warm, .green, .blue, .muted: "paintpalette"
        }
    }

    private static let vocabulary: [String: SceneTopic] = {
        let words: [SceneTopic: String] = [
            .landscape: "landscape nature scenery sky sunset sunrise mountain mountain_range valley hill volcano cliff canyon glacier forest meadow field desert outdoors countryside rural waterfall natural_landscape snow cloud",
            .plants: "plant flora tree bush flower blossom rose daisy tulip sunflower bouquet garden grass leaf foliage wildflower shrub moss vegetation cactus",
            .water: "water ocean sea beach coast coastline lake pond river stream waterfall seashore wave shore bay harbor",
            .architecture: "building architecture bridge house tower skyscraper castle church temple monument city cityscape skyline cathedral palace construction stadium",
            .food: "food dish meal cuisine cooking pizza cake dessert fruit vegetable bread breakfast lunch dinner pastry drink coffee beverage sushi salad seafood sandwich noodle pasta",
            .animals: "animal pet dog cat canine feline puppy kitten mammal bird fish horse insect wildlife reptile rabbit butterfly livestock",
            .vehicles: "vehicle transportation car automobile train airplane aircraft truck bus bicycle boat motorcycle ship",
            .sports: "sport sports exercise fitness running swimming skiing tennis basketball baseball soccer football cycling hiking surfing",
            .documents: "document text book paper receipt newspaper handwriting screenshot invoice menu poster"
        ]
        var result = [String: SceneTopic]()
        for topic in allCases {
            for word in (words[topic] ?? "").split(separator: " ") { result[String(word)] = topic }
        }
        return result
    }()

    static func classify(_ predictions: [(String, Float)]) -> [Self] {
        var scores: [Self: Float] = [:]
        for (label, score) in predictions where score.isFinite && score >= 0.23 {
            let key = label.lowercased().replacingOccurrences(of: " ", with: "_")
            guard let topic = vocabulary[key] else { continue }
            if ["pet","dog","cat","puppy","kitten","canine","feline"].contains(key) {
                scores[.pets] = max(scores[.pets] ?? 0,score)
            }
            scores[topic] = max(scores[topic] ?? 0, score)
            if ["waterfall","beach","lake","ocean","coast","river"].contains(key) {
                scores[.landscape] = max(scores[.landscape] ?? 0, score)
            }
        }
        return Array(scores.keys.sorted {
            let a = scores[$0] ?? 0, b = scores[$1] ?? 0
            return a == b ? $0.rawValue < $1.rawValue : a > b
        }.prefix(3))
    }

    func matches(_ query: String) -> Bool {
        if rawValue.localizedCaseInsensitiveContains(query) { return true }
        switch self {
        case .plants: return ["花卉", "植物"].contains(query)
        case .water: return ["水景", "海边", "瀑布"].contains(query)
        case .landscape: return ["自然", "山水"].contains(query)
        case .vehicles: return ["汽车", "车辆"].contains(query)
        default: return false
        }
    }
}

struct TopicRecord: Codable, Sendable {
    let stamp: Double?
    let topics: [SceneTopic]
    func applies(to photo: LocalPhoto) -> Bool { !photo.video && stamp == photo.modified }
}

struct SmartStory: Identifiable, Sendable {
    let id: String
    let title: String
    let subtitle: String
    let items: [GalleryItem]
    var album: AlbumLink {
        AlbumLink(id: id, title: title, count: items.count, symbol: "sparkles", members: Set(items.map(\.id)))
    }

    var highlights: [GalleryItem] { selected(records: [:]) }

    func selected(records: [String: PhotoInsight]) -> [GalleryItem] {
        var seen = Set<String>()
        func record(_ item: GalleryItem) -> PhotoInsight? {
            guard let photo = item.local, let info = records[photo.id], info.modified == photo.modified else { return nil }
            return info
        }
        let unique = items.filter { item in
            guard !item.video else { return false }
            let key = item.local?.burst ?? record(item)?.digest ?? item.local?.identity ?? item.remote?.identity ?? item.id
            return seen.insert(key).inserted
        }
        let clean = unique.filter { $0.favorite || (record($0)?.problems.isEmpty ?? true) }
        let photos = clean.count >= 2 ? clean : unique
        guard photos.count > 24 else { return photos }
        var result = [GalleryItem]()
        for i in 0..<24 {
            let group = photos[(i * photos.count / 24)..<((i + 1) * photos.count / 24)]
            if i == 23 { result.append(photos[photos.count - 1]) }
            else if let pick = group.first(where: \.favorite) ?? group.first { result.append(pick) }
        }
        return result
    }

    static func make(_ rows: [GalleryItem], today: Date = Date(), calendar: Calendar = .current) -> [Self] {
        let now = calendar.dateComponents([.year,.month,.day], from: today)
        var todayInHistory = [GalleryItem](), favorites = [GalleryItem]()
        var events = [Date: [GalleryItem]](), seasonal = [Int: [GalleryItem]]()
        var places = [String: [GalleryItem]]()
        for item in rows where !item.video && item.local?.screenshot != true && (item.local != nil || item.remote?.isMissing != true) {
            guard item.date != .distantPast, item.date <= today, item.remote?.isScreenshot != true,
                  item.remote?.deletedAt == nil, item.remote?.estimatedDate == nil else { continue }
            let day = calendar.startOfDay(for: item.date)
            let parts = calendar.dateComponents([.year,.month,.day], from: day)
            if let year = parts.year, year < (now.year ?? 0), parts.month == now.month {
                if parts.day == now.day { todayInHistory.append(item) }
                seasonal[year, default: []].append(item)
            }
            if item.favorite { favorites.append(item) }
            if let place = item.remote?.locationName, !place.isEmpty { places[place, default: []].append(item) }
            events[day, default: []].append(item)
        }
        var stories = [Self]()
        var seen = Set<Set<String>>()
        func add(_ id: String, _ title: String, _ subtitle: String, _ items: [GalleryItem], minimum: Int = 2) {
            guard items.count >= minimum, stories.count < 10, seen.insert(Set(items.map(\.id))).inserted else { return }
            stories.append(Self(id: id, title: title, subtitle: subtitle, items: items))
        }
        add("anniversary", "那年今日", "往年的今天", todayInHistory, minimum: 1)
        if let year = seasonal.keys.sorted(by: >).first(where: { (seasonal[$0]?.count ?? 0) >= 2 }) {
            add("season-\(year)", "\(year) 年的这个月", "往年此时", seasonal[year] ?? [])
        }
        // Suggest multi-day outings without recording a home address.
        var journey = [GalleryItem]()
        func finishTrip() {
            defer { journey.removeAll(keepingCapacity:true) }
            guard journey.count >= 3, let first = journey.first, let last = journey.last,
                  !calendar.isDate(first.date,inSameDayAs:last.date) else { return }
            let place = first.remote?.locationName ?? "旅行足迹"
            let start = calendar.dateComponents([.year,.month,.day],from:last.date)
            let duration = (calendar.dateComponents([.day],from:calendar.startOfDay(for:last.date),to:calendar.startOfDay(for:first.date)).day ?? 0)+1
            add("trip-"+last.id,place,"\(start.year ?? 0)年\(start.month ?? 0)月 · \(duration) 天的旅程",journey)
        }
        let geotagged = events.keys.sorted(by:>).flatMap { events[$0] ?? [] }.filter { $0.local?.latitude != nil || $0.remote?.locationName != nil }
        for row in geotagged {
            if let prev = journey.last {
                let sameArea:Bool
                if let lat = row.local?.latitude, let lng = row.local?.longitude,
                   let y = prev.local?.latitude, let x = prev.local?.longitude {
                    let dx = min(abs(x-lng),360-abs(x-lng)) * cos(lat * .pi/180)
                    sameArea = hypot(dx,lat-y) < 1.3
                } else {
                    sameArea = row.remote?.locationName != nil && row.remote?.locationName == prev.remote?.locationName
                }
                if !sameArea || prev.date.timeIntervalSince(row.date) > 48*3600 ||
                    (journey.first?.date ?? prev.date).timeIntervalSince(row.date) > 14*86400 { finishTrip() }
            }
            if stories.count >= 4 { break }
            journey.append(row)
        }
        finishTrip()
        let moments = events.keys.filter { (events[$0]?.count ?? 0) >= 2 }.sorted(by: >)
        for day in moments.prefix(4) {
            let items = events[day] ?? []
            let components = calendar.dateComponents([.year,.month,.day], from: day)
            let title = "\(components.year ?? 0)年\(components.month ?? 0)月\(components.day ?? 0)日"
            add("day-\(day.timeIntervalSince1970)", title, items.first?.remote?.locationName ?? "这一天的故事", items)
        }
        add("favorites", "珍藏瞬间", "从收藏中重温", favorites)
        for place in places.keys.sorted() where stories.count < 9 {
            add("place-\(place)", place, "足迹", places[place] ?? [], minimum: 3)
        }
        if events.count > 1 {
            let days = events.keys.sorted(by: >)
            let selected = days.compactMap { events[$0]?.first }
            add("through-time", "沿着时光", "\(days.count) 个日子的片段", selected)
        }
        if stories.count > 1 && stories.first?.id != "anniversary" {
            let day = calendar.ordinality(of:.day,in:.year,for:today) ?? 1
            let featured = stories.remove(at:(day - 1) % stories.count)
            stories.insert(featured,at:0)
        }
        return stories
    }
}

struct MapBounds: Equatable, Sendable {
    let south: Double, north: Double, west: Double, east: Double
    static let world = Self(south: -90, north: 90, west: -180, east: 180)

    static func viewport(lat: Double, lng: Double, height: Double, width: Double) -> Self {
        func wrap(_ x: Double) -> Double { x > 180 ? x - 360 : (x < -180 ? x + 360 : x) }
        return Self(south: max(-90, lat - height / 2), north: min(90, lat + height / 2),
                    west: width >= 359 ? -180 : wrap(lng - width / 2), east: width >= 359 ? 180 : wrap(lng + width / 2))
    }

    func contains(_ lat: Double, _ lng: Double) -> Bool {
        guard (-90...90).contains(lat), (-180...180).contains(lng), lat >= south, lat <= north else { return false }
        return west <= east ? lng >= west && lng <= east : lng >= west || lng <= east
    }

    var query: [String: String] {
        ["minLat": String(south), "maxLat": String(north), "minLng": String(west), "maxLng": String(east)]
    }
}

struct MapPin: Identifiable, Sendable {
    let id: String
    let lat: Double, lng: Double
    let album: AlbumLink
    let cover: GalleryItem?
}

struct MapResult: Sendable {
    var pins = [MapPin]()
    var total = 0

    static func local(_ photos: [LocalPhoto], bounds: MapBounds, zoom: Int) -> Self {
        struct Cell: Hashable { let y: Int, x: Int }
        var groups = [Cell: [LocalPhoto]]()
        let step = max(0.002, 40 / pow(2, Double(max(1,min(18,zoom)))))
        var total = 0
        for p in photos {
            guard let lat = p.latitude, let lng = p.longitude, bounds.contains(lat,lng) else { continue }
            groups[Cell(y: Int(floor(lat / step)), x: Int(floor(lng / step))), default: []].append(p)
            total += 1
        }
        let ordered = groups.sorted { left, right in
            if left.value.count != right.value.count { return left.value.count > right.value.count }
            return (left.key.y, left.key.x) < (right.key.y, right.key.x)
        }
        var pins = [MapPin]()
        for (cell, items) in ordered.prefix(250) {
            let id = "\(step):\(cell.y),\(cell.x)"
            var lat = 0.0, lng = 0.0
            for item in items { lat += item.latitude ?? 0; lng += item.longitude ?? 0 }
            lat /= Double(items.count)
            lng /= Double(items.count)
            let link = AlbumLink(id: id, title: "附近拍摄", count: items.count, symbol: "mappin",
                                 members: Set(items.map { "p:" + $0.id }))
            let cover = items.first.map { GalleryItem(local: $0, remote: nil) }
            pins.append(MapPin(id: id, lat: lat, lng: lng, album: link, cover: cover))
        }
        return Self(pins: pins, total: total)
    }
}

struct RemoteClusters: Decodable, Sendable {
    struct Point: Decodable, Sendable {
        let key: String
        let lat: Double, lng: Double
        let count: Int
        let locationName: String?
    }
    let points: [Point]
    let totalInView: Int
    let cellDeg: Double

    func result(in bounds: MapBounds) -> MapResult {
        guard cellDeg.isFinite, cellDeg > 0, cellDeg <= 20 else { return MapResult() }
        let pins = points.compactMap { point -> MapPin? in
            guard point.count > 0, MapBounds.world.contains(point.lat, point.lng),
                  let indices = point.key.split(separator: ":").last?.split(separator: ","), indices.count == 2,
                  let y = Double(indices[0]), let x = Double(indices[1]), y.isFinite, x.isFinite else { return nil }
            // NAS cells have inclusive lower edges. The timeline filter includes both edges.
            let low = bounds.west > bounds.east && point.lng <= bounds.east ? -180 : bounds.west
            let high = bounds.west > bounds.east && point.lng >= bounds.west ? 180 : bounds.east
            let area = MapBounds(south: max(bounds.south, y * cellDeg), north: min(bounds.north, ((y + 1) * cellDeg).nextDown),
                                 west: max(low, x * cellDeg), east: min(high, ((x + 1) * cellDeg).nextDown))
            guard area.south <= area.north, area.west <= area.east else { return nil }
            let link = AlbumLink(id: "nas-" + point.key, title: point.locationName ?? "附近拍摄",
                                 count: point.count, symbol: "mappin", filter: area.query)
            return MapPin(id: link.id, lat: point.lat, lng: point.lng, album: link, cover: nil)
        }
        return MapResult(pins: pins, total: totalInView)
    }
}
