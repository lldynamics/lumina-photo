import Foundation

enum GalleryHTTPFixture {
    static func run() async throws {
        let args = CommandLine.arguments
        guard args.count == 4, let url = URL(string: args[2]), url.scheme == "http",
              url.host == "127.0.0.1", url.port != nil else { throw GalleryError.invalid }
        let legacy = args[3] == "legacy"
        let session = GallerySession(origin: url, displayName: "Synthetic", cookie: "synthetic=1",
                                     proof: "fixture", expires: .distantFuture, scope: UUID())
        if args[3] == "purge" {
            var admin = session
            admin.role = "admin"
            try await purge(GalleryAPI(session: admin))
            return
        }
        let api = GalleryAPI(session: session)
        if args[3] == "original" {
            try await checkOriginal(api)
            return
        }
        if args[3] == "handoff" {
            try await webHandoff(api)
            return
        }
        if let size = Int(args[3]) {
            try await timeline(api, size: size)
            return
        }
        let all = SelectionSpan(.all, start: .now, end: .now)
        for order in WallOrder.allCases {
            var index = try await api.wallCatalog(order: order, anchor: 700)
            precondition(index.total == 1530 && (index.legacy != nil) == legacy)
            index.loaded = index.near(index.anchor)
            var items = try await api.window(index, range: index.loaded)
            precondition(items.contains { $0.id == 700 })
            for newer in [true, false] {
                while newer ? index.loaded.lowerBound > 0 : index.loaded.upperBound < index.total {
                    let range = index.page(newer: newer)
                    precondition(!range.isEmpty && range.count <= 256)
                    let batch = try await api.window(index, range: range)
                    items = newer ? batch + items : items + batch
                    index.loaded = min(range.lowerBound, index.loaded.lowerBound)..<max(range.upperBound, index.loaded.upperBound)
                }
            }
            precondition(Set(items.map(\.id)) == Set(1...1530) && items.count == 1530)
            let nasHDR = items.first { $0.id == 1 }!
            precondition(nasHDR.isHDR == (legacy ? nil : true))
            precondition(GalleryItem(local: nil, remote: nasHDR).isHDR == !legacy)
            precondition(items.first { $0.id == 2 }?.isHDR == (legacy ? nil : false))
            precondition(items.first { $0.id == 3 }?.isHDR == nil)
            let feed = WallFeed.build(items.map { GalleryItem(local: nil, remote: $0) }, order: index.order,
                                      phone: false, records: [:], catalog: index)
            precondition(feed.stops.allSatisfy { $0.missing == 0 } && feed.items.count == 1530)
            let catalog = try await api.wallCatalog(order: order, anchor: nil, favorites: true)
            let first = try await api.window(catalog, range: catalog.near(0))
            precondition(first.count == 256 && catalog.total == 510)
            let favorites = try await api.complete(catalog, span: all) { _, _ in }
            precondition(first.map(\.id) == favorites.prefix(256).map(\.id))
            precondition(favorites.count == 510 && favorites.allSatisfy { $0.id % 3 == 0 && $0.isFavorite })
            print("HTTP \(order.rawValue), legacy=\(legacy): both directions, first 256 and all 510 favorites passed")
        }
        if !legacy {
            let hdr: RemotePhoto = try await api.get("media/1/hdr")
            precondition(hdr.id == 1 && hdr.isHDR == true && hdr.sourceVersion != nil)
            let probeReq = try api.downloadRequest("media/1/hdr")
            let (probeData, _) = try await GalleryTransport.shared.galleryData(for: probeReq)
            precondition(probeData.count > 10)
            let (exactData, _) = try await GalleryTransport.shared.galleryData(for: probeReq, limit: probeData.count)
            precondition(exactData == probeData)
            do {
                _ = try await GalleryTransport.shared.galleryData(for: probeReq, limit: probeData.count - 1)
                preconditionFailure("over-limit payload accepted")
            } catch GalleryError.invalid {}
            let cancelledTask = Task {
                try await GalleryTransport.shared.galleryData(for: probeReq)
            }
            cancelledTask.cancel()
            do {
                _ = try await cancelledTask.value
            } catch is CancellationError {}
            print("HTTP NAS photo: HDR, SDR, unknown, versioned lookup and chunked galleryData limits passed")
            try await familyAndEdits(api)
            try await tripAndPicking(api)
        }
        else {
            var admin = session
            admin.role = "admin"
            do {
                _ = try await GalleryAPI(session: admin).previewPurge(.all)
                preconditionFailure("legacy server cannot preview trash")
            } catch RemovalFailure.incompatible {}
        }
    }

    static func checkOriginal(_ api: GalleryAPI) async throws {
        let index = try await api.wallCatalog(order: .capture, anchor: nil)
        let initial = try await api.window(index, range: index.near(0))
        precondition(initial.count == 256 && !initial.contains { $0.id == 1201 })
        let items = try await api.items(GalleryPage(ids: [1201, 1202, 1203], filter: [:]))
        let row = items.first { $0.id == 1201 }!
        precondition(row.contentKey == nil)
        let old = RemotePhoto(id: row.id, filename: row.filename, mediaType: row.mediaType, takenAtTs: row.takenAtTs,
            fileSize: row.fileSize, mtimeMs: row.mtimeMs, hasLivePhoto: false, isFavorite: false, durationMs: nil,
            locationName: nil, contentKey: nil, isMissing: true, libraryId: row.libraryId)
        guard case .available(let fresh) = try await api.checkOriginal(old),
              case .missing = try await api.checkOriginal(items.first { $0.id == 1202 }!),
              case .unverified = try await api.checkOriginal(items.first { $0.id == 1203 }!)
        else { preconditionFailure("single original status must not depend on loaded wall range") }
        let rejected = try await api.verifyIdentity(old)
        precondition(rejected == nil && fresh.identity != nil && fresh.id == 1201)
        let dir = URL.temporaryDirectory.appending(path: "single-original-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let disk = OfflineFiles(directory: dir)
        let link = AlbumLink(id: row.offlineSource, title: row.filename, count: 1, symbol: "photo")
        try await disk.save(link, api: api, taskID: UUID(), single: row) { _ in }
        let saved = try await disk.catalog(api.session.scope)
        let verifiedFile = try await disk.validatedFile(fresh, session: api.session, motion: false)
        precondition(saved.count == 1 && saved[1201]?.canRepresent(fresh) == true && verifiedFile != nil)
        print("HTTP single original: off-window restoration, missing, unverified, single offline download and digest passed")
    }

    static func webHandoff(_ api: GalleryAPI) async throws {
        let exchange = try await api.readTriage()
        guard let draft = exchange.draft, let revision = exchange.revision else { throw GalleryError.invalid }
        precondition(exchange.removed == 2 && draft.ids.count == 598 && draft.marks == "kt")
        let items = try await api.draftItems(draft.ids) { _, _ in }
        var state = try draft.restore(items)
        precondition(state.deck.current?.remote?.id == 598 && state.preferred == 0 && state.batchStart == 1)
        precondition(state.deck.trashItems.compactMap { $0.remote?.id } == [599] && !state.deck.canUndo)
        state.deck.decide(.favorite)
        let position = TriagePosition(id: UUID(), title: "接续", deck: state.deck, excluded: state.excluded,
                                      preferred: state.preferred, batchSize: state.batchSize, batchStart: state.batchStart,
                                      review: state.review)
        let edited = try TriageSnapshot(deck: state.deck, position: position)
        let write = try await api.saveTriage(edited, replacing: revision)
        precondition(write.summary?.count == 598 && write.summary?.viewed == 3)
    }

    static func tripAndPicking(_ api: GalleryAPI) async throws {
        let catalog = try await api.wallCatalog(order: .capture, anchor: nil)
        var trip = TripCriteria(seed: [])
        trip.start = WallDate.date("2026-01-01")
        trip.end = WallDate.date("2026-01-31")
        trip.places = "西湖"
        let media = try await api.complete(catalog, span: trip.span) { _, _ in }
        precondition(media.count == 1529)
        let preview = try trip.combine(local: [], remote: media)
        precondition(preview.items.compactMap { $0.remote?.id } == [1,2])
        let album = try TripDraft.FamilyRequest(name: "补全西湖", items: preview.items)
        _ = try await api.mutate("family/from-trip", album)
        let list = try await FamilyCatalog.list(api)
        precondition(list.albums.contains { $0.name == "补全西湖" && $0.count == 2 })

        let initial = try await api.readTriage()
        precondition(initial.revision == nil && initial.draft == nil)
        var deck = TriageDeck(items: media.prefix(600).map { GalleryItem(local: nil, remote: $0) })
        deck.decide(.skip)
        deck.decide(.trash)
        deck.decide(.favorite)
        let position = TriagePosition(id: UUID(), title: "仅本机", deck: deck, excluded: [], preferred: 2,
                                      batchSize: 20, batchStart: 0, review: false)
        let remote = try TriageSnapshot(deck: deck, position: position)
        let written = try await api.saveTriage(remote, replacing: nil)
        precondition(written.draft == nil && written.summary?.count == 600 && written.summary?.viewed == 3)
        let summary = try await api.readTriage(summaryOnly: true)
        precondition(summary.revision == written.revision && summary.draft == nil &&
                     summary.summary?.count == 600 && summary.summary?.viewed == 3)
        let next = try await api.readTriage()
        guard let draft = next.draft, let revision = next.revision, revision == written.revision else {
            throw GalleryError.invalid
        }
        let all = try await api.draftItems(draft.ids) { _, _ in }
        let state = try draft.restore(all)
        precondition(state.deck.items.count == 600 && state.deck.cursor == 3 && state.preferred == 2)
        precondition(state.deck.trashItems.count == 1 && state.deck.favoriteItems.count == 1)
        do {
            _ = try await api.saveTriage(remote, replacing: nil)
            preconditionFailure("stale handoff accepted")
        } catch { precondition((error as NSError).code == 409) }
        let deleted = try await api.saveTriage(nil, replacing: revision)
        precondition(deleted.revision == nil)
        print("HTTP trip: 1,529 dated originals, guarded family draft and 600-card NAS handoff, revision conflict and removal passed")
    }

    static func purge(_ api: GalleryAPI) async throws {
        let all = try await api.previewPurge(.all)
        precondition(all.count == 2 && all.bytes == 2000)
        let part = try await api.previewPurge(.selected([1529]))
        precondition(part.count == 1 && part.bytes == 1000 && part.planId != all.planId)
        var other = api.session
        other.role = "member"
        do {
            _ = try await GalleryAPI(session: other).purgeTrash(part)
            preconditionFailure("member cannot purge")
        } catch RemovalFailure.readOnly {}
        let changed = GallerySession(origin: api.session.origin, displayName: "Other", cookie: "synthetic=2",
                                     proof: "fixture", expires: .distantFuture, scope: UUID(), role: "admin")
        do {
            _ = try await GalleryAPI(session: changed).purgeTrash(part)
            preconditionFailure("changed account cannot confirm an earlier preview")
        } catch RemovalFailure.account {}
        let result = try await api.purgeTrash(part)
        precondition(result.purgedCount == 1 && result.errors.isEmpty)
        do {
            _ = try await api.purgeTrash(all)
            preconditionFailure("stale list accepted")
        } catch { precondition((error as NSError).code == 409) }
        let current = try await api.previewPurge(.all)
        precondition(current.count == 1 && current.bytes == 1000)
        let final = try await api.purgeTrash(current)
        precondition(final.purgedCount == 1 && final.errors.isEmpty)
        do {
            _ = try await api.purgeTrash(current)
            preconditionFailure("consumed list accepted")
        } catch { precondition((error as NSError).code == 409) }
        print("HTTP purge: selected and all, account changes, invalidation, refresh and replay passed")
    }

    static func timeline(_ api: GalleryAPI, size: Int) async throws {
        let clock = ContinuousClock()
        func milliseconds(since time: ContinuousClock.Instant) -> Double {
            let duration = time.duration(to: clock.now).components
            return Double(duration.seconds) * 1000 + Double(duration.attoseconds) / 1e15
        }
        let middle = size / 2
        let indexStart = clock.now
        var catalog = try await api.wallCatalog(order: .capture, anchor: middle)
        precondition(catalog.total == size && catalog.anchor == middle - 1)
        let summary = milliseconds(since: indexStart)
        var samples = [Double]()
        for offset in [middle-1,0,size-1] + (1...10).map({ size * $0 / 11 }) {
            let start = clock.now
            let range = catalog.near(offset)
            let rows = try await api.window(catalog, range: range)
            catalog.loaded = range
            let feed = WallFeed.build(rows.map { GalleryItem(local: nil, remote: $0) }, order: .capture,
                                      phone: false, records: [:], catalog: catalog)
            samples.append(milliseconds(since: start))
            precondition(rows.map(\.id) == range.map { $0 + 1 })
            precondition(feed.items.count == 256 && feed.items.contains { $0.remote?.id == offset + 1 })
        }
        let start = clock.now
        let favorites = try await api.wallCatalog(order: .capture, anchor: nil, favorites: true)
        let items = try await api.window(favorites, range: favorites.near(0))
        let firstFavorite = milliseconds(since: start)
        precondition(favorites.total == size / 10 && items.map(\.id) == (1...256).map { $0 * 10 })
        let elapsed = [summary, samples[0], samples.sorted()[samples.count / 2], samples.max()!, firstFavorite]
        let formatted = elapsed.map { String(format: "%.1f", $0) }.joined(separator: ", ")
        print("HTTP \(size) rows · ms [index, first jump, 13 jumps median/max, favorite index and first 256]: \(formatted)")
    }

    static func familyAndEdits(_ api: GalleryAPI) async throws {
        struct Allowed: Decodable { let ids: [Int] }
        let query = PhotoQuery("去年在杭州拍摄的家庭合照", today: Date(timeIntervalSince1970: 1_812_000_000))
        let allowed: Allowed = try await api.get("mobile/search-conditions", query.conditions.remote)
        let matches = try await api.selection(query.filter)
        let ids = matches.ids.filter(Set(allowed.ids).contains)
        precondition(Set(ids) == [1, 2])
        let page = GalleryPage(ids: ids, filter: query.filter)
        let photos = try await api.complete(page) { _, _ in }
        precondition(photos.first { $0.id == 1 }?.searchTags == ["旅行/西湖"])
        precondition(photos.allSatisfy { $0.sourceVersion?.count == 64 && !$0.isFavorite })
        let originalPages = try await api.checkMetadataTargets(photos)
        precondition(originalPages?.count == 1)
        try await api.favorite(photos, value: true)
        var stale = photos
        stale[0].sourceVersion = String(repeating: "0", count: 64)
        do {
            try await api.favorite(stale, value: false)
            preconditionFailure("stale batch accepted")
        } catch { precondition((error as NSError).code == 409) }
        do {
            try await api.batchDate(BatchDatePayload(mediaIds: ids, mode: "keep", locationName: .some("应被拒绝"),
                                                     expectedEditPages: originalPages))
            preconditionFailure("stale metadata accepted")
        } catch { precondition((error as NSError).code == 409) }
        let pages = try await api.checkMetadataTargets(photos)
        try await api.batchDate(BatchDatePayload(mediaIds: ids, mode: "keep", locationName: .some("西湖"),
                                                expectedEditPages: pages))
        let updated = try await api.complete(page) { _, _ in }
        precondition(updated.allSatisfy { $0.isFavorite && $0.locationName == "西湖" })
        precondition(updated.map(\.takenAtTs) == photos.map(\.takenAtTs))
        let range = GalleryPage(ids: Array((10...522).reversed()), filter: [:])
        let album = try await api.complete(range) { _, _ in }
        let firstCheck = try await api.checkMetadataTargets(album)
        precondition(firstCheck?.count == 3)
        try await api.batchAlbum("1", mediaIds: range.ids, removing: false, expectedEditPages: firstCheck)
        let membership = try await api.selection(["albumId": "1"])
        precondition(Set(membership.ids) == Set(range.ids))
        let nextCheck = try await api.checkMetadataTargets(album)
        try await api.batchTag(range.ids, tagPath: "三页", expectedEditPages: nextCheck)
        let tagged = try await api.complete(range) { _, _ in }
        precondition(tagged.count == 513 && tagged.allSatisfy { $0.searchTags == ["三页"] })
        let rateCheck = try await api.checkMetadataTargets(album)
        try await api.batchRate(range.ids, rating: 4, expectedEditPages: rateCheck)
        let finalCheck = try await api.checkMetadataTargets(album)
        try await api.batchAlbum("1", mediaIds: range.ids, removing: true, expectedEditPages: finalCheck)
        let empty = try await api.selection(["albumId": "1"])
        precondition(empty.ids.isEmpty)
        print("HTTP 513 items over three pages: add to album, tag, rate and remove membership passed")
        let years: FamilyYears = try await api.get("family/1/years")
        let groups = try years.validated()
        precondition(groups.count == 1 && groups.first?.year == 2026 && Set(groups[0].ids) == [1, 2, 3])
        let path = "family/1/picks"
        let initial: FamilyBallot = try await api.get(path)
        let deadline = FamilyBallot.Deadline(closes: initial.now + 120_000, previous: 0)
        _ = try await api.mutate(path + "/deadline", deadline)
        let started: FamilyBallot = try await api.get(path)
        guard let poll = started.poll else { throw GalleryError.invalid }
        _ = try await api.mutate(path + "/vote", FamilyBallot.Vote(poll: poll.id, mediaId: 2, selected: true))
        let voted: FamilyBallot = try await api.get(path)
        precondition(voted.leaders == [2] && voted.participants == 1)
        for kind in FamilyBallot.Kind.allCases {
            var project = voted.project(kind, album: "西湖")
            precondition(project.ids == [2])
            project.ids.append(1)
            _ = try await api.mutate(path + "/project", project)
            do {
                _ = try await api.mutate(path + "/project", project)
                preconditionFailure("stale project accepted")
            } catch { precondition((error as NSError).code == 409) }
            let saved: FamilyBallot = try await api.get(path)
            project.version = 1
            precondition(saved.project(kind, album: "西湖") == project)
            if kind == .movie { _ = try project.movie(photos) }
        }
        print("HTTP Chinese search, tags, batch favorite, location, family votes, yearly groups and conflict checks passed")
    }
}
