import Foundation

// No photo library, account or network access. Only the final device removal is a spy.
enum TransferError: Error {
    case permission, wrongReceipt, ingestFailed, rejected(Int)
    case unavailable, unsupported, inaccessibleAsset, changedAsset
    case rateLimited, insufficientStorage, changedTarget, invalidServer
}
enum Authorization { case authorized, limited, denied }
enum Access { case readWrite }
@MainActor enum PHPhotoLibrary {
    static var access = Authorization.authorized
    static func authorizationStatus(for: Access) -> Authorization { access }
}
@MainActor final class UIApplication {
    enum State { case active, background }
    static let shared = UIApplication()
    var applicationState = State.active
    var isIdleTimerDisabled = false
}
enum CredentialStore {
    static func loadEndpoint() -> String { "https://synthetic.invalid" }
    static func loadToken() -> String { "test-device-credential" }
}
struct PHAsset {
    enum Source { case typeUserLibrary, shared }
    enum Media { case image, video }
    enum Subtype { case photoLive }
    enum Operation { case delete }
    var mediaType = Media.image, sourceType = Source.typeUserLibrary
    var isHidden = false, isFavorite = false, readable = true, exact = true, deletable = true
    var burstIdentifier: String?
    var creationDate: Date? = Date(timeIntervalSince1970: 10)
    var modificationDate: Date? = Date(timeIntervalSince1970: 123)
    var mediaSubtypes = Set<Subtype>()
    var duration = 0.0
    var parts: [AssetPart]
    func canPerform(_ operation: Operation) -> Bool { deletable }
}
struct LocalPhoto {
    let id: String, date: Date, modified: TimeInterval?, video: Bool, live: Bool, duration: Double, favorite: Bool
}
@MainActor enum SystemPhotoRemoval {
    static var calls = [[String]]()
    static var lastBatch = [LocalPhoto]()
    static var cancel = false
    static func delete(_ local: [LocalPhoto]) async throws {
        precondition(!local.isEmpty)
        if cancel { throw CancellationError() }
        calls.append(local.map(\.id))
        lastBatch = local
    }
}
@MainActor final class NASClient {
    static let deviceId = "test-device"
    let base = URL(string: CredentialStore.loadEndpoint())!
    let token = CredentialStore.loadToken()
    var snapshot = ServerStatus(
        ok: true, syntheticOnly: false, backupMounted: true, exportEnabled: true,
        serverId: "server", targetId: "target",
        verifyBatchSupported: true, precheckSupported: true, receiptBatchSupported: true
    )
    var ingestStatus = "imported"
    var receiptStatusByID = [String: String]()
    var missing: String?
    var missingPrimaryHashes = Set<String>()
    var missingBackupHashes = Set<String>()
    var eligible = true, synthetic = false, offline = false, truncated = false
    var onVerify: (() -> Void)?
    var verified = 0
    var precheckCalls = 0
    var verifyBatchCalls = 0
    var receiptBatchCalls = 0

    func scope(for status: ServerStatus) -> TransferScope {
        TransferScope(endpoint: base.absoluteString, serverId: status.serverId, targetId: status.targetId)
    }
    func fetchStatus() async throws -> ServerStatus { snapshot }
    func fetchReceipt(_ id: String) async throws -> NASClient { self }

    func fetchReceiptStatuses(_ ids: [String], supported: Bool) async throws -> [String: String] {
        if offline { throw URLError(.networkConnectionLost) }
        receiptBatchCalls += 1
        var out = [String: String]()
        for id in ids {
            if let custom = receiptStatusByID[id] {
                if !custom.isEmpty { out[id] = custom }
            } else {
                out[id] = ingestStatus
            }
        }
        return out
    }

    func precheckBatch(_ groups: [[AssetPart]], supported: Bool) async throws -> [PrecheckVerdict]? {
        guard supported else { return nil }
        if offline { throw URLError(.networkConnectionLost) }
        precheckCalls += 1
        return groups.map { parts in
            let items = parts.map { part in
                let present = !missingPrimaryHashes.contains(part.sha256)
                let backed = present && part.role != missing && !missingBackupHashes.contains(part.sha256)
                return PrecheckVerdict.Item(sha256: part.sha256, role: part.role, present: present, backed: backed)
            }
            let complete = items.allSatisfy(\.present)
            let backupPresent = complete && items.allSatisfy(\.backed)
            return PrecheckVerdict(
                items: items, complete: complete, backupPresent: backupPresent,
                syntheticOnly: synthetic, cleanupRoleEligible: eligible && !synthetic
            )
        }
    }

    func verify(_ parts: [AssetPart]) async throws -> Verdict {
        if offline { throw URLError(.networkConnectionLost) }
        verified += 1
        onVerify?()
        let items: [Verdict.Item] = truncated ? [] : parts.map { part in
            let present = !missingPrimaryHashes.contains(part.sha256)
            let backed = present && part.role != missing && !missingBackupHashes.contains(part.sha256)
            return Verdict.Item(sha256: part.sha256, role: part.role, present: present, backed: backed)
        }
        let complete = !items.isEmpty && items.allSatisfy(\.present)
        let backupVerified = complete && items.allSatisfy(\.backed)
        return Verdict(items: items, complete: complete, backupVerified: backupVerified,
                       syntheticOnly: synthetic, cleanupEligible: eligible)
    }

    func verifyBatch(_ groups: [[AssetPart]], supported: Bool) async throws -> [Verdict] {
        verifyBatchCalls += 1
        var out = [Verdict]()
        for group in groups {
            out.append(try await verify(group))
        }
        return out
    }
}
@MainActor final class UploadModel {
    var keepScreenAwake = true
    var running = false, preparingQueue = false, preflighting = false, restoreFailed = false
    let store: TransferStore
    var queueGeneration = UUID(), queueEndpoint = CredentialStore.loadEndpoint()
    var results = [Receipt](), message = ""
    var libraryQueue = [String: QueueState](), workers = [String: Bool]()
    static var assets = [String: PHAsset]()
    init(store: TransferStore) { self.store = store }
    static func asset(_ id: String) throws -> PHAsset {
        guard let asset = assets[id] else { throw TransferError.inaccessibleAsset }
        return asset
    }
    static func fetchAssets(ids: [String]) -> [String: PHAsset] {
        var out = [String: PHAsset]()
        for id in ids { if let asset = assets[id] { out[id] = asset } }
        return out
    }
    static func supportedResources(_ asset: PHAsset, requireExactCleanupPolicy: Bool) throws -> Bool {
        guard requireExactCleanupPolicy && asset.exact else { throw TransferError.unsupported }
        return true
    }
    struct Item { let part: AssetPart }
    static func stage(_ asset: PHAsset, allowNetwork: Bool, requireExactCleanupPolicy: Bool, hashOnly: Bool)
        async throws -> (dir: URL, cleanupAllowed: Bool, items: [Item]) {
        precondition(!allowNetwork && requireExactCleanupPolicy && hashOnly)
        guard asset.readable else { throw TransferError.unavailable }
        let dir = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        return (dir, asset.exact, asset.parts.map(Item.init))
    }
    func refreshLibrary(requestAccess: Bool) async { precondition(!requestAccess) }
    func rebuildIndexes() {}
}

@main struct SpaceReleaseFixtures {
    @MainActor static func main() async throws {
        let store = TransferStore(url: URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("queue.sqlite"))
        let work = UploadModel(store: store)
        let client = NASClient()
        let scope = client.scope(for: client.snapshot).key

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
        let scan1 = try await work.scanSpaceRelease(client: client, filter: defaultFilter)
        precondition(scan1.precheckUsed && client.precheckCalls == 1 && client.verified == 0)
        precondition(scan1.scanned == 23)
        // Candidates: clip-big (150MB), clip-small (50MB), live (40B), first (13B), cloud-only (13B), hash-mismatch (13B)
        precondition(scan1.candidates.count == 6)
        precondition(scan1.candidates[0].id == "clip-big" && scan1.candidates[1].id == "clip-small")
        let allCandidates = PhotoSpaceSummary(scan: scan1, selectedIDs: Set(scan1.candidates.map(\.id)))
        precondition(allCandidates.videoCount == 2 && allCandidates.liveCount == 1 && allCandidates.photoCount == 3)
        precondition(scan1.availableYears.contains(2022) && scan1.availableYears.contains(2023))

        let skipMap = Dictionary(uniqueKeysWithValues: scan1.skipBuckets.map { ($0.reason, $0.count) })
        precondition(skipMap[.favorite] == 1)
        precondition(skipMap[.withinRetention] == 1)
        precondition(skipMap[.unknownDate] == 1)
        precondition(skipMap[.syntheticReceipt] == 1)
        precondition(skipMap[.incompleteOrLegacyReceipt] == 3) // wrong-manifest + incomplete + bad-sha
        precondition(skipMap[.editedOrRaw] == 2) // backup-only + edited
        precondition(skipMap[.hidden] == 1)
        precondition(skipMap[.burst] == 1)
        precondition(skipMap[.sharedOrReadOnly] == 1)
        precondition(skipMap[.localMissingOrChanged] == 1)
        precondition(skipMap[.inUploadQueue] == 1)
        precondition(skipMap[.nasOriginalMissing] == 1)
        precondition(skipMap[.pendingIndependentBackup] == 1)
        precondition(skipMap[.ingestPendingOrFailed] == 1)
        print("PASS Stage-1 scan: photos + Live + videos, zero byte hashing, and all 14 Stage-1 skip buckets")

        // 2. Test media/size/year/favorite filters & legacy NAS precheck fallback
        let largeVideoScan = try await work.scanSpaceRelease(client: client, filter: .largeVideosPreset(minBytes: .mb100))
        precondition(largeVideoScan.candidates.map(\.id) == ["clip-big"])
        let favIncludedScan = try await work.scanSpaceRelease(
            client: client,
            filter: SpaceReleaseFilter(retention: .unlimited, keepFavorites: false, media: .photos, minBytes: .any, year: nil, sort: .oldestFirst)
        )
        precondition(favIncludedScan.candidates.contains(where: { $0.id == "fav-photo" }))
        precondition(favIncludedScan.candidates.contains(where: { $0.id == "recent" }))
        precondition(favIncludedScan.candidates.contains(where: { $0.id == "undated" }))
        precondition(favIncludedScan.candidates.allSatisfy { $0.mediaKind != .video })

        var choices = SpaceReleaseSelection()
        choices.refresh(scan1.candidates)
        precondition(choices.selected.count == 6)
        choices.toggle("first")
        choices.toggle("clip-big")
        choices.refresh([]) // cancelled scan
        precondition(choices.selected.isEmpty)
        choices.refresh(largeVideoScan.candidates)
        precondition(choices.selected.isEmpty)
        choices.select(["clip-big", "first"], in: largeVideoScan.candidates)
        precondition(choices.selected == ["clip-big"])
        choices.refresh(favIncludedScan.candidates)
        precondition(choices.selected.contains("fav-photo") && !choices.selected.contains("first"))
        choices.refresh(scan1.candidates)
        precondition(choices.selected == Set(scan1.candidates.map(\.id)).subtracting(["first"]))
        choices.select([], in: largeVideoScan.candidates)
        choices.refresh(scan1.candidates)
        precondition(!choices.selected.contains("first") && !choices.selected.contains("clip-big"))
        choices.select(["clip-small"], in: scan1.candidates)
        choices.refresh(scan1.candidates.reversed())
        let onlySelected = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: choices.selected)
        precondition(onlySelected.allPassed && onlySelected.passed.map(\.id) == ["clip-small"])
        choices.toggle("first")
        choices.refresh(scan1.candidates)
        precondition(choices.selected == ["first","clip-small"])
        print("PASS manual exclusions across filters, bulk selection, cancelled rescans and full verification")

        // Legacy NAS receiver (no precheckSupported)
        client.snapshot.precheckSupported = false
        let legacyScan = try await work.scanSpaceRelease(client: client, filter: defaultFilter)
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
        let fullPass = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: cleanSelection)
        precondition(fullPass.allPassed && !fullPass.stoppedEarly && fullPass.passed.count == 4 && fullPass.videoCount == 2 && fullPass.liveCount == 1 && fullPass.photoCount == 1)

        // Partial pass with cloud-only and hash-mismatch selected
        let mixedSelection = Set(scan1.candidates.map(\.id))
        let partial = try await work.verifySpaceRelease(client: client, scan: scan1, selectedIDs: mixedSelection)
        precondition(!partial.allPassed && partial.passed.count == 4 && partial.skippedCount == 2)
        let stage2Skips = Dictionary(uniqueKeysWithValues: partial.skippedBuckets.map { ($0.reason, $0.count) })
        precondition(stage2Skips[.iCloudOnly] == 1 && stage2Skips[.hashMismatch] == 1)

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
                priorPassed: paused.passed, priorSkipped: paused.skippedBuckets,
                priorRemainingIDs: paused.remainingIDs
            )
            print("FAIL resume accepted a previously verified item outside the current selection")
            exit(1)
        } catch PhotoReleaseError.changed {}
        print("PASS paused verification refuses stale results after deselection")
        let resumed = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: cleanSelection,
            priorPassed: paused.passed, priorSkipped: paused.skippedBuckets,
            priorRemainingIDs: paused.remainingIDs
        )
        precondition(resumed.allPassed && resumed.passed.count == 4 && resumed.remainingIDs.isEmpty)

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
        var lastResumeProgress: SpaceReleaseVerifyProgress?
        let resumedWithSkip = try await work.verifySpaceRelease(
            client: client, scan: scan1, selectedIDs: ["clip-big", "first"],
            priorPassed: pausedWithSkip.passed, priorSkipped: pausedWithSkip.skippedBuckets,
            priorRemainingIDs: pausedWithSkip.remainingIDs,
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

        // A mounted but changed backup must invalidate an already reviewed batch.
        client.missingBackupHashes.insert(photo.sha256)
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass)
            throw TransferError.wrongReceipt
        } catch PhotoReleaseError.changed {}
        client.missingBackupHashes.removeAll()
        client.receiptStatusByID[key] = "failed"
        do {
            _ = try await work.commitSpaceRelease(client: client, result: fullPass)
            throw TransferError.wrongReceipt
        } catch PhotoReleaseError.changed {}
        client.receiptStatusByID.removeValue(forKey: key)
        precondition(SystemPhotoRemoval.calls.isEmpty)

        // Commit exact passed set (photo + live + 2 videos)
        work.results = fullPass.passed.map { $0.record.receipt }
        let committedPlan = try await work.commitSpaceRelease(client: client, result: fullPass)
        precondition(committedPlan.items.count == 4 && committedPlan.videoCount == 2 && committedPlan.liveCount == 1 && committedPlan.photoCount == 1)
        precondition(SystemPhotoRemoval.calls.count == 1 && Set(SystemPhotoRemoval.calls[0]) == cleanSelection)
        precondition(SystemPhotoRemoval.lastBatch.filter(\.video).count == 2)
        precondition(SystemPhotoRemoval.lastBatch.filter(\.live).count == 1)
        precondition(work.results.isEmpty && work.message.contains("1 张照片、1 张实况、2 段视频"))
        print("PASS commitSpaceRelease safety guards and multi-media deletion (photos + Live + videos)")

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

        let scanPreview = PhotoSpaceSummary(scan: scan1, selectedIDs: ["clip-big"])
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
    }
}
