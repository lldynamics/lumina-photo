import Foundation

enum GalleryWorkflowFixtures {
    static func run() async throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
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

        let a = photo("a"), b = photo("b")
        let nas = GalleryItem(local: nil, remote: remote(1))
        let both = GalleryItem(local: a.local, remote: remote(1))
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
        let warnings = LibraryAlerts(local: [], remote: [remote(1), remote(2, missing: true)])
        precondition(warnings.missing.map(\.id) == [2])
        let rows = [a, b, photo("c"), photo("d"), photo("e", age: 1), photo("f", age: 2), photo("g", age: 2)]
        let days = TimelineDay.make(rows, calendar: calendar)
        precondition(days.map(\.range) == [0..<4, 4..<5, 5..<7])
        precondition(days.map(\.startsMonth) == [true, true, false])
        precondition(TimelineDay.step(from: 2, by: 3, in: days, total: rows.count) == 3)
        precondition(TimelineDay.step(from: 3, by: 3, in: days, total: rows.count) == 4)
        precondition(TimelineDay.step(from: 6, by: -3, in: days, total: rows.count) == 4)
        precondition(TimelineDay.step(from: 6, by: 3, in: days, total: rows.count) == 6)
        let cities = TimelineDay.make([nas, GalleryItem(local: nil, remote: remote(3))], calendar: calendar)
        precondition(cities.count == 1 && cities[0].place == "多个地点")
        let mixed = PhotoSelection([a, nas, lost, photo("clip", video: true)], online: true)
        precondition(!mixed.canCompare && mixed.stills.count == 2 && mixed.videos == 1 && mixed.unavailable == 1)
        precondition(mixed.downloads.map(\.id) == [nas.id] && !mixed.canAdd && mixed.note != nil)
        let offline = PhotoSelection([a, nas], online: false, saved: [1: remote(1)])
        precondition(offline.canCompare && offline.downloads.isEmpty)
        precondition(!PhotoSelection([a, nas], online: false).canCompare)
        let preset = SearchPreset(text: "去年 视频", mode: 0)
        precondition(preset.localScope && preset.relaxed?.title == "去年" && preset.relaxed?.relaxed == nil)
        let filtered = SearchPreset(text: "去年", mode: 3, facets: [.init(label: "杭州", name: "location", value: "杭州")])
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
            GallerySession(origin: url ?? root, displayName: account.displayName, cookie: UUID().uuidString, proof: "",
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
        let list = try await next.movies(account)
        let otherList = try await next.movies(other)
        precondition(list.count == 1 && list[0].id == draft.id && otherList.isEmpty && list[0].duration == 18)
        precondition(list[0].settings == MovieRecord.Settings(draft))
        let music = try await next.copyMusic(draft.id, scope: account, into: dir)
        let restoredAudio = try Data(contentsOf: music!)
        precondition(restoredAudio == bytes)
        let lookup = Dictionary(uniqueKeysWithValues: zip(refs, photos))
        let (result, choices) = try list[0].restore(lookup)
        precondition(result.slides.map(\.id) == draft.slides.map(\.id) && choices.map(\.id) == photos.map(\.id))
        do { _ = try list[0].restore([refs[0]: photos[0]]); preconditionFailure("missing slides") }
        catch StudioFailure.missing(2) {}
        var shorter = draft
        shorter.slides = Array(photos.prefix(2))
        try await next.save(MovieRecord(shorter, options: shorter.slides), audio: music, scope: account)
        let reopened = try await next.movies(account)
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
        let previous = try await next.movies(account)
        precondition(previous.first?.title == draft.title)
        try await next.clearHistory(account)
        let empty = try await next.history(account)
        let kept = try await next.movies(account)
        precondition(empty.viewed.isEmpty && empty.edited.isEmpty && kept.count == 1)
        try await next.delete(draft.id, scope: account)
        do { try await next.save(entry, audio: music, scope: account); preconditionFailure("deleted draft") }
        catch StudioFailure.obsolete {}
        try await next.record(refs, editing: false, scope: other)
        try await next.erase(other)
        do { try await next.record(refs, editing: true, scope: other); preconditionFailure("late write") }
        catch GalleryError.expired {}
        print("Recent activity, scope isolation, movie reopen, cover, music, missing assets, atomic replacement and deletion passed")
    }
}
