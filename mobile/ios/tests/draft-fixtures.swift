import Foundation

enum DraftFixtures {
    static func run() async throws {
        let day = WallDate.date("2026-01-02")
        let key = String(repeating: "c", count: 64)
        func phone(_ id: String, at: Date = day, stamp: Double = 123) -> LocalPhoto {
            LocalPhoto(id: id, date: at, modified: stamp, video: false, live: false, duration: 0, favorite: false,
                       identity: "photo:" + key, latitude: 39.9042, longitude: 116.4074)
        }
        func nas(_ id: Int, _ digest: String? = nil, city: String? = nil, dayKey: String = "2026-01-02") -> RemotePhoto {
            RemotePhoto(id: id, filename: "same.jpg", mediaType: "photo", takenAtTs: day.timeIntervalSince1970 * 1000,
                        fileSize: 12, mtimeMs: 123, hasLivePhoto: false, isFavorite: false, durationMs: nil,
                        locationName: city, contentKey: digest, isMissing: false, libraryId: 1,
                        wallDay: dayKey, wallOrder: "capture", sourceVersion: key)
        }
        let dated = TripCriteria.footprint(year: "2024", region: "", visits: [])
        precondition(WallDate.key(dated.start) == "2024-01-01" && WallDate.key(dated.end) == "2024-12-31")
        let stops: [LibraryReport.Visit] = [
            .init(day: "2024-01-23", city: "苏州", count: 1, taken: 123),
            .init(day: "2024-01-22", city: "杭州", count: 2, taken: 456),
            .init(day: "2023-12-01", city: "北京", count: 1, taken: 789),
        ]
        let focused = TripCriteria.footprint(year: "2024", region: "其他地区", visits: stops)
        precondition(WallDate.key(focused.start) == "2024-01-22" && WallDate.key(focused.end) == "2024-01-23")
        precondition(Set(focused.terms) == ["杭州", "苏州"])
        let still = phone("p1")
        let one = nas(1, key)
        var query = TripCriteria(seed: [GalleryItem(local: still), GalleryItem(local: nil, remote: one)])
        precondition(query.terms == ["北京"])
        let local = try query.localCandidates([still, phone("last", at: day.addingTimeInterval(86399)),
                                             phone("outside", at: day.addingTimeInterval(-1)), phone("undated", at: .distantPast)])
        precondition(local.map(\.id) == ["p1", "last"])
        var estimate = nas(5, key, city: "北京")
        estimate.estimatedDate = CaptureEstimate(startYear: 2026, endYear: nil, season: nil)
        let remote = [one, nas(2), nas(3, city: "中国 · 上海"), nas(4, city: "南京"), estimate,
                      nas(6, city: "北京", dayKey: "2026-01-03"), nas(7, city: "北京", dayKey: WallDate.unknown)]
        let beijing = try query.combine(local: local, remote: remote)
        precondition(beijing.items.count == 2 && beijing.shared == 1 && beijing.nas == 1)
        query.places = " 北京、 上海 ,，"
        let twoCities = try query.combine(local: local, remote: remote)
        precondition(twoCities.items.count == 3)
        query.includeUnknown = true
        let unknown = try query.combine(local: local, remote: remote)
        precondition(unknown.items.count == 4 && unknown.shared == 1)
        query.places = ""
        let all = try query.combine(local: local, remote: remote)
        precondition(all.items.count == 5 && all.shared == 1 && all.nas == 4)
        let refs = all.items.map(PickReference.init)
        let restored = try PickReference.resolve(refs, local: local, remote: remote.reversed())
        precondition(restored.compactMap { $0?.id } == all.items.map(\.id))
        var changed = one
        changed.sourceVersion = String(repeating: "d", count: 64)
        let replaced = try PickReference.resolve(refs, local: [still, phone("last", stamp: 999)], remote: [changed, nas(2)])
        precondition(replaced.compactMap { $0?.id } == ["n:2"])
        var missing = one
        missing.deletedAt = "deleted"
        let unavailable = try PickReference.resolve(refs, local: [still], remote: [missing])
        precondition(unavailable.compactMap { $0 }.isEmpty)
        let body = try TripDraft.FamilyRequest(name: " Trip ", items: all.items)
        precondition(body.name == "Trip" && body.ids.sorted() == [1, 2, 3, 4] && body.expectedSourceVersions.count == 4)
        let json = try JSONEncoder().encode(body)
        precondition(!String(decoding: json, as: UTF8.self).contains("p1"))
        var legacy = one
        legacy.sourceVersion = nil
        precondition((try? TripDraft.FamilyRequest(name: "x", items: [GalleryItem(local: nil, remote: legacy)])) == nil)
        precondition((try? TripDraft.FamilyRequest(name: "x", items: [GalleryItem(local: still)])) == nil)
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let shelf = PickShelf(directory: directory)
        let account = UUID(), other = UUID()
        let draft = TripDraft(title: "Trip", criteria: query, selection: refs)
        let initial = try await shelf.trips(account)
        precondition(initial.isEmpty)
        try await shelf.saveTrip(draft, scope: account)
        let fresh = PickShelf(directory: directory)
        let reopened = try await fresh.trip(draft.id, scope: account)
        let another = try await fresh.trips(other)
        let deviceOnly = try await fresh.trips(nil)
        precondition(reopened.selection == refs && reopened.criteria == query && another.isEmpty && deviceOnly.isEmpty)
        try await fresh.saveTrip(draft, scope: nil)
        try await fresh.erase(account)
        let cleared = try await fresh.trips(account)
        let left = try await fresh.trips(nil)
        precondition(cleared.isEmpty && left.count == 1)
        try await fresh.deleteTrip(draft.id, scope: nil)
        let empty = try await fresh.trips(nil)
        precondition(empty.isEmpty)
        let cards = [GalleryItem(local: still), GalleryItem(local: nil, remote: nas(1)),
                     GalleryItem(local: nil, remote: nas(2)), GalleryItem(local: nil, remote: nas(3)),
                     GalleryItem(local: nil, remote: nas(4)), GalleryItem(local: nil, remote: nas(5))]
        precondition(!PickReference.lostAccess(to: cards, in: local))
        precondition(PickReference.lostAccess(to: cards, in: []))
        precondition(!PickReference.lostAccess(to: Array(cards.dropFirst()), in: []))
        var deck = TriageDeck(items: cards)
        deck.decide(.keep)
        deck.decide(.favorite)
        deck.finishFavorites()
        deck.decide(.trash)
        deck.decide(.trash)
        deck.decide(.favorite)
        let progress = TriagePosition(id: UUID(), title: "最近 · 收藏", deck: deck, excluded: ["n:2"],
                                      preferred: 1, batchSize: 20, batchStart: 1, review: true)
        try await fresh.savePosition(progress, items: cards, scope: other, replacing: nil)
        let position = try await shelf.position(other)!
        precondition(position.marks == "kkttf" && position.review && position.count == 6)
        let frozen = try await shelf.selection(position, scope: other)
        precondition(frozen == cards.map(PickReference.init))
        let withoutOne: [GalleryItem?] = [nil] + cards.dropFirst().map { Optional($0) }
        var resume = try position.restore(withoutOne)
        precondition(resume.preferred == 0 && resume.removed == 1 && resume.batchStart == 0)
        precondition(resume.deck.current?.id == "n:5" && resume.deck.favoriteItems.map(\.id) == ["n:4"])
        precondition(resume.excluded == ["n:2"] && resume.deck.trashItems.map(\.id) == ["n:2", "n:3"])
        precondition(resume.deck.undo() == .favorite && resume.deck.undo() == .trash && resume.deck.undo() == .trash)
        precondition(!resume.deck.canUndo)
        let snapshot = try TriageSnapshot(deck: deck, position: position)
        precondition(snapshot.ids == [1,2,3,4,5] && snapshot.marks == "kstf" && snapshot.preferred == 1)
        let payload = try JSONEncoder().encode(snapshot)
        let encoded = String(decoding: payload, as: UTF8.self)
        precondition(!encoded.contains("p1") && !encoded.contains("最近") && !encoded.contains("same.jpg"))
        let transferred = try JSONDecoder().decode(TriageSnapshot.self, from: payload)
        let crossDevice = try transferred.restore([changed,nas(4),nas(5),nas(3)])
        precondition(crossDevice.preferred == nil && crossDevice.removed == 2 && crossDevice.deck.cursor == 2)
        precondition(crossDevice.deck.trashItems.map(\.id) == ["n:3"] && !crossDevice.deck.canUndo)
        deck.finishTrashReview()
        let afterTrash = TriagePosition(id: progress.id, title: "A", deck: deck, excluded: [],
                                        preferred: nil, batchSize: 0, batchStart: 0, review: true)
        try await fresh.savePosition(afterTrash, items: cards, scope: other, replacing: nil)
        try await fresh.savePosition(progress, items: cards, scope: other, replacing: nil)
        let last = try await shelf.position(other)!
        precondition(last.marks == "kkssf" && last.title == "A")
        try await fresh.discardPosition(other, id: last.id)
        let discarded = try await shelf.position(other)
        precondition(discarded == nil)
        print("Pick drafts: immutable order, isolated resume, stale originals, unselected and applied decisions, undo boundary and NAS-only handoff passed")
        print("Trip completion, date/location filters, stable references, guarded family creation and account isolation passed")
    }
}
