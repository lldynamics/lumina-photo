import CoreGraphics
import Foundation

@main
enum GalleryFixtures {
    static func main() async throws {
        if CommandLine.arguments.dropFirst().first == "--movie-fixture" {
            try await PlaybackFixtures.loopback()
            return
        }
        if CommandLine.arguments.dropFirst().first == "--loopback-fixture" {
            try await GalleryHTTPFixture.run()
            return
        }
        try PlaybackFixtures.run()
        try await DraftFixtures.run()
        try await FourthRound.run()
        let a = String(repeating: "a", count: 64)
        let b = String(repeating: "b", count: 64)
        let still = AssetPart(sha256: a, bytes: 12, role: "photo")
        let live = [AssetPart(sha256: a, bytes: 12, role: "live-photo"), AssetPart(sha256: b, bytes: 18, role: "live-video")]
        precondition(PhotoIdentity.key(video: false, live: false, parts: [still]) == "photo:" + a)
        precondition(PhotoIdentity.key(video: false, live: false, parts: [still, still]) == nil)
        precondition(PhotoIdentity.key(video: true, live: false, parts: [still]) == nil)
        precondition(PhotoIdentity.key(video: false, live: true, parts: live) == "photo:\(a):\(b)")
        precondition(PhotoIdentity.key(video: false, live: true, content: a) == nil)
        precondition(PhotoIdentity.key(video: true, live: true, content: a + ":" + b) == nil)
        precondition(PhotoIdentity.key(video: false, live: false, content: "123") == nil)
        let json = """
        [{"id":42,"filename":"IMG.HEIC","mediaType":"photo","takenAtTs":1710000000000,"fileSize":12,
        "hasLivePhoto":false,"isFavorite":true,"contentKey":"\(a)"},
        {"id":43,"filename":"IMG.HEIC","mediaType":"photo","takenAtTs":1710000000000,"fileSize":12,
        "hasLivePhoto":false,"isFavorite":false},
        {"id":44,"filename":"IMG.HEIC","mediaType":"photo","takenAtTs":1710000000000,"fileSize":12,
        "hasLivePhoto":true,"isFavorite":false,"contentKey":"\(a):\(b)"}]
        """
        let remote = try JSONDecoder().decode([RemotePhoto].self, from: Data(json.utf8))
        let local = LocalPhoto(id: "phone", date: remote[0].date, modified: 1, video: false, live: false,
                               duration: 0, favorite: false, identity: "photo:" + a)
        let rows = GalleryItem.merged(local: [local], remote: remote + remote)
        precondition(rows.count == 3 && rows.first(where: { $0.local != nil })?.remote?.id == 42)
        precondition(rows.first(where: { $0.local != nil })?.favorite == true)
        precondition(rows.allSatisfy { $0.local?.backed != true })
        precondition(Period.make(rows, scale: .day).map(\.range) == [0..<3])
        precondition(GalleryItem.merged(local: [], remote: remote).count == 3)
        let copy = LocalPhoto(id: "second", date: .distantPast, modified: 1, video: false, live: false,
                          duration: 0, favorite: false, identity: local.identity)
        let duplicates = GalleryItem.merged(local: [copy,local], remote: remote)
        precondition(duplicates.count == 4 && Period.make(duplicates, scale: .day).map(\.range) == [0..<3, 3..<4])
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let dates = ["2025-01-01T01:00:00Z","2025-01-01T00:00:00Z","2024-12-31T23:59:59Z",
                     "2024-12-01T00:00:00Z","2024-02-29T01:00:00Z"]
        let wall = dates.enumerated().map { i, stamp in
            GalleryItem(local: LocalPhoto(id: String(i), date: ISO8601DateFormatter().date(from: stamp)!,
                        modified: 1, video: false, live: false, duration: 0, favorite: true, screenshot: true), remote: nil)
        } + [GalleryItem(local: copy, remote: nil)]
        precondition(Period.make(wall, scale: .year, calendar: calendar).map(\.range) == [0..<2,2..<5,5..<6])
        precondition(Period.make(wall, scale: .month, calendar: calendar).map(\.range) == [0..<2,2..<4,4..<5,5..<6])
        precondition(Period.make(wall, scale: .day, calendar: calendar).map(\.range) == [0..<2,2..<3,3..<4,4..<5,5..<6])
        precondition(Period.make(wall, scale: .all).isEmpty && Period.make([], scale: .year).isEmpty)
        precondition(LocalSubset.search("2024-02 截图 收藏").includes(wall[4].local!, calendar: calendar))
        precondition(!LocalSubset.search("2024 视频").includes(wall[4].local!, calendar: calendar))
        precondition(LocalSubset.year(2024).includes(wall[2].local!, calendar: calendar))
        precondition(!LocalSubset.year(2024).includes(wall[1].local!, calendar: calendar))
        precondition(!LocalSubset.search("0001").includes(copy, calendar: calendar))
        precondition(LocalSubset.screenshots.includes(wall[1].local!) && !LocalSubset.favorites.includes(copy))
        print("Wall: continuous, year/month/day jumps, leap day, unknown dates, local filters and multi-term search passed")
        let today = ISO8601DateFormatter().date(from: "2026-01-01T12:00:00Z")!
        func sample(_ n: Int, lat: Double, lng: Double, video: Bool = false) -> LocalPhoto {
            LocalPhoto(id: "geo-\(n)", date: wall[0].date, modified: 4, video: video,
                       live: false, duration: 0, favorite: true, latitude: lat, longitude: lng)
        }
        let event = (0..<30).map { GalleryItem(local: sample($0, lat: 31, lng: 121), remote: nil) }
        let excluded = GalleryItem(local: sample(31, lat: 0, lng: 0, video: true), remote: nil)
        let stories = SmartStory.make(event + wall + [excluded], today: today, calendar: calendar)
        precondition(stories.count == 1 && stories.first?.id == "anniversary")
        precondition(stories[0].album.members == Set(event.map(\.id)))
        precondition(stories[0].highlights.count == 24 && stories[0].highlights.last?.id == event.last?.id)
        precondition(SmartStory.make(wall, today: today, calendar: calendar).isEmpty)
        let nearby = [sample(1, lat: 31.25, lng: 121.41), sample(2, lat: 31.26, lng: 121.42)]
        let grouped = MapResult.local(nearby + [local, sample(3, lat: 91, lng: 0)], bounds: .world, zoom: 1)
        precondition(grouped.total == 2 && grouped.pins.count == 1)
        precondition(grouped.pins[0].album.members == ["p:geo-1","p:geo-2"])
        precondition(MapResult.local(nearby, bounds: .world, zoom: 18).pins.count == 2)
        let antimeridian = MapBounds.viewport(lat: 0, lng: 179, height: 10, width: 12)
        precondition(antimeridian.contains(1, -179) && antimeridian.contains(-2, 174))
        precondition(!antimeridian.contains(0, 0) && !antimeridian.contains(6, 179))
        let pins = RemoteClusters(points: [
            .init(key: "1:1,-179", lat: 1.1, lng: -178.5, count: 2, locationName: nil),
            .init(key: "bad", lat: 0, lng: 0, count: 1, locationName: nil)
        ], totalInView: 2, cellDeg: 1).result(in: antimeridian)
        precondition(pins.pins.count == 1 && pins.pins[0].album.filter["minLng"] == "-179.0")
        precondition(Double(pins.pins[0].album.filter["maxLng"]!) == (-178.0).nextDown)
        let labels = SceneTopic.classify([("Sunflower",0.86),("flower",0.6),("cat",0.2),("car",.nan),("unmapped",1)])
        precondition(labels == [.plants] && labels[0].matches("植物") && !labels[0].matches("动物"))
        precondition(Set(SceneTopic.classify([("waterfall",0.8)])) == [.water,.landscape])
        precondition(SceneTopic.classify([("Car",1),("garden",0.95),("Dog",0.9),("food",0.4)]) == [.vehicles,.plants,.animals])
        let record = TopicRecord(stamp: 4, topics: labels)
        precondition(record.applies(to: nearby[0]) && !record.applies(to: local) && !record.applies(to: excluded.local!))
        print("Smart stories, highlights, topic matching, cache invalidation, zoom, geographic bounds and antimeridian passed")
        let combined = PhotoQuery("去年 收藏 花草",today:today,calendar:calendar)
        precondition(combined.filter["dateFrom"] == "2025-01-01" && combined.filter["favorite"] == "1")
        precondition(combined.localIDs(nearby, albums:[.plants:["p:geo-1"]]) == ["p:geo-1"])
        precondition(combined.localIDs(nearby, albums:[:]).isEmpty)
        precondition(PhotoQuery("2024-02 视频").filter["dateTo"] == "2024-02-29")
        precondition(PhotoQuery("2024-02-29 实况").filter["hasLivePhotoOnly"] == "1")
        precondition(PhotoQuery("去年 收藏 视频",today:today,calendar:calendar).filter["type"] == "video")
        precondition(PhotoQuery("帮我找上个月拍的照片",today:today,calendar:calendar).filter["dateFrom"]=="2025-12-01")
        precondition(PhotoQuery("昨天拍的日落",today:today,calendar:calendar).filter["dateTo"]=="2025-12-31")
        let spoken = PhotoQuery("去年在海边拍的日落", today:today, calendar:calendar)
        let score = PhotoInsight(modified:4, digest:"photo:"+a, bytes:12, text:"收据 发票 ABC", signature:0xaaaabbbbccccdddd,
                                 scenes:[.water], labels:["日落"])
        let shelf = ["geo-1":score]
        precondition(spoken.filter["dateFrom"]=="2025-01-01")
        precondition(spoken.localIDs(nearby,albums:[:],index:shelf)==["p:geo-1"])
        precondition(PhotoQuery("发票 abc").localIDs(nearby,albums:[:],index:shelf)==["p:geo-1"])
        precondition(PhotoQuery("发票").localIDs(nearby,albums:[:],index:[:]).isEmpty)
        var first=sample(71,lat:0,lng:0), second=sample(72,lat:0,lng:0)
        first.burst="burst"; second.burst=first.burst; second.favorite=false
        var low=score;low.light=0.12;low.sharpness=1;low.closed=true
        precondition(low.problems==["过暗","模糊","闭眼"])
        let sets=ReviewSet.groups([second,first],[first.id:score,second.id:low])
        precondition(sets.map(\.kind)==["完全重复","连拍"] && sets.allSatisfy{$0.photos.first?.id==first.id})
        low.digest="photo:"+b;low.light=0.51;low.signature=0xaaaabbbbccccdddf
        let similar=ReviewSet.groups([first,second],[first.id:score,second.id:low])
        precondition(similar.map(\.kind)==["连拍","相似"])
        precondition(ReviewSet.groups([first,second],[first.id:score]).isEmpty)
        print("P2 checks passed: natural-language query, OCR intersection, quality, exact, bursts, near duplicates, keep rank")
        var upload = nearby[0]
        func allows(_ state:BackupFilter, failed:Bool = false) -> Bool {
            state.allows(GalleryItem(local:upload,remote:nil),failedIDs:failed ? [upload.id] : [],running:[])
        }
        precondition(allows(.new) && !allows(.new,failed:true))
        upload.uploaded = true
        precondition(allows(.pending) && !allows(.verified))
        upload.backed = true
        precondition(allows(.verified) && !allows(.pending) && !allows(.verified,failed:true))
        precondition(allows(.failed,failed:true))
        precondition(SceneTopic.classify([("kitten",0.9)]).contains(.pets))
        let travel = (0..<3).map { day in
            GalleryItem(local:LocalPhoto(id:"trip\(day)",date:today.addingTimeInterval(-Double(day)*86400),
                modified:1,video:false,live:false,duration:0,favorite:false,latitude:32 + Double(day)*0.2,longitude:121),remote:nil)
        }
        precondition(SmartStory.make(travel,today:today,calendar:calendar).contains { $0.id.hasPrefix("trip-") && $0.items.count == 3 })
        print("Combined searches, backup states, pet tags and multi-day trips passed")

        // The library and cleanup gates must disagree for cached or synthetic records.
        let missing = try JSONDecoder().decode(RemotePhoto.self, from: Data("""
            {"id":42,"filename":"gone.jpg","mediaType":"photo","takenAtTs":1710000000000,
             "fileSize":12,"hasLivePhoto":false,"isFavorite":false,"isMissing":true}
            """.utf8))
        let missingRow = GalleryItem(local: upload, remote: missing)
        precondition(LibrarySignal.resolve(missingRow, queue: .active, saved: true) == .missing)
        precondition(BackupFilter.missing.allows(missingRow, failedIDs: [], running: []))
        precondition(!BackupFilter.verified.allows(missingRow, failedIDs: [], running: []))
        let onlyLocal = GalleryItem(local: local)
        let download = RemotePhoto(id: 99, filename: "IMG_517.HEIC", mediaType: "photo", takenAtTs: 1710000000000,
            fileSize: 12, mtimeMs: 1, hasLivePhoto: false, isFavorite: true, durationMs: nil,
            locationName: "浙江 · 杭州", contentKey: a, isMissing: false, searchTags: ["旅行/西湖", "家人"])
        let savedIndex = [download.id:download]
        let places = ["杭州 · 西湖", "浙江·杭州市·西湖区", "宁波 · 杭州湾"].enumerated().map { i, place in
            RemotePhoto(id: 500 + i, filename: "sample.jpg", mediaType: "photo", takenAtTs: 1710000000000,
                        fileSize: 12, mtimeMs: 1, hasLivePhoto: false, isFavorite: false, durationMs: nil,
                        locationName: place, contentKey: nil, isMissing: false)
        }
        let cityResults = try PhotoQuery("杭州市").offline(cached: places, saved: [:], trashed: [])
        precondition(cityResults.map(\.id) == [500,501])
        for query in ["2024-03","杭州","img_517","西湖","收藏","2024 杭州 西湖 收藏 img"] {
            let matches = try PhotoQuery(query).offline(cached: [download], saved: savedIndex, trashed: [])
            precondition(matches.map(\.id) == [99], query)
        }
        let deleted = try PhotoQuery("杭州").offline(cached: [], saved: savedIndex, trashed: [99])
        let wrong = try PhotoQuery("未收藏").offline(cached: [download], saved: savedIndex, trashed: [])
        precondition(deleted.isEmpty && wrong.isEmpty)
        precondition(OfflineAvailability.resolve(download, saved: savedIndex, preview: true) == .original)
        precondition(OfflineAvailability.resolve(remote[1], saved: savedIndex, preview: true) == .preview)
        precondition(OfflineAvailability.resolve(remote[1], saved: savedIndex, preview: false) == .network)
        print("Offline search: date, location, filename, tags, favorites, de-duplication, trash and three availability states passed")
        let onlyNAS = GalleryItem(local: nil, remote: remote[0])
        precondition(LibrarySignal.resolve(onlyNAS) == .nas && LibrarySignal.resolve(onlyNAS, saved: true) == .offline)
        precondition(LibrarySignal.resolve(onlyLocal) == .phone)
        precondition(LibrarySignal.resolve(GalleryItem(local: local, remote: remote[0])) == .matched)
        precondition(LibrarySignal.resolve(onlyLocal, queue: .waiting) == .waiting)
        precondition(LibrarySignal.resolve(onlyLocal, queue: .active) == .sending)
        precondition(LibrarySignal.resolve(onlyLocal, queue: .failed) == .failed)
        var rejected = local
        rejected.ingestFailed = true
        precondition(LibrarySignal.resolve(GalleryItem(local: rejected), queue: .waiting) == .failed)
        precondition(BackupFilter.failed.allows(onlyLocal, failedIDs: [local.id], running: [local.id]))
        precondition(!MarkerStyle.minimal.shows(.verified) && MarkerStyle.minimal.shows(.failed))
        precondition(MarkerStyle.standard.shows(.waiting) && MarkerStyle.complete.shows(.phone))
        precondition(remote[0].canRepresent(remote[0]) && !remote[0].canRepresent(missing))
        precondition(!remote[0].canRepresent(remote[1]) && !remote[0].canRepresent(remote[2]))
        var receipt = Receipt(id: "mock", label: "mock", parts: [still], totalBytes: 12, reused: false,
                              fromLocalCache: false, cleanupAllowedByAsset: true, backupVerified: true,
                              serverEligible: true, syntheticOnly: false, ingestStatus: "imported", isVideo: false, scope: "mock")
        precondition(LibrarySignal.receipt(receipt) == .verified && receipt.verifiedBackup)
        precondition(!receipt.cachedCopy().verifiedBackup && LibrarySignal.receipt(receipt.cachedCopy()) == .uploaded)
        receipt.syntheticOnly = true
        precondition(LibrarySignal.receipt(receipt) != .verified && !receipt.verifiedBackup)
        receipt.ingestStatus = "failed"
        precondition(LibrarySignal.receipt(receipt) == .failed)

        var bookmark = GalleryPage(ids: Array(1...150000), filter: ["type": "photo"])
        bookmark.center(on: 140001)
        precondition(bookmark.next[128] == 140001 && bookmark.newer.next.last == bookmark.next.first! - 1)
        precondition(bookmark.newer.filter == bookmark.filter && bookmark.newer.next.count == 256)
        var nearTop = GalleryPage(ids: Array(1...400), filter: [:])
        nearTop.center(on: 258)
        precondition(nearTop.newer.next.count == 129 && nearTop.newer.next + nearTop.next == Array(1...385))
        let hit = OCRHit.find("这是发 票 ＡＢＣ123", words: ["发票"])
        precondition(hit?.match == "发票" && hit?.before == "这是")
        let unified = SearchBatch.combine(local: [local,copy], localHits: ["p:phone","p:second"],
                                          remote: remote + remote, mode: 3, index: [:], keywords: [])
        precondition(unified.results.count == 4 && Set(unified.results.map(\.id)).count == 4)
        let nasOnly = SearchBatch.combine(local: [local,copy], localHits: [], remote: remote, mode: 1, index: [:], keywords: [])
        precondition(nasOnly.results.count == 3 && nasOnly.results.allSatisfy { $0.remote != nil })
        let document = SearchBatch.combine(local: nearby, localHits: ["p:geo-1"], remote: [], mode: 0, index: shelf, keywords: ["发票"])
        precondition(document.excerpts["p:geo-1"]?.match == "发票")
        var history = SearchHistory()
        var preset = SearchPreset(text: "去年 收藏", mode: 3, facets: [.init(label: "某人", name: "personId", value: "8")])
        precondition(preset.filter["personId"] == "8" && preset.filter["favorite"] == "1")
        history.record(preset); history.record(preset); history.pin(preset)
        precondition(history.recent.count == 1 && history.saved == [preset])
        preset.mode = 0
        precondition(preset.filter["personId"] == nil)
        for i in 0...30 { history.record(SearchPreset(text: String(i))) }
        precondition(history.recent.count == 24 && history.saved.count == 1)

        let group = similar[1]
        var choices = ReviewDecisions()
        precondition(choices.keeper(group)?.id == first.id)
        choices.queue(first, in: group)
        precondition(choices.pending.isEmpty)
        choices.queue(second, in: group)
        precondition(choices.pending.count == 1)
        choices.choose(second, in: group)
        precondition(choices.keeper(group)?.id == second.id && choices.pending.isEmpty)
        precondition(group.estimate(keeping: second.id, records: [first.id: score]).bytes == 12)
        choices.queue(first, in: group)
        choices.prune([second])
        try await MainActor.run {
            let dir = URL.temporaryDirectory.appending(path: "review-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: dir) }
            let file = dir.appending(path: "LocalReviewChoices.json")
            let book = ReviewBook(directory: dir)
            book.updateAccess([first, second], limited: false)
            book.edit { saved in
                saved.choose(second, in: group)
                saved.queue(first, in: group)
            }
            let before = try Data(contentsOf: file)
            book.suspend()
            book.edit { $0 = ReviewDecisions() }
            let after = try Data(contentsOf: file)
            precondition(before == after && book.choices.pending.isEmpty && !book.canUndo)
            book.updateAccess([second], limited: true)
            precondition(book.choices.pending.isEmpty)
            book.edit { $0.ignore(second, in: .large) }
            let reopened = ReviewBook(directory: dir)
            reopened.updateAccess([first, second], limited: false)
            precondition(reopened.choices.pending[first.id] == first.modified && first.modified != nil)
            precondition(reopened.choices.keeper(group)?.id == second.id)
            precondition(reopened.choices.ignoredSuggestions?.count == 1)
            reopened.edit { $0.pending[first.id] = nil }
            precondition(reopened.choices.pending.isEmpty && reopened.canUndo)
            reopened.undo([first, second])
            precondition(reopened.choices.pending[first.id] == first.modified)
            let invalid = Data("preserve this".utf8)
            try invalid.write(to: file, options: .atomic)
            let damaged = ReviewBook(directory: dir)
            damaged.updateAccess([first], limited: true)
            damaged.suspend()
            damaged.edit { $0.ignore(first, in: .large) }
            let kept = try Data(contentsOf: file)
            precondition(kept == invalid && damaged.issue != nil)
            print("Review decisions: loss of access, limited edits, restored choices, undo and unreadable files preserved")
        }
        precondition(choices.pending.isEmpty)
        choices.dismiss(group)
        precondition(choices.hidden.contains(ReviewSet(kind: group.kind, photos: group.photos.reversed()).id))
        precondition(!choices.hidden.contains(similar[0].id))
        let stats = DownloadStats(total: 10, done: 1, known: 500, measured: 5, completedBytes: 100, current: 40)
        precondition(stats.estimate == 1000 && stats.remaining(at: 10) == 86 && stats.remaining(at: 0) == nil)
        var job = DownloadJob(id: UUID(), title: "Test", source: nil, filter: [:], total: 2, bytes: 12, completed: 1)
        job.phase = .running
        precondition(job.recovered.phase == .waiting && job.recovered.completed == 1)
        job.committing = true
        precondition(job.recovered.phase == .failed && job.recovered.committing)
        job.phase = .paused; job.committing = false
        precondition(job.recovered.phase == .paused)
        print("Round 3 library signals, receipt safety, restored page window, merged search, OCR, review picks and download recovery passed")

        var page = GalleryPage(ids: Array(1...513), filter: [:])
        precondition(page.next.count == 256)
        page.cursor += page.next.count
        precondition(page.remaining == 257 && page.next.first == 257)
        page.cursor += page.next.count
        precondition(page.next == [513])
        page.cursor += page.next.count
        precondition(page.next.isEmpty && page.remaining == 0)
        for invalid in ["http://photos.test","https://photos.test/?a=b","https://photos.test/path","https://a@photos.test"] {
            precondition((try? GallerySession.origin(invalid)) == nil)
        }
        let loginConfig = GalleryTransport.login.configuration
        precondition(loginConfig.waitsForConnectivity && loginConfig.timeoutIntervalForResource == 30)
        precondition(loginConfig.httpCookieStorage == nil && loginConfig.urlCredentialStorage == nil && loginConfig.urlCache == nil)
        precondition(!GalleryTransport.shared.configuration.waitsForConnectivity)
        let root = try GallerySession.origin("https://photos.test:3840/")
        let account = Data(#"{"status":{"authenticated":true,"currentUser":{"displayName":"相册用户"}}}"#.utf8)
        let http = HTTPURLResponse(url: root, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Set-Cookie": "lumina_admin_session=; Max-Age=0; Path=/, lumina_user_session=fixture; Max-Age=3600; Path=/; HttpOnly; Secure",
            "x-lumina-session-proof": a
        ])!
        let session = try GalleryAPI.loginResponse(url: root, data: account, http: http)
        let request = try session.request("timeline/items", query: ["folderPath": "A+B ＆ /旅行","contentKey": "1"])
        precondition(request.url?.path == "/api/timeline/items" && request.url?.port == 3840)
        precondition(request.url?.absoluteString.contains("A%2BB") == true)
        precondition(request.value(forHTTPHeaderField: "Cookie") == "lumina_user_session=fixture")
        precondition(request.value(forHTTPHeaderField: "X-Lumina-Session-Proof") == a && !request.httpShouldHandleCookies)
        let proxy = try GallerySession.origin("https://photos.test:15444")
        let owner = Data(#"{"status":{"usernameRequired":true,"authenticated":true,"currentUser":{"id":0,"username":"owner","displayName":"Owner","role":"admin","allowedLibraryIds":null}}}"#.utf8)
        func loginReply(_ name: String, code: Int = 200, proof: String = a) -> HTTPURLResponse {
            HTTPURLResponse(url: proxy, statusCode: code, httpVersion: "HTTP/2", headerFields: [
                "Set-Cookie": "\(name)=fixture; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax; Secure",
                "x-lumina-session-proof": proof
            ])!
        }
        for name in ["lumina_admin_session", "LUM_lumina_admin_session", "LUM_lumina_user_session"] {
            let member = name.hasSuffix("user_session")
            let signed = try GalleryAPI.loginResponse(url: proxy, data: member ? account : owner, http: loginReply(name))
            if !member { precondition(signed.account?.id == 0 && signed.username == "owner" && signed.role == "admin") }
            let next = try signed.request("auth/status")
            precondition(next.value(forHTTPHeaderField: "Cookie") == "\(name)=fixture")
            precondition(next.value(forHTTPHeaderField: "X-Lumina-Session-Proof") == a)
        }
        for name in ["STU_lumina_admin_session", "LUM_lumina_folder_unlocks", "other_lumina_user_session"] {
            precondition((try? GalleryAPI.loginResponse(url: proxy, data: owner, http: loginReply(name))) == nil)
        }
        do {
            _ = try GalleryAPI.loginResponse(url: proxy, data: owner, http: loginReply("lumina_admin_session", proof: ""))
            preconditionFailure("A session proof is required")
        } catch GalleryError.incompleteSession {}
        do {
            _ = try GalleryAPI.loginResponse(url: proxy, data: Data(), http: loginReply("", code: 401))
            preconditionFailure("Rejected credentials must not create a session")
        } catch GalleryError.credentials {}
        do {
            _ = try GalleryAPI.loginResponse(url: proxy, data: Data(), http: loginReply("", code: 429))
            preconditionFailure("Login throttling must be reported")
        } catch GalleryError.unavailable(429) {}
        let expired = GallerySession(origin: root, displayName: "旧", cookie: "", proof: "", expires: .distantPast, scope: UUID())
        precondition((try? expired.request("timeline/selection")) == nil)
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let fingerprints = FingerprintCache(directory: folder)
        let digest = LocalFingerprint(modified: 42, key: "content", primaryBytes: 1024)
        let receiptKey = LocalFingerprint(modified: 42, key: "from receipt", primaryBytes: 1024, fromReceipt: true)
        try await fingerprints.replace(["one": digest, "two": digest], generation: 1)
        let hasScans = try await fingerprints.replace(["one": digest, "receipt": receiptKey], generation: 2)
        precondition(hasScans)
        let reduced = await fingerprints.read()
        precondition(Set(reduced.keys) == ["one"])
        try await fingerprints.replace([:], generation: 4)
        try await fingerprints.replace(["late": digest], generation: 3)
        let receiptOnly = try await fingerprints.replace(["receipt": receiptKey], generation: 5)
        precondition(!receiptOnly)
        precondition(!FileManager.default.fileExists(atPath: folder.appending(path: "LuminaPhotoKeys.json").path))
        print("Limited photo access, empty cache, delayed stale write and receipt isolation passed")
        let cache = GalleryCache(scope: session.scope, enabled: true, directory: folder)
        let separate = GalleryCache(scope: UUID(), enabled: true, directory: folder)
        await cache.snapshot(remote)
        let cached = await cache.snapshot()
        let other = await separate.snapshot()
        precondition(cached.count == 3 && other.isEmpty)
        await cache.store(Data(repeating: 7, count: 1024), key: "preview")
        await separate.store(Data(repeating: 7, count: 512), key: "preview")
        let removed = try await cache.previews(clear: true)
        let otherBytes = try await separate.previews()
        let preserved = await cache.snapshot()
        let leftovers = try await cache.previews()
        precondition(removed == 1024 && otherBytes == 512 && preserved.count == 3 && leftovers == 0)
        let small = GalleryCache(scope: UUID(), enabled: true, directory: folder, capacity: 512)
        await small.snapshot(remote)
        for id in 1...31 { await small.store(Data(repeating: 1, count: 32), key: "tile-\(id)") }
        let trimmed = try await small.previews()
        let retained = await small.snapshot()
        precondition(trimmed > 0 && trimmed <= 512 && retained.map(\.id) == remote.map(\.id))
        try PlusFixtures.run()
        try await GalleryWorkflowFixtures.run()
        try TimelineFixtures.run()
        try await TimelineFixtures.paging(in: folder)
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return await WallComputation.run { true }
        }
        let neverStarted = await cancelled.value
        precondition(neverStarted == nil)
        let signal = AsyncStream<Void>.makeStream()
        let interrupted = Task {
            await WallComputation.run {
                signal.continuation.yield()
                for _ in 0..<500 {
                    try Task.checkCancellation()
                    Thread.sleep(forTimeInterval: 0.001)
                }
                return true
            }
        }
        for await _ in signal.stream { break }
        signal.continuation.finish()
        interrupted.cancel()
        let stopped = await interrupted.value
        precondition(stopped == nil)
        try await PhotoRemovalFixtures.run()
        await cache.setEnabled(false)
        await cache.snapshot(remote)
        await cache.setEnabled(true)
        let cleared = await cache.snapshot()
        precondition(cleared.isEmpty)
        try await OfflineFixtures.check()
        try verifyPhaseUpgrades()
        try verifyRound2Upgrades()
        try verifyRound6Upgrades()
        print("Gallery fixtures passed: identity, live pairs, merge, ordering, pagination, login, request encoding and offline cache isolation")
    }

    private static func verifyPhaseUpgrades() throws {
        // 1. ThumbBatchCodec LMT1 binary parsing & validation
        let payload1 = Data([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])
        let payload2 = Data([0x89, 0x50, 0x4E, 0x47])
        let headerJSON = """
        {"version":1,"items":[
            {"id":10,"mtimeMs":1000,"byteLength":\(payload1.count),"status":"ok"},
            {"id":11,"mtimeMs":1001,"byteLength":0,"status":"pending"},
            {"id":12,"mtimeMs":0,"byteLength":0,"status":"denied"},
            {"id":13,"mtimeMs":1003,"byteLength":\(payload2.count),"status":"ok"}
        ]}
        """
        let headerBytes = Data(headerJSON.utf8)
        var binary = Data()
        var magicLE = ThumbBatchCodec.magic.littleEndian
        var lenLE = UInt32(headerBytes.count).littleEndian
        binary.append(Data(bytes: &magicLE, count: 4))
        binary.append(Data(bytes: &lenLE, count: 4))
        binary.append(headerBytes)
        binary.append(payload1)
        binary.append(payload2)
        let decodedBatch = try ThumbBatchCodec.decode(binary)
        precondition(decodedBatch.count == 4)
        precondition(decodedBatch[0].id == 10 && decodedBatch[0].data == payload1)
        precondition(decodedBatch[1].status == "pending" && decodedBatch[1].data == nil)
        precondition(decodedBatch[2].status == "denied" && decodedBatch[2].data == nil)
        precondition(decodedBatch[3].id == 13 && decodedBatch[3].data == payload2)
        do {
            _ = try ThumbBatchCodec.decode(binary + Data([0x00]))
            preconditionFailure("Must reject trailing bytes")
        } catch GalleryError.invalid {}
        do {
            _ = try ThumbBatchCodec.decode(Data([0, 1, 2, 3, 4, 5, 6, 7]))
            preconditionFailure("Must reject invalid magic")
        } catch GalleryError.invalid {}

        // 2. Folder unlock cookie parsing, request header injection & FolderTree lock/unlock state
        let origin = URL(string: "https://nas.example.com")!
        let session = GallerySession(origin: origin, displayName: "Admin", cookie: "lumina_admin_session=abc",
                                     proof: "p1", expires: .distantFuture, scope: UUID())
        let reqWithUnlock = try session.request("timeline/wall", extraCookie: "lumina_folder_unlocks=xyz")
        precondition(reqWithUnlock.value(forHTTPHeaderField: "Cookie") == "lumina_admin_session=abc; lumina_folder_unlocks=xyz")
        let unlockHTTP = HTTPURLResponse(
            url: origin, statusCode: 200, httpVersion: nil,
            headerFields: ["Set-Cookie": "LUM_lumina_folder_unlocks=tok123; Path=/; HttpOnly; Secure"]
        )!
        precondition(GalleryAPI.extractFolderUnlockCookie(from: unlockHTTP, url: origin) == "LUM_lumina_folder_unlocks=tok123")
        let clearHTTP = HTTPURLResponse(
            url: origin, statusCode: 200, httpVersion: nil,
            headerFields: ["Set-Cookie": "lumina_folder_unlocks=; Path=/; Max-Age=0"]
        )!
        precondition(GalleryAPI.extractFolderUnlockCookie(from: clearHTTP, url: origin) == "")
        let folderJSON = """
        {"libraries":[
            {"libraryId":1,"libraryName":"主库","folderPath":"","totalCount":10,"isLocked":false,"effectiveLocked":false,"isUnlocked":false,"children":[
                {"libraryId":1,"name":"私密","folderPath":"私密","totalCount":5,"isLocked":true,"effectiveLocked":true,"isUnlocked":false,"children":[
                    {"libraryId":1,"name":"子目录","folderPath":"私密/子目录","totalCount":2,"isLocked":false,"effectiveLocked":true,"isUnlocked":false,"children":[]}
                ]},
                {"libraryId":1,"name":"已解锁","folderPath":"已解锁","totalCount":3,"isLocked":true,"effectiveLocked":true,"isUnlocked":true,"children":[
                    {"libraryId":1,"name":"子项","folderPath":"已解锁/子项","totalCount":1,"isLocked":false,"effectiveLocked":true,"isUnlocked":true,"children":[]}
                ]}
            ]}
        ]}
        """
        let tree = try JSONDecoder().decode(FolderTree.self, from: Data(folderJSON.utf8))
        let links = tree.libraries.flatMap { $0.links(0) }
        precondition(links.map(\.title) == ["主库", "私密", "已解锁", "子项"])
        precondition(links[1].locked == true && links[1].unlocked == false)
        precondition(links[2].locked == false && links[2].unlocked == true)

        // 3. Scanned QR origin parsing
        precondition(GallerySession.parseScannedOrigin("https://photos.home.local:8443/albums/1?foo=bar") == "https://photos.home.local:8443")
        precondition(GallerySession.parseScannedOrigin("{\"endpoint\":\"https://up.home.local\",\"token\":\"123\",\"gallery\":\"https://photos.home.local/view\"}") == "https://photos.home.local")
        precondition(GallerySession.parseScannedOrigin("lumina://pair?gallery=https://lan.example.com:9443/x") == "https://lan.example.com:9443")
        precondition(GallerySession.parseScannedOrigin("http://insecure.local") == nil)

        // 4. Metadata patch & BatchDatePayload encoding + PublicShareRecord URL
        let clearPatch = MediaMetadataPatch(notes: .some(nil), rating: 4, estimatedDate: .some(nil))
        let patchObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(clearPatch)) as! [String: Any]
        precondition(patchObj["notes"] is NSNull && patchObj["estimatedDate"] is NSNull && (patchObj["rating"] as? Int) == 4 && patchObj["takenAt"] == nil)
        let batchDate = BatchDatePayload(mediaIds: [1, 2], mode: "offset", offsetMinutes: -120)
        let dateObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(batchDate)) as! [String: Any]
        precondition((dateObj["mode"] as? String) == "offset" && (dateObj["offsetMinutes"] as? Int) == -120)
        precondition(LocationPoint(" -90.0 ", "180") != nil && LocationPoint("90.1","1") == nil)
        precondition(LocationPoint("nan","0") == nil && LocationPoint("0","-181") == nil)
        let removeLocation = BatchDatePayload(mediaIds:[1,2], mode:"keep", locationName:.some(nil))
        let changes = try JSONSerialization.jsonObject(with: JSONEncoder().encode(removeLocation)) as! [String: Any]
        precondition(changes["locationName"] is NSNull && changes["takenAt"] == nil && changes["requireAll"] as? Bool == true)
        try GalleryAPI.confirmBatch(Data(#"{"ok":true,"affected":2}"#.utf8), count:2)
        do {
            try GalleryAPI.confirmBatch(Data(#"{"ok":true,"affected":1}"#.utf8), count:2)
            preconditionFailure("partial updates must not report complete")
        } catch GalleryError.mismatch {}
        print("Batch location: coordinate limits, explicit clearing, preserved dates and partial receipts passed")
        let shareRec = PublicShareRecord(
            id: 7, token: "abc123", title: "旅行", shareType: "selection",
            hasPasscode: true, allowDownload: true, stripExif: true,
            createdAt: "2026-01-01T00:00:00Z", itemCount: 5, sharePath: "/s/abc123", qrBaseUrl: nil
        )
        precondition(shareRec.resolvedURL(origin: origin).absoluteString == "https://nas.example.com/s/abc123")

        // 5. Extended Adjustments backward compatibility, validation & normalizedCropBox
        let legacyEditJSON = """
        {"turn":0,"exposure":0.5,"crop":0.8,"x":0.5,"y":0.5,"ratio":"方形","filter":"黑白"}
        """
        let decodedEdit = try JSONDecoder().decode(Adjustments.self, from: Data(legacyEditJSON.utf8))
        precondition(!decodedEdit.flipH && !decodedEdit.flipV && decodedEdit.angle == 0 && decodedEdit.highlights == 0 && decodedEdit.vignette == 0)
        var richEdit = Adjustments()
        richEdit.flipH = true
        richEdit.angle = 12.5
        richEdit.highlights = -0.4
        richEdit.shadows = 0.6
        richEdit.sharpness = 0.5
        richEdit.vignette = 0.3
        let roundTrip = try JSONDecoder().decode(Adjustments.self, from: JSONEncoder().encode(richEdit))
        precondition(roundTrip == richEdit)
        let colorOnly = Adjustments().colors(from: richEdit)
        precondition(colorOnly.highlights == -0.4 && colorOnly.shadows == 0.6 && colorOnly.sharpness == 0.5 && colorOnly.vignette == 0.3 && !colorOnly.flipH && colorOnly.angle == 0)
        var squareEdit = Adjustments()
        squareEdit.ratio = "方形"
        let sqBox = squareEdit.normalizedCropBox(imageWidth: 2000, imageHeight: 1000)
        precondition(abs(sqBox.width - 0.5) < 0.001 && abs(sqBox.height - 1.0) < 0.001 && abs(sqBox.minX - 0.25) < 0.001)
        do {
            let badAngle = """
            {"turn":0,"exposure":0,"crop":1,"x":0.5,"y":0.5,"ratio":"原比例","filter":"原色","angle":60}
            """
            _ = try JSONDecoder().decode(Adjustments.self, from: Data(badAngle.utf8))
            preconditionFailure("Must reject angle out of range")
        } catch GalleryError.invalid {}

        // 6. TriageDeck state machine & undo
        let triageItems = (1...3).map {
            GalleryItem(local: LocalPhoto(id: "t\($0)", date: Date(), modified: 1, video: false, live: false, duration: 0, favorite: false))
        }
        var deck = TriageDeck(items: triageItems)
        precondition(deck.remaining == 3 && !deck.canUndo)
        deck.decide(.trash)
        deck.decide(.favorite)
        deck.decide(.keep)
        precondition(deck.finished && deck.trashItems.count == 1 && deck.favoriteItems.count == 1 && deck.keptCount == 2)
        precondition(deck.undo() == .keep && deck.remaining == 1 && deck.keptCount == 1)
        precondition(deck.undo() == .favorite && deck.favoriteItems.isEmpty)
        deck.decide(.skip)
        precondition(deck.skippedCount == 1 && deck.keptCount == 0 && deck.trashItems.count == 1)
        precondition(deck.undo() == .skip && deck.skippedCount == 0)
        deck.decide(.favorite)
        deck.finishFavorites()
        precondition(deck.favoriteItems.isEmpty && deck.trashItems.count == 1 && deck.undo() == nil)
        deck.decide(.skip)
        precondition(deck.finished && deck.undo() == .skip && !deck.canUndo)
        deck.finishTrashReview()
        precondition(deck.trashItems.isEmpty && !deck.canUndo)
        print("Phase upgrades passed: sm-batch codec, folder privacy unlock, QR origin parser, metadata/date/share payloads, extended adjustments and triage deck")
    }

    private static func makeSolidCGImage(r: UInt8, g: UInt8, b: UInt8, size: Int = 32) -> CGImage {
        var bytes = [UInt8](repeating: 0, count: size * size * 4)
        for i in stride(from: 0, to: bytes.count, by: 4) {
            bytes[i] = 255
            bytes[i + 1] = r
            bytes[i + 2] = g
            bytes[i + 3] = b
        }
        let cs = CGColorSpaceCreateDeviceRGB()
        let info = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        let ctx = CGContext(data: &bytes, width: size, height: size, bitsPerComponent: 8,
                            bytesPerRow: size * 4, space: cs, bitmapInfo: info)!
        return ctx.makeImage()!
    }

    private static func verifyRound2Upgrades() throws {
        // 1. RAW / ProRAW & HDR badge helpers
        precondition(MediaFormatBadge.rawLabel(filename: "IMG_1024.DNG") == "DNG")
        precondition(MediaFormatBadge.rawLabel(filename: "DSC0001.arw") == "ARW")
        precondition(MediaFormatBadge.rawLabel(filename: "IMG_9999.CR3") == "CR3")
        precondition(MediaFormatBadge.rawLabel(filename: "IMG_1024.HEIC") == nil)
        precondition(MediaFormatBadge.rawLabel(filename: nil) == nil)
        var localHDRRaw = LocalPhoto(id: "hdr-raw", date: Date(), modified: 1, video: false, live: false, duration: 0, favorite: false)
        localHDRRaw.isHDR = true
        localHDRRaw.isRAW = true
        let itemLocal = GalleryItem(local: localHDRRaw)
        precondition(itemLocal.isHDR && itemLocal.isRAW && itemLocal.rawBadge == "RAW")
        let remoteRAWJSON = """
        {"id":99,"filename":"A7M4_001.ARW","mediaType":"photo","takenAtTs":1710000000000,"fileSize":48000000,"hasLivePhoto":false,"isFavorite":false}
        """
        let remoteRAW = try JSONDecoder().decode(RemotePhoto.self, from: Data(remoteRAWJSON.utf8))
        precondition(remoteRAW.isHDR == nil && !GalleryItem(local: nil, remote: remoteRAW).isHDR)
        var nasPhoto = remoteRAW
        nasPhoto.isHDR = true
        let saved = try JSONDecoder().decode(RemotePhoto.self, from: JSONEncoder().encode(nasPhoto))
        precondition(GalleryItem(local: nil, remote: saved).isHDR)
        nasPhoto.isHDR = false
        precondition(!GalleryItem(local: nil, remote: nasPhoto).isHDR)
        let itemMerged = GalleryItem(local: localHDRRaw, remote: remoteRAW)
        precondition(itemMerged.rawBadge == "ARW" && itemMerged.isHDR && itemMerged.isRAW)

        // 2. HistogramData RGB/Luma computation & clipping detection
        let blackImg = makeSolidCGImage(r: 0, g: 0, b: 0)
        let blackHist = HistogramData.compute(cgImage: blackImg)!
        precondition(blackHist.bins == 64 && blackHist.shadowClipped && !blackHist.highlightClipped)
        precondition(blackHist.luma[0] > 0.99 && blackHist.luma[32] == 0)

        let whiteImg = makeSolidCGImage(r: 255, g: 255, b: 255)
        let whiteHist = HistogramData.compute(cgImage: whiteImg)!
        precondition(whiteHist.highlightClipped && !whiteHist.shadowClipped)
        precondition(whiteHist.luma[63] > 0.99 && whiteHist.luma[0] == 0)

        let midRedImg = makeSolidCGImage(r: 200, g: 64, b: 32)
        let midHist = HistogramData.compute(cgImage: midRedImg)!
        precondition(!midHist.shadowClipped && !midHist.highlightClipped)
        // Red bin ~ 200/4 = 50, Green bin ~ 64/4 = 16, Blue bin ~ 32/4 = 8
        precondition(midHist.red[50] > 0.9 && midHist.green[16] > 0.9 && midHist.blue[8] > 0.9)
        precondition(midHist.red[8] == 0 && midHist.blue[50] == 0)

        // 3. HistoricalEstimatePayload server-parity validation (matches dateEstimate.ts)
        let singleYear = try HistoricalEstimatePayload.validated(startText: "1996", endText: "", season: nil, basis: "背面字迹")
        precondition(singleYear.startYear == 1996 && singleYear.endYear == 1996 && singleYear.season == nil && singleYear.basis == "背面字迹")
        let seasonOnly = try HistoricalEstimatePayload.validated(startText: "", endText: "", season: "autumn", basis: "")
        precondition(seasonOnly.startYear == nil && seasonOnly.endYear == nil && seasonOnly.season == "autumn" && seasonOnly.basis == nil)
        for bad in [
            ("", "1998", "spring", ""),
            ("abc", "", nil, ""),
            ("1999", "1995", nil, ""),
            ("", "", nil, ""),
            ("1996", "", nil, String(repeating: "a", count: 1001))
        ] {
            var threw = false
            do { _ = try HistoricalEstimatePayload.validated(startText: bad.0, endText: bad.1, season: bad.2, basis: bad.3) }
            catch { threw = true }
            precondition(threw, "Expected invalid historical estimate to throw")
        }
        print("Round 2 upgrades passed: RAW/HDR format detection, vImage RGB/Luma histogram and historical date validation")
    }

    private static func verifyRound6Upgrades() throws {
        // 1. Global admin role vs scoped admin vs member
        let origin = URL(string: "https://nas.example.com")!
        let globalAdmin = GallerySession(
            origin: origin, displayName: "Admin", cookie: "s=1", proof: "p", expires: .distantFuture, scope: UUID(),
            username: "admin", role: "admin",
            account: NASAccount(id: 1, username: "admin", displayName: "Admin", role: "admin", allowedLibraryIds: nil)
        )
        precondition(globalAdmin.isGlobalAdmin)
        let scopedAdmin = GallerySession(
            origin: origin, displayName: "Scoped", cookie: "s=1", proof: "p", expires: .distantFuture, scope: UUID(),
            username: "subadmin", role: "admin",
            account: NASAccount(id: 2, username: "subadmin", displayName: "Scoped", role: "admin", allowedLibraryIds: [1])
        )
        precondition(!scopedAdmin.isGlobalAdmin)
        let member = GallerySession(
            origin: origin, displayName: "Member", cookie: "s=1", proof: "p", expires: .distantFuture, scope: UUID(),
            username: "u", role: "member", account: nil
        )
        precondition(!member.isGlobalAdmin)

        // 2. Folder move path guards
        precondition(!NASFolderPathRules.canMoveFolder(sourceLibraryId: 1, sourcePath: "", targetLibraryId: 1, targetParentPath: "2026"))
        precondition(!NASFolderPathRules.canMoveFolder(sourceLibraryId: 1, sourcePath: "2026/旅行", targetLibraryId: 1, targetParentPath: "2026/旅行"))
        precondition(!NASFolderPathRules.canMoveFolder(sourceLibraryId: 1, sourcePath: "2026/旅行", targetLibraryId: 1, targetParentPath: "2026/旅行/京都"))
        precondition(!NASFolderPathRules.canMoveFolder(sourceLibraryId: 1, sourcePath: "2026/旅行", targetLibraryId: 1, targetParentPath: "2026"))
        precondition(NASFolderPathRules.canMoveFolder(sourceLibraryId: 1, sourcePath: "2026/旅行", targetLibraryId: 1, targetParentPath: ""))
        precondition(NASFolderPathRules.canMoveFolder(sourceLibraryId: 1, sourcePath: "2026/旅行", targetLibraryId: 1, targetParentPath: "2025"))
        precondition(NASFolderPathRules.canMoveFolder(sourceLibraryId: 1, sourcePath: "2026/旅行", targetLibraryId: 2, targetParentPath: "2026"))

        // 3. Server JSON contract decoding: FolderTree coverMediaId, SystemInfo, AIStatus, Diagnostics, PurgeResult, PrivacyRule
        let coverTreeJSON = """
        {"libraries":[{"libraryId":1,"libraryName":"主库","folderPath":"","totalCount":8,"coverMediaId":42,"children":[
            {"libraryId":1,"name":"京都","folderPath":"京都","totalCount":5,"coverMediaId":88,"children":[]}
        ]}]}
        """
        let coverTree = try JSONDecoder().decode(FolderTree.self, from: Data(coverTreeJSON.utf8))
        let coverLinks = coverTree.libraries.flatMap { $0.links(0) }
        precondition(coverLinks[0].serverCoverID == 42 && coverLinks[1].serverCoverID == 88)

        let aiJSON = """
        {"enabled":true,"modelId":"clip-vit","totalPhotos":500,"peopleCount":12,"facesCount":180,"ocrWithTextCount":45,
         "clipModel":{"modelId":"clip-vit","visionCached":true,"textCached":true,"cached":true,"sizeBytes":350000000,"downloading":false,"downloadProgress":null,"downloadMessage":null,"lastError":null},
         "tasks":{
           "clip":{"key":"clip","running":true,"paused":false,"modelLoaded":true,"processed":250,"total":500,"pending":250,"currentFile":"IMG_1.JPG","lastError":null,"downloadProgress":null,"downloadMessage":null},
           "face":{"key":"face","running":false,"paused":false,"modelLoaded":false,"processed":500,"total":500,"pending":0,"currentFile":null,"lastError":null,"downloadProgress":null,"downloadMessage":null},
           "ocr":{"key":"ocr","running":false,"paused":false,"modelLoaded":false,"processed":100,"total":100,"pending":0,"currentFile":null,"lastError":null,"downloadProgress":null,"downloadMessage":null}
         }}
        """
        let ai = try JSONDecoder().decode(NASAiStatus.self, from: Data(aiJSON.utf8))
        precondition(ai.anyRunning && abs(ai.tasks.clip.fraction - 0.5) < 0.001 && ai.peopleCount == 12)

        let diagJSON = """
        {"version":"1.2.3","commit":"abc1234","platform":"darwin","arch":"arm64","nodeVersion":"v24.0.0","inContainer":false,"uptimeSec":7320,"memoryRssMb":210,"trashMode":"os-trash",
         "cacheBytes":{"thumbsSm":10485760,"thumbsLg":52428800,"videoPreviews":20971520},
         "mediaTools":{"ffmpeg":true,"ffprobe":true,"heifConvert":false,"dcrawEmu":true,"sips":true,"hwEncoder":"videotoolbox"}}
        """
        let diag = try JSONDecoder().decode(NASSystemDiagnostics.self, from: Data(diagJSON.utf8))
        precondition(diag.mediaTools.hwEncoder == "videotoolbox" && diag.cacheBytes.thumbsLg == 52428800)

        let purgeJSON = """
        {"purgedCount":3,"freedBytes":15728640,"errors":["a.jpg: 原位置文件内容已改变"]}
        """
        let purge = try JSONDecoder().decode(NASPurgeResult.self, from: Data(purgeJSON.utf8))
        precondition(purge.purgedCount == 3 && purge.freedBytes == 15728640 && purge.errors.count == 1)
        precondition(purge.retainedBytes == nil)
        let retained = try JSONDecoder().decode(NASPurgeResult.self, from: Data(
            #"{"purgedCount":1,"freedBytes":0,"retainedBytes":3048,"errors":[]}"#.utf8))
        precondition(retained.freedBytes == 0 && retained.retainedBytes == 3048)

        let ruleJSON = """
        {"libraryId":1,"libraryName":"主库","folderPath":"私密","exclusionScope":"allPhotos","isExcluded":false,"isLocked":true,"isUnlocked":false,"lockUpdatedAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"}
        """
        let rule = try JSONDecoder().decode(NASFolderPrivacyRule.self, from: Data(ruleJSON.utf8))
        precondition(rule.exclusionScope == .allPhotos && rule.isLocked && !rule.isUnlocked)

        let privacyPatch = NASFolderPrivacyPatch(
            libraryId: 1, folderPath: "私密", exclusionScope: .allPhotos,
            lockAction: .set, currentPasscode: nil, newPasscode: "1234", forceAdminReset: nil
        )
        let encodedPatch = try JSONSerialization.jsonObject(with: JSONEncoder().encode(privacyPatch)) as! [String: Any]
        precondition((encodedPatch["exclusionScope"] as? String) == "allPhotos" && (encodedPatch["lockAction"] as? String) == "set")

        print("Round 6 upgrades passed: admin role check, folder move guards, cover sync, AI/diagnostics/purge/privacy contracts")
    }
}
