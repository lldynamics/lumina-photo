import Foundation
import SQLite3
import Photos

@main struct SpaceReleaseFixtures {
    @MainActor private static func pairedReceipts() async throws {
        let decoder = JSONDecoder()
        let legacy = Data(#"{"ok":true,"syntheticOnly":false,"backupMounted":true}"#.utf8)
        let current = Data(#"{"ok":true,"syntheticOnly":false,"backupMounted":true,"pairingExpiresAt":1900000000000,"pairingExpiryWarningDays":90}"#.utf8)
        let oldReceiver = try decoder.decode(ServerStatus.self, from: legacy)
        let newReceiver = try decoder.decode(ServerStatus.self, from: current)
        precondition(oldReceiver.pairingExpiresAt == nil && newReceiver.pairingExpiresAt == 1_900_000_000_000)
        precondition(!oldReceiver.readyForRelease && !newReceiver.readyForRelease)
        let master = CredentialStore.loadToken()
        defer { CredentialStore.testToken = master }
        let owner = "0123456789abcdef0123456789abcdef"
        let signature = String(repeating: "c", count: 64)
        let target = String(repeating: "a", count: 64)
        let part = AssetPart(sha256: String(repeating: "b", count: 64), bytes: 13, role: "photo")
        let original = "d4f62accfcdb5423fd3ef07664af37878958446fcb2da1838288a4e95b60c40c"
        let collision = "db0e3195f92593c11c0610a1dfce5f541287b6d49e0bbe17347dde4a9be250cb"
        func accepts(_ id: String?, _ current: String?) -> Bool {
            PhotoReleasePlan.accepts(id, target: target, device: "ios-test", parts: [part], owner: current)
        }
        precondition(accepts(original, nil) && accepts(original, owner) && accepts(collision, owner))
        precondition(!accepts(nil, owner) && !accepts(collision, nil) && !accepts(collision, String(repeating: "d", count: 32)))
        precondition(NASClient().pairingOwner == nil)
        CredentialStore.testToken = "lb1.\(owner).iPad.\(signature)"
        precondition(NASClient().pairingOwner == owner)
        CredentialStore.testToken = "lb2.\(owner.uppercased()).iPhone.1700000000000.\(signature)"
        precondition(NASClient().pairingOwner == nil)
        CredentialStore.testToken = "lb2.\(owner).iPhone.1700000000000.\(signature)"
        let client = NASClient()
        precondition(client.pairingOwner == owner)
        let scope = client.scope(for: client.snapshot).key
        let id = "repaired"
        let db = TransferStore(url: URL(fileURLWithPath: CommandLine.arguments[1]).appending(path: "paired.sqlite"))
        let work = UploadModel(store: db)
        let rid = try PhotoReleasePlan.receiptID(target: "target", device: NASClient.deviceId, parts: [part], owner: owner)
        let asset = PHAsset(parts: [part])
        UploadModel.assets[id] = asset
        defer { UploadModel.assets[id] = nil }
        let receipt = Receipt(id: id, label: id, parts: [part], totalBytes: part.bytes, reused: false,
                              fromLocalCache: false, cleanupAllowedByAsset: true, backupVerified: false, serverEligible: false,
                              syntheticOnly: false, ingestStatus: "pending", receiptId: rid, createdAt: asset.creationDate,
                              isVideo: false, scope: scope, resourceCount: 1, pairingOwner: owner)
        let record = CachedSyncRecord(modificationTime: 123, albumPaths: [], favorite: false, syncedAt: Date(), receipt: receipt)
        try db.finish(id, endpoint: work.queueEndpoint, record: record)
        let saved = try db.cached(id, scope: scope)!
        precondition(saved.isFromPairing(owner) && !saved.isFromPairing(nil) && !saved.isFromPairing(String(repeating: "d", count: 32)))
        let refreshed = try await UploadModel.refreshReceiptWindow([saved.receipt], client: client, status: client.snapshot)
        precondition(refreshed[0].verifiedBackup && refreshed[0].releaseProofAt != nil)
        let scan = try await work.scanSpaceRelease(client: client, filter: .init())
        precondition(scan.candidates.map(\.id) == [id])
        let checked = try await work.verifySpaceRelease(client: client, scan: scan, selectedIDs: [id])
        precondition(checked.allPassed)
        let before = SystemPhotoRemoval.calls.count
        CredentialStore.testToken = "lb1.\(String(repeating: "d", count: 32)).iPad.\(signature)"
        let other = NASClient()
        let foreign = try await UploadModel.refreshReceiptWindow([saved.receipt], client: other, status: other.snapshot)
        precondition(!foreign[0].verifiedBackup && foreign[0].releaseProofAt == nil)
        do {
            _ = try await work.commitSpaceRelease(client: other, result: checked)
            preconditionFailure("An unrelated device accepted a pairing-specific receipt")
        } catch PhotoReleaseError.changed {}
        precondition(SystemPhotoRemoval.calls.count == before)
        CredentialStore.testToken = client.token
        _ = try await work.commitSpaceRelease(client: client, result: checked)
        precondition(SystemPhotoRemoval.calls.count == before + 1 && SystemPhotoRemoval.calls.last == [id])
        print("PASS receiver identity vectors, pairing ownership, refresh, scan, recheck and release")
    }

    @MainActor private static func cursorScan(_ seed: CachedSyncRecord) async throws {
        let url = URL(fileURLWithPath: CommandLine.arguments[1]).appending(path: "pages.sqlite")
        let db = TransferStore(url: url), client = NASClient(), work = UploadModel(store: db)
        let scope = client.scope(for: client.snapshot).key
        let original = UploadModel.assets
        defer { UploadModel.assets = original }
        let empty = try db.releaseCursor(scope: scope)
        try db.validateReleaseCursor(empty)
        precondition(empty.total == 0)
        var updates = [SpaceReleaseScanProgress]()
        _ = try await work.scanSpaceRelease(client: client, filter: .init()) { updates.append($0) }
        precondition(updates == [.connecting, .local(read: 0, checked: 0, total: 0, eligible: 0), .finishing])
        updates.removeAll()
        let ids = (0..<237).map { String(format: "test-%04d/L0/001", $0) }
        var record = seed
        record.receipt.fromLocalCache = false
        record.receipt.remoteChecked = true
        record.receipt.backupVerified = true
        record.receipt.serverEligible = true
        for (i, id) in ids.reversed().enumerated() {
            record.receipt.id = id
            try db.finish(id, endpoint: work.queueEndpoint, record: record)
            UploadModel.assets[id] = PHAsset(creationDate: seed.receipt.createdAt, parts: seed.receipt.parts)
            if i < 100 {
                var foreign = record
                foreign.receipt.scope = "other"
                try db.finish(id, endpoint: work.queueEndpoint, record: foreign)
            }
        }
        let exact = try db.releasePage(db.releaseCursor(scope: "other"))
        precondition(exact.records.count == 100 && exact.cursor.total == 100)
        try db.validateReleaseCursor(exact.cursor)
        let first = try db.releaseCursor(scope: scope)
        do { try db.validateReleaseCursor(first); preconditionFailure("accepted unfinished cursor") }
        catch TransferStore.ReleaseReadError.changed {}
        var current = first, found = [String]()
        for expected in [100, 100, 37] {
            let page = try db.releasePage(current)
            precondition(page.records.count == expected && page.records.allSatisfy {
                let receipt = $0.receipt
                return receipt.scope == scope && receipt.fromLocalCache && receipt.remoteChecked == false &&
                    !receipt.backupVerified && !receipt.serverEligible
            })
            found += page.records.map(\.receipt.id)
            current = page.cursor
        }
        precondition(found == ids)
        try db.validateReleaseCursor(current)
        let scan = try await work.scanSpaceRelease(client: client, filter: .init()) { updates.append($0) }
        precondition(updates == [
            .connecting, .local(read: 0, checked: 0, total: 237, eligible: 0),
            .local(read: 100, checked: 0, total: 237, eligible: 0),
            .local(read: 100, checked: 100, total: 237, eligible: 100),
            .local(read: 200, checked: 100, total: 237, eligible: 100),
            .local(read: 200, checked: 200, total: 237, eligible: 200),
            .local(read: 237, checked: 200, total: 237, eligible: 200),
            .local(read: 237, checked: 237, total: 237, eligible: 237),
            .precheck(done: 0, total: 237), .precheck(done: 237, total: 237),
            .receipts(done: 0, total: 1), .receipts(done: 1, total: 1), .finishing
        ])
        print("PASS scan progress: empty library, three pages, prechecks, deduplicated receipt and final validation")
        precondition(scan.scanned == ids.count && scan.candidates.map(\.id) == ids && scan.totalSkipped == 0)
        precondition(!work.running && work.galleryChanges.isEmpty && client.verified == 0 && SystemPhotoRemoval.calls.isEmpty)
        try db.validateReleaseCursor(current) // purely read-only, including NAS prechecks
        for stop in [SpaceReleaseScanProgress.precheck(done: 237, total: 237), .receipts(done: 1, total: 1)] {
            let requests = client.receiptBatchCalls
            let cancelled = Task { @MainActor in
                try await work.scanSpaceRelease(client: client, filter: .init()) { update in
                    if update == stop { withUnsafeCurrentTask { $0?.cancel() } }
                    precondition(update != .finishing)
                }
            }
            do { _ = try await cancelled.value; preconditionFailure("cancelled NAS scan produced a review") }
            catch is CancellationError {}
            if case .precheck = stop { precondition(client.receiptBatchCalls == requests) }
            precondition(!work.running && client.verified == 0 && SystemPhotoRemoval.calls.isEmpty)
        }
        print("PASS cancellation during prechecks and receipt lookup never produces a release list")
        let other = TransferStore(url: url)
        do { _ = try other.releasePage(first); preconditionFailure("foreign cursor accepted") }
        catch TransferStore.ReleaseReadError.changed {}
        let partial = try db.releasePage(first)
        record.receipt.label = "rewritten"
        try other.updateRecord(record)
        do { _ = try db.releasePage(partial.cursor); preconditionFailure("missed external replacement") }
        catch TransferStore.ReleaseReadError.changed {}
        for mutation in [100, ids.count] {
            do {
                _ = try await work.scanSpaceRelease(client: client, filter: .init()) { update in
                    if case let .local(read, checked, _, _) = update, read == checked, checked == mutation {
                        try! db.updateRecord(record)
                    }
                }
                preconditionFailure("scan published a stale page")
            } catch TransferStore.ReleaseReadError.changed {}
            precondition(!work.running && client.verified == 0 && SystemPhotoRemoval.calls.isEmpty)
        }
        try db.finish(ids[1], endpoint: work.queueEndpoint, record: record)
        do { _ = try db.releasePage(db.releaseCursor(scope: scope)); preconditionFailure("wrong asset accepted") }
        catch TransferStore.ReleaseReadError.invalid {}
        var handle: OpaquePointer?
        guard sqlite3_open(url.path, &handle) == SQLITE_OK else { throw QueueStorageError.unavailable }
        defer { sqlite3_close(handle) }
        guard sqlite3_exec(handle, "UPDATE records SET payload='broken' WHERE asset='test-0000/L0/001'", nil, nil, nil) == SQLITE_OK
        else { throw QueueStorageError.unavailable }
        do { _ = try await work.scanSpaceRelease(client: client, filter: .init()); preconditionFailure("damage ignored") }
        catch TransferStore.ReleaseReadError.invalid {}
        precondition(!work.running && work.galleryChanges.isEmpty && SystemPhotoRemoval.calls.isEmpty)
        print("PASS release cursor: 0/100/237 rows, scoped order, read-only scan, foreign owner, mutations, damaged and mismatched rows")
    }

    @MainActor private static func listUpdates(_ scan: SpaceReleaseScanResult) async {
        let state = SpaceReleaseSelection()
        await state.load(scan)
        func check() {
            let selected = scan.candidates.filter { state.selected.contains($0.id) }
            let totals = state.totals
            precondition(totals.count == state.selected.count && totals.bytes == selected.reduce(0) { $0 + $1.bytes })
            precondition(totals.photos == selected.filter { $0.mediaKind == .photo }.count)
            precondition(totals.live == selected.filter { $0.mediaKind == .livePhoto }.count)
            precondition(totals.videos == selected.filter { $0.mediaKind == .video }.count)
            precondition(state.videoIDs == Set(scan.candidates.filter { $0.mediaKind == .video }.map(\.id)))
        }
        for order in [SpaceReleaseSort.oldestFirst, .newestFirst, .largestFirst] {
            let prior = state.selected
            await state.reorder(order)
            let sorted = SpaceReleaseFilter(sort: order).sortCandidates(scan.candidates)
            precondition(state.ordered == sorted && prior == state.selected)
            for (i, item) in sorted.enumerated() {
                precondition(state.index(of: item.id) == i)
                state.toggle(item.id)
                check()
                precondition(state.ordered == sorted)
            }
        }
        state.toggle("absent")
        precondition(state.selected.isEmpty && state.index(of: "absent") == nil)
        state.select(state.videoIDs.union(["absent"]))
        check()
        precondition(state.selected == state.videoIDs)
        let cancelled = Task { await state.reorder(.oldestFirst) }
        cancelled.cancel()
        await cancelled.value
        precondition(state.ordered == scan.candidates)
        let stale = Task { await state.reorder(.newestFirst) }
        await Task.yield()
        state.refresh([])
        await stale.value
        precondition(state.ordered.isEmpty && state.selected.isEmpty && state.totals.count == 0)
        print("PASS candidate sorting, preview index, per-tap counts and bytes, cancelled sort and superseding scan")
    }

    @MainActor static func main() async throws {
        let queueURL = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("queue.sqlite")
        let store = TransferStore(url: queueURL)
        let work = UploadModel(store: store)
        let client = NASClient()
        if CommandLine.arguments.contains("--alternate") {
            client.base = URL(string: "https://synthetic-lan.local")!
            precondition(client.base.absoluteString != work.queueEndpoint)
        }
        // A matching transport URL must never override a different receiver identity.
        let other = NASClient()
        other.canonicalEndpoint = "https://other-receiver.invalid"
        do {
            _ = try await work.scanSpaceRelease(client: other, filter: SpaceReleaseFilter())
            preconditionFailure("Mismatched receiver accepted for space release")
        } catch PhotoReleaseError.changed {}
        print("PASS receiver identity guard and scan transport", client.base.absoluteString)
        let scope = client.scope(for: client.snapshot).key
        do {
            _ = try await work.scanSpaceRelease(client: client, filter: .init(), expectedScope: "changed-after-probe")
            preconditionFailure("A different target must be rejected before reading local release records")
        } catch PhotoReleaseError.changed {}

        let photo = AssetPart(sha256: String(repeating: "a", count: 64), bytes: 13, role: "photo")
        let live = [AssetPart(sha256: String(repeating: "b", count: 64), bytes: 11, role: "live-photo"),
                    AssetPart(sha256: String(repeating: "c", count: 64), bytes: 29, role: "live-video")]
        let smallVideo = AssetPart(sha256: String(repeating: "e", count: 64), bytes: 50_000_000, role: "video")
        let bigVideo = AssetPart(sha256: String(repeating: "f", count: 64), bytes: 150_000_000, role: "video")
        let nasMissingPart = AssetPart(sha256: String(repeating: "1", count: 64), bytes: 20, role: "photo")
        let pendingBackupPart = AssetPart(sha256: String(repeating: "2", count: 64), bytes: 25, role: "photo")
        let ingestPendingPart = AssetPart(sha256: String(repeating: "3", count: 64), bytes: 30, role: "photo")

        let key = try PhotoReleasePlan.receiptID(target: "target", device: NASClient.deviceId, parts: [photo])
        precondition(key == "af2c739485e54fbfb195ebed2cef44eeb9e42b5c4013a9972bc52d6089b6294b")

        let oldDate2023 = Date(timeIntervalSince1970: 1_685_000_000) // 2023
        let oldDate2022 = Date(timeIntervalSince1970: 1_650_000_000) // 2022

        func save(_ id: String, _ parts: [AssetPart] = [photo], isVideo: Bool = false, createdAt: Date? = oldDate2023,
                  favorite: Bool = false, changeReceipt: (inout Receipt) -> Void = { _ in },
                  changeAsset: (inout PHAsset) -> Void = { _ in }) throws {
            let hash = try PhotoReleasePlan.receiptID(target: "target", device: NASClient.deviceId, parts: parts)
            var receipt = Receipt(
                id: id, label: id, parts: parts, totalBytes: parts.reduce(0) { $0 + $1.bytes },
                reused: false, fromLocalCache: false, cleanupAllowedByAsset: true, backupVerified: false,
                serverEligible: false, syntheticOnly: false, ingestStatus: "pending", receiptId: hash,
                createdAt: createdAt, isVideo: isVideo, scope: scope, resourceCount: parts.count
            )
            changeReceipt(&receipt)
            let record = CachedSyncRecord(modificationTime: 123, albumPaths: [], favorite: favorite, syncedAt: Date(), receipt: receipt)
            try store.finish(id, endpoint: work.queueEndpoint, record: record)
            var asset = PHAsset(
                mediaType: isVideo ? .video : .image,
                isFavorite: favorite,
                creationDate: receipt.createdAt,
                duration: isVideo ? 42.5 : 0,
                parts: parts
            )
            if !isVideo && parts.count == 2 { asset.mediaSubtypes.insert(.photoLive) }
            changeAsset(&asset)
            UploadModel.assets[id] = asset
        }

        // Seed eligible items (photo, live photo, small video, big video)
        try save("first", [photo], createdAt: oldDate2022)
        try save("live", live, createdAt: oldDate2023)
        try save("clip-small", [smallVideo], isVideo: true, createdAt: oldDate2023)
        try save("clip-big", [bigVideo], isVideo: true, createdAt: oldDate2022)

        // Seed every Stage-1 skip reason
        try save("fav-photo", [photo], favorite: true)
        try save("recent", [photo], createdAt: Date())
        try save("undated", [photo], createdAt: nil)
        try save("synthetic", [photo], changeReceipt: { $0.syntheticOnly = true })
        try save("wrong-manifest", [photo], changeReceipt: { $0.receiptId = "another" })
        try save("incomplete", [photo], changeReceipt: { $0.resourceCount = 2 })
        try save("backup-only", [photo], changeReceipt: { $0.cleanupAllowedByAsset = false })
        let attached = [photo,
                        AssetPart(sha256: String(repeating: "4", count: 64), bytes: 15, role: "adjusted-photo"),
                        AssetPart(sha256: String(repeating: "5", count: 64), bytes: 7, role: "adjustment-data"),
                        AssetPart(sha256: String(repeating: "6", count: 64), bytes: 16, role: "sidecar")]
        try save("edit-attachment", attached, changeReceipt: { $0.cleanupAllowedByAsset = false })
        // Even a stale or incorrectly approved receipt cannot make an edited asset eligible.
        try save("edit-attachment-stale", attached, changeReceipt: {
            $0.cleanupAllowedByAsset = true
            $0.backupVerified = true
            $0.serverEligible = true
            $0.ingestStatus = "imported"
        })
        try save("hidden", [photo], changeAsset: { $0.isHidden = true })
        try save("burst", [photo], changeAsset: { $0.burstIdentifier = "burst-1" })
        try save("shared", [photo], changeAsset: { $0.sourceType = .shared })
        try save("edited", [photo], changeAsset: { $0.exact = false })
        try save("changed-mtime", [photo], changeAsset: { $0.modificationDate = Date(timeIntervalSince1970: 999) })
        try save("queued", [photo])
        work.libraryQueue["queued"] = .waiting
        try save("nas-missing", [nasMissingPart])
        client.missingPrimaryHashes.insert(nasMissingPart.sha256)
        try save("pending-backup", [pendingBackupPart])
        client.missingBackupHashes.insert(pendingBackupPart.sha256)
        try save("ingest-pending", [ingestPendingPart])
        let ingestPendingRID = try PhotoReleasePlan.receiptID(target: "target", device: NASClient.deviceId, parts: [ingestPendingPart])
        client.receiptStatusByID[ingestPendingRID] = "pending"

        // Seed Stage-2 only failures (pass Stage-1 metadata + precheck, fail local SHA-256)
        try save("cloud-only", [photo], changeAsset: { $0.readable = false })
        try save("hash-mismatch", [photo], changeAsset: { $0.parts[0].sha256 = String(repeating: "d", count: 64) })
        // Seed corrupted non-hex SHA-256 to ensure Stage-1 quarantines it before precheckBatch
        let badPart = AssetPart(sha256: "not-a-valid-sha256", bytes: 44, role: "photo")
        try save("bad-sha", [badPart])

        // 1. Test Stage 1 Scan: default filter (30d retention, keepFavorites=true, all media)
        let defaultFilter = SpaceReleaseFilter()
        var stages = [SpaceReleaseScanProgress]()
        let scan1 = try await work.scanSpaceRelease(client: client, filter: defaultFilter) { stages.append($0) }
        precondition(stages.contains(.local(read: 25, checked: 25, total: 25, eligible: 9)))
        precondition(stages.contains(.precheck(done: 9, total: 9)) && stages.last == .finishing)
        precondition(scan1.precheckUsed && client.precheckCalls == 1 && client.verified == 0)
        precondition(scan1.scanned == 25)
        precondition(!scan1.candidates.contains { $0.id.hasPrefix("edit-attachment") })
        // Candidates: clip-big (150MB), clip-small (50MB), live (40B), first (13B), cloud-only (13B), hash-mismatch (13B)
        precondition(scan1.candidates.count == 6)
        precondition(scan1.candidates[0].id == "clip-big" && scan1.candidates[1].id == "clip-small")
        let preview = SpaceReleaseSelection()
        await preview.load(scan1)
        let allCandidates = PhotoSpaceSummary(scan: scan1, totals: preview.totals)
        precondition(allCandidates.videoCount == 2 && allCandidates.liveCount == 1 && allCandidates.photoCount == 3)
        precondition(scan1.availableYears.contains(2022) && scan1.availableYears.contains(2023))

        let skipMap = Dictionary(uniqueKeysWithValues: scan1.skipBuckets.map { ($0.reason, $0.count) })
        precondition(skipMap[.favorite] == 1)
        precondition(skipMap[.withinRetention] == 1)
        precondition(skipMap[.unknownDate] == 1)
        precondition(skipMap[.syntheticReceipt] == 1)
        precondition(skipMap[.incompleteOrLegacyReceipt] == 3) // wrong-manifest + incomplete + bad-sha
        precondition(skipMap[.editedOrRaw] == 4) // backup-only, edited, two attachment receipts
        precondition(skipMap[.hidden] == 1)
        precondition(skipMap[.burst] == 1)
        precondition(skipMap[.sharedOrReadOnly] == 1)
        precondition(skipMap[.localMissingOrChanged] == 1)
        precondition(skipMap[.inUploadQueue] == 1)
        precondition(skipMap[.nasOriginalMissing] == 1)
        precondition(skipMap[.pendingIndependentBackup] == 1)
        precondition(skipMap[.ingestPendingOrFailed] == 1)
        print("PASS Stage-1 scan: photos + Live + videos, zero byte hashing, and all 14 Stage-1 skip buckets")
        try await cursorScan(scan1.candidates.first { $0.id == "first" }!.record)
        await listUpdates(scan1)

        // 2. Test media/size/year/favorite filters & legacy NAS precheck fallback
        let largeVideoScan = try await work.scanSpaceRelease(client: client, filter: .largeVideosPreset(minBytes: .mb100))
        precondition(largeVideoScan.candidates.map(\.id) == ["clip-big"])
        let racing = SpaceReleaseSelection()
        await racing.load(scan1)
        let replacement = Task { await racing.load(largeVideoScan) }
        await Task.yield()
        await racing.reorder(.oldestFirst)
        await replacement.value
        precondition(racing.ordered.map(\.id) == ["clip-big"] && racing.selected == ["clip-big"])
        precondition(racing.index(of: "clip-big") == 0 && racing.totals.bytes == 150_000_000)
        let favIncludedScan = try await work.scanSpaceRelease(
            client: client,
            filter: SpaceReleaseFilter(retention: .unlimited, keepFavorites: false, media: .photos, minBytes: .any, year: nil, sort: .oldestFirst)
        )
        precondition(favIncludedScan.candidates.contains(where: { $0.id == "fav-photo" }))
        precondition(favIncludedScan.candidates.contains(where: { $0.id == "recent" }))
        precondition(favIncludedScan.candidates.contains(where: { $0.id == "undated" }))
        precondition(favIncludedScan.candidates.allSatisfy { $0.mediaKind != .video })

        let choices = SpaceReleaseSelection()
        choices.refresh(scan1.candidates)
        precondition(choices.selected.count == 6)
        choices.toggle("first")
        choices.toggle("clip-big")
        choices.refresh([]) // cancelled scan
        precondition(choices.selected.isEmpty)
        choices.refresh(largeVideoScan.candidates)
        precondition(choices.selected.isEmpty)
        choices.select(["clip-big", "first"])
        precondition(choices.selected == ["clip-big"])
        choices.refresh(favIncludedScan.candidates)
        precondition(choices.selected.contains("fav-photo") && !choices.selected.contains("first"))
        choices.refresh(scan1.candidates)
        precondition(choices.selected == Set(scan1.candidates.map(\.id)).subtracting(["first"]))
        choices.refresh(largeVideoScan.candidates)
        choices.select([])
        choices.refresh(scan1.candidates)
        precondition(!choices.selected.contains("first") && !choices.selected.contains("clip-big"))
        choices.select(["clip-small"])
        choices.refresh(scan1.candidates.reversed())
        let onlySelected = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: choices.selected)
        precondition(onlySelected.allPassed && onlySelected.passed.map(\.id) == ["clip-small"])
        choices.toggle("first")
        choices.refresh(scan1.candidates)
        precondition(choices.selected == ["first","clip-small"])
        print("PASS manual exclusions across filters, bulk selection, cancelled rescans and full verification")

        // Legacy NAS receiver (no precheckSupported)
        client.snapshot.precheckSupported = false
        stages.removeAll()
        let legacyScan = try await work.scanSpaceRelease(client: client, filter: defaultFilter) { stages.append($0) }
        precondition(stages.suffix(2) == [.local(read: 25, checked: 25, total: 25, eligible: 9), .finishing])
        precondition(!legacyScan.precheckUsed)
        precondition(legacyScan.candidates.contains(where: { $0.id == "pending-backup" })) // deferred to Stage 2
        client.snapshot.precheckSupported = true
        print("PASS media/size/favorite/retention filters and legacy NAS precheck fallback")

        // 3. Test SpaceReleasePreferences safe semi-persistence
        let suiteName = "lumina.test.prefs.\(UUID().uuidString)"
        let testDefaults = UserDefaults(suiteName: suiteName)!
        defer { testDefaults.removePersistentDomain(forName: suiteName) }
        let initialPrefs = SpaceReleasePreferences.loadDefaultFilter(defaults: testDefaults)
        precondition(initialPrefs.retention == .days30 && initialPrefs.keepFavorites && initialPrefs.sort == .largestFirst)
        // Save 90d + oldestFirst + keepFavorites=false -> reload keeps 90d & oldestFirst, resets keepFavorites=true
        SpaceReleasePreferences.record(
            SpaceReleaseFilter(retention: .days90, keepFavorites: false, media: .videos, minBytes: .mb500, year: 2022, sort: .oldestFirst),
            defaults: testDefaults
        )
        let reloaded = SpaceReleasePreferences.loadDefaultFilter(defaults: testDefaults)
        precondition(reloaded.retention == .days90 && reloaded.keepFavorites && reloaded.media == .all && reloaded.minBytes == .any && reloaded.year == nil && reloaded.sort == .oldestFirst)
        // Setting unlimited MUST NOT overwrite saved 90d
        SpaceReleasePreferences.record(
            SpaceReleaseFilter(retention: .unlimited, keepFavorites: false, media: .all, minBytes: .any, year: nil, sort: .newestFirst),
            defaults: testDefaults
        )
        let afterUnlimited = SpaceReleasePreferences.loadDefaultFilter(defaults: testDefaults)
        precondition(afterUnlimited.retention == .days90 && afterUnlimited.keepFavorites && afterUnlimited.sort == .newestFirst)
        // External large video preset applies media & minBytes while keeping saved retention & sort
        let withPreset = SpaceReleasePreferences.loadDefaultFilter(preset: .largeVideosPreset(minBytes: .mb500), defaults: testDefaults)
        precondition(withPreset.retention == .days90 && withPreset.media == .videos && withPreset.minBytes == .mb500 && withPreset.keepFavorites)
        print("PASS SpaceReleasePreferences safe semi-persistence")

        // 4. Test verificationSlices byte-budgeted + large-video solo slicing
        let slices = UploadModel.verificationSlices(scan1.candidates, bytesOf: \.bytes)
        precondition(slices.count == 2 && slices[0].map(\.id) == ["clip-big"] && slices[1].count == 5)
        print("PASS byte-budgeted and large-video serial slicing")

        // 5. Test Stage-2 verification: 100% pass, partial pass (iCloud + hash mismatch), early pause & resume
        let cleanSelection: Set<String> = ["first", "live", "clip-small", "clip-big"]
        var samples = [SpaceReleaseVerifyProgress]()
        let fullPass = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: cleanSelection,
            progress: { samples.append($0) })
        precondition(fullPass.allPassed && !fullPass.stoppedEarly && fullPass.passed.count == 4 && fullPass.videoCount == 2 && fullPass.liveCount == 1 && fullPass.photoCount == 1)
        let start = samples[0].startedAt
        precondition(samples[0].estimate(at: start + .seconds(10)) == nil)
        let firstBatch = samples.first { $0.done == 1 }!
        precondition(firstBatch.verifiedThisRun == 150_000_000 && firstBatch.remainingBytes == 50_000_053)
        precondition(firstBatch.estimate(at: start + .milliseconds(500)) == nil)
        let estimate = firstBatch.estimate(at: start + .seconds(10))
        precondition(estimate?.bytesPerSecond == 15_000_000 && estimate?.seconds == 4)
        precondition(samples.last?.remainingBytes == 0 && samples.last?.estimate(at: start + .seconds(20)) == nil)
        var stopRequested = false
        client.onVerify = { stopRequested = true }
        let stopped = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: ["first"], shouldPause: { (stopRequested, false) }
        )
        client.onVerify = nil
        precondition(stopped.stoppedEarly && !stopped.allPassed && stopped.passed.count == 1)
        precondition(stopped.remainingIDs.isEmpty && SystemPhotoRemoval.calls.isEmpty)
        print("PASS byte-weighted speed and ETA, no estimate before sampling or after completion, late stop blocks auto-commit")

        // Partial pass with cloud-only and hash-mismatch selected
        let mixedSelection = Set(scan1.candidates.map(\.id))
        samples.removeAll()
        let partial = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: mixedSelection,
            progress: { samples.append($0) })
        precondition(!partial.allPassed && partial.passed.count == 4 && partial.skippedCount == 2)
        precondition(samples.last?.verifiedThisRun == fullPass.passedBytes && samples.last?.remainingBytes == 0)
        let stage2Skips = Dictionary(uniqueKeysWithValues: partial.skippedBuckets.map { ($0.reason, $0.count) })
        precondition(stage2Skips[.iCloudOnly] == 1 && stage2Skips[.hashMismatch] == 1)

        UploadModel.assets["first"]?.readFailed = true
        let broken = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: ["first"])
        precondition(!broken.allPassed && broken.skippedBuckets.first?.reason == .localReadFailed)
        UploadModel.assets["first"]?.readFailed = false

        let probe = NASClient()
        // The scan cursor deliberately marks its copies as cache-only. Keep the
        // original upload receipts separate to exercise both refresh paths.
        let scanRows = scan1.candidates.prefix(2).map { $0.record.receipt }
        let rows = try scanRows.map { try store.cached($0.id, scope: scope)!.receipt }
        precondition(scanRows.allSatisfy(\.fromLocalCache) && rows.allSatisfy { !$0.fromLocalCache })
        probe.receiptStatusByID[rows[0].receiptId!] = "pending"
        let refreshed = try await UploadModel.refreshReceiptWindow(rows, client: probe, status: probe.snapshot)
        precondition(probe.receiptBatchCalls == 1 && probe.verifyBatchCalls == 1)
        precondition(refreshed[0].ingestStatus == "pending" && !refreshed[0].serverEligible)
        precondition(refreshed[1].ingestStatus == "imported" && refreshed[1].serverEligible)
        precondition(probe.bindingCalls == 1 && refreshed[1].releaseProofAt != nil)
        let cached = try await UploadModel.refreshReceiptWindow([scanRows[1]], client: probe, status: probe.snapshot)
        precondition(cached[0].independentlyBacked && !cached[0].verifiedBackup && cached[0].releaseProofAt == nil)
        probe.catalogVerified = nil
        let legacy = try await UploadModel.refreshReceiptWindow(rows, client: probe, status: probe.snapshot)
        precondition(legacy.allSatisfy { !$0.serverEligible && $0.releaseProofAt == nil })
        probe.snapshot.exportEnabled = false
        probe.ingestStatus = "disabled"
        let receiveOnly = try await UploadModel.refreshReceiptWindow(rows, client: probe, status: probe.snapshot)
        precondition(receiveOnly[1].serverEligible)
        print("PASS batch receipt refresh uses fresh ingest states and local read errors remain distinct")

        // Mid-verification pause after first slice (clip-big), then resume remaining
        var slicesSeen = 0
        let paused = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: cleanSelection,
            shouldPause: {
                slicesSeen += 1
                return (slicesSeen > 1, true)
            }
        )
        precondition(paused.stoppedEarly && paused.pausedByBackground && paused.passed.map(\.id) == ["clip-big"] && paused.remainingIDs.count == 3)
        do {
            _ = try await work.verifySpaceRelease(
                client: client, scan: scan1, selectedIDs: cleanSelection.subtracting(["clip-big"]),
                resuming: paused
            )
            print("FAIL resume accepted a previously verified item outside the current selection")
            exit(1)
        } catch PhotoReleaseError.changed {}
        do {
            _ = try await work.verifySpaceRelease(client: client, scan: legacyScan, selectedIDs: cleanSelection, resuming: paused)
            preconditionFailure("must not resume a different review of the same queue")
        } catch PhotoReleaseError.changed {}
        do {
            _ = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: cleanSelection.union(["unknown"]))
            preconditionFailure("must not silently shrink a selection")
        } catch PhotoReleaseError.changed {}
        print("PASS paused verification refuses a different review, missing IDs and deselection")
        samples.removeAll()
        let resumed = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: cleanSelection,
            resuming: paused, progress: { samples.append($0) }
        )
        precondition(resumed.allPassed && resumed.passed.count == 4 && resumed.remainingIDs.isEmpty)
        precondition(samples[0].done == 1 && samples[0].verifiedThisRun == 0 && samples[0].remainingBytes == 50_000_053)
        precondition(samples[0].estimate(at: samples[0].startedAt + .seconds(120)) == nil)
        precondition(samples.last?.verifiedThisRun == 50_000_053 && samples.last?.remainingBytes == 0)

        // Resume after a skipped item in slice 1 must NOT re-hash or double-count skipped items
        // Force clip-big (slice 1 solo) to fail locally as iCloud-only, pause before slice 2, then resume
        UploadModel.assets["clip-big"]?.readable = false
        var skipPauseCount = 0
        let pausedWithSkip = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: ["clip-big", "first"],
            shouldPause: {
                skipPauseCount += 1
                return (skipPauseCount > 1, true)
            }
        )
        precondition(pausedWithSkip.stoppedEarly && pausedWithSkip.passed.isEmpty && pausedWithSkip.skippedCount == 1 && pausedWithSkip.remainingIDs == ["first"])
        do {
            _ = try await work.verifySpaceRelease(
                client: client, scan: scan1, selectedIDs: ["clip-big", "clip-small"],
                resuming: pausedWithSkip
            )
            print("FAIL resume accepted a replacement for an unverified item after a skip")
            exit(1)
        } catch PhotoReleaseError.changed {}
        var lastResumeProgress: SpaceReleaseVerifyProgress?
        let resumedWithSkip = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: ["clip-big", "first"],
            resuming: pausedWithSkip,
            progress: { lastResumeProgress = $0 }
        )
        precondition(!resumedWithSkip.stoppedEarly && !resumedWithSkip.allPassed)
        precondition(resumedWithSkip.passed.map(\.id) == ["first"] && resumedWithSkip.skippedCount == 1)
        precondition(lastResumeProgress?.done == 2 && lastResumeProgress?.total == 2)
        UploadModel.assets["clip-big"]?.readable = true

        // Custom sort order in Stage 2 (oldestFirst -> 2022 items before 2023 items)
        let oldestOrdered = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: cleanSelection, sort: .oldestFirst
        )
        precondition(oldestOrdered.allPassed && Set(oldestOrdered.passed.prefix(2).map(\.id)) == ["clip-big", "first"])

        // Zero-item selection must NOT report allPassed == true
        let emptyVerify = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: [])
        precondition(!emptyVerify.allPassed && emptyVerify.requestedCount == 0 && emptyVerify.passed.isEmpty)
        print("PASS Stage-2 batch verification: 100% pass, partial skips, skip-preserving resume, custom sort, zero guard")

        // 6. Test commitSpaceRelease safety guards (background, unmounted backup, exportEnabled flip, local edit)
        UIApplication.shared.applicationState = .background
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass)
            preconditionFailure("must refuse background delete")
        } catch PhotoReleaseError.background {}
        UIApplication.shared.applicationState = .active

        client.snapshot.backupMounted = false
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass)
            preconditionFailure("must refuse unmounted backup")
        } catch PhotoReleaseError.unavailable {}
        client.snapshot.backupMounted = true

        for key in [\ServerStatus.boundWritesSupported, \.targetBound, \.exportReady] {
            client.snapshot[keyPath: key] = nil
            do {
                _ = try await work.commitSpaceRelease(client: client, result: fullPass)
                preconditionFailure("missing receiver capability must block deletion")
            } catch PhotoReleaseError.unavailable {}
            client.snapshot[keyPath: key] = true
        }
        for proof in [nil, false] {
            client.catalogVerified = proof
            let denied = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: ["first"])
            precondition(denied.passed.isEmpty && denied.skippedBuckets.first?.reason == .ingestPendingOrFailed)
            do {
                _ = try await work.commitSpaceRelease(client: client, result: fullPass)
                preconditionFailure("historical import status must not replace fresh catalog proof")
            } catch PhotoReleaseError.changed {}
        }
        client.catalogVerified = true
        precondition(SystemPhotoRemoval.calls.isEmpty)

        client.snapshot.exportEnabled = false
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass)
            preconditionFailure("must refuse exportEnabled change")
        } catch PhotoReleaseError.changed {}
        client.snapshot.exportEnabled = true

        UploadModel.assets["clip-big"]?.modificationDate = Date()
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass)
            preconditionFailure("must refuse asset edited after verify")
        } catch PhotoReleaseError.changed {}
        UploadModel.assets["clip-big"]?.modificationDate = Date(timeIntervalSince1970: 123)
        precondition(SystemPhotoRemoval.calls.isEmpty)

        // Simulate a slow first verification request, without a ten-minute test sleep.
        let started = ContinuousClock.now
        var clock = started
        let batchesBeforeExpiry = client.verifyBatchCalls
        client.onVerify = { clock = started + .seconds(600) }
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass, now: { clock })
            preconditionFailure("must include the first verification request in the proof lifetime")
        } catch PhotoReleaseError.expired {}
        client.onVerify = nil
        precondition(client.verifyBatchCalls == batchesBeforeExpiry + 1)
        precondition(SystemPhotoRemoval.calls.isEmpty)
        print("PASS first verification request counts toward the 600-second proof limit and fails fast before later batches")

        // A mounted but changed backup must invalidate an already reviewed batch.
        client.missingBackupHashes.insert(photo.sha256)
        var confirmation = [SpaceReleaseCommitProgress]()
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass) { confirmation.append($0) }
            throw TransferError.wrongReceipt
        } catch PhotoReleaseError.changed {}
        precondition(confirmation == [.checkingTarget, .verifying(batch: 1, batches: 2, done: 0, total: 4),
                                      .verifying(batch: 2, batches: 2, done: 1, total: 4)])
        client.missingBackupHashes.removeAll()
        client.receiptStatusByID[key] = "failed"
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass)
            throw TransferError.wrongReceipt
        } catch PhotoReleaseError.changed {}
        client.receiptStatusByID.removeValue(forKey: key)
        precondition(SystemPhotoRemoval.calls.isEmpty)

        UploadModel.assets["first"]?.isFavorite = true
        confirmation.removeAll()
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass) { confirmation.append($0) }
            preconditionFailure("favorite added during review was not protected")
        } catch PhotoReleaseError.changed {}
        UploadModel.assets["first"]?.isFavorite = false
        precondition(confirmation.last == .checkingOriginals(count: 4) && SystemPhotoRemoval.calls.isEmpty)
        work.results = fullPass.passed.map { $0.record.receipt }

        // Abort the third manifest write. The transaction must roll back and no
        // Photos prompt may be issued until the complete list can be read back.
        let recoveryScope = try TransferStore.RecoveryScope(receiver: scope, device: NASClient.deviceId, token: client.token)
        var probeDB: OpaquePointer?
        precondition(sqlite3_open(queueURL.path, &probeDB) == SQLITE_OK)
        defer { sqlite3_close(probeDB) }
        let abortIndex = """
            CREATE TRIGGER fail_manifest BEFORE INSERT ON recovery_receipts
            WHEN (SELECT COUNT(*) FROM recovery_receipts) = 2
            BEGIN SELECT RAISE(ABORT, 'test index unavailable'); END;
            """
        precondition(sqlite3_exec(probeDB, abortIndex, nil, nil, nil) == SQLITE_OK)
        confirmation.removeAll()
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass) { confirmation.append($0) }
            preconditionFailure("release authorized without durable recovery manifests")
        } catch QueueStorageError.unavailable {}
        let aborted = try store.recoveryPage(scope: recoveryScope, after: nil)
        precondition(aborted.receipts.isEmpty && aborted.invalid == 0 && SystemPhotoRemoval.calls.isEmpty)
        precondition(confirmation.last == .checkingOriginals(count: 4) && work.results.count == 4)
        precondition(sqlite3_exec(probeDB, "DROP TRIGGER fail_manifest", nil, nil, nil) == SQLITE_OK)

        SystemPhotoRemoval.cancel = true
        confirmation.removeAll()
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass) { confirmation.append($0) }
            preconditionFailure("system cancellation was ignored")
        } catch is CancellationError {}
        SystemPhotoRemoval.cancel = false
        precondition(confirmation.last == .systemConfirmation(count: 4) && !work.running)
        precondition(SystemPhotoRemoval.calls.isEmpty && work.results.count == 4)
        let beforePrompt = try TransferStore(url: queueURL).recoveryPage(scope: recoveryScope, after: nil)
        precondition(beforePrompt.receipts.count == 4 && beforePrompt.invalid == 0)
        let stillPresent = try store.cachedBatch(Array(cleanSelection), scope: scope)
        precondition(stillPresent.count == 4)
        print("PASS newly protected favorite and system cancellation preserve originals and receipts")

        // Commit exact passed set (photo + live + 2 videos)
        confirmation.removeAll()
        let committedPlan = try await work.commitSpaceRelease(client: client, result: fullPass) { confirmation.append($0) }
        precondition(confirmation == [
            .checkingTarget, .verifying(batch: 1, batches: 2, done: 0, total: 4),
            .verifying(batch: 2, batches: 2, done: 1, total: 4), .checkingOriginals(count: 4),
            .systemConfirmation(count: 4), .refreshing
        ])
        print("PASS final progress: two actual batches, changed backup stops before confirmation, exact removal set")
        precondition(committedPlan.items.count == 4 && committedPlan.videoCount == 2 && committedPlan.liveCount == 1 && committedPlan.photoCount == 1)
        precondition(SystemPhotoRemoval.calls.count == 1 && Set(SystemPhotoRemoval.calls[0]) == cleanSelection)
        precondition(SystemPhotoRemoval.lastBatch.filter(\.video).count == 2)
        precondition(SystemPhotoRemoval.lastBatch.filter(\.live).count == 1)
        precondition(work.results.isEmpty && work.message.contains("1 张照片、1 张实况、2 段视频"))
        for id in cleanSelection {
            let remaining = try store.cached(id, scope: scope)
            precondition(remaining == nil)
        }
        let remainingCount = try store.count(scope: scope)
        precondition(work.cachedCount == remainingCount)
        precondition(work.galleryChanges.reloadReceipts)
        let preserved = try TransferStore(url: queueURL).recoveryPage(scope: recoveryScope, after: nil)
        precondition(preserved.receipts.count == 4 && preserved.invalid == 0 && preserved.cursor == nil)
        for candidate in fullPass.passed {
            let source = candidate.record.receipt
            let matches = preserved.receipts.filter { $0.receiptId == source.receiptId && $0.label == source.label }
            precondition(matches.count == 1 && matches[0].parts == source.parts && matches[0].hasCompleteInventory)
            precondition(!matches[0].cleanupAllowedByAsset && !matches[0].verifiedBackup)
        }
        do {
            _ = try await work.releaseReceipts(preserved.receipts, client: client, keepRecent: true)
            preconditionFailure("recovery-only manifest authorized a second removal")
        } catch PhotoReleaseError.changed {}
        print("PASS commitSpaceRelease safety guards, SQLite record cleanup, and multi-media deletion (photos + Live + videos)")

        try save("receipt-screen", [photo], changeReceipt: {
            $0.serverEligible = true; $0.backupVerified = true; $0.ingestStatus = "imported"
        })
        let row = try store.cached("receipt-screen", scope: scope)!.receipt
        var stale = row
        stale.receiptId = "unexpected"
        do {
            _ = try await work.releaseReceipts([stale], client: client, keepRecent: true)
            preconditionFailure("stale selection")
        } catch PhotoReleaseError.changed {}
        precondition(SystemPhotoRemoval.calls.count == 1)
        _ = try await work.releaseReceipts([row], client: client, keepRecent: true)
        precondition(SystemPhotoRemoval.calls.count == 2 && SystemPhotoRemoval.calls.last == ["receipt-screen"])

        try save("refresh-failed", [photo], changeReceipt: {
            $0.serverEligible = true; $0.backupVerified = true; $0.ingestStatus = "imported"
        })
        let refreshRow = try store.cached("refresh-failed", scope: scope)!.receipt
        let abortRefresh = """
            CREATE TRIGGER fail_refresh BEFORE DELETE ON records
            BEGIN SELECT RAISE(ABORT, 'test cache unavailable'); END;
            """
        precondition(sqlite3_exec(probeDB, abortRefresh, nil, nil, nil) == SQLITE_OK)
        let afterFailure = try await work.releaseReceipts([refreshRow], client: client, keepRecent: true)
        precondition(sqlite3_exec(probeDB, "DROP TRIGGER fail_refresh", nil, nil, nil) == SQLITE_OK)
        precondition(SystemPhotoRemoval.calls.count == 3 && SystemPhotoRemoval.calls.last == ["refresh-failed"])
        precondition(afterFailure.cacheRefreshFailed && PhotoSpaceSummary(afterFailure, stage: .finished).detail.contains("增量缓存"))
        let recoveryAfterFailure = try TransferStore(url: queueURL).recoveryPage(scope: recoveryScope, after: nil)
        precondition(recoveryAfterFailure.receipts.count == 6 && recoveryAfterFailure.receipts.first?.label == "refresh-failed")
        print("PASS manifest rollback before confirmation, durable sampling after cancellation/release, distinct duplicate labels and cache failure warning")

        // 7. Test PhotoSpaceSummary titles, breakdowns, and states
        let mixedFinished = PhotoSpaceSummary(committedPlan, stage: .finished)
        precondition(mixedFinished.moved && mixedFinished.title.contains("4 项原件"))
        precondition(mixedFinished.photoCount == 1 && mixedFinished.liveCount == 1 && mixedFinished.videoCount == 2)
        precondition(mixedFinished.actualStatus == "无法单独测量" && mixedFinished.detail.contains("NAS 原件已保留"))

        let videoOnlyPlan = PhotoReleasePlan(
            scanned: 1, items: [fullPass.passed[0].record],
            photoCount: 0, liveCount: 0, videoCount: 1, skipBuckets: []
        )
        let videoSummary = PhotoSpaceSummary(videoOnlyPlan, stage: .finished)
        precondition(videoSummary.moved && videoSummary.title == "已将 1 段视频移入「最近删除」")

        let emptyPlan = PhotoReleasePlan(scanned: 5, items: [], photoCount: 0, liveCount: 0, videoCount: 0, skipBuckets: [])
        let emptyPreview = PhotoSpaceSummary(emptyPlan, stage: .preview)
        precondition(emptyPreview.skipped == 5)
        precondition(!emptyPreview.moved && emptyPreview.actualStatus == "未移除原件" && emptyPreview.title == "暂无可释放的原件")

        preview.select(["clip-big"])
        let scanPreview = PhotoSpaceSummary(scan: scan1, totals: preview.totals)
        precondition(scanPreview.count == 1 && scanPreview.totalMatchedCount == 6 && scanPreview.title.contains("1 段视频"))
        precondition(scanPreview.detail.contains("已选 1 / 6"))
        print("PASS PhotoSpaceSummary photo/live/video breakdown, selection counts, and states")

        // 8. Test network/auth errors are never swallowed during Stage 2
        client.offline = true
        do {
            _ = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: ["first"])
            preconditionFailure("offline error must propagate")
        } catch is URLError {}
        client.offline = false
        precondition(!work.running && !UIApplication.shared.isIdleTimerDisabled)
        print("PASS fatal network errors propagate without false skipping")
        try await pairedReceipts()
    }
}
