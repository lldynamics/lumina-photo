import Foundation

enum FourthRound {
    static func run() async throws {
        try edits()
        try organization()
        advice()
        search()
        try await familyPaging()
        try await OfflineFixtures.travelAndBallot()
    }

    static func familyPaging() async throws {
        let years = try FamilyYears(years:[.init(year:2024, ids:[4]),.init(year:2026, ids:[66,67])]).validated()
        precondition(years.map(\.year) == [2026,2024] && years[0].ids == [66,67])
        do {
            _ = try FamilyYears(years:[.init(year:2025, ids:[4]),.init(year:2026, ids:[4])]).validated()
            preconditionFailure("a photo cannot occur in two family years")
        } catch GalleryError.mismatch {}
        print("Annual family albums: reverse chronological order and duplicated/stale membership passed")
        let summary = FamilyCatalog.Album(id: 3, name: "旅行", role: "owner", ids: [], members: [], itemCount: 4)
        let legacy = FamilyCatalog.Album(id: 1, name: "家人", role: "read", ids: [7], members: [])
        let catalog = try await FamilyCatalog.list { before in
            if let before {
                precondition(before == 3)
                return FamilyCatalog(canCreate: true, albums: [legacy])
            }
            return FamilyCatalog(canCreate: true, albums: [summary], nextBefore: 3)
        }
        precondition(catalog.albums.map(\.id) == [3, 1] && catalog.albums.map(\.count) == [4, 1])
        let complete = try await summary.detailed { cursor in
            switch cursor?.id {
            case nil: return .init(ids: [8, 7], next: .init(ts: 100, id: 7))
            case 7:
                precondition(cursor?.ts == 100)
                return .init(ids: [4], next: .init(ts: 100, id: 4))
            case 4: return .init(ids: [2], next: nil)
            default: preconditionFailure()
            }
        }
        let old = try await legacy.detailed { _ in preconditionFailure("Legacy albums already include every ID") }
        precondition(complete.ids == [8, 7, 4, 2] && old.ids == [7])
        do {
            _ = try await FamilyCatalog.list { _ in FamilyCatalog(canCreate: true, albums: [summary], nextBefore: 3) }
            preconditionFailure("A repeated album cursor must stop the request")
        } catch GalleryError.mismatch {}
        do {
            _ = try await summary.detailed { _ in .init(ids: [2, 1, 2, 4], next: nil) }
            preconditionFailure("Reject duplicate IDs")
        } catch GalleryError.mismatch {}
        do {
            _ = try await summary.detailed { _ in .init(ids: [2, 1], next: nil) }
            preconditionFailure("Reject an incomplete result")
        } catch GalleryError.mismatch {}
        do {
            _ = try await summary.detailed { cursor in
                if cursor == nil { return .init(ids: [2], next: .init(ts: 10, id: 2)) }
                return .init(ids: [3], next: .init(ts: 11, id: 3))
            }
            preconditionFailure("Reject a non-decreasing item cursor")
        } catch GalleryError.mismatch {}
        print("Family catalogs: summary paging, timestamp ties, legacy albums and stale pages passed")
    }

    static func search() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 8*3600)!
        func day(_ year: Int, _ month: Int, _ day: Int) -> Date {
            calendar.date(from: DateComponents(year: year, month: month, day: day, hour: 12))!
        }
        let now = day(2026, 12, 17)
        let item = LocalPhoto(id: "home", date: day(2025,8,12), modified: 1, video: false, live: false,
                              duration: 0, favorite: true, latitude: 30.2741, longitude: 120.1551)
        let solo = LocalPhoto(id: "solo", date: item.date, modified: 1, video: false, live: false,
                              duration: 0, favorite: true, backed: true, latitude: 30.2741, longitude: 120.1551)
        let clip = LocalPhoto(id: "video", date: day(2026, 9, 17), modified: 1, video: true, live: false,
                              duration: 9, favorite: false)
        let old = LocalPhoto(id: "old", date: day(2026, 9, 16), modified: 1, video: true, live: false,
                             duration: 10, favorite: false)
        let other = LocalPhoto(id: "other", date: now, modified: 1, video: true, live: false,
                               duration: 10, favorite: false)
        let photos = [item,solo,clip,old,other]
        let records = ["home":PhotoInsight(modified: 1, faceReady: true, faceCount: 3),
                       "solo":PhotoInsight(modified: 1, faceReady: true, faceCount: 1)]
        let membership = AlbumMembership(filed: ["home","solo","other"], family: ["home","solo"])
        func parse(_ text: String) -> PhotoQuery { PhotoQuery(text, today: now, calendar: calendar) }
        func matches(_ text: String) -> Set<String> {
            parse(text).localIDs(photos, albums: [:], index: records, membership: membership)
        }
        var preset = SearchPreset(text: "去年在杭州拍的家人合照")
        precondition(preset.tokens == ["去年","杭州","家人","合照"])
        precondition(matches(preset.text) == ["p:home"])
        precondition(parse(preset.text).conditions.remote == ["city":"杭州","family":"1","group":"1"])
        precondition(parse(preset.text).filter["search"] == nil)
        preset.replaceToken(at: 3, with: nil)
        precondition(matches(preset.text) == ["p:home","p:solo"])
        preset.replaceToken(at: 1, with: "北京")
        precondition(matches(preset.text).isEmpty)
        let recent = "最近三个月还没有加入相册的视频"
        precondition(SearchPreset(text:recent).tokens == ["最近3个月","未加入相册","视频"])
        precondition(parse(recent).filter == ["dateFrom":"2026-09-17","dateTo":"2026-12-17","type":"video"])
        precondition(matches(recent) == ["p:video"])
        precondition(parse(recent).localIDs(photos, albums: [:]).isEmpty)
        precondition(matches("最近3个月 已加入相册 视频") == ["p:other"])
        let pending = "收藏过但还没有独立备份的照片"
        precondition(SearchPreset(text:pending).tokens == ["收藏","未独立备份","照片"])
        precondition(matches(pending) == ["p:home"] && matches("收藏 已独立备份 照片") == ["p:solo"])
        precondition(parse(pending).conditions.remote.isEmpty)
        precondition(matches("上个月 视频").isEmpty)
        precondition(parse("最近半年").filter["dateFrom"] == "2026-06-17")
        precondition(parse("最近十四天").filter["dateFrom"] == "2026-12-04")
        precondition(parse("最近一周").filter == parse("最近7天").filter)
        precondition(parse("最近两周").filter == parse("最近14天").filter)
        var regional = Calendar(identifier: .gregorian)
        regional.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        for (month, day) in [(1, 2), (3, 10), (11, 3)] {
            let date = regional.date(from: DateComponents(year: 2026, month: month, day: day, hour: 12))!
            for weeks in [1, 2, 8] {
                let week = SearchConditions.dates("最近\(weeks)周", today: date, calendar: regional)!
                let days = SearchConditions.dates("最近\(weeks * 7)天", today: date, calendar: regional)!
                precondition(week == days)
            }
        }
        let smart = SmartRule(title: "待入册", search: SearchPreset(text: recent))
        precondition(smart.matches(photos,topics:[:],index:records,now:now,calendar:calendar,membership:membership) == ["p:video"])
        let wrong = ["home": PhotoInsight(modified: 0, faceReady: true, faceCount: 2)]
        precondition(parse("合照").localIDs(photos, albums:[:], index:wrong).isEmpty)
        precondition(matches("去年在杭州拍摄的家庭合照") == ["p:home"])
        precondition(matches("最近三个月没有加入相册的视频") == ["p:video"])
        let before2020 = parse("2020 年以前没有收藏的照片")
        precondition(before2020.conditions.unfavorited && before2020.filter["dateTo"] == "2019-12-31")
        let big = parse("已经备份但手机仍保留的 1GB 以上视频")
        precondition(big.conditions.minimumBytes == 1_000_000_000 && big.conditions.backup == true && big.keywords.isEmpty)
        let night = parse("拍摄于晚上、包含人物的照片")
        precondition(night.conditions.night && night.conditions.person && night.keywords.isEmpty)
        let unfiled = parse("尚未整理的截图和微信保存图片")
        precondition(unfiled.conditions.screenshotsOrChat && unfiled.conditions.filed == false && unfiled.keywords.isEmpty)
        let evening = calendar.date(from: DateComponents(year: 2019, month: 12, day: 31, hour: 18))!
        let shot = LocalPhoto(id: "shot", date: evening, modified: 1, video: false, live: false, duration: 0, favorite: false, screenshot: true)
        let chat = LocalPhoto(id: "chat", date: day(2020,1,1), modified: 1, video: false, live: false, duration: 0, favorite: false, originalName: "mmexport42.jpg")
        let film = LocalPhoto(id: "film", date: now, modified: 1, video: true, live: false, duration: 12, favorite: false, backed: true, originalBytes: 1_000_000_000)
        let mix = [shot,chat,film,clip]
        precondition(big.localIDs(mix, albums: [:]) == ["p:film"])
        precondition(before2020.localIDs(mix, albums: [:]) == ["p:shot"])
        precondition(night.localIDs(mix, albums: [:], index:["shot":records["solo"]!]) == ["p:shot"])
        precondition(unfiled.localIDs(mix, albums: [:], membership: membership) == ["p:shot","p:chat"])
        precondition(unfiled.localIDs(mix, albums: [:], membership: AlbumMembership(filed:["chat"])) == ["p:shot"])
        let bookmark = SmartRule(title:"大视频", search:SearchPreset(text:"已独立备份 1GB以上 视频"))
        precondition(bookmark.matches(mix, topics:[:], index:[:]) == ["p:film"])
        precondition(PhotoQuery("0.5GB 以上").conditions.minimumBytes == 500_000_000)
        print("All six Chinese search examples, missing metadata, mixed sources, calendar and size boundaries passed")
        print("Combined search: family and group, city, dates, album membership, backups, chips and smart rules passed")
    }

    static func organization() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let old = now.addingTimeInterval(-181 * 86400)
        let photos = (0..<8).map { i in
            LocalPhoto(id:"s\(i)", date:old, modified:old.timeIntervalSince1970, video:i == 3, live:false,
                       duration:0, favorite:i == 4, backed:i != 5, screenshot:i != 3,
                       originalBytes:i == 3 ? 1_000_000_000 : 1_000)
        }
        var history = StudioHistory()
        history.noteScreenshots(["s2"], now: now)
        let duplicate = ReviewSet(kind:"完全重复", photos:[photos[0],photos[1]])
        let similar = ReviewSet(kind:"相似", photos:[photos[4],photos[5]])
        let records = ["s1":PhotoInsight(modified:old.timeIntervalSince1970, sharpness:1),
                       "s4":PhotoInsight(modified:1, sharpness:0)]
        let membership = AlbumMembership(filed:["s0"])
        func make(_ state: ReviewDecisions) throws -> OrganizationReport {
            try OrganizationReport.make(photos, records:records, groups:[duplicate,similar], membership:membership,
                                        history:history, choices:state, now:now)
        }
        let first = try make(.init())
        precondition(first.groups.count == 2 && first.entries[.unfiled]?.count == 7)
        precondition(first.entries[.large]?.map(\.id) == ["s3"])
        precondition(first.entries[.blurry]?.map(\.id) == ["s1"])
        precondition(first.entries[.unverified]?.map(\.id) == ["s5"])
        precondition(first.entries[.screenshots]?.map(\.id) == ["s1","s5","s6","s7"])
        var state = try JSONDecoder().decode(ReviewDecisions.self, from:Data(#"{"picks":{},"hidden":[],"pending":{}}"#.utf8))
        let before = state
        state.ignore(photos[5], in:.screenshots)
        state.dismiss(duplicate)
        let after = try make(try JSONDecoder().decode(ReviewDecisions.self, from:JSONEncoder().encode(state)))
        precondition(after.groups.count == 1 && after.entries[.screenshots]?.count == 3 && after.entries[.unverified]?.count == 1)
        let restored = try make(before)
        precondition(restored.groups.count == 2 && restored.entries[.screenshots]?.count == 4)
        print("Organization: seven recommendation categories, recent screenshot activity, stale versions, ignore and undo passed")
    }

    static func advice() {
        var photos = [LocalPhoto]()
        for i in 0...8 {
            var p = LocalPhoto(id: "r\(i)", date: Date(), modified: 1, video: i == 6, live: false, duration: 0, favorite: i == 4)
            p.backed = i != 1
            p.originalBytes = i == 6 ? 700_000_000 : Int64(i * 50)
            photos.append(p)
        }
        let duplicates = ReviewSet(kind: "完全重复", photos: [photos[0],photos[1],photos[2],photos[4]])
        let burst = ReviewSet(kind: "连拍", photos: [photos[1],photos[2],photos[3]])
        let similar = ReviewSet(kind: "相似", photos: [photos[7],photos[8]])
        var choices = ReviewDecisions()
        choices.dismiss(similar)
        let records = ["r0":PhotoInsight(modified: 1, light: 0.1),
                       "r2":PhotoInsight(modified: 1, bytes: 8000, sharpness: 2),
                       "r5":PhotoInsight(modified: 1, sharpness: 1),
                       "r8":PhotoInsight(modified: 0, light: 0.01)]
        let result = SpaceAdvice.make(photos: photos, groups: [burst,duplicates,similar], records: records,
                                      choices: choices, queue: ["r3":.active])
        precondition(result.map(\.id) == ["r6","r2","r5","r3"])
        precondition(result[1].reasons.count == 2 && result[1].risk == .lower && result[1].backup == .verified)
        precondition(result[0].risk == .high && result[3].risk == .high && result[3].backup == .sending)
        precondition(result[2].bytes == 250 && choices.pending.isEmpty)
        print("Storage advice: overlap, keepers, favorites, hidden groups, stale records, backup risks and size ranking passed")
    }

    static func edits() throws {
        let suite = "versions." + UUID().uuidString
        let prefs = UserDefaults(suiteName: suite)!
        defer { prefs.removePersistentDomain(forName: suite) }
        let id = "adjust.test"
        var first = Adjustments()
        first.turn = 1
        first.warmth = 0.6
        first.crop = 0.47
        prefs.set(try JSONEncoder().encode(first), forKey: id)
        try Adjustments().store(id, defaults: prefs)
        try Adjustments().store(id, defaults: prefs)
        try EditHistory.save(first, named: " 秋色 ", photoKey: id, defaults: prefs)
        try EditHistory.save(first, named: "柔光", photoKey: id, defaults: prefs)
        do {
            try EditHistory.save(first, named: "秋色", photoKey: id, defaults: prefs)
            preconditionFailure("duplicate bookmark")
        } catch EditHistory.NameIssue.duplicate {}
        let versions = try EditHistory.versions(id, defaults: prefs)
        precondition(versions.map(\.origin) == [.bookmark,.bookmark,.manual,.legacy])
        precondition(versions[1].title == "秋色" && versions[3].edit == first)
        precondition(Adjustments.read(id, defaults: prefs) == Adjustments())
        try versions[1].edit.store(id, defaults: prefs)
        try EditHistory.save(first, named: "柔光", photoKey: nil, defaults: prefs)
        let presets = try EditHistory.presets(defaults: prefs)
        precondition(presets.count == 1 && presets[0].edit.crop == 1 && presets[0].edit.turn == 0)
        precondition(presets[0].edit.warmth == first.warmth && Adjustments.read(id, defaults: prefs) == first)
        let items = (0...3).map { GalleryItem(local: LocalPhoto(id: "E\($0)", date: Date(), modified: 1,
            video: $0 == 3, live: false, duration: 0, favorite: false)) }
        let key = Adjustments.key(items[0], nil)
        var prior = Adjustments()
        prior.ratio = "方形"
        try prior.store(key, defaults: prefs)
        let batch = try BatchAdjustments.apply(presets[0].edit, to: items, scope: nil, framing: false, defaults: prefs)
        precondition(batch.count == 3 && Adjustments.read(key, defaults: prefs) == prior.colors(from: first))
        try batch.undo(defaults: prefs)
        let log = try EditHistory.versions(key, defaults: prefs)
        precondition(log.map(\.origin) == [.undo,.batch,.manual] && log.first?.edit == prior)
        try EditHistory.removePreset(presets[0].id, defaults: prefs)
        let after = try EditHistory.presets(defaults: prefs)
        precondition(after.isEmpty)
        print("Edit history: legacy migration, reset, named versions, restore, color-only presets, batch and undo passed")
    }
}
