import Foundation

enum WallOrder: String, CaseIterable, Sendable {
    case capture, added, modified
    var label: String {
        switch self { case .capture: "拍摄时间"; case .added: "入库时间"; case .modified: "最近修改" }
    }
}

struct CaptureEstimate: Codable, Sendable {
    let startYear: Int?
    let endYear: Int?
    let season: String?
    var key: String { String(format: "%04d~%04d~", startYear ?? 0, endYear ?? 0) + (season ?? "") }
}

enum WallDate {
    static let unknown = "0000-00-00"
    static var calendar: Calendar { Calendar(identifier: .gregorian) }
    static func key(_ date: Date, _ calendar: Calendar = calendar) -> String {
        guard date != .distantPast else { return unknown }
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }
    static func date(_ key: String) -> Date {
        let p = key.split(separator: "-").compactMap { Int($0) }
        guard p.count == 3, p[0] > 0, p[1] > 0, p[2] > 0 else { return .distantPast }
        return calendar.date(from: DateComponents(year: p[0], month: p[1], day: p[2])) ?? .distantPast
    }
    static func month(_ key: String) -> String {
        key.contains("~") || key == unknown ? key : String(key.prefix(7))
    }
    static func title(_ key: String) -> String {
        if key == unknown || key == "0000" { return "日期未知" }
        let years = key.components(separatedBy: "~")
        if years.count == 3 {
            let label = years[0] == "0000" ? "年份不详" : years[0] == years[1] ? "约 \(years[0]) 年" : "\(years[0])–\(years[1]) 年"
            let season = ["spring":"春季", "summer":"夏季", "autumn":"秋季", "winter":"冬季"][years[2]]
            return label + (season.map { " · " + $0 } ?? "")
        }
        let p = key.split(separator: "-")
        return String(p.first ?? "") + "年" + (p.count > 1 ? "\(Int(p[1]) ?? 0)月" : "") + (p.count > 2 ? "\(Int(p[2]) ?? 0)日" : "")
    }
}

struct NASDay: Decodable, Sendable {
    let stamp: String
    let count: Int
    let sample: Int
}

struct WallCatalog: Sendable {
    struct Summary: Decodable {
        let days: [NASDay]
        let revision: String
        var anchorDay: String?
        var rank: Int?
    }
    let days: [NASDay]
    let order: WallOrder
    let revision: String?
    let legacy: [Int]?
    let favorites: Bool
    let ranges: [String:Range<Int>]
    let total: Int
    let anchor: Int
    var loaded = 0..<0

    init(_ summary: Summary, order: WallOrder, legacy: [Int]? = nil, favorites: Bool = false) throws {
        self.favorites = favorites
        var start = 0, ranges = [String:Range<Int>]()
        var previous: String?
        for day in summary.days {
            guard day.count > 0, day.count <= Int.max - start, day.sample > 0,
                  previous.map({ $0 > day.stamp }) ?? true else { throw GalleryError.invalid }
            ranges[day.stamp] = start..<(start + day.count)
            start += day.count
            previous = day.stamp
        }
        self.days = summary.days
        self.order = order
        self.legacy = legacy
        self.revision = legacy == nil ? summary.revision : nil
        self.ranges = ranges
        total = start
        if let key = summary.anchorDay, let range = ranges[key], let rank = summary.rank, (0..<range.count).contains(rank) {
            anchor = range.lowerBound + rank
        } else { anchor = 0 }
    }

    func near(_ offset: Int) -> Range<Int> {
        let start = min(max(0, total - 256), max(0, offset - 96))
        return start..<(start + min(256, total - start))
    }

    func page(newer: Bool) -> Range<Int> {
        newer ? max(0, loaded.lowerBound - 256)..<loaded.lowerBound :
            loaded.upperBound..<(loaded.upperBound + min(256, total - loaded.upperBound))
    }

    func stamp(at index: Int) -> String? {
        guard index >= 0, index < total else { return nil }
        var lo = 0, hi = days.count
        while lo < hi {
            let mid = (lo + hi) / 2
            if let range = ranges[days[mid].stamp], range.upperBound <= index { lo = mid + 1 }
            else { hi = mid }
        }
        return lo < days.count ? days[lo].stamp : nil
    }

    func target(_ stamp: String, preferred: Int? = nil) -> Int? {
        if let day = ranges[stamp] { return preferred.flatMap { day.contains($0) ? $0 : nil } ?? day.lowerBound }
        // A local-only day can sit between distant remote pages. Load its neighbors too.
        guard total > 0 else { return nil }
        let next = days.first { $0.stamp < stamp }
        return next.flatMap { ranges[$0.stamp]?.lowerBound } ?? (total - 1)
    }

    func query(_ range: Range<Int>) throws -> [String:String] {
        guard !range.isEmpty, range.count <= 256, let first = stamp(at: range.lowerBound),
              let last = stamp(at: range.upperBound - 1), let start = ranges[first]?.lowerBound else { throw GalleryError.invalid }
        var params = ["first": first, "last": last, "order": order.rawValue, "offset": String(range.lowerBound - start),
                "limit": String(range.count), "revision": revision ?? ""]
        if favorites { params["favorite"] = "1" }
        return params
    }
}

enum ViewerEdge {
    static func direction(index: Int, count: Int, first: Int?, last: Int?, forward: Bool,
                          hasNewer: Bool, hasOlder: Bool) -> Bool? {
        guard index >= 0, index < count else { return nil }
        let nearStart = hasNewer && index <= (first ?? 0) + 10
        let nearEnd = hasOlder && index >= (last ?? count - 1) - 10
        if nearEnd && (forward || !nearStart) { return false }
        return nearStart ? true : nil
    }
}

// The full day index stays available for jumps. Only nearby medium-sized
// media records stay resident. The user can always page back into evicted days.
struct WallWindow: Sendable {
    static let limit = 12 * 256
    var catalog: WallCatalog
    var photos: [RemotePhoto]

    mutating func merge(_ batch: [RemotePhoto], at page: Range<Int>, replace: Bool = false) throws -> Bool {
        let old = catalog.loaded
        guard page.count == batch.count, page.count <= 256, !page.isEmpty, page.lowerBound >= 0, page.upperBound <= catalog.total,
              Set(batch.map(\.id)).count == batch.count else { throw GalleryError.invalid }
        if replace || old.isEmpty {
            catalog.loaded = page
            photos = batch
            return false
        }
        let earlier = page.upperBound == old.lowerBound
        guard old.count == photos.count, earlier || old.upperBound == page.lowerBound,
              Set(photos.map(\.id)).isDisjoint(with: batch.map(\.id)) else { throw GalleryError.invalid }
        let clipped = old.count + page.count > Self.limit
        if earlier {
            photos = batch + photos.prefix(Self.limit - page.count)
            catalog.loaded = page.lowerBound..<(page.lowerBound + photos.count)
        } else {
            photos = photos.suffix(Self.limit - page.count) + batch
            catalog.loaded = (page.upperBound - photos.count)..<page.upperBound
        }
        return !clipped
    }
}

extension GalleryAPI {
    func wallCatalog(order: WallOrder, anchor: Int?, favorites: Bool = false) async throws -> WallCatalog {
        var query = ["order": order.rawValue]
        if favorites { query["favorite"] = "1" }
        if let anchor { query["anchor"] = String(anchor) }
        do {
            let summary: WallCatalog.Summary = try await get("timeline/wall", query)
            return try WallCatalog(summary, order: order, favorites: favorites)
        } catch GalleryError.unavailable(404) {
            // Older installations provide ordered IDs by day but no bounded window API.
            struct Selection: Decodable {
                struct Row: Decodable { let bucket: String; let ids: [Int] }
                let buckets: [Row]
            }
            var filter = ["groupBy":"day", "allPhotosView":"1"]
            if favorites { filter["favorite"] = "1" }
            let legacy: Selection = try await get("timeline/selection", filter)
            var days = [NASDay](), ids = [Int]()
            var key: String?, rank: Int?
            for row in legacy.buckets {
                guard let sample = row.ids.first else { continue }
                days.append(NASDay(stamp: row.bucket, count: row.ids.count, sample: sample))
                if let anchor, let i = row.ids.firstIndex(of: anchor) { key = row.bucket; rank = i }
                ids += row.ids
            }
            return try WallCatalog(.init(days: days, revision: "", anchorDay: key, rank: rank), order: .capture, legacy: ids, favorites: favorites)
        }
    }
    func window(_ catalog: WallCatalog, range: Range<Int>) async throws -> [RemotePhoto] {
        if range.isEmpty { return [] }
        struct Batch: Decodable { let items: [RemotePhoto] }
        if let ids = catalog.legacy {
            var filter = ["allPhotosView":"1"]
            if catalog.favorites { filter["favorite"] = "1" }
            var batch = try await items(GalleryPage(ids: Array(ids[range]), filter: filter))
            for i in batch.indices {
                if let offset = ids[range].firstIndex(of: batch[i].id) {
                    batch[i].wallDay = catalog.stamp(at: offset)
                    batch[i].wallOrder = WallOrder.capture.rawValue
                }
            }
            return batch
        }
        var query = try catalog.query(range)
        query["searchTags"] = "1"
        let result: Batch = try await get("timeline/wall", query)
        guard result.items.count == range.count, Set(result.items.map(\.id)).count == range.count,
              result.items.enumerated().allSatisfy({ i, photo in
                photo.wallOrder == catalog.order.rawValue && photo.wallDay == catalog.stamp(at: range.lowerBound + i)
              }) else { throw GalleryError.invalid }
        return result.items
    }
}

struct WallPeriod: Identifiable, Sendable {
    let id: String
    let stamp: String
    var loaded = 0
    var missing = 0
    var first: Int?
    var sample: Int?
    var covers = [Int]()
    var place: String?
    var count: Int { loaded + missing }
    func caption(mixed: Bool) -> String {
        if missing == 0 { return "\(loaded) 项" }
        return mixed ? "已载 \(loaded) · NAS 待载 \(missing)" : "\(count) 项 · 已载 \(loaded)"
    }
}

// Keep the logical day position distinct from the physical photo used for scrolling.
// Keep header and section IDs out of the photo index used for selection.
extension TimelineDay {
    var headerID: String { "wall.header." + stamp }

    // scrollTo aligns equal fractional points of the viewport and tile.
    static func anchorY(header: CGFloat, viewport: CGFloat, tile: CGFloat, gap: CGFloat = 2) -> CGFloat {
        min(1, max(0, (header + gap) / max(1, viewport - tile)))
    }

    static func clearsHeader(_ header: CGRect, tile: CGRect, gap: CGFloat) -> Bool {
        // The unpinned frame can extend above the viewport. Allow half a point for pixel rounding.
        tile.minY >= max(0, header.minY) + header.height + gap - 0.5
    }

    func scrollTarget(index: Int, photo: String, grouped: Bool) -> String {
        grouped && index == range.lowerBound ? headerID : photo
    }

    static func photoID(for target: String, stops: [String: WallPeriod], items: [GalleryItem]) -> String? {
        let prefix = "wall.header."
        let stamp = target.hasPrefix(prefix) ? String(target.dropFirst(prefix.count)) : target
        guard let i = stops[stamp]?.first, items.indices.contains(i) else { return nil }
        return items[i].id
    }
}

enum WallComputation {
    /// Propagate cancellation into the detached CPU worker and never publish partial indexes.
    static func run<Value: Sendable>(_ operation: @escaping @Sendable () throws -> Value) async -> Value? {
        guard !Task.isCancelled else { return nil }
        let worker = Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            let value = try operation()
            try Task.checkCancellation()
            return value
        }
        return await withTaskCancellationHandler {
            let result = try? await worker.value
            return Task.isCancelled ? nil : result
        } onCancel: { worker.cancel() }
    }

    static func select(_ rows: [GalleryItem], filter: WallFilter, queue: [String: QueueState],
                       saved: [Int: RemotePhoto]) throws -> [GalleryItem] {
        try Task.checkCancellation()
        if filter.count == 0 { return rows }
        var result = [GalleryItem]()
        for (index, row) in rows.enumerated() {
            if index.isMultiple(of: 256) { try Task.checkCancellation() }
            let offline = filter.status == .saved && row.remote.map { saved[$0.id]?.canRepresent($0) == true } == true
            if filter.includes(row, queue: row.local.flatMap { queue[$0.id] }, saved: offline) { result.append(row) }
        }
        return result
    }
}

struct WallFeed: Sendable {
    var items = [GalleryItem]()
    var days = [TimelineDay]()
    var stops = [WallPeriod]()
    var months = [WallPeriod]()
    var years = [WallPeriod]()
    var trips = [String: Range<Int>]()
    var anniversary: WallPeriod?
    var seenKeys = Set<String>()
    private var allLocalIndexed = false
    var remoteIDs = Set<Int>()
    var order = WallOrder.capture
    var revision = -1
    var insightVersion = -1

    static func time(_ item: GalleryItem, order: WallOrder, phone: Bool) -> Date {
        if !phone, let remote = item.remote {
            if order == .capture { return remote.date }
            if remote.wallOrder == order.rawValue, let ms = remote.wallTime { return Date(timeIntervalSince1970: ms/1000) }
            if order == .modified, let ms = remote.mtimeMs { return Date(timeIntervalSince1970: ms/1000) }
            return .distantPast
        }
        switch order {
        case .capture: return item.date
        case .modified: return item.local?.modified.map(Date.init(timeIntervalSince1970:)) ?? .distantPast
        case .added: return item.local?.added ?? .distantPast
        }
    }

    static func score(_ row: GalleryItem, _ record: PhotoInsight?) -> Int {
        var result = row.favorite ? 100 : 0
        if row.local?.screenshot == true || row.remote?.isScreenshot == true { result -= 140 }
        if row.video { result -= 12 }
        if row.remote?.isMissing == true && row.local == nil { result -= 250 }
        if row.local?.latitude != nil || row.remote?.locationName != nil { result += 5 }
        if let record {
            result -= record.problems.count * 50
            result += Int(min(20, max(0, record.sharpness)))
            if record.scenes.contains(.landscape) || record.labels.contains("人像") { result += 16 }
            if record.scenes.contains(.documents) { result -= 60 }
        }
        return result
    }

    static func stack(_ a: GalleryItem, _ b: GalleryItem, _ records: [String:PhotoInsight]) -> Bool {
        guard !a.video, !b.video else { return false }
        if let burst = a.local?.burst, burst == b.local?.burst { return true }
        guard abs(a.date.timeIntervalSince(b.date)) <= 120 else { return false }
        if let x = a.local, let y = b.local, let p = records[x.id], let q = records[y.id],
           p.modified == x.modified, q.modified == y.modified, let s = p.signature, let t = q.signature,
           (6...58).contains(s.nonzeroBitCount), (6...58).contains(t.nonzeroBitCount),
           (s ^ t).nonzeroBitCount <= 6, abs(p.light - q.light) < 0.16 { return true }
        if let key = a.local?.identity ?? a.remote?.identity { return key == (b.local?.identity ?? b.remote?.identity) }
        return false
    }

    private static func placeChanged(_ a: GalleryItem, _ b: GalleryItem) -> Bool {
        if let x = a.remote?.locationName, let y = b.remote?.locationName, x != y { return true }
        if let x = a.local?.latitude, let y = b.local?.latitude, let u = a.local?.longitude, let v = b.local?.longitude {
            return abs(x-y) + abs(u-v) > 0.06
        }
        return false
    }

    // Append only unseen, independent records. A matching original requires
    // re-running one-to-one matching across both sources.
    func canExtend(_ batch: [RemotePhoto]) -> Bool {
        guard !batch.isEmpty else { return false }
        var additional = Set<Int>()
        return batch.allSatisfy { photo in
            guard additional.insert(photo.id).inserted, !remoteIDs.contains(photo.id) else { return false }
            guard let identity = photo.identity else { return true }
            return allLocalIndexed && !seenKeys.contains(identity)
        }
    }

    static func build(_ rows: [GalleryItem], order: WallOrder, phone: Bool, records: [String:PhotoInsight],
                      catalog: WallCatalog?, previous: Self? = nil, allLocal: [LocalPhoto]? = nil) -> Self {
        var feed = Self()
        feed.order = order
        feed.seenKeys = previous?.seenKeys ?? []
        feed.allLocalIndexed = previous?.allLocalIndexed ?? (allLocal != nil)
        // A NAS-only filter hides unmatched phone photos. They are still candidates for later pages.
        if previous == nil, let allLocal {
            for (index, photo) in allLocal.enumerated() {
                if index.isMultiple(of: 256) && Task.isCancelled { return Self() }
                if let key = photo.identity { feed.seenKeys.insert(key) }
            }
        }
        feed.remoteIDs = previous?.remoteIDs ?? []
        var changed = [String:[Int]]()
        let cal = WallDate.calendar
        var interval: DateInterval?, cached = ""
        for (i, item) in rows.enumerated() {
            if i.isMultiple(of: 256) && Task.isCancelled { return Self() }
            if !feed.allLocalIndexed, let key = item.local?.identity { feed.seenKeys.insert(key) }
            if let id = item.remote?.id { feed.remoteIDs.insert(id) }
            let key: String
            if !phone, let remote = item.remote, remote.wallOrder == order.rawValue, let stamp = remote.wallDay {
                key = stamp
            } else if !phone, order == .capture, let estimate = item.remote?.estimatedDate {
                key = estimate.key
            } else {
                let time = time(item, order: order, phone: phone)
                if interval.map({ time >= $0.start && time < $0.end }) != true {
                    interval = cal.dateInterval(of: .day, for: time)
                    cached = WallDate.key(time, cal)
                }
                key = cached
            }
            changed[key, default: []].append(i)
        }
        let prior = Dictionary(uniqueKeysWithValues: (previous?.days ?? []).map { ($0.stamp, $0) })
        let online = Dictionary(uniqueKeysWithValues: (catalog?.days ?? []).map { ($0.stamp, $0) })
        let keys = Set(prior.keys).union(changed.keys).union(online.keys).sorted(by: >)
        feed.items.reserveCapacity(rows.count + (previous?.items.count ?? 0))
        var lastMonth = ""
        for key in keys {
            if Task.isCancelled { return Self() }
            let start = feed.items.count
            let month = WallDate.month(key)
            var stop = WallPeriod(id: key, stamp: key, sample: online[key]?.sample)
            var day = prior[key]
            if let old = day, let previous { feed.items.append(contentsOf: previous.items[old.range]) }
            if let extra = changed[key] {
                for i in extra {
                    if i.isMultiple(of: 256) && Task.isCancelled { return Self() }
                    feed.items.append(rows[i])
                }
                if day != nil || order != .capture || !phone {
                    var comparisons = 0
                    do {
                        try feed.items[start...].sort {
                            comparisons += 1
                            if comparisons.isMultiple(of: 1024) { try Task.checkCancellation() }
                            let a = time($0, order: order, phone: phone), b = time($1, order: order, phone: phone)
                            return a == b ? $0.id < $1.id : a > b
                        }
                    } catch { return Self() }
                }
                let date = WallDate.date(key)
                var updated = TimelineDay(stamp: key, date: date, month: cal.dateInterval(of: .month, for: date)?.start ?? date,
                                  range: start..<feed.items.count, startsMonth: false, place: nil, latitude: nil, longitude: nil)
                feed.analyze(&updated, records: records)
                day = updated
            }
            if var day {
                day.range = start..<feed.items.count
                day.startsMonth = month != lastMonth
                lastMonth = month
                feed.days.append(day)
                stop.first = start
                stop.loaded = day.range.count
                stop.covers = [start + day.best]
                stop.place = day.place
            }
            stop.missing = max(0, (online[key]?.count ?? 0) - (day?.remoteCount ?? 0))
            feed.stops.append(stop)
        }
        feed.months = feed.aggregate(year: false)
        feed.years = feed.aggregate(year: true)
        if order == .capture {
            feed.findTrips()
            let today = WallDate.key(Date())
            feed.anniversary = feed.stops.first { $0.id < today && $0.id.suffix(6) == today.suffix(6) && !$0.id.contains("~") }
        }
        return feed
    }

    // Event/stack indices are relative to the day so prefix insertion never invalidates them.
    private func analyze(_ day: inout TimelineDay, records: [String:PhotoInsight]) {
        let start = day.range.lowerBound
        var place: String?, lat: Double?, lng: Double?
        var head = start
        day.score = Int.min
        for i in day.range {
            if i.isMultiple(of: 256) && Task.isCancelled { return }
            let item = items[i]
            if item.remote != nil { day.remoteCount += 1 }
            if item.video { day.videos += 1 }
            if let remote = item.remote, let name = remote.locationName, !name.isEmpty {
                if day.locatedRemoteID == nil { day.locatedRemoteID = remote.id }
                place = place == nil || place == name ? name : "多个地点"
            }
            if let x = item.local?.latitude, let y = item.local?.longitude {
                if let lat, let lng {
                    if abs(x-lat) + abs(y-lng) > 0.06 { place = "多个地点" }
                } else { lat = x; lng = y }
            }
            let record = item.local.flatMap { records[$0.id] }
            let value = Self.score(item, record?.modified == item.local?.modified ? record : nil)
            if value > day.score { day.best = i - start; day.score = value }
            guard order == .capture, i > start else { continue }
            let last = items[i-1]
            let split = abs(item.date.timeIntervalSince(last.date)) > 7200 || Self.placeChanged(last, item)
            if split { day.events.append(i-start) }
            if split || !Self.stack(items[head], item, records) {
                if i > head + 1 { day.stacks.append((head-start)..<(i-start)) }
                head = i
            }
        }
        if order == .capture, day.range.upperBound > head + 1 { day.stacks.append((head-start)..<day.range.count) }
        if place == nil, let lat, let lng { place = CityIndex.lookup(lat,lng) }
        day.place = place; day.latitude = lat; day.longitude = lng
    }

    private func aggregate(year: Bool) -> [WallPeriod] {
        var groups = [WallPeriod]()
        let scores = Dictionary(uniqueKeysWithValues: days.map { ($0.range.lowerBound + $0.best, $0.score) })
        for stop in stops {
            if Task.isCancelled { return [] }
            let key = year ? String(stop.id.prefix(4)) : WallDate.month(stop.id)
            if groups.last?.id != key { groups.append(WallPeriod(id: key, stamp: stop.stamp)) }
            let i = groups.count - 1
            groups[i].loaded += stop.loaded
            groups[i].missing += stop.missing
            if groups[i].first == nil { groups[i].first = stop.first }
            if groups[i].sample == nil { groups[i].sample = stop.sample }
            if groups[i].place == nil { groups[i].place = stop.place }
            if let index = stop.covers.first {
                var picks = groups[i].covers
                let rank = scores[index] ?? 0
                let pos = picks.firstIndex { (scores[$0] ?? 0) < rank } ?? picks.count
                if pos < 3 {
                    picks.insert(index, at: pos)
                    groups[i].covers = Array(picks.prefix(3))
                }
            }
        }
        return groups
    }

    private mutating func findTrips() {
        let cal = WallDate.calendar
        var i = 0
        while i < days.count {
            if Task.isCancelled { return }
            var j = i + 1, moved = false
            while j < days.count, j-i < 21, days[j].date != .distantPast,
                  cal.date(byAdding: .day, value: 1, to: days[j].date) == days[j-1].date {
                let a = days[j-1], b = days[j]
                if let x = a.latitude, let y = b.latitude, let p = a.longitude, let q = b.longitude {
                    moved = moved || abs(x-y) + abs(p-q) > 0.35
                } else if let x = a.place, let y = b.place { moved = moved || (x != y && x != "多个地点" && y != "多个地点") }
                else { break }
                j += 1
            }
            if moved { trips[days[i].stamp] = days[i].range.lowerBound..<days[j-1].range.upperBound }
            i = j
        }
    }
}

struct RailScale {
    let periods: [WallPeriod]
    let years: [String]
    let offsets: [String:Int]

    init(_ periods: [WallPeriod]) {
        self.periods = periods
        var years = [String](), offsets = [String:Int]()
        for (i, p) in periods.enumerated() {
            let year = String(p.id.prefix(4))
            if offsets[year] == nil { years.append(year); offsets[year] = i }
        }
        self.years = years
        self.offsets = offsets
    }

    private func monthRange(_ index: Int) -> Range<Int> {
        let start = offsets[years[index]] ?? 0
        let end = index + 1 < years.count ? offsets[years[index + 1]] ?? periods.count : periods.count
        return start..<end
    }

    // Each year has an equal band. Draw populated months at the centres of the
    // same intervals that the drag gesture uses, even for sparse NAS libraries.
    struct Mark {
        let y: CGFloat
        let year: String?
    }

    struct Ruler {
        let marks: [Mark]
        let cursor: CGFloat
        let label: String
    }

    static let inset: CGFloat = 15

    static func fraction(at y: CGFloat, height: CGFloat) -> Double {
        Double((y - inset) / max(1, height - 2 * inset))
    }

    func ruler(current: String, height: CGFloat) -> Ruler? {
        let year = String(current.prefix(4))
        guard let selected = years.firstIndex(of: year),
              let index = monthRange(selected).first(where: { periods[$0].id == current }) else { return nil }
        let band = max(1, height - 2 * Self.inset) / CGFloat(years.count)
        let strideYears = max(1, Int(ceil(26 / band)))
        func monthY(_ i: Int, in range: Range<Int>, yearY: CGFloat) -> CGFloat {
            yearY + band * (CGFloat(i - range.lowerBound) + 0.5) / CGFloat(range.count)
        }
        let yearY = Self.inset + CGFloat(selected) * band
        let cursor = monthY(index, in: monthRange(selected), yearY: yearY)
        let showYear = selected % strideYears == 0 && cursor - yearY >= 24
        let label: String
        if current == WallDate.unknown || year == "0000" {
            label = "未知"
        } else if current.contains("~") {
            label = "约" + year + "年"
        } else {
            label = showYear ? "\(Int(current.suffix(2)) ?? 0)月" : WallDate.title(current)
        }
        var marks = [Mark]()
        for j in years.indices {
            let start = Self.inset + CGFloat(j) * band
            let major = j % strideYears == 0
            if abs(start - cursor) >= (major ? 24 : 13), major || band >= 5 {
                marks.append(Mark(y: start, year: major ? (years[j] == "0000" ? "未知" : years[j]) : nil))
            }
            let range = monthRange(j)
            guard band >= 10, !range.isEmpty else { continue }
            let step = max(1, Int(ceil(5 * CGFloat(range.count) / band)))
            for i in stride(from: range.lowerBound, to: range.upperBound, by: step) {
                let y = monthY(i, in: range, yearY: start)
                guard abs(y - cursor) >= 13, y - start >= 4, start + band - y >= 4 else { continue }
                marks.append(Mark(y: y, year: nil))
            }
        }
        return Ruler(marks: marks, cursor: cursor, label: label)
    }

    func target(_ fraction: Double, fast: Bool, fine: (index: Int, delta: Double)?) -> Int? {
        guard !periods.isEmpty else { return nil }
        if let fine { return min(periods.count-1, max(0, fine.index + Int((fine.delta/28).rounded()))) }
        let part = min(1, max(0, fraction))
        let index = min(years.count-1, Int(part * Double(years.count)))
        let range = monthRange(index)
        if fast { return range.lowerBound }
        let withinYear = part * Double(years.count) - Double(index)
        return min(range.upperBound - 1, range.lowerBound + Int(withinYear * Double(range.count)))
    }
}

/// Use the same day keys as the wall. Unknown/estimated dates have their own
/// keys and must never leak into a precise calendar interval.
struct SelectionSpan: Equatable, Sendable {
    enum Unit: String, CaseIterable, Sendable { case day = "日", month = "月", year = "年", range = "区间", all = "全部" }
    let unit: Unit
    let first: String
    let last: String

    init(_ unit: Unit, start: Date, end: Date) {
        self.unit = unit
        let key = WallDate.key(start)
        let prefix = String(key.prefix(unit == .year ? 4 : 7))
        switch unit {
        case .day: first = key; last = key
        case .month: first = prefix + "-01"; last = prefix + "-31"
        case .year: first = prefix + "-01-01"; last = prefix + "-12-31"
        case .range: first = min(key, WallDate.key(end)); last = max(key, WallDate.key(end))
        case .all: first = ""; last = ""
        }
    }

    var label: String {
        switch unit {
        case .day: WallDate.title(first)
        case .month: WallDate.title(String(first.prefix(7)))
        case .year: WallDate.title(String(first.prefix(4)))
        case .range: WallDate.title(first) + " – " + WallDate.title(last)
        case .all: "全部结果（含日期未知）"
        }
    }

    func includes(_ key: String) -> Bool {
        unit == .all || (key != WallDate.unknown && !key.contains("~") && key >= first && key <= last)
    }

    func filter(_ items: [GalleryItem], order: WallOrder = .capture, phone: Bool = false,
                wall: Bool = false) throws -> [GalleryItem] {
        if unit == .all { return items }
        return try items.filter { item in
            try Task.checkCancellation()
            if wall && !phone, let remote = item.remote {
                if remote.wallOrder == order.rawValue, let stamp = remote.wallDay { return includes(stamp) }
                if order == .capture && remote.estimatedDate != nil { return false }
            }
            let date = wall ? WallFeed.time(item, order: order, phone: phone) : item.date
            return includes(WallDate.key(date))
        }
    }

    func windows(_ catalog: WallCatalog) -> [Range<Int>] {
        var pages = [Range<Int>]()
        for day in catalog.days where includes(day.stamp) {
            guard let range = catalog.ranges[day.stamp] else { continue }
            var cursor = range.lowerBound
            if let last = pages.last, last.upperBound == cursor, last.count < 256 {
                cursor += min(range.count, 256 - last.count)
                pages[pages.count - 1] = last.lowerBound..<cursor
            }
            while cursor < range.upperBound {
                let next = cursor + min(256, range.upperBound - cursor)
                pages.append(cursor..<next)
                cursor = next
            }
        }
        return pages
    }
}

struct SelectionPreview: Sendable {
    let items: [GalleryItem]
    let local: Int
    let nas: Int
    let videos: Int
    var shared: Int { local + nas - items.count }
    init(_ items: [GalleryItem]) throws {
        var ids = Set<String>(), device = Set<String>(), server = Set<Int>(), videos = 0
        for item in items {
            try Task.checkCancellation()
            guard ids.insert(item.id).inserted else { throw GalleryError.invalid }
            if let id = item.local?.id, !device.insert(id).inserted { throw GalleryError.invalid }
            if let id = item.remote?.id, !server.insert(id).inserted { throw GalleryError.invalid }
            if item.video { videos += 1 }
        }
        self.items = items
        self.local = device.count
        self.nas = server.count
        self.videos = videos
    }
}

typealias SelectionProgress = @MainActor @Sendable (Int, Int) -> Void

extension GalleryAPI {
    /// Freeze ordered IDs before loading metadata. A stale or partial response
    /// must not silently reduce the selection, even on a legacy NAS.
    func complete(_ page: GalleryPage, progress: SelectionProgress) async throws -> [RemotePhoto] {
        var cursor = GalleryPage(ids: page.ids, filter: page.filter)
        var result = [RemotePhoto]()
        guard Set(page.ids).count == page.ids.count else { throw GalleryError.invalid }
        while cursor.remaining > 0 {
            try Task.checkCancellation()
            let expected = cursor.next
            let batch = try await items(cursor)
            guard batch.count == expected.count, Set(batch.map(\.id)) == Set(expected) else { throw GalleryError.invalid }
            let byID = Dictionary(uniqueKeysWithValues: batch.map { ($0.id, $0) })
            result += expected.compactMap { byID[$0] }
            cursor.cursor += expected.count
            await progress(cursor.cursor, page.ids.count)
        }
        try Task.checkCancellation()
        return result
    }

    func complete(_ catalog: WallCatalog, span: SelectionSpan, progress: SelectionProgress) async throws -> [RemotePhoto] {
        let ranges = span.windows(catalog)
        let total = ranges.reduce(0) { $0 + $1.count }
        var result = [RemotePhoto]()
        var seen = Set<Int>()
        for range in ranges {
            try Task.checkCancellation()
            let batch = try await window(catalog, range: range)
            guard batch.count == range.count, batch.allSatisfy({ seen.insert($0.id).inserted }),
                  catalog.legacy.map({ Set($0[range]) == Set(batch.map(\.id)) }) != false
            else { throw GalleryError.invalid }
            result += batch
            await progress(result.count, total)
        }
        try Task.checkCancellation()
        return result
    }
}
