import SwiftUI
import Photos

struct GridSnapshot: Sendable {
    static func distribute(_ count: Int, rows:[GalleryItem]) -> [[GalleryItem]] {
        var lanes = Array(repeating:[GalleryItem](),count:count)
        var heights = Array(repeating:CGFloat.zero,count:count)
        for item in rows {
            let lane = heights.indices.min { heights[$0] < heights[$1] } ?? 0
            lanes[lane].append(item)
            heights[lane] += 1 / item.aspect
        }
        return lanes
    }

    let revision = UUID()
    let items: [GalleryItem]
    let feed: WallFeed?
    let index: [String: Int]

    let position: String?
    let timeline: [TimelineDay]
    let byStamp: [String:WallPeriod]
    let byMonth: [String:WallPeriod]
    let rail: RailScale
    let firstNAS: Int?
    let lastNAS: Int?
    func day(at index: Int) -> TimelineDay? {
        var start = 0, end = timeline.count
        while start < end {
            let middle = (start + end)/2
            if timeline[middle].range.upperBound <= index { start = middle+1 }
            else { end = middle }
        }
        return start < timeline.count ? timeline[start] : nil
    }
    let dateRange: ClosedRange<Date>?
    let threshold: Int
    init(_ items: [GalleryItem] = [], position: String? = nil, tail: Set<Int> = [], feed: WallFeed? = nil) {
        self.init(items, position: position, tail: tail, feed: feed, check: {})
    }

    init(_ items: [GalleryItem], position: String?, tail: Set<Int>, feed: WallFeed?,
         check: () throws -> Void) rethrows {
        try check()
        self.feed = feed
        self.position = position
        timeline = feed?.days ?? []
        rail = RailScale(feed?.months ?? [])
        byStamp = Dictionary(uniqueKeysWithValues:(feed?.stops ?? []).map { ($0.id,$0) })
        byMonth = Dictionary(uniqueKeysWithValues:rail.periods.map { ($0.id,$0) })
        var nas: Int?, endNAS: Int?
        var lookup = [String: Int]()
        lookup.reserveCapacity(items.count)
        var boundary = max(0, items.count - 36)
        var first = Date.distantFuture, last = Date.distantPast
        for (index, item) in items.enumerated() {
            if index.isMultiple(of: 256) { try check() }
            if item.remote != nil { if nas == nil { nas = index }; endNAS = index }
            if lookup[item.id] == nil { lookup[item.id] = index }
            first = min(first, item.date)
            last = max(last, item.date)
            if let id = item.remote?.id, tail.contains(id) { boundary = min(index, boundary) }
        }
        dateRange = first <= last ? first...last : nil
        threshold = boundary
        self.items = items
        firstNAS = nas
        lastNAS = endNAS
        index = lookup
    }
}

extension Date {
    func wallLabel(_ scale: LibraryScale) -> String {
        if self < Date.distantPast.addingTimeInterval(86400) { return "日期未知" }
        switch scale {
        case .year: return formatted(.dateTime.year())
        case .month: return formatted(.dateTime.year().month())
        default: return formatted(.dateTime.year().month().day())
        }
    }
}
