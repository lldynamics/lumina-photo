import SwiftUI
import Photos

extension GalleryWall {
    var mixed: Bool { home && store.source == .all }
    var currentDay: TimelineDay? {
        grid.day(at: top.flatMap { grid.index[$0] } ?? 0)
    }
    var currentStamp: String { currentDay?.stamp ?? grid.timeline.first?.stamp ?? "" }
    var navigable: Bool { home && backup == .all && store.source != .phone }
    var cards: [WallPeriod] {
        guard let feed = grid.feed else { return [] }
        switch scale {
        case .year: return feed.years
        case .month: return feed.months
        case .day: return feed.stops
        case .all: return []
        }
    }
    func bookmark() -> WallJump? {
        guard let day = currentDay else { return nil }
        let item = rows[top.flatMap { grid.index[$0] } ?? day.range.lowerBound]
        let offset = item.remote.flatMap { remote in store.wallRows(favorites).firstIndex { $0.id == remote.id } }.map { store.available(favorites, newer: true) + $0 }
        return WallJump(stamp:day.stamp,photo:item.id,offset:offset,remoteID:item.remote?.id,
                        atStart:showingStart && item.id == rows.first?.id && store.available(favorites, newer: true) == 0)
    }
    func navigate(_ period: WallPeriod) {
        back = scale == .all ? bookmark() : scaleOrigin
        move(WallJump(stamp:period.stamp))
    }
    func move(_ jump: WallJump) {
        calendarOpen = false
        compact = false
        scale = .all
        pending = jump
    }
    func resolve(_ jump: WallJump, proxy: ScrollViewProxy, viewport: CGSize) async {
        if navigable, jump.attempts < 2, jump.photo == nil || grid.index[jump.photo ?? ""] == nil {
            let before = store.revision
            await store.seek(jump.stamp, offset: jump.offset, favorites: favorites)
            guard pending?.id == jump.id, !Task.isCancelled else { return }
            if store.revision != before { return } // next snapshot restarts this task
        }
        guard pending?.id == jump.id, !Task.isCancelled else { return }
        let index = jump.photo.flatMap { grid.index[$0] }
            ?? jump.remoteID.flatMap { id in rows.firstIndex { $0.remote?.id == id } }
            ?? grid.byStamp[jump.stamp]?.first
        guard let index, rows.indices.contains(index) else {
            pending = nil; actions.toast = GalleryToast("此日期暂不可用，请刷新后重试", .warning); return
        }
        let target = rows[index].id
        if let day = grid.day(at:index), day.stacks.contains(where: { $0.contains(index-day.range.lowerBound) }) {
            expanded.insert(day.id)
        }
        await Task.yield()
        guard !Task.isCancelled, pending?.id == jump.id else { return }
        if jump.point == .top {
            if inspect { focusID = target }
            if home && groupDays && !masonry {
                landingID = grid.day(at:index)?.scrollTarget(index:index, photo:target, grouped:true)
            }
        }
        if jump.atStart && index == 0 {
            proxy.scrollTo(WallEdge.start,anchor:.top)
        } else if masonry && laneRevision != grid.revision {
            laneJump = target
        } else if home && groupDays && !masonry && jump.point == .top, let day = grid.day(at:index) {
            // The first scroll materializes the offscreen section. Its pinned header can
            // move again as the lazy grid replaces estimates with actual row heights.
            proxy.scrollTo(target, anchor: .top)
            var aligned = false
            for _ in 0..<16 {
                do { try await Task.sleep(for: .milliseconds(25)) } catch { return }
                guard pending?.id == jump.id, landingID != nil, top == target else { break }
                guard let header = headerFrames[day.headerID], let tile = frames[target],
                      header.height > 0, tile.height > 0 else { continue }
                let gap = spacingStyle.points
                if TimelineDay.clearsHeader(header, tile: tile, gap: gap) {
                    if aligned { break }
                    aligned = true
                    continue
                }
                aligned = false
                let y = TimelineDay.anchorY(header: header.height, viewport: viewport.height,
                                            tile: tile.height, gap: gap)
                proxy.scrollTo(target, anchor: UnitPoint(x: 0.5, y: y))
            }
        } else {
            proxy.scrollTo(target,anchor:jump.point)
        }
        if pending?.id == jump.id { pending = nil }
    }

    var showsTimeRail: Bool {
        home && scale == .all && !selecting && grid.rail.periods.count > 1
    }

    @ViewBuilder func navigationRail(_ proxy: ScrollViewProxy, height: CGFloat) -> some View {
        if scale == .all && !selecting {
            if showsTimeRail {
                WallRail(rail:grid.rail,current:WallDate.month(currentStamp),position:top,rows:rows,mixed:mixed,scrolling:wallScrolling,
                         choose:{ calendarOpen = true },go:navigate)
                    .frame(width:44,height:max(44,height - 46))
            } else if !home && stops.count > 1 && rows.count > 24 {
                DateScrubber(stops:stops) { stop in
                    if let item = stop.photo { proxy.scrollTo(item.id,anchor:.top) }
                }.frame(width:44,height:min(260,height*0.55))
            }
        }
    }

    func excerpt(_ range: Range<Int>, _ title: String, trip: Bool = false) {
        guard range.lowerBound >= 0, range.upperBound <= rows.count else { return }
        excerptSheet = WallExcerpt(title: title, grid: GridSnapshot(Array(rows[range])), isTrip: trip)
    }

    func dayHeader(_ day: TimelineDay) -> some View {
        let trip = showTrips ? grid.feed?.trips[day.id] : nil
        let month = grid.byMonth[WallDate.month(day.id)]
        // A month holding only this day would repeat the day's own count.
        let soleDay = month.map { $0.missing == 0 && $0.loaded == day.range.count } ?? true
        return WallDayHeader(day:day,source:store.source,month:soleDay ? "" : month?.caption(mixed:mixed) ?? "",
                             partial:(grid.byStamp[day.id]?.missing ?? 0) > 0,
                             compact:compact && currentStamp == day.id,trip:trip?.count,showEvents:showEvents,
                             calendar:{ calendarOpen = true },select:{
                                 if day.date != .distantPast && (grid.byStamp[day.id]?.missing ?? 0) > 0 {
                                     beginRange(.day, day.date)
                                 } else {
                                     selecting = true
                                     chosen.formUnion(rows[day.range].map(\.id))
                                 }
                             },range:{
                                 if day.date != .distantPast { beginRange(.range, day.date) }
                                 else { sheets.rangeStart = day.id; sheets.chooseDay = true }
                             },showTrip:{
                                 if let trip { excerpt(trip, "旅行片段", trip: true) }
                             },event:{ excerpt($0,WallDate.title(day.id)) })
    }

    func pinchGesture(_ viewport: CGSize) -> some Gesture {
        MagnifyGesture().onChanged { value in
            if initialColumns == nil { initialColumns = columns }
            pinch = max(0.92,min(1.08,value.magnification))
        }.onEnded { value in
            let start = Double(initialColumns ?? columns)
            initialColumns = nil
            withAnimation(animation) { pinch = 1 }
            guard !selecting else { return }
            let point = value.startAnchor
            let location = CGPoint(x:point.x*viewport.width,y:point.y*viewport.height)
            let target = frames.first { $0.value.contains(location) }?.key ?? top
            let index = target.flatMap { grid.index[$0] } ?? 0
            let day = grid.day(at:index)
            let anchor = frames[target ?? ""].map { rect in
                UnitPoint(x:0.5,y:min(1,max(0,rect.minY/max(1,viewport.height-rect.height))))
            } ?? .top
            let next = Int((start/max(0.1,value.magnification)).rounded())
            if home, next > 7 {
                scaleOrigin = bookmark()
                summaryTarget = day?.stamp
                scale = .day
            } else {
                resize(next-columns)
                if let target, let day { pending = WallJump(stamp:day.id,photo:target,point:anchor) }
            }
        }
    }

    func shiftScale(_ direction: Int, at stamp: String? = nil) {
        let levels = LibraryScale.allCases
        guard let i = levels.firstIndex(of:scale), levels.indices.contains(i+direction) else { return }
        let target = stamp ?? summaryTarget ?? scaleOrigin?.stamp ?? currentStamp
        if levels[i+direction] == .all {
            columns = 7
            move(WallJump(stamp:target))
        } else {
            summaryTarget = target
            scale = levels[i+direction]
        }
    }

    var settledTop: String? { pending == nil ? top : nil }

    func savePosition() async {
        guard let id = settledTop, let i = grid.index[id], scale == .all, restoredKey == positionKey else { return }
        let key = positionKey, item = rows[i]
        do { try await Task.sleep(for: .milliseconds(140)) } catch { return }
        if key == positionKey && viewer == nil { WallBookmark.save(item, key: key) }
    }

    func restorePosition(_ proxy: ScrollViewProxy) {
        guard pending == nil, home || album != nil, !rows.isEmpty,
              restoredKey != positionKey || restoredScaleKey != positionKey else { return }
        let key = positionKey
        let defaults = UserDefaults.standard
        // Paging can resolve the saved photo later. Restore the scale only once per source and filter.
        if restoredScaleKey != key {
            restoredKey = ""
            restoredScaleKey = key
            scale = previewScale ?? defaults.string(forKey: key + ".zoom").flatMap(LibraryScale.init(rawValue:)) ?? .all
        }
        guard let saved = defaults.string(forKey: key) else { restoredKey = key; return }
        let remoteID = defaults.object(forKey: key + ".remote") as? Int
        let fallback = grid.index[saved] == nil ? remoteID.flatMap { id in rows.first { $0.remote?.id == id }?.id } : nil
        guard let target = grid.index[saved] != nil ? saved : fallback else {
            if !store.loadingRemote && !store.loadingLocal && store.localReady && nextPage == nil { restoredKey = key }
            return
        }
        restoredKey = key
        guard target != rows.first?.id else { return }
        if let i = grid.index[target], let day = grid.day(at:i), !day.stacks.isEmpty { expanded.insert(day.id) }
        if scale == .all && home && groupDays && !masonry, let i = grid.index[target], let day = grid.day(at:i) {
            pending = WallJump(stamp:day.id,photo:target)
            return
        }
        scrollID = target
        if masonry && laneRevision != grid.revision { laneJump = target; return }
        Task { @MainActor in
            await Task.yield()
            if key == positionKey && scale == .all { proxy.scrollTo(target, anchor: .top) }
        }
    }

    func preload(_ id: String?) async {
        guard viewer == nil, scale == .all, !selecting, pending == nil, let id, let i = grid.index[id] else { return }
        let forward = i >= lastTop
        lastTop = i
        do { try await Task.sleep(for:.milliseconds(45)) } catch { return }
        if !forward, (!home || navigable), let paging, paging.available(true), let first = grid.firstNAS, i <= first+16 {
            await paging.load(true)
        }
        let range = forward ? min(rows.count,i+12)..<min(rows.count,i+52) : max(0,i-40)..<i
        if !Task.isCancelled && !range.isEmpty { await preheater.warm(rows[range],store:store) }
    }

    func resize(_ step: Int) {
        withAnimation(animation) { columns = min(7, max(2, columns + step)) }
    }
}
