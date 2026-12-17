import Foundation

enum TimelineFixtures {
    static func run() throws {
        let days = [
            NASDay(stamp:"2025-01-01",count:100,sample:1),
            NASDay(stamp:"2024-12-31",count:700,sample:2),
            NASDay(stamp:"1986~1986~spring",count:1,sample:3)
        ]
        var catalog = try WallCatalog(.init(days:days,revision:"x",anchorDay:days[1].stamp,rank:300),order:.capture)
        precondition(catalog.anchor == 400 && catalog.total == 801)
        catalog.loaded = catalog.near(catalog.anchor)
        precondition(catalog.loaded == 304..<560 && catalog.page(newer:true) == 48..<304)
        precondition(catalog.page(newer:false) == 560..<801)
        let query = try catalog.query(catalog.loaded)
        precondition(query["offset"] == "204" && query["last"] == days[1].stamp)
        precondition(catalog.stamp(at:800) == days[2].stamp && catalog.stamp(at:801) == nil)
        precondition((try? catalog.query(0..<257)) == nil)
        precondition((try? WallCatalog(.init(days:days+days,revision:"x"),order:.capture)) == nil)
        precondition(WallDate.title(days[2].stamp) == "约 1986 年 · 春季")
        precondition(WallDate.title("0000~0000~winter") == "年份不详 · 冬季")
        precondition(catalog.target("2025-03-01") == 0)
        precondition(catalog.target("2024-12-31",preferred:480) == 480)
        precondition(catalog.target("1999-05-01") == 800)
        precondition(catalog.target("1970-01-01") == 800)
        let first = WallDate.date("2025-01-01").addingTimeInterval(72000)
        func photo(_ id: String, _ seconds: Double, _ lat: Double, burst: String? = nil) -> GalleryItem {
            GalleryItem(local: LocalPhoto(id:id,date:first.addingTimeInterval(-seconds),modified:seconds,video:false,
                        live:false,duration:0,favorite:id == "c",latitude:lat,longitude:100,burst:burst))
        }
        let rows = [photo("a",0,10,burst:"b"),photo("b",1,10,burst:"b"),photo("c",10000,10),
                    photo("d",86400,12),photo("e",86403,12)]
        let info = PhotoInsight(modified:86400,signature:0xabcdabcd)
        let other = PhotoInsight(modified:86403,signature:0xabcdabce)
        let records = ["d":info,"e":other]
        let feed = WallFeed.build(rows,order:.capture,phone:true,records:records,catalog:nil)
        precondition(feed.days.count == 2 && feed.months.count == 2 && feed.years.count == 2)
        precondition(feed.days[0].events == [2] && feed.days[0].stacks == [0..<2])
        precondition(feed.days[1].stacks == [0..<2] && feed.days[0].best == 2)
        precondition(feed.trips[days[0].stamp] == 0..<5)
        let prior = feed.days[1]
        let stops = Dictionary(uniqueKeysWithValues:feed.stops.map { ($0.id, $0) })
        let destination = prior.scrollTarget(index:3, photo:rows[3].id, grouped:true)
        precondition(destination == prior.headerID && destination != rows[3].id)
        for target in [destination, prior.id] {
            let photo = TimelineDay.photoID(for:target, stops:stops, items:feed.items)
            precondition(photo == rows[3].id && prior.stamp == "2024-12-31")
        }
        precondition(prior.scrollTarget(index:4, photo:rows[4].id, grouped:true) == rows[4].id)
        precondition(prior.scrollTarget(index:3, photo:rows[3].id, grouped:false) == rows[3].id)
        precondition(TimelineDay.photoID(for:destination, stops:stops, items:[]) == nil)
        for (viewport, tile, header) in [(CGFloat(860), CGFloat(145), CGFloat(74)), (980, 115, 74), (550, 90, 42)] {
            let y = TimelineDay.anchorY(header:header, viewport:viewport, tile:tile)
            precondition(abs((viewport-tile)*y - (header+2)) < 0.001)
        }
        precondition(TimelineDay.anchorY(header:80,viewport:70,tile:90) == 1)
        // iPad mini, date button ending at y=152 with eight points of bottom padding.
        let pinned = CGRect(x: 0, y: 86, width: 456, height: 74)
        let obscured = CGRect(x: 0, y: 86, width: 112.5, height: 112.5)
        precondition(!TimelineDay.clearsHeader(pinned, tile: obscured, gap: 2))
        for gap in [CGFloat(1.5), 2, 4] {
            let anchored = TimelineDay.anchorY(header: pinned.height, viewport: 1022, tile: obscured.height, gap: gap)
            let offset = anchored * (1022 - obscured.height)
            precondition(abs(offset - (74 + gap)) < 0.001)
            precondition(TimelineDay.clearsHeader(pinned, tile: obscured.offsetBy(dx: 0, dy: offset), gap: gap))
            precondition(!TimelineDay.clearsHeader(pinned, tile: obscured.offsetBy(dx: 0, dy: offset - 1), gap: gap))
        }
        print("Cross-year pinned header targets, photo restoration, header clearance and ungrouped jumps passed")
        let remote = RemotePhoto(id:20,filename:"test",mediaType:"photo",takenAtTs:0,fileSize:10,mtimeMs:nil,
                                 hasLivePhoto:false,isFavorite:false,durationMs:nil,locationName:nil,contentKey:nil,
                                 isMissing:false,wallDay:days[1].stamp,wallOrder:"capture")
        let batch = [GalleryItem(local:nil,remote:remote)]
        let increment = WallFeed.build(batch,order:.capture,phone:false,records:records,catalog:catalog,previous:feed)
        let rebuilt = WallFeed.build(rows+batch,order:.capture,phone:false,records:records,catalog:catalog)
        precondition(increment.days.map(\.range) == rebuilt.days.map(\.range))
        precondition(increment.items.map(\.id) == rebuilt.items.map(\.id))
        precondition(increment.stops.map(\.missing) == [100,699,1])
        precondition(!increment.canExtend([remote]))
        var hidden = rows[0].local!
        let content = String(repeating: "a", count: 64)
        hidden.identity = PhotoIdentity.key(video: false, live: false, content: content)
        let matching = RemotePhoto(id: 21, filename: "other.jpg", mediaType: "photo", takenAtTs: 10, fileSize: 12,
            mtimeMs: 1, hasLivePhoto: false, isFavorite: false, durationMs: nil, locationName: nil,
            contentKey: content, isMissing: false)
        let nas = WallFilter(source: .nas, favorites: false, status: .all)
        let page1 = WallFeed.build(batch, order: .capture, phone: false, records: [:], catalog: catalog, allLocal: [hidden])
        precondition(!page1.canExtend([matching]) && !page1.canExtend([matching, matching]))
        let page2 = try WallComputation.select(GalleryItem.merged(local: [hidden], remote: [remote, matching]),
                                               filter: nas, queue: [:], saved: [:])
        precondition(page2.count == 2 && page2.contains { $0.local?.id == hidden.id && $0.remote?.id == matching.id })
        precondition(PhotoSelection(page2, online: true).downloads.compactMap(\.remote?.id) == [remote.id])
        let unaffected = WallFeed.build(batch, order: .capture, phone: false, records: [:], catalog: catalog, allLocal: [])
        precondition(unaffected.canExtend([matching]) && !unaffected.canExtend([matching, matching]))
        precondition(BackupFilter.waiting.dependsOnQueue && !BackupFilter.saved.dependsOnQueue && !BackupFilter.missing.dependsOnQueue)
        let rail = RailScale(increment.months)
        precondition(rail.target(1,fast:false,fine:nil) == 2 && rail.target(0,fast:true,fine:nil) == 0)
        precondition(rail.target(0.1,fast:true,fine:(2,-28)) == 1)
        // Fast year seeks, single-month years and historical entries share the ruler's mapping.
        let full = (1...12).reversed().map { String(format: "2025-%02d", $0) }
        let sparse = ["2024-09", "2024-02", "2023-04", "1986~1986~spring", WallDate.unknown]
        func scale(_ ids: [String]) -> RailScale {
            RailScale(ids.map { WallPeriod(id: $0, stamp: $0) })
        }
        let ticks = scale(full + sparse)
        precondition(scale([]).ruler(current: "2025-01", height: 600) == nil)
        precondition(ticks.ruler(current: "2024-08", height: 600) == nil)
        precondition(ticks.ruler(current: "2025-08", height: 600)?.label == "8月")
        precondition(ticks.ruler(current: "2025-12", height: 600)?.label == "2025年12月")
        precondition(ticks.ruler(current: WallDate.unknown, height: 600)?.label == "未知")
        precondition(ticks.ruler(current: sparse[3], height: 600)?.label == "约1986年")
        let century = scale((1900...2026).reversed().map { "\($0)-08" })
        for model in [ticks, scale(full), century] {
            for height: CGFloat in [44, 240, 610, 980] {
                var last: CGFloat = 0
                for (i, period) in model.periods.enumerated() {
                    let ruler = model.ruler(current: period.id, height: height)!
                    precondition(ruler.cursor > last && ruler.cursor < height)
                    last = ruler.cursor
                    let fraction = RailScale.fraction(at: ruler.cursor, height: height)
                    precondition(model.target(fraction, fast: false, fine: nil) == i)
                    let first = model.offsets[String(period.id.prefix(4))]
                    precondition(model.target(fraction, fast: true, fine: nil) == first)
                    let years = ruler.marks.filter { $0.year != nil }
                    precondition(zip(years, years.dropFirst()).allSatisfy { $1.y - $0.y >= 25.99 })
                    precondition(ruler.marks.allSatisfy { abs($0.y - ruler.cursor) >= ($0.year == nil ? 13 : 24) })
                }
            }
        }
        print("Timeline ruler: dense and sparse dates, unknown and approximate dates, label spacing and drag targets passed")
        let reordered = WallFeed.build(rows,order:.modified,phone:true,records:[:],catalog:nil)
        precondition(reordered.items.first?.id == "p:e" && reordered.days.allSatisfy { $0.stacks.isEmpty })
        precondition(WallFeed.build(rows,order:.added,phone:true,records:[:],catalog:nil).days.first?.stamp == WallDate.unknown)
        print("Wall index, jumps, heatmap, incremental merge, historical dates, covers, events, trips and stacks passed")
        if CommandLine.arguments.contains("--benchmark") {
            for size in [100_000,300_000,500_000] {
                if let folder = ProcessInfo.processInfo.environment["LUMINA_WALL_FIXTURES"] {
                    struct Batch: Decodable { let items: [RemotePhoto] }
                    let fixture = URL(fileURLWithPath:folder).appending(path:"window-\(size).json")
                    let data = try Data(contentsOf:fixture)
                    let decoder = JSONDecoder()
                    let summary = try decoder.decode(WallCatalog.Summary.self,from:data)
                    let index = try WallCatalog(summary,order:.capture)
                    let page = try decoder.decode(Batch.self,from:data)
                    precondition(index.total == size && page.items.count == 256)
                    for (i,item) in page.items.enumerated() {
                        precondition(index.stamp(at:i) == item.wallDay && item.wallOrder == "capture")
                    }
                    let snapshot = WallFeed.build(page.items.map { GalleryItem(local:nil,remote:$0) },
                        order:.capture,phone:false,records:[:],catalog:index)
                    precondition(snapshot.years.reduce(0) { $0 + $1.count } == size)
                    print("Decoded server index and first page for \(size) items")
                }
                let start = Date()
                let rows = (0..<size).map { photo(String($0),Double($0)*600,10) }
                let built = WallFeed.build(rows,order:.capture,phone:true,records:[:],catalog:nil)
                let indexed = Date()
                precondition(built.items.count == size && built.days.reduce(0) { $0 + $1.range.count } == size)
                let seek = RailScale(built.months)
                for n in 0..<10000 {
                    let i = seek.target(Double(n)/9999,fast:n%2 == 0,fine:nil)!
                    precondition(built.months.indices.contains(i))
                }
                print("Wall \(size) generated and grouped \(indexed.timeIntervalSince(start))s, 10k seeks \(Date().timeIntervalSince(indexed))s")
            }
        }
    }
}
