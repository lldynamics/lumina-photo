import Foundation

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
        let calendar = WallDate.bucketCalendar(for: wall ? order : .capture)
        return try items.filter { item in
            try Task.checkCancellation()
            if wall && !phone, let remote = item.remote {
                if remote.wallOrder == order.rawValue, let stamp = remote.wallDay { return includes(stamp) }
                if order == .capture && remote.estimatedDate != nil { return false }
            }
            let date = wall ? WallFeed.time(item, order: order, phone: phone) : item.date
            return includes(WallDate.key(date, calendar))
        }
    }

    func windows(_ catalog: WallCatalog, includeOtherDays: Bool = false) -> [Range<Int>] {
        var pages = [Range<Int>]()
        for day in catalog.days where includeOtherDays || includes(day.stamp) {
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

/// A local original can be on a different day from its NAS copy. Consume
/// matching copies in catalog order before applying the wall's date filter.
/// Keep at most one out-of-range NAS row per local original, even for duplicates.
struct WallSelectionPages {
    let ranges: [Range<Int>]
    private let span: SelectionSpan
    private let selectedEnd: Int
    private var remaining = [String: Int]()
    private var pendingLocal = [String: Int]()

    init(_ catalog: WallCatalog, span: SelectionSpan, matching local: [LocalPhoto], source: PhotoSource = .all) throws {
        self.span = span
        if span.unit != .all {
            let calendar = WallDate.bucketCalendar(for: catalog.order)
            for (index, photo) in local.enumerated() {
                if index.isMultiple(of: 256) { try Task.checkCancellation() }
                guard let key = photo.identity else { continue }
                remaining[key, default: 0] += 1
                guard source == .all, !catalog.favorites || photo.favorite else { continue }
                let date = WallFeed.time(GalleryItem(local: photo), order: catalog.order, phone: true)
                if span.includes(WallDate.key(date, calendar)) {
                    // The Nth local copy consumes the Nth NAS copy, including
                    // earlier copies that have a different local date.
                    pendingLocal[key] = remaining[key]
                }
            }
        }
        let selected = span.windows(catalog)
        selectedEnd = selected.last?.upperBound ?? 0
        ranges = remaining.isEmpty ? selected : span.windows(catalog, includeOtherDays: true)
    }

    // Once the requested NAS days have passed, older pages can only remove
    // an unmatched local from this date. Stop as soon as those are resolved.
    func needsPage(_ range: Range<Int>) -> Bool {
        range.lowerBound < selectedEnd || !pendingLocal.isEmpty
    }

    mutating func keep(_ photo: RemotePhoto) throws -> Bool {
        guard let stamp = photo.wallDay else { throw GalleryError.invalid }
        if !remaining.isEmpty, let key = photo.identity, let count = remaining[key] {
            remaining[key] = count == 1 ? nil : count - 1
            if let pending = pendingLocal[key] { pendingLocal[key] = pending == 1 ? nil : pending - 1 }
            return true
        }
        return span.includes(stamp)
    }
}

/// A window can pair the same local photo with a different NAS copy than
/// the full catalog. Bind each confirmed row to the tile for its NAS ID.
struct WallSelectionSnapshot: Sendable {
    private let items: [GalleryItem]
    let keys: [String]
    var isEmpty: Bool { items.isEmpty }

    init() { items = []; keys = [] }

    init(_ items: [GalleryItem], visible: [GalleryItem]) throws {
        var byNAS = [Int: Int](), paired = Set<String>()
        for (index, tile) in visible.enumerated() {
            guard let photo = tile.remote else { continue }
            guard byNAS.updateValue(index, forKey: photo.id) == nil else { throw GalleryError.invalid }
            if tile.local != nil { paired.insert(tile.id) }
        }
        self.items = items
        keys = try items.map { item in
            if let photo = item.remote, let index = byNAS[photo.id], let shown = visible[index].remote {
                guard photo.sameMetadata(as: shown),
                      shown.sourceVersion == nil || shown.sourceVersion == photo.sourceVersion,
                      shown.identity == nil || shown.identity == photo.identity else { throw GalleryError.mismatch }
                return visible[index].id
            }
            // Reserve the visible key for the other copy, even when it was
            // outside the requested dates and starts out unchecked.
            return paired.contains(item.id) ? "hidden:" + item.id : item.id
        }
    }

    func resolve(_ ids: Set<String>, visible: [GalleryItem], index: [String: Int]) -> [GalleryItem] {
        if isEmpty { return ids.compactMap { index[$0] }.sorted().map { visible[$0] } }
        var remaining = ids
        var selected = [GalleryItem]()
        for offset in items.indices where remaining.remove(keys[offset]) != nil {
            selected.append(items[offset])
        }
        guard !remaining.isEmpty else { return selected }
        // Additional taps must not assign a local original to two rows.
        var assigned = Set<String>(), selectedByLocal = [String: Int]()
        for item in items {
            if let id = item.local?.id { assigned.insert(id) }
        }
        for (offset, item) in selected.enumerated() {
            if let id = item.local?.id { selectedByLocal[id] = offset }
        }
        for offset in remaining.compactMap({ index[$0] }).sorted() {
            let tile = visible[offset]
            if let local = tile.local, assigned.contains(local.id) {
                if let remote = tile.remote {
                    selected.append(GalleryItem(local: nil, remote: remote))
                    continue
                }
                if let match = selectedByLocal[local.id], let remote = selected[match].remote {
                    selected[match] = GalleryItem(local: nil, remote: remote)
                }
            }
            selected.append(tile)
        }
        return selected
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

    func complete(_ catalog: WallCatalog, span: SelectionSpan, matching local: [LocalPhoto] = [], source: PhotoSource = .all,
                  progress: SelectionProgress) async throws -> [RemotePhoto] {
        var pages = try WallSelectionPages(catalog, span: span, matching: local, source: source)
        let total = pages.ranges.reduce(0) { $0 + $1.count }
        var result = [RemotePhoto]()
        var seen = Set<Int>()
        for range in pages.ranges {
            try Task.checkCancellation()
            guard pages.needsPage(range) else {
                await progress(seen.count, seen.count)
                break
            }
            let batch = try await window(catalog, range: range)
            guard batch.count == range.count, batch.allSatisfy({ seen.insert($0.id).inserted }),
                  catalog.legacy.map({ Set($0[range]) == Set(batch.map(\.id)) }) != false
            else { throw GalleryError.invalid }
            for photo in batch {
                if try pages.keep(photo) { result.append(photo) }
            }
            await progress(seen.count, total)
        }
        try Task.checkCancellation()
        return result
    }
}
