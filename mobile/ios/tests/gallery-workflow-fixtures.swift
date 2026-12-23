import Foundation

enum GalleryWorkflowFixtures {
    static func run() async throws {
        let calendar = WallDate.calendar
        let first = calendar.date(from: DateComponents(year: 2025, month: 3, day: 1))!
        func photo(_ id: String, age: Int = 0, video: Bool = false) -> GalleryItem {
            GalleryItem(local: LocalPhoto(id: id, date: calendar.date(byAdding: .day, value: -age, to: first)!,
                                          modified: 1, video: video, live: false, duration: 0, favorite: false))
        }
        func remote(_ id: Int, missing: Bool = false) -> RemotePhoto {
            RemotePhoto(id: id, filename: "\(id).heic", mediaType: "photo", takenAtTs: 1000, fileSize: 24,
                        mtimeMs: 20, hasLivePhoto: false, isFavorite: true, durationMs: nil,
                        locationName: "城市\(id)", contentKey: String(repeating: "a", count: 64), isMissing: missing)
        }
        var candidate = LocalPhoto(id: "candidate", date: remote(1).date, modified: 1, video: false,
                                   live: false, duration: 0, favorite: false)
        precondition(!GalleryItem.mayOverlap(local: [], remote: [remote(1)]))
        precondition(!GalleryItem.mayOverlap(local: [candidate], remote: [remote(1, missing: true)]))
        precondition(!GalleryItem.mayOverlap(local: [photo("later").local!], remote: [remote(1)]))
        precondition(GalleryItem.mayOverlap(local: [candidate], remote: [remote(1)]))
        precondition(GalleryItem.merged(local: [candidate], remote: [remote(1)]).count == 2)
        candidate.identity = remote(1).identity
        precondition(!GalleryItem.mayOverlap(local: [candidate], remote: [remote(1)]))
        precondition(GalleryItem.merged(local: [candidate], remote: [remote(1)]).count == 1)
        var target = AlbumLink(id: "album", title: "Test", count: 0, symbol: "folder", localID: "one")
        precondition(!target.acceptsDrop(online: true))
        target.editable = true
        precondition(target.acceptsDrop(online: false))
        target.localID = nil
        precondition(!target.acceptsDrop(online: true))
        target.filter["albumId"] = "4"
        precondition(!target.acceptsDrop(online: false) && target.acceptsDrop(online: true))
        target.locked = true
        precondition(!target.acceptsDrop(online: true))
        var folder = AlbumLink(id:"folder", title:"NAS", count:0, symbol:"folder",
                               filter:["libraryId":"1","folderPath":"Travel"])
        precondition(folder.folderDestination && folder.acceptsDrop(online:true) && !folder.acceptsDrop(online:false))
        folder.locked = true
        precondition(!folder.acceptsDrop(online:true))
        folder.locked = false; folder.filter["libraryId"] = "0"
        precondition(!folder.acceptsDrop(online:true))

        let a = photo("a"), b = photo("b")
        let nas = GalleryItem(local: nil, remote: remote(1))
        let both = GalleryItem(local: a.local, remote: remote(1))
        let remoteDay = WallFeed.build([nas], order: .capture, phone: false, records: [:], catalog: nil).days[0]
        precondition(remoteDay.mapTarget(source: .nas) == .nas(1))
        precondition(remoteDay.mapTarget(source: .all) == .nas(1) && remoteDay.mapTarget(source: .phone) == nil)
        var mixedDay = remoteDay
        mixedDay.latitude = 31.1
        mixedDay.longitude = 121.4
        precondition(mixedDay.mapTarget(source: .all) == .phone(31.1,121.4) && mixedDay.mapTarget(source: .nas) == .nas(1))
        precondition(mixedDay.mapTarget(source: .phone) == .phone(31.1,121.4))
        let lost = GalleryItem(local: nil, remote: remote(2, missing: true))
        let clip = LocalPhoto(id: "short", date: first, modified: 1, video: true, live: false, duration: 63.9, favorite: false)
        precondition(GalleryItem(local: clip).wallDuration == "1:03")
        precondition(GalleryItem(local: clip).wallMediaLabel == "视频 1 分 3 秒" && a.wallMediaLabel == "照片")
        let live = LocalPhoto(id: "live", date: first, modified: 1, video: false, live: true, duration: 0, favorite: false)
        precondition(GalleryItem(local: live).wallMediaLabel == "实况照片")
        let original = WallFilter(savedSource: "收藏", favorites: false, status: .all)
        precondition(original.source == .all && original.favorites && original.bookmark == "收藏全部状态")
        precondition(original.includes(both, queue: nil, saved: false))
        var scope = WallFilter(source: .phone, favorites: true, status: .all)
        precondition(!scope.includes(both, queue: nil, saved: false))
        scope.source = .nas
        precondition(scope.count == 2 && scope.includes(both, queue: nil, saved: false))
        scope.status = .saved
        precondition(scope.count == 3 && !scope.includes(both, queue: nil, saved: false))
        precondition(scope.includes(both, queue: nil, saved: true) && !scope.pagesNAS)
        let new = WallFilter(source: .all, favorites: false, status: .new)
        precondition(new.includes(a, queue: nil, saved: false) && !new.includes(both, queue: nil, saved: false))
        precondition(!new.includes(a, queue: .paused, saved: false))
        let facts = PhotoAvailability(both, queue: nil, saved: true)
        precondition(facts.nas == "已匹配原件" && facts.backup == "尚未核验" && facts.offline == "已保存")
        precondition(PhotoAvailability(lost, queue: nil, saved: false).backup.contains("原件缺失"))
        var outbox = FavoriteLedger()
        outbox.put([remote(7)], value: true)
        let originalMark = outbox.pending[7]!
        outbox.put([remote(7)], value: false)
        outbox.acknowledge(originalMark)
        var restoredMarks = try JSONDecoder().decode(FavoriteLedger.self, from: JSONEncoder().encode(outbox))
        var changedPhoto = remote(7)
        changedPhoto.sourceVersion = "changed"
        precondition(restoredMarks.desired(remote(7)) == false && restoredMarks.desired(changedPhoto) == nil)
        let half = PhotoFavoriteState(phone: true, nas: restoredMarks.desired(remote(7)))
        precondition(!half.liked && half.partial && half.symbol == "heart.lefthalf.filled")
        precondition(PhotoFavoriteState(phone: false, nas: true).description == "仅 NAS 已收藏")
        precondition(PhotoFavoriteState(phone: true, nas: true).liked)
        precondition(PhotoFavoriteState(phone: nil, nas: true).liked)
        precondition(!PhotoFavoriteState(phone: false, nas: nil).partial)
        precondition(restoredMarks.desired(remote(7, missing: true)) == nil)
        restoredMarks.acknowledge(restoredMarks.pending[7]!)
        precondition(restoredMarks.pending.isEmpty)
        let warnings = LibraryAlerts(local: [], remote: [remote(1), remote(2, missing: true)])
        precondition(warnings.missing.map(\.id) == [2])
        let baseline = [a.local!, b.local!, photo("keep").local!]
        var change = b.local!
        change.favorite.toggle()
        let inserted = photo("inserted").local!
        let touched = LocalChanges.apply(baseline, removed: [], updated: [1: change], count: 3)
        precondition(touched?[1].favorite == change.favorite && touched?[2].id == "keep")
        let moved = LocalChanges.apply(baseline, removed: [a.local!.id], updated: [2: change, 0: inserted], count: 3)
        precondition(moved?.map(\.id) == [inserted.id, "keep", change.id])
        precondition(LocalChanges.apply(baseline, removed: [], updated: [3: change], count: 3) == nil)
        precondition(LocalChanges.apply(baseline, removed: [], updated: [:], count: 4) == nil)
        precondition(LocalChanges.apply(baseline, removed: [], updated: [0: inserted, 1: inserted], count: 3) == nil)
        let rows = [a, b, photo("c"), photo("d"), photo("e", age: 1), photo("f", age: 2), photo("g", age: 2)]
        let days = WallFeed.build(rows, order: .capture, phone: true, records: [:], catalog: nil).days
        precondition(days.map(\.stamp) == ["2025-03-01", "2025-02-28", "2025-02-27"])
        precondition(days.map(\.range) == [0..<4, 4..<5, 5..<7])
        precondition(days.map(\.startsMonth) == [true, true, false])
        precondition(TimelineDay.step(from: 2, by: 3, in: days, total: rows.count) == 3)
        precondition(TimelineDay.step(from: 3, by: 3, in: days, total: rows.count) == 4)
        precondition(TimelineDay.step(from: 6, by: -3, in: days, total: rows.count) == 4)
        precondition(TimelineDay.step(from: 6, by: 3, in: days, total: rows.count) == 6)
        let cities = WallFeed.build([nas, GalleryItem(local: nil, remote: remote(3))],
                                    order: .capture, phone: false, records: [:], catalog: nil).days
        precondition(cities.count == 1 && cities[0].place == "多个地点")
        let mixed = PhotoSelection([a, nas, lost, photo("clip", video: true)], online: true)
        precondition(!mixed.canCompare && mixed.stills.count == 2 && mixed.videos == 1 && mixed.unavailable == 1)
        precondition(mixed.downloads.map(\.id) == [nas.id] && !mixed.canAdd && mixed.note != nil)
        let offline = PhotoSelection([a, nas], online: false, saved: [1: remote(1)])
        precondition(offline.canCompare && offline.downloads.isEmpty)
        precondition(PhotoSelection(Array(rows.prefix(4)), online:false).canCompare)
        precondition(!PhotoSelection(Array(rows.prefix(3)), online:false).canCompare)
        precondition(!PhotoSelection(Array(rows.prefix(5)), online:false).canCompare)
        print("Tablet: bounded 2/4-photo comparison and online/unlocked folder drag eligibility passed")
        precondition(!PhotoSelection([a, nas], online: false).canCompare)
        let ownerID = UUID(), accountID = UUID()
        let lease = DisplayLease(owner: ownerID, scope: accountID, screen: "connected")
        func mayDisplay(_ item: GalleryItem, screen: String = "connected", scope: UUID? = accountID,
                        expires: Date? = .distantFuture, canRead: Bool = true, unlocked: Bool = false) -> Bool {
            lease.allows(item, on: screen, current: scope, expires: expires, canRead: canRead, unlocked: unlocked)
        }
        precondition(mayDisplay(a) && mayDisplay(nas))
        precondition(!mayDisplay(a, canRead: false) && !mayDisplay(nas, unlocked: true))
        precondition(!mayDisplay(nas, screen: "reconnected") && !mayDisplay(nas, scope: UUID()))
        precondition(!mayDisplay(lost) && !mayDisplay(nas, expires: .distantPast) && !mayDisplay(nas, scope: nil))
        precondition(!mayDisplay(photo("video", video: true)))
        print("External display: disconnected, expired, video, restricted folder and PhotoKit permission guards passed")
        for mode in 0...3 {
            let draft = SearchPreset(text: "海边", mode: mode)
            precondition(draft.canPreview(offline: false) == (mode == 0))
            precondition(draft.canPreview(offline: true) == (mode != 2))
            precondition(draft.submitLabel.contains("NAS") == (mode != 0))
        }
        let preset = SearchPreset(text: "去年 视频", mode: 0)
        precondition(preset.localScope && preset.relaxed?.title == "去年" && preset.relaxed?.relaxed == nil)
        let filtered = SearchPreset(text: "去年", mode: 3, facets: [.init(label: "杭州", name: "location", value: "杭州")])
        precondition(filtered.submitLabel == "在 NAS 搜索")
        precondition(!filtered.localScope && filtered.relaxed?.localScope == true && filtered.relaxed?.mode == 3)
        let layout = ExploreLayout(order: "地点|最近浏览|地点|已删", hiding: "最近浏览", pins: "继续编辑|最近浏览")
        precondition(layout.visible.first == .edits && layout.visible[1] == .cities && !layout.visible.contains(.viewed))
        precondition(Set(layout.ordered).count == ExploreModule.allCases.count)
        precondition(!ExploreLayout(order: "", hiding: ExploreLayout.encode(ExploreModule.allCases), pins: "").visible.isEmpty)
        print("Wall filters, backup dimensions, day boundaries, keyboard rows, mixed selection, query recovery and layout passed")
        try renewal()
        try await studio([a, b, nas], movie: photo("clip", video: true))
    }

    private static func renewal() throws {
        let root = URL(string: "https://library.invalid")!
        let time = Date(timeIntervalSince1970: 1_800_000_000)
        let account = NASAccount(id: 3, username: "tester", displayName: "合成", role: "member", allowedLibraryIds: [2, 1])
        func session(_ account: NASAccount, age: TimeInterval = 100, url: URL? = nil) -> GallerySession {
            GallerySession(origin: url ?? root, displayName: account.displayName, cookie: UUID().uuidString, proof: "fixture",
                           expires: time.addingTimeInterval(age), scope: UUID(), username: account.username,
                           role: account.role, account: account)
        }
        let original = session(account), fresh = session(account, age: 500), alternate = session(account)
        var book = NASProfiles(sessions: [original, alternate], selected: alternate.scope)
        let wrong = NASAccount(id: 4, username: account.username, displayName: "合成", role: account.role, allowedLibraryIds: [2, 1])
        let restricted = NASAccount(id: 3, username: account.username, displayName: "合成", role: account.role, allowedLibraryIds: [2])
        let viewer = NASAccount(id: 3, username: account.username, displayName: "合成", role: "viewer", allowedLibraryIds: [1, 2])
        let renamed = NASAccount(id: 3, username: "new-user", displayName: "合成", role: "member", allowedLibraryIds: [1, 2])
        for other in [session(wrong, age: 500), session(restricted, age: 500), session(viewer, age: 500),
                      session(renamed, age: 500), session(account, age: 500, url: URL(string: "https://other.invalid")!)] {
            do { try book.renew(original, confirmed: account, fresh: other, now: time); preconditionFailure("wrong principal") }
            catch GalleryError.differentAccount {}
        }
        do { try book.renew(original, confirmed: account, fresh: session(account), now: time); preconditionFailure("no extension") }
        catch GalleryError.noExtension {}
        do { try book.renew(original, confirmed: account, fresh: fresh, now: original.expires); preconditionFailure("expired") }
        catch GalleryError.expired {}
        precondition(book.sessions == [original, alternate] && book.active == alternate)
        let next = try book.renew(original, confirmed: account, fresh: fresh, now: time)
        precondition(book.sessions.count == 2 && book.active == alternate && next.scope == original.scope)
        precondition(next.cookie == fresh.cookie && next.expires == fresh.expires)
        precondition(!next.invalidated(by: GalleryError.loginRejected(original.scope, original.expires)))
        precondition(!next.invalidated(by: GalleryError.expired, now: original.expires))
        precondition(next.invalidated(by: GalleryError.loginRejected(next.scope, next.expires)))
        precondition(next.invalidated(by: GalleryError.expired, now: next.expires))
        do { try book.renew(original, confirmed: account, fresh: fresh, now: time); preconditionFailure("stale") }
        catch GalleryError.expired {}
        let admin = NASAccount(id: nil, username: "admin", displayName: "管理员", role: "admin", allowedLibraryIds: nil)
        let locked = original.locked
        precondition(locked.isLocked && locked.scope == original.scope && locked.cookie.isEmpty && locked.proof.isEmpty)
        var retained = NASProfiles(sessions: [locked], selected: original.scope)
        for other in [session(wrong), session(restricted), session(viewer), session(account, url: URL(string: "https://other.invalid")!)] {
            do { _ = try retained.unlock(locked, fresh: other, now: time); preconditionFailure("wrong unlock") }
            catch GalleryError.differentAccount {}
        }
        let restored = try retained.unlock(locked, fresh: fresh, now: time)
        precondition(restored.scope == original.scope && restored.cookie == fresh.cookie && retained.active == restored)
        var start = Adjustments()
        start.ratio = "自由"
        let stars = PhotoQuery("帮我找四星以上的视频")
        precondition(stars.filter["minRating"] == "4" && stars.filter["type"] == "video" && stars.filter["search"] == nil)
        precondition(PhotoQuery("3 星及以上 RAW").filter["rawOnly"] == "1")
        precondition(PhotoQuery("5星实况").filter["hasLivePhotoOnly"] == "1")
        precondition(PhotoQuery("待整理").filter["inbox"] == "1")
        let canvasSize = CGSize(width: 800, height: 600)
        let moved = start.resizeCorner(in: canvasSize, translation: CGSize(width: 400, height: 150), left: true, top: true)
        let rect = moved.normalizedCropBox(imageWidth: 800, imageHeight: 600)
        precondition(rect.width == 0.5 && rect.height == 0.75 && rect.maxX == 1 && rect.maxY == 1)
        let decoded = try JSONDecoder().decode(Adjustments.self, from: JSONEncoder().encode(moved))
        precondition(decoded == moved)
        var history = AdjustmentHistory()
        history.gesture(true, current: start)
        history.record(start, moved)
        history.gesture(false, current: moved)
        precondition(history.past.count == 1 && history.step(moved, forward: false) == start)
        precondition(history.step(start, forward: true) == moved)
        _ = history.step(moved, forward: false)
        history.record(start, Adjustments())
        precondition(history.future.isEmpty)
        let originalAdmin = session(admin)
        var administrator = NASProfiles(sessions: [originalAdmin], selected: originalAdmin.scope)
        let renewed = try administrator.renew(originalAdmin, confirmed: admin, fresh: session(admin, age: 600), now: time)
        precondition(administrator.active == renewed && renewed.scope == originalAdmin.scope)
        var reordered = account
        reordered.allowedLibraryIds = [1, 2]
        precondition(account.corresponds(to: reordered))
        let unknown = NASAccount(id: nil, username: "member", displayName: "合成", role: "member", allowedLibraryIds: nil)
        precondition(!unknown.corresponds(to: unknown))
        let entry = SavedAlbum.Entry(id: 1, video: false, original: "still", motion: nil)
        let album = SavedAlbum(id: UUID(), title: "合成", date: time, source: "", bytes: 30, entries: [entry], directory: root)
        let size = OfflineFootprint([album, album])
        precondition(size.albums == 2 && size.bytes == 60 && size.count == 1)
        print("Renewal account, permissions, origin, expiration, inactive scope, stale requests and offline counts passed")
    }

    private static func portablePlans(_ item: MovieRecord, assets: [StudioReference:GalleryItem],
                                      directory: URL, audio: URL) async throws {
        let folder = directory.appending(path: "plans")
        let archive = StudioArchive(directory: folder)
        func login(_ user: Int = 7, host: String = "media.invalid", allowed: [Int] = [3,4], age: Double = 1000) -> GallerySession {
            let account = NASAccount(id: user, username: "synthetic-login", displayName: "owner", role: "member",
                                     allowedLibraryIds: allowed)
            return GallerySession(origin: URL(string: "https://\(host)")!, displayName: "Synthetic owner",
                                  cookie: "temporary-cookie", proof: "temporary-proof", expires: Date().addingTimeInterval(age),
                                  scope: UUID(), username: account.username, role: account.role, account: account)
        }
        let first = login()
        try await archive.save(item, audio: audio, scope: first.scope)
        let data = try await archive.exportPlan(item, session: first)
        let text = String(decoding: data, as: UTF8.self)
        for excluded in [first.cookie, first.proof, first.displayName, first.scope.uuidString, "media.invalid",
                         "synthetic-login", audio.lastPathComponent, item.settings.track!.uuidString, item.id.uuidString] {
            precondition(!text.contains(excluded))
        }
        let url = folder.appending(path: "travel.json")
        try data.write(to: url)
        try await archive.erase(first.scope)
        let signedIn = login(allowed: [4,3])
        let initialAPI = GalleryAPI(session: signedIn)
        var access = initialAPI
        precondition(access.matchesAccess(initialAPI))
        access.rotateUnlock("test")
        let unlocked = access
        access.rotateUnlock(nil)
        precondition(!access.matchesAccess(initialAPI) && !access.matchesAccess(unlocked))
        access.rotateUnlock("test")
        precondition(!access.matchesAccess(unlocked) && !access.matchesAccess(nil))
        let plan = try StudioPlan.read(url, session: signedIn)
        precondition(plan.project.settings.track == nil && plan.project.settings.sound == "自选音频")
        for invalid in [nil, login(8), login(host:"other.invalid"), login(allowed:[3]), login(age:-10)] {
            do { _ = try StudioPlan.decode(data, session: invalid); preconditionFailure("different library") }
            catch StudioFailure.owner {}
        }
        do { try await archive.restorePlan(plan, assets: assets, session: login(9)); preconditionFailure("account switched") }
        catch StudioFailure.owner {}
        do { try await archive.restorePlan(plan, assets: [:], session: signedIn); preconditionFailure("missing photos") }
        catch StudioFailure.missing {}
        var wrong = assets
        let refs = item.settings.slides
        wrong[refs[0]] = assets[refs[1]]
        do { try await archive.restorePlan(plan, assets: wrong, session: signedIn); preconditionFailure("replaced slide") }
        catch StudioFailure.missing {}
        let empty = try await archive.movieList(signedIn.scope).items
        precondition(empty.isEmpty)
        try await archive.restorePlan(plan, assets: assets, session: signedIn)
        try await archive.restorePlan(plan, assets: assets, session: signedIn)
        let copies = try await archive.movieList(signedIn.scope).items
        precondition(copies.count == 2 && Set(copies.map(\.id)).count == 2)
        precondition(copies.allSatisfy { $0.id != item.id && $0.settings == item.portableCopy().settings && $0.choices == item.choices })
        let local = assets.values.filter { $0.local != nil }
        let phone = MovieRecord(StoryDraft(title: "本机", slides: local), options: local)
        let file = try StudioPlan.export(phone, session: nil)
        let imported = try StudioPlan.decode(file, session: nil)
        try await archive.restorePlan(imported, assets: assets, session: nil)
        let deviceProjects = try await archive.movieList(nil).items
        precondition(deviceProjects.count == 1 && deviceProjects.first?.settings == phone.settings)
        for bad in [Data(data.dropLast()), Data("{}".utf8), Data(text.replacingOccurrences(of: "lumina.story.v1", with: "v2").utf8)] {
            do { _ = try StudioPlan.decode(bad, session: signedIn); preconditionFailure("malformed plan") }
            catch StudioFailure.invalidPlan {}
        }
        do { _ = try StudioPlan.decode(Data(count: StudioPlan.limit + 1), session: nil); preconditionFailure("oversize") }
        catch StudioFailure.planSize {}
        print("Portable plans: saved file, sign out and re-login, original order and edits, missing assets, scope and size checks passed")
    }

    private static func studio(_ photos: [GalleryItem], movie: GalleryItem) async throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let archive = StudioArchive(directory: dir)
        let account = UUID(), other = UUID()
        let refs = photos.map(StudioReference.init)
        try await archive.record(refs + refs, editing: false, scope: account)
        try await archive.record([refs[1]], editing: true, scope: account)
        let log = try await archive.history(account)
        let foreign = try await archive.history(other)
        precondition(log.viewed == refs && log.edited == [refs[1]] && foreign.viewed.isEmpty)
        var draft = StoryDraft(title: "旅行", slides: photos)
        draft.cover(photos[2].id)
        draft.trackID = UUID()
        draft.sound = "自选音频"
        draft.seconds = 6
        draft.fade = false
        draft.portrait = true
        draft.hd = false
        let audio = dir.appending(path: "test.m4a")
        let bytes = Data([9, 101, 55])
        try bytes.write(to: audio)
        let entry = MovieRecord(draft, options: photos + [movie])
        try await archive.save(entry, audio: audio, scope: account)
        try FileManager.default.removeItem(at: audio)
        let next = StudioArchive(directory: dir)
        let list = try await next.movieList(account).items
        let otherList = try await next.movieList(other).items
        precondition(list.count == 1 && list[0].id == draft.id && otherList.isEmpty && list[0].duration == 18)
        precondition(list[0].settings == MovieRecord.Settings(draft))
        let music = try await next.copyMusic(draft.id, scope: account, into: dir)
        let restoredAudio = try Data(contentsOf: music!)
        precondition(restoredAudio == bytes)
        let lookup = Dictionary(uniqueKeysWithValues: zip(refs, photos))
        try await portablePlans(entry, assets: lookup, directory: dir, audio: music!)
        let (result, choices) = try list[0].restore(lookup)
        precondition(result.slides.map(\.id) == draft.slides.map(\.id) && choices.map(\.id) == photos.map(\.id))
        do { _ = try list[0].restore([refs[0]: photos[0]]); preconditionFailure("missing slides") }
        catch StudioFailure.missing(2) {}
        var shorter = draft
        shorter.slides = Array(photos.prefix(2))
        try await next.save(MovieRecord(shorter, options: shorter.slides), audio: music, scope: account)
        let reopened = try await next.movieList(account).items
        precondition(reopened.first?.choices == refs && reopened.first?.settings.slides.count == 2)
        do {
            try await next.save(entry, audio: music, scope: account)
            preconditionFailure("old save must not replace newer choices")
        } catch StudioFailure.obsolete {}
        var edit = draft
        edit.trackID = UUID()
        edit.title = "待更新"
        do {
            try await next.save(MovieRecord(edit, options: photos), audio: audio, scope: account)
            preconditionFailure("missing audio")
        } catch is CocoaError {}
        let previous = try await next.movieList(account).items
        precondition(previous.first?.title == draft.title)
        try await next.clearHistory(account)
        let empty = try await next.history(account)
        let kept = try await next.movieList(account).items
        precondition(empty.viewed.isEmpty && empty.edited.isEmpty && kept.count == 1)
        try await next.delete(draft.id, scope: account)
        do { try await next.save(entry, audio: music, scope: account); preconditionFailure("deleted draft") }
        catch StudioFailure.obsolete {}
        let localPhotos = photos.filter { $0.local != nil }
        var device = draft
        device.slides = localPhotos
        device.id = UUID()
        let localDraft = MovieRecord(device, options: localPhotos)
        precondition(localDraft.deviceOnly)
        try await next.saveForEditing(localDraft, audio: music, account: other)
        var old = device
        old.id = UUID()
        try await next.save(MovieRecord(old, options: localPhotos), audio: music, scope: other)
        var mixed = old
        mixed.id = UUID()
        mixed.slides.append(photos.first { $0.local == nil }!)
        let combo = MovieRecord(mixed, options: mixed.slides)
        precondition(!combo.deviceOnly)
        try await next.saveForEditing(combo, audio: music, account: other)
        let accountDrafts = try await next.movieList(other).items
        precondition(accountDrafts.count == 2 && accountDrafts.filter { !$0.deviceOnly }.count == 1)
        try await next.record(refs, editing: false, scope: other)
        try await next.erase(other)
        let survivors = try await next.visibleList(nil).items
        precondition(Set(survivors.map(\.id)) == [old.id, device.id])
        let exportFolder = dir.appending(path: "restored")
        try FileManager.default.createDirectory(at: exportFolder, withIntermediateDirectories: true)
        let track = try await next.copyMusic(old.id, scope: nil, into: exportFolder)
        let data = try Data(contentsOf: track!)
        precondition(data == bytes && survivors.allSatisfy { $0.settings == localDraft.settings })
        try await next.duplicate(survivors[0], account: account)
        let copies = try await next.visibleList(account).items
        precondition(copies.count == 3 && Set(copies.map(\.id)).count == 3 && copies.allSatisfy(\.deviceOnly))
        do { try await next.record(refs, editing: true, scope: other); preconditionFailure("late write") }
        catch GalleryError.expired {}
        // A bad entry must not hide or destroy a good one during a migration.
        let damaged = UUID()
        var third = device
        third.id = UUID()
        try await next.save(MovieRecord(third, options: localPhotos), audio: music, scope: damaged)
        let bad = dir.appending(path: "LuminaStudio/\(damaged.uuidString)/\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: bad, withIntermediateDirectories: true)
        try await next.record(refs, editing: true, scope: damaged)
        let broken = bad.appending(path: "draft.json")
        let raw = Data("unreadable".utf8)
        try raw.write(to: broken)
        do { try await next.erase(damaged); preconditionFailure("do not erase unreadable drafts") }
        catch StudioFailure.unreadable {}
        precondition(!FileManager.default.fileExists(atPath: bad.deletingLastPathComponent().appending(path: "history.json").path))
        do { try await next.record(refs, editing: true, scope: damaged); preconditionFailure("late history") }
        catch GalleryError.expired {}
        let partial = try await next.visibleList(damaged)
        let stillLocal = try await next.visibleList(nil).items
        let unchanged = try Data(contentsOf: broken)
        precondition(partial.partial && unchanged == raw && stillLocal.contains { $0.id == third.id })
        let collision = UUID()
        try await next.save(localDraft, audio: music, scope: collision)
        let duplicates = try await next.visibleList(collision).items
        precondition(duplicates.count == stillLocal.count + 1 && Set(duplicates.map(\.id)).count == duplicates.count)
        try await next.erase(collision)
        let check = try await next.visibleList(nil).items
        precondition(check.count == duplicates.count && check.allSatisfy(\.deviceOnly))
        print("Draft recovery: unreadable legacy record preserved, remaining local drafts and same-ID music migrated")
        print("Recent activity, scope isolation, movie reopen, cover, music, missing assets, atomic replacement and deletion passed")
    }
}
