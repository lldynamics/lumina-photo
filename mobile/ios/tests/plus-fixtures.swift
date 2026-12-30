import CryptoKit
import CoreImage
import Foundation

enum PlusFixtures {
    static func run() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try vault(root)
        try rules()
        try adjustments()
        try deviceSettings()
        try replica()
        try preferenceVersions()
        try pixels()
        print("Profiles, widget exclusions and routes, edit and review sync, stale replicas and rendered colors passed")
        print("Smart rules, yearly and regional totals, story selection, batch adjustments, previews and encrypted recovery passed")
    }

    private static func deviceSettings() throws {
        let a = GallerySession(origin: URL(string: "https://a.invalid")!, displayName: "A", cookie: "first",
                               proof: "", expires: .distantFuture, scope: UUID())
        let b = GallerySession(origin: URL(string: "https://b.invalid")!, displayName: "B", cookie: "second",
                               proof: "", expires: .distantFuture, scope: UUID(), username: "family", role: "member")
        var book = try NASProfiles.decode(JSONEncoder().encode(a))
        precondition(book.active?.scope == a.scope && book.active?.username == nil)
        book.activate(b)
        book.activate(a)
        book = try NASProfiles.decode(JSONEncoder().encode(book))
        precondition(book.sessions.count == 2 && book.active?.cookie == "first")
        book.remove(b.scope)
        precondition(book.active?.scope == a.scope && book.sessions.count == 1)
        book.remove(a.scope)
        precondition(book.sessions.isEmpty && book.active == nil)

        let now = Date()
        var rules = WidgetFilter(source: "person:\(b.scope.uuidString):42", skipScreenshots: true, excluded: [])
        let route = WidgetFilter.Route(token: UUID(), id: "n:1", scope: b.scope, source: rules.source,
                                       expires: now.addingTimeInterval(100))
        let album = WidgetFilter(source: "nasAlbum:\(a.scope.uuidString):25", skipScreenshots: true, excluded: [])
        precondition(album.person == nil && album.scope == a.scope && album.query == ["albumId":"25", "type":"photo"])
        precondition(rules.query == ["personId":"42", "type":"photo"])
        let url = URL(string: "luminagallery://card/" + route.token.uuidString)!
        precondition(rules.person == 42 && rules.scope == b.scope && route.matches(url, filter: rules, scope: b.scope))
        precondition(!route.matches(url, filter: rules, scope: a.scope))
        precondition(!route.matches(url, filter: rules, scope: b.scope, now: now.addingTimeInterval(101)))
        precondition(!route.matches(url.appending(path: "1"), filter: rules, scope: b.scope))
        var item = sample(1)
        item.isScreenshot = true
        precondition(!rules.accepts(GalleryItem(local: nil, remote: item), scope: b.scope))
        item.isScreenshot = nil
        precondition(!rules.accepts(GalleryItem(local: nil, remote: item), scope: b.scope))
        item.isScreenshot = false
        let remote = GalleryItem(local: nil, remote: item)
        precondition(rules.accepts(remote, scope: b.scope))
        rules.excluded = WidgetFilter.keys(remote, scope: b.scope)
        precondition(!rules.accepts(remote, scope: b.scope))
        var photo = LocalPhoto(id: "local", date: now, modified: 2, video: false, live: false, duration: 0,
                               favorite: false, identity: item.identity)
        precondition(!rules.accepts(GalleryItem(local: photo), scope: nil))
        photo.identity = nil
        precondition(rules.accepts(GalleryItem(local: photo), scope: nil))
        photo.screenshot = true
        precondition(!rules.accepts(GalleryItem(local: photo), scope: nil))
    }

    private static func sample(_ id: Int, sameAs: Int? = nil) -> RemotePhoto {
        RemotePhoto(id: id, filename: "shot\(id).jpg", mediaType: "photo", takenAtTs: 10_000_000, fileSize: 20,
                    mtimeMs: 90, hasLivePhoto: false, isFavorite: false, durationMs: nil, locationName: nil,
                    contentKey: ReplicaState.digest(String(sameAs ?? id)), isMissing: false)
    }

    private static func replica() throws {
        let scope = UUID()
        let remotes = [1: sample(1), 2: sample(2), 3: sample(3)]
        let local = (1...3).map { id in
            LocalPhoto(id: "L\(id)", date: Date(), modified: 100, video: false, live: false, duration: 0,
                       favorite: false, identity: id == 2 ? nil : remotes[id]?.identity)
        }
        let records = ["L2": PhotoInsight(modified: 100, digest: remotes[2]?.identity)]
        let set = ReviewSet(kind: "相似", photos: Array(local.prefix(2)))
        var choices = ReviewDecisions()
        choices.choose(local[0], in: set)
        choices.queue(local[1], in: set)
        let plan = ReplicaPlan(scope: scope, local: local, photos: remotes, records: records, sets: [set],
                               choices: choices, known: [:], pulled: ReplicaState.Pull(), changed: [], keys: [])
        precondition(plan.matches.locals.count == 3 && plan.rows.map(\.id) == [1, 2])
        let matches = plan.matches
        let selection = matches.review(local[0], choices)
        precondition(selection.kept.count == 1 && !selection.pending && matches.review(local[1], choices).pending)
        let serialized = try ReplicaEntry.entry("review", remotes[1], selection)
        precondition(!serialized.payload.contains("L1") && !serialized.payload.contains("L2"))
        var copy = ReviewDecisions()
        matches.apply(try serialized.value(), to: local[0], choices: &copy)
        matches.apply(matches.review(local[1], choices), to: local[1], choices: &copy)
        precondition(copy.picks == choices.picks && copy.pending == choices.pending)
        choices.dismiss(set)
        matches.apply(matches.review(local[0], choices), to: local[0], choices: &copy)
        matches.apply(matches.review(local[1], choices), to: local[1], choices: &copy)
        precondition(copy.hidden.contains(set.id) && copy.pending.isEmpty && copy.picks.isEmpty)
        var ambiguous = remotes
        ambiguous[4] = sample(4, sameAs: 1)
        let stale = ["L2": PhotoInsight(modified: 99, digest: remotes[2]?.identity)]
        let rejected = ReplicaMatches(photos: local + [local[2]], candidates: ambiguous, records: stale, sets: [set])
        precondition(rejected.locals.isEmpty && rejected.remoteIDs.isEmpty)

        var first = Adjustments()
        first.warmth = 0.25
        var second = first
        second.brightness = -0.4
        let a = try ReplicaEntry.entry("adjust", remotes[1], first)
        let b = try ReplicaEntry.entry("adjust", remotes[1], second)
        let original = try ReplicaEntry.entry("adjust", remotes[1], Adjustments())
        var replica = ReplicaState()
        precondition(replica.decision(a, empty: false, remote: nil) == .send)
        precondition(replica.decision(original, empty: true, remote: nil) == .ignore)
        precondition(replica.decision(original, empty: true, remote: a) == .receive)
        precondition(replica.decision(a, empty: false, remote: b) == .conflict)
        replica.known[a.key] = a
        precondition(replica.decision(a, empty: false, remote: b) == .receive)
        precondition(replica.decision(b, empty: false, remote: a) == .send)
        precondition(replica.decision(b, empty: false, remote: b) == .unchanged)
        precondition(replica.decision(original, empty: false, remote: b) == .conflict) // explicit reset vs new NAS edit
        precondition(replica.decision(original, empty: false, remote: a) == .send)
        precondition(replica.decision(original, empty: true, remote: b) == .receive)
        precondition(replica.decision(original, empty: true, remote: a) == .receive)
        let key = Adjustments.key(GalleryItem(local: local[0]), scope)
        let fresh = try replica.chooseEdit(item: 1, key: key, primary: Adjustments(), secondary: first)
        replica.mirrors[a.key] = key
        let reset = try replica.chooseEdit(item: 1, key: key, primary: Adjustments(), secondary: first)
        let other = try replica.chooseEdit(item: 1, key: key, primary: first, secondary: second)
        precondition(fresh == first && reset == Adjustments() && other == second)
        let layout = try ReplicaEntry.entry("layout", nil, ReplicaState.Layout())
        precondition(layout.key == "layout.0" && layout.item == 0 && layout.mtime == nil)
        var pins = ReplicaState()
        pins.known["layout.0"] = try ReplicaEntry.entry("layout", nil, ReplicaState.Layout(pins: ["first", "locked", "last"]))
        pins.projectedPins = ["first", "last"]
        let unchanged = try pins.fullPins(["first", "last"])
        let removal = try pins.fullPins(["last"])
        let reorder = try pins.fullPins(["last", "first", "new"])
        precondition(unchanged == ["first", "locked", "last"] && removal == ["last", "locked"])
        precondition(reorder == ["last", "locked", "first", "new"])
        let wall = try ReplicaEntry.entry("wall", remotes[2], ReplicaState.Wall(source: "nas"))
        precondition(wall.key == "wall" && wall.mtime == 90 && wall.bytes == 20)
        precondition(ReplicaState.digest("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    private static func preferenceVersions() throws {
        let scope = UUID(), name = "version." + UUID().uuidString
        let prefs = UserDefaults(suiteName: name)!
        defer { prefs.removePersistentDomain(forName: name) }
        func item(_ source: String?, _ hash: String?, video: Bool = false) -> GalleryItem {
            GalleryItem(local: nil, remote: RemotePhoto(id: video ? 22 : 11, filename: video ? "clip.mp4" : "test.jpg",
                mediaType: video ? "video" : "photo", takenAtTs: 100, fileSize: 41, mtimeMs: 50,
                hasLivePhoto: false, isFavorite: false, durationMs: nil, locationName: nil,
                contentKey: hash.map(ReplicaState.digest), isMissing: false, libraryId: 2, sourceVersion: source))
        }
        let original = item("scan1", nil), checked = item("scan1", "same"), changed = item("scan2", "new")
        var edit = Adjustments()
        edit.exposure = 1.5
        let key = Adjustments.key(original, scope, defaults: prefs)
        try edit.store(key, defaults: prefs)
        try EditHistory.save(edit, named: "记忆", photoKey: key, defaults: prefs)
        let second = Adjustments.key(checked, scope, defaults: prefs)
        let versions = try EditHistory.versions(second, defaults: prefs)
        precondition(key == second && versions.count == 2 && Adjustments.read(second, defaults: prefs) == edit)
        precondition(Adjustments.stored(Adjustments.key(changed, scope, defaults: prefs), defaults: prefs) == nil)
        let ref = StudioReference(original)
        precondition(ref.resolve(local: [:], remote: [11: checked.remote!], scope: scope, defaults: prefs) != nil)
        precondition(ref.resolve(local: [:], remote: [11: changed.remote!], scope: scope, defaults: prefs) == nil)
        try Adjustments().store(second, defaults: prefs)
        precondition(Adjustments.stored(second, defaults: prefs) == Adjustments())
        let progress = ReplicaState.progressKey(item("scan", nil, video: true), scope: scope, defaults: prefs)
        prefs.set(47.0, forKey: progress)
        precondition(progress == ReplicaState.progressKey(item("scan", "a", video: true), scope: scope, defaults: prefs))
        precondition(progress != ReplicaState.progressKey(item("other", "b", video: true), scope: scope, defaults: prefs))
        let legacyScope = UUID(), legacy = item(nil, nil)
        let old = Adjustments.key(legacy, legacyScope, defaults: prefs)
        try edit.store(old, defaults: prefs)
        try EditHistory.save(edit, named: "原版本", photoKey: old, defaults: prefs)
        let migrated = Adjustments.key(checked, legacyScope, defaults: prefs)
        let history = try EditHistory.versions(migrated, defaults: prefs)
        precondition(migrated == old && history.count == 2)
        precondition(Adjustments.key(changed, legacyScope, defaults: prefs) != old)
        let digestScope = UUID()
        let digestKey = Adjustments.key(item(nil, "same"), digestScope, defaults: prefs)
        try edit.store(digestKey, defaults: prefs)
        precondition(Adjustments.key(checked, digestScope, defaults: prefs) == digestKey)
        precondition(Adjustments.key(original, digestScope, defaults: prefs) == digestKey)
        precondition(Adjustments.key(changed, digestScope, defaults: prefs) != digestKey)
        let legacyRef = StudioReference(legacy)
        precondition(legacyRef.resolve(local: [:], remote: [11: checked.remote!], scope: legacyScope, defaults: prefs) != nil)
        precondition(legacyRef.resolve(local: [:], remote: [11: changed.remote!], scope: legacyScope, defaults: prefs) == nil)
        print("Fingerprint backfill, legacy settings, named versions, progress, drafts and explicit reset passed")
    }

    private static func pixels() throws {
        let context = CIContext()
        let extent = CGRect(x: 0, y: 0, width: 80, height: 64)
        let gray = CIImage(color: .gray).cropped(to: extent)
        let red = CIImage(color: CIColor(red: 0.8, green: 0.2, blue: 0.1)).cropped(to: extent)
        func sample(_ image: CIImage, _ change: (inout Adjustments) -> Void) -> [Int] {
            var edit = Adjustments()
            change(&edit)
            var result = [UInt8](repeating: 0, count: 4)
            context.render(edit.tone(edit.straighten(image)), toBitmap: &result, rowBytes: 4,
                           bounds: CGRect(x: 5, y: 25, width: 1, height: 1), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            return result.map(Int.init)
        }
        let neutral = sample(gray) { _ in }
        let warm = sample(gray) { $0.warmth = 0.7 }
        let cool = sample(gray) { $0.warmth = -0.7 }
        let grayRed = sample(red) { $0.saturation = 0 }
        let vivid = sample(red) { $0.contrast = 1.3 }
        let plain = sample(red) { _ in }
        print("Rendered colors", neutral, warm, cool, grayRed, vivid, plain)
        precondition(warm[0] > warm[2] && cool[0] < cool[2])
        precondition(abs(grayRed[0] - grayRed[2]) <= 2 && vivid[0] - vivid[1] > plain[0] - plain[1])
        precondition(sample(gray) { $0.exposure = 0.5 }[0] > neutral[0])
        precondition(sample(gray) { $0.brightness = -0.4 }[0] < neutral[0])
        let stripe = red.cropped(to: CGRect(x: 0, y: 0, width: 10, height: 64)).composited(over: gray)
        let corrected = sample(stripe) { $0.vertical = 1; $0.horizontal = 0.8 }
        precondition(corrected[3] == 255 && corrected[0] - corrected[2] < plain[0] - plain[2])
    }

    private static func vault(_ root: URL) throws {
        let source = root.appending(path: "device-a"), target = root.appending(path: "device-b")
        let old = SymmetricKey(size: .bits256), new = SymmetricKey(size: .bits256)
        let album = try VaultAlbum.create("Private-234", in: source, key: old)
        let first = try VaultAlbum.catalog(in: source, key: old).albums
        precondition(first.count == 2 && first[1].name == "Private-234")
        let name = try Data(contentsOf: album.folder.appending(path: "album"))
        precondition(name.range(of: Data("Private-234".utf8)) == nil)
        let photo = Data("legacy-photo-231".utf8)
        let still = try AES.GCM.seal(photo, using: old).combined!
        try still.write(to: album.folder.appending(path: "old.sealed"))
        let raw = root.appending(path: "raw")
        let video = Data(repeating: 34, count: VaultArchive.chunk * 2) + Data("end".utf8)
        try video.write(to: raw)
        try VaultArchive.add(file: raw, movie: true, to: album, key: old)
        let clip = try album.files().first { $0.pathExtension == "clip" }!
        let encrypted = try Data(contentsOf: clip)
        precondition(encrypted.range(of: Data(repeating: 34, count: 1000)) == nil)
        let archive = root.appending(path: "album.lumina")
        let code = VaultArchive.recoveryCode()
        let marker = try VaultArchive.export(album, key: old, code: code, to: archive)
        let noExport = try VaultCheckpoint.read(album, key: old)
        precondition(noExport == nil)
        let before = try album.files()
        let audit = try VaultArchive.verify(archive, code: code.lowercased())
        let unchanged = try album.files()
        precondition(audit.photos == 1 && audit.movies == 1 && audit.bytes == photo.count + video.count)
        precondition(unchanged == before && audit.title == album.name && !FileManager.default.fileExists(atPath: target.path))
        try marker.record(album, key: old)
        let stamp = try VaultCheckpoint.read(album, key: old)!
        precondition(stamp.additions(before) == 0)
        let replaced = [before[0], album.folder.appending(path: "additional.image")]
        precondition(stamp.additions(replaced) == 1 && stamp.additions(Array(before.dropLast())) == 0)
        let checkpoint = try Data(contentsOf: album.folder.appending(path: ".backup-status"))
        precondition(checkpoint.range(of: Data("old.sealed".utf8)) == nil && checkpoint.range(of: Data(code.utf8)) == nil)
        do { _ = try VaultCheckpoint.read(album, key: new); preconditionFailure("accepted unrelated vault key") } catch {}
        print("Private backup: authenticated read-only dry run, encrypted export ledger and same-count additions passed")
        let broken = try VaultAlbum.create("Will be damaged", in: source, key: old)
        let metadata = broken.folder.appending(path: "album")
        try Data([9, 8, 7]).write(to: metadata)
        let healthy = try VaultAlbum.catalog(in: source, key: old)
        precondition(healthy.albums == first && healthy.unreadable == 1)
        let readable = try VaultArchive.image(album.folder.appending(path: "old.sealed"), key: old)
        precondition(readable == photo)
        do { _ = try VaultAlbum.catalog(in: source, key: new); preconditionFailure("accepted wrong key") }
        catch VaultFailure.catalog {}
        do { _ = try VaultArchive.restore(archive, code: code, into: source, key: new); preconditionFailure("mixed vault keys") }
        catch VaultFailure.catalog {}
        _ = try VaultArchive.restore(archive, code: code, into: source, key: old)
        let preserved = try Data(contentsOf: metadata)
        let afterRecovery = try VaultAlbum.catalog(in: source, key: old)
        precondition(preserved == Data([9, 8, 7]) && afterRecovery.unreadable == 1 && afterRecovery.albums.count == 3)
        let defaultRoot = root.appending(path: "default")
        try VaultAlbum.prepare(defaultRoot)
        try still.write(to: defaultRoot.appending(path: "photo.sealed"))
        do { _ = try VaultAlbum.catalog(in: defaultRoot, key: new); preconditionFailure("accepted wrong default key") }
        catch VaultFailure.catalog {}
        let defaultsOnly = try VaultAlbum.catalog(in: defaultRoot, key: old).albums
        precondition(defaultsOnly.count == 1)
        print("Damaged album isolated, healthy contents readable, wrong keys refused and damaged directory retained")
        let bytes = try Data(contentsOf: archive)
        precondition(bytes.range(of: photo) == nil && bytes.range(of: Data("Private-234".utf8)) == nil)
        func reject(_ data: Data, _ value: String) throws {
            let corrupted = root.appending(path: "invalid")
            try data.write(to: corrupted)
            do { _ = try VaultArchive.verify(corrupted, code: value); preconditionFailure("audit accepted bad backup") }
            catch {}
            do { _ = try VaultArchive.restore(corrupted, code: value, into: target, key: new); preconditionFailure("accepted bad backup") }
            catch {}
            let recovered = try VaultAlbum.catalog(in: target, key: new).albums
            precondition(recovered.count == 1)
            if FileManager.default.fileExists(atPath: target.path) {
                let contents = try FileManager.default.contentsOfDirectory(atPath: target.path)
                precondition(contents.isEmpty)
            }
        }
        try reject(bytes, VaultArchive.recoveryCode())
        try reject(bytes, "short")
        try reject(bytes.dropLast(2), code)
        try reject(bytes + Data([0]), code)
        var corrupt = bytes
        corrupt[VaultArchive.chunk] ^= 43
        try reject(corrupt, code)
        let restored = try VaultArchive.restore(archive, code: code.lowercased(), into: target, key: new)
        let items = try restored.files()
        precondition(items.count == 2)
        let decoded = try VaultArchive.image(items.first { $0.pathExtension == "image" }!, key: new)
        precondition(photo == decoded)
        let dest = root.appending(path: "video")
        let restoredClip = items.first { $0.pathExtension == "clip" }!
        try VaultArchive.extract(restoredClip, to: dest, key: new)
        let recovered = try Data(contentsOf: dest)
        precondition(video == recovered)
        // Streaming in-memory random-access decryption: zero temp files, cross-chunk seeks & tamper checks.
        let reader = try VaultArchive.VideoReader(file: restoredClip, key: new)
        precondition(reader.contentLength == Int64(video.count))
        let boundaryOffset = Int64(VaultArchive.chunk - 128)
        let span = try reader.read(offset: boundaryOffset, length: 512)
        precondition(span == video.subdata(in: Int(boundaryOffset)..<(Int(boundaryOffset) + 512)))
        let tailOffset = Int64(video.count - 77)
        let tail = try reader.read(offset: tailOffset, length: 200)
        precondition(tail == video.subdata(in: Int(tailOffset)..<video.count))
        let head = try reader.read(offset: 0, length: 64)
        precondition(head == video.subdata(in: 0..<64))
        reader.close()
        do { _ = try reader.read(offset: 0, length: 16); preconditionFailure("closed reader") } catch {}
        // Legacy .sealed video in-memory streaming + MP4 ftyp sniffing.
        var mp4Bytes = Data([0, 0, 0, 20]) + Data("ftypisom".utf8) + Data(repeating: 0x2A, count: 4096)
        let legacyFile = root.appending(path: "legacy.sealed")
        try AES.GCM.seal(mp4Bytes, using: new).combined!.write(to: legacyFile)
        let legacyReader = try VaultArchive.VideoReader(file: legacyFile, key: new)
        precondition(legacyReader.contentLength == Int64(mp4Bytes.count))
        precondition(legacyReader.contentType == "public.mpeg-4")
        let legacyHead = try legacyReader.read(offset: 4, length: 8)
        precondition(legacyHead == Data("ftypisom".utf8))
        legacyReader.close()
        mp4Bytes.removeAll()
        // Middle-chunk tampering must fail on random-access read of that chunk.
        let tamperedMid = root.appending(path: "tampered-mid.clip")
        var midBytes = try Data(contentsOf: restoredClip)
        midBytes[VaultArchive.chunk + 500] ^= 0xFF
        try midBytes.write(to: tamperedMid)
        let midReader = try VaultArchive.VideoReader(file: tamperedMid, key: new)
        do {
            _ = try midReader.read(offset: Int64(VaultArchive.chunk + 100), length: 64)
            preconditionFailure("tampered chunk")
        } catch {}
        midReader.close()
        let second = try VaultArchive.restore(archive, code: code, into: target, key: new)
        precondition(restored.folder != second.folder)
        var altered = encrypted
        altered[altered.count - 2] ^= 1
        try altered.write(to: clip)
        let playback = root.appending(path: "playback")
        do { try VaultArchive.extract(clip, to: playback, key: old); preconditionFailure("corrupted movie") } catch {}
        precondition(!FileManager.default.fileExists(atPath: playback.path))
        do { _ = try VaultArchive.VideoReader(file: clip, key: old); preconditionFailure("corrupted terminator") } catch {}
    }

    private static func rules() throws {
        let cal = Calendar(identifier: .gregorian)
        let now = cal.date(from: DateComponents(year: 2026, month: 3, day: 12, hour: 14))!
        var photos = (0..<31).map { i in
            LocalPhoto(id: String(i), date: now.addingTimeInterval(-Double(i) * 86400), modified: 14, video: i == 7,
                       live: false, duration: 0, favorite: i == 1, latitude: 31.23, longitude: 121.47, originalBytes: 100)
        }
        let rule = SmartRule(title: "Auto", search: SearchPreset(text: "收藏 照片"), recent: 7)
        precondition(rule.matches(photos, topics: [:], index: [:], now: now) == ["p:1"])
        photos[2].favorite = true
        precondition(rule.matches(photos, topics: [:], index: [:], now: now) == ["p:1","p:2"])
        precondition(rule.networkFilter["favoriteOnly"] == .flag(true))
        let remote = RemoteRules.Album(id: 1, name: "A", itemCount: 2, filter: rule.networkFilter)
        precondition(remote.query == ["type":"photo","favorite":"1","recentDays":"7"])
        let richRule = SmartRule(title: "Rich", search: SearchPreset(text: "杭州 合照 未加入相册 4星 RAW 待整理"))
        precondition(richRule.networkFilter["city"] == .text("杭州"))
        precondition(richRule.networkFilter["groupPhotosOnly"] == .flag(true))
        precondition(richRule.networkFilter["outsideAlbumsOnly"] == .flag(true))
        precondition(richRule.networkFilter["minRating"] == .integer(4))
        precondition(richRule.networkFilter["rawOnly"] == .flag(true))
        precondition(richRule.networkFilter["inboxOnly"] == .flag(true))
        let delNew = try JSONDecoder().decode(NASFolderDeleteResult.self, from: Data(#"{"trashedMediaCount":7,"removedDir":true}"#.utf8))
        let delOld = try JSONDecoder().decode(NASFolderDeleteResult.self, from: Data(#"{"deletedFolder":"a","trashedCount":3}"#.utf8))
        precondition(delNew.effectiveTrashedCount == 7 && delNew.removedDir == true && delOld.effectiveTrashedCount == 3)
        let plan = NASFolderDeletionPlan(libraryId: 1, folderPath: "A", scope: UUID(), planId: "preview", count: 7)
        precondition(plan.accepts(delNew) && !plan.accepts(delOld))
        precondition(plan.accepts(NASFolderDeleteResult(trashedMediaCount: 7, removedDir: false)))
        precondition(!plan.accepts(NASFolderDeleteResult(trashedMediaCount: 7)))
        precondition(!plan.accepts(NASFolderDeleteResult(trashedMediaCount: 8, removedDir: true)))
        let report = LibraryReport.local(photos, records: [:], threshold: 100)
        precondition(report.largeVideoIDs == ["p:7"] && report.years == ["2026"] && report.videos == 1)
        precondition(report.photos == 30 && report.measured == 31 && report.months.reduce(0) { $0 + $1.bytes } == 3100)
        precondition(report.cities().first?.count == 31 && report.cities().first?.city == "中国 · 上海")
        precondition(report.cities(in: "2025").isEmpty && report.visits.count == 31)
        precondition(CityIndex.lookup(0,0) == nil && CityIndex.lookup(500,500) == nil)
        let story = SmartStory(id: "s", title: "t", subtitle: "", items: photos.map { GalleryItem(local: $0) })
        let slides = story.selected(records: [:])
        precondition(slides.count == 24 && !slides.contains(where: \.video))
        var cut = StoryDraft(title: "New", slides: slides)
        precondition(cut.slides.map(\.id) == slides.map(\.id) && cut.duration == 72)
        cut.choose([slides[3],slides[3],slides[0],story.items[7]])
        cut.cover(slides[0].id)
        cut.seconds = 6
        cut.portrait = true
        precondition(cut.slides.map(\.id) == [slides[0].id,slides[3].id] && cut.duration == 12)
        precondition(cut.size.width == 1080 && cut.size.height == 1920)
    }

    private static func adjustments() throws {
        let name = "lumina-tests." + UUID().uuidString
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let old = #"{"turn":1,"exposure":0.6,"crop":0.9,"x":0.5,"y":0.5,"ratio":"方形","filter":"鲜明"}"#
        let base = try JSONDecoder().decode(Adjustments.self, from: Data(old.utf8))
        precondition(base.contrast == 1 && base.brightness == 0 && base.vertical == 0)
        precondition(base.cropRatio == .square && base.filterPreset == .vivid)
        let canonical = #"{"turn":1,"exposure":0.6,"crop":0.9,"x":0.5,"y":0.5,"ratio":"square","filter":"vivid"}"#
        let decodedCanonical = try JSONDecoder().decode(Adjustments.self, from: Data(canonical.utf8))
        precondition(decodedCanonical == base && decodedCanonical.cropRatio == .square && decodedCanonical.filterPreset == .vivid)
        let originLegacy = try JSONDecoder().decode(EditVersion.Origin.self, from: Data(#""手动调整""#.utf8))
        let originCanonical = try JSONDecoder().decode(EditVersion.Origin.self, from: Data(#""manual""#.utf8))
        precondition(originLegacy == .manual && originCanonical == .manual && originCanonical.canonicalID == "manual")
        precondition(StorySound(anyValue: "舒缓") == .calm && StorySound(anyValue: "calm") == .calm)
        precondition(StorySound(anyValue: "自选音频") == .custom && StorySound(anyValue: "custom") == .custom)
        precondition(ReviewKind(anyValue: "完全重复") == .exact && ReviewKind(anyValue: "exact") == .exact)
        var edit = base
        edit.warmth = 1
        edit.saturation = 0
        edit.brightness = 0.5
        edit.vertical = -0.3
        let rows = (0..<3).map { i in
            GalleryItem(local: LocalPhoto(id: "A\(i)", date: Date(), modified: 1, video: i == 2,
                                          live: false, duration: 0, favorite: false))
        }
        let batch = try BatchAdjustments.apply(edit, to: rows, scope: nil, framing: false, defaults: defaults)
        let first = Adjustments.key(rows[0], nil), second = Adjustments.key(rows[1], nil)
        let value = Adjustments.read(first, defaults: defaults)
        precondition(batch.count == 2 && value.crop == 1 && value.warmth == 1 && value.vertical == 0)
        try base.store(second, defaults: defaults)
        try batch.undo(defaults: defaults)
        precondition(Adjustments.read(first, defaults: defaults) == Adjustments() && Adjustments.read(second, defaults: defaults) == base)
        let both = try BatchAdjustments.apply(edit, to: rows, scope: nil, framing: true, defaults: defaults)
        precondition(both.count == 2 && Adjustments.read(first, defaults: defaults) == edit)
        try both.undo(defaults: defaults)
        let extent = CGRect(x: 0, y: 0, width: 120, height: 80)
        let frame = CIImage(color: .gray).cropped(to: extent)
        let adjusted = edit.tone(edit.straighten(frame))
        precondition(adjusted.extent == extent && CIContext().createCGImage(adjusted, from: extent) != nil)
    }
}
