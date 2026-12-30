import Combine
import Foundation
import Photos
import UniformTypeIdentifiers
import XCTest
@testable import LuminaCore

final class BackupRegressionTests: XCTestCase {
    func testBackgroundPowerAndThermalEventsReachMainQueueBeforeObserversRun() {
        let center = NotificationCenter()
        for name in [Notification.Name.NSProcessInfoPowerStateDidChange, ProcessInfo.thermalStateDidChangeNotification] {
            let delivered = expectation(description: name.rawValue)
            let subscription = center.powerChanges(for: name).sink { notification in
                XCTAssertTrue(Thread.isMainThread)
                XCTAssertEqual(notification.name, name)
                delivered.fulfill()
            }
            defer { subscription.cancel() }
            DispatchQueue.global(qos: .utility).async {
                XCTAssertFalse(Thread.isMainThread)
                center.post(name: name, object: ProcessInfo.processInfo)
            }
            wait(for: [delivered], timeout: 5)
        }
    }

    func testPreflightExplainsUnsupportedLayoutsWithoutRelaxingCleanup() throws {
        typealias Resource = (type: PHAssetResourceType, content: UTType)
        let still: Resource = (.photo, .heic)
        let movie: Resource = (.pairedVideo, .quickTimeMovie)
        let edit: Resource = (.adjustmentData, .data)
        let cases: [(PHAssetMediaType, Bool, [Resource], BackupResourceIssue)] = [
            (.image, false, [], .empty),
            (.image, false, Array(repeating: still, count: 9), .tooMany),
            (.video, true, [movie], .invalidMedia),
            (.audio, false, [(.audio, .audio)], .invalidMedia),
            (.image, false, [edit], .missing(.photo)),
            (.image, true, [still], .missing(.pairedVideo)),
            (.video, false, [movie], .missing(.video)),
            (.image, false, [(.photo, .data)], .incompatible(.photo, UTType.data.identifier)),
            (.image, true, [still, (.pairedVideo, .data)], .incompatible(.pairedVideo, UTType.data.identifier)),
            (.video, false, [(.video, .data)], .incompatible(.video, UTType.data.identifier)),
            (.image, false, [still, movie], .unexpected(.pairedVideo)),
            (.image, false, [still, (.adjustmentBasePairedVideo, .movie)], .unexpected(.adjustmentBasePairedVideo)),
            (.image, false, [still, (.fullSizePairedVideo, .movie)], .unexpected(.fullSizePairedVideo)),
            (.image, false, [still, (.photoProxy, .heic)], .unexpected(.photoProxy)),
            (.image, false, [still, (.audio, .audio)], .unexpected(.audio)),
            (.image, false, [still, still], .duplicate(.photo)),
            (.image, true, [still, movie, movie], .duplicate(.pairedVideo)),
            (.image, false, [still, edit, edit], .duplicate(.adjustmentData))
        ]
        for (media, live, resources, expected) in cases {
            XCTAssertNil(resourcePlan(media: media, live: live, resources: resources))
            XCTAssertNil(backupResourcePlan(media: media, live: live, resources: resources))
            XCTAssertThrowsError(try checkedBackupResourcePlan(media: media, live: live, resources: resources)) {
                XCTAssertEqual($0 as? BackupResourceIssue, expected)
            }
            XCTAssertFalse(expected.reason.isEmpty)
        }
        let live = try checkedBackupResourcePlan(media: .image, live: true, resources: [movie, still])
        XCTAssertTrue(live.cleanupAllowed)
        XCTAssertEqual(live.entries.map(\.role), ["live-photo", "live-video"])
        let edited = try checkedBackupResourcePlan(media: .image, live: true, resources: [movie, still, edit])
        XCTAssertFalse(edited.cleanupAllowed)
        XCTAssertEqual(edited.entries.map(\.role), ["live-photo", "live-video", "adjustment-data"])
    }

    func testUnknownPhotoKitResourceGroupsByTypeAndFormatRegardlessOfOrdering() {
        func reason(_ layout: [Int], format: String = "public.data", flags: PHAssetMediaSubtype = []) -> String {
            BackupResourceIssue.unrecognized(type: 16, format: format, media: .image, subtypes: flags, inventory: layout).reason
        }
        let first = reason([1, 16])
        XCTAssertTrue(first.contains("16") && first.contains("public.data") && first.contains("1 + 16"))
        XCTAssertEqual(first, reason([16, 1]))
        XCTAssertNotEqual(first, reason([1, 16], format: "public.heic"))
        XCTAssertNotEqual(first, reason([1, 16], flags: .photoDepthEffect))
        XCTAssertNotEqual(first, reason([1, 9, 16], flags: .photoLive))
        XCTAssertNotEqual(first, reason([1, 16, 16]))
    }

    func testPreflightReasonTotalsAreIndependentOfCloudAndRemoteHits() {
        let unpaired = BackupResourceIssue.unexpected(.pairedVideo).reason
        let missing = BackupResourceIssue.missing(.pairedVideo).reason
        XCTAssertNotEqual(unpaired, missing)
        for accurate in [false, true] {
            var report = PreflightReport(total: 40, accurate: accurate)
            XCTAssertEqual(report.unsupported, 0)
            for _ in 0..<34 { report.recordUnsupported(unpaired) }
            for _ in 0..<2 { report.recordUnsupported(missing) }
            report.addPending(bytes: 10)
            report.cloud = accurate ? 1 : 0
            report.existing = accurate ? 2 : 3
            XCTAssertEqual(report.unsupportedReasons, [unpaired: 34, missing: 2])
            XCTAssertEqual(report.unsupported, 36)
            XCTAssertEqual(report.existing + report.newCount + report.cloud + report.unsupported, report.total)
        }
    }

    func testDNSFailuresHaveAnActionableMessageWithoutChangingOtherTransportErrors() {
        for code in [URLError.Code.cannotFindHost, .dnsLookupFailed] {
            let error = URLError(code, userInfo: [NSURLErrorFailingURLStringErrorKey: "https://private.invalid"])
            let message = TransferRules.connectionError(error)
            XCTAssertTrue(message.contains("DNS"))
            XCTAssertFalse(message.contains("private.invalid"))
        }
        XCTAssertEqual(TransferRules.connectionError(URLError(.timedOut)), URLError(.timedOut).localizedDescription)
    }

    private func record(_ id: String, scope: String = "scope") -> CachedSyncRecord {
        let part = AssetPart(sha256: String(repeating: "a", count: 64), bytes: 2_097_152, role: "photo")
        let receipt = Receipt(id: id, label: "sample", parts: [part], totalBytes: part.bytes,
                              reused: false, fromLocalCache: false, cleanupAllowedByAsset: true,
                              backupVerified: true, serverEligible: false, syntheticOnly: false, ingestStatus: "imported",
                              receiptId: String(repeating: "b", count: 64), createdAt: Date(timeIntervalSince1970: 1_725_000_000),
                              isVideo: false, scope: scope)
        return CachedSyncRecord(modificationTime: 42, albumPaths: [], favorite: false, syncedAt: Date(), receipt: receipt)
    }

    func testHistoryCursorAfterDeletingVisibleRowsAndAddingNewReceipts() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = TransferStore(url: folder.appendingPathComponent("test.sqlite"))
        for n in 0..<150 { try store.finish(String(n), endpoint: "test", record: record(String(n))) }
        let first = try store.historyPage(scope: "scope", after: nil)
        XCTAssertEqual(first.receipts.count, 100)
        XCTAssertTrue(first.cursor.hasMore)
        try store.removeRecords(first.receipts.suffix(10).map(\.id), scope: "scope")
        try store.finish("new", endpoint: "test", record: record("new"))
        let next = try store.historyPage(scope: "scope", after: first.cursor)
        XCTAssertEqual(next.receipts.map(\.id), (0..<50).reversed().map(String.init))
        XCTAssertEqual(next.total, 141)
        XCTAssertTrue(next.receipts.allSatisfy { $0.fromLocalCache && !$0.verifiedBackup })
        XCTAssertFalse(next.cursor.hasMore)
        XCTAssertThrowsError(try store.historyPage(scope: "other", after: first.cursor))
        XCTAssertEqual(try store.cachedBatch(["0", "149", "absent"], scope: "scope").count, 2)
        XCTAssertTrue(try store.cachedBatch(["0"], scope: "wrong").isEmpty)
    }

    func testReceiptOnlyRefreshOfCapturedSnapshotIsAtomic() throws {
        struct Snapshot {
            var photos: [LocalPhoto]
            var offsets: [String: Int]
            var keys = [String: LocalFingerprint]()
        }
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = TransferStore(url: folder.appending(path: "receipts.sqlite"))
        try store.finish("a", endpoint: "test", record: record("a"))
        let items = ["a", "b"].map {
            LocalPhoto(id: $0, date: .distantPast, modified: 42, video: false, live: false, duration: 0, favorite: false)
        }
        var next = Snapshot(photos: items, offsets: ["a": 0, "b": 1])
        // Model the escaping PhotoKit callback that boxed the entire snapshot,
        // even on a receipt-only refresh with no assets to enumerate.
        let callbacks: [() -> Snapshot] = [{ next }]
        var changes = TransferGalleryChanges()
        changes.record("a", scope: "scope")
        changes.record("not-visible", scope: "scope")
        let updated = try XCTUnwrap(GalleryReceipts.applying(changes, scope: .receiver("scope"), transfers: store,
                                                             photos: next.photos, offsets: next.offsets, keys: next.keys))
        XCTAssertFalse(callbacks[0]().photos[0].uploaded)
        XCTAssertTrue(callbacks[0]().keys.isEmpty)
        next.photos = updated.photos
        next.keys = updated.keys
        XCTAssertTrue(callbacks[0]().photos[0].uploaded)
        XCTAssertFalse(next.photos[1].uploaded)
        let fingerprint = try XCTUnwrap(next.keys["a"])
        XCTAssertEqual(fingerprint.key, next.photos[0].identity)
        XCTAssertEqual(Set(next.keys.keys), ["a"])

        var changed = record("a")
        changed.receipt.ingestStatus = "failed"
        try store.updateRecord(changed)
        changes.record("b", scope: "scope") // Visible but missing from SQLite.
        XCTAssertNil(GalleryReceipts.applying(changes, scope: .receiver("scope"), transfers: store,
                                              photos: next.photos, offsets: next.offsets, keys: next.keys))
        XCTAssertTrue(callbacks[0]().photos[0].uploaded)
        XCTAssertEqual(callbacks[0]().keys["a"]?.key, fingerprint.key)
    }

    func testEstimateTreatsStaleAndPartialRecordsAsNew() {
        let entry = record("a")
        var report = PreflightReport(total: 5, accurate: false)
        report.estimate(record: entry, modified: 42, roles: ["photo"], bytes: 4)
        report.estimate(record: entry, modified: 41, roles: ["photo"], bytes: nil)
        report.estimate(record: entry, modified: 42, roles: ["photo", "adjustment-data"], bytes: 8)
        report.estimate(record: nil, modified: 42, roles: ["photo"], bytes: 9)
        report.estimate(record: entry, modified: nil, roles: ["photo"], bytes: nil)
        XCTAssertEqual(report.existing, 1)
        XCTAssertEqual(report.newCount, 4)
        XCTAssertEqual(report.unknownSize, 2)
        XCTAssertEqual(report.bytes, 17)
    }

    func testEditAttachmentRequiresAllFourRolesAndNeverEnablesCleanup() throws {
        let id = "com.apple.photos.apple-adjustment-envelope"
        let envelope = try XCTUnwrap(PHAssetResourceType(rawValue: 16))
        let plan = try checkedBackupResourcePlan(media: .image, live: false, resources: [
            (envelope, UTType(id) ?? UTType(importedAs: id, conformingTo: .data)),
            (.adjustmentData, .data), (.photo, .heic), (.fullSizePhoto, .heic)
        ], subtypes: .photoDepthEffect)
        let roles = plan.entries.map(\.role)
        XCTAssertEqual(roles, ["photo", "adjusted-photo", "adjustment-data", "sidecar"])
        XCTAssertEqual(plan.entries.map(\.index), [2, 3, 1, 0])
        XCTAssertFalse(plan.cleanupAllowed)
        XCTAssertEqual(AdjustmentEnvelope.archiveFilename("edit.heic"), "edit.heic.\(id).bin")
        XCTAssertLessThanOrEqual(AdjustmentEnvelope.archiveFilename(String(repeating: "图", count: 256)).utf16.count, 255)
        var entry = record("edited")
        entry.receipt.parts = roles.enumerated().map { index, role in
            AssetPart(sha256: String(repeating: String(index), count: 64), bytes: index + 1, role: role)
        }
        entry.receipt.totalBytes = 10
        entry.receipt.resourceCount = 4
        entry.receipt.cleanupAllowedByAsset = plan.cleanupAllowed
        XCTAssertTrue(entry.receipt.independentlyBacked)
        XCTAssertTrue(entry.receipt.resourceSummary.contains("编辑参数、编辑附件"))
        XCTAssertTrue(entry.receipt.matchesResourceRoles(Array(roles.reversed())))
        entry.receipt.cleanupAllowedByAsset = true
        entry.receipt.serverEligible = true
        XCTAssertFalse(entry.receipt.verifiedBackup)
        XCTAssertEqual(entry.receipt.releaseStatus(retainingSince: nil), "保留本机原件")
        for index in roles.indices {
            var broken = entry.receipt
            broken.totalBytes -= broken.parts.remove(at: index).bytes
            XCTAssertFalse(broken.hasCompleteInventory)
            XCTAssertFalse(broken.independentlyBacked)
            XCTAssertFalse(broken.verifiedBackup)
        }
        var duplicate = entry.receipt
        duplicate.parts[2].role = "sidecar"
        XCTAssertFalse(duplicate.hasCompleteInventory)
        var legacy = entry
        legacy.receipt.parts[3].role = "adjustment-base-photo"
        XCTAssertTrue(legacy.receipt.hasCompleteInventory)
        XCTAssertFalse(legacy.receipt.matchesResourceRoles(roles))
        var report = PreflightReport(total: 36, accurate: false)
        for _ in 0..<35 { report.estimate(record: legacy, modified: 42, roles: roles, bytes: 10) }
        report.estimate(record: entry, modified: 42, roles: roles, bytes: 10)
        XCTAssertEqual(report.withEditAttachment, 36)
        XCTAssertEqual(report.existing, 1)
        XCTAssertEqual(report.newCount, 35)
        XCTAssertEqual(report.bytes, 350)
        XCTAssertEqual(report.unsupported, 0)
    }

    func testPreflightKeepsOnlyKnownBytesWhenAResourceOrTotalIsInvalid() {
        XCTAssertEqual(PreflightReport.knownSize([4, 8]), 12)
        for sizes: [Int?] in [[], [1, nil], [0], [-1], [Int.max, 1]] {
            XCTAssertNil(PreflightReport.knownSize(sizes))
        }
        var report = PreflightReport(total: 5, accurate: false)
        report.addPending(bytes: 7)
        report.addPending(bytes: nil)
        report.addPending(bytes: -4)
        report.addPending(bytes: Int64.max)
        report.addPending(bytes: 3)
        XCTAssertEqual(report.bytes, 10)
        XCTAssertEqual(report.newCount, 5)
        XCTAssertEqual(report.unknownSize, 3)
    }

    func testUnrepresentableTotalDoesNotCrashTheReceiptScreen() throws {
        var entry = record("large").receipt
        entry.totalBytes = Int.max
        entry.parts = [AssetPart(sha256: String(repeating: "1", count: 64), bytes: Int.max, role: "photo")]
        let result = try ReceiptProjection.make([entry, record("small").receipt], query: ReceiptQuery())
        XCTAssertNil(result.verifiedBytes)
        XCTAssertEqual(result.verified, 2)
        XCTAssertEqual(result.filtered, [0, 1])
    }

    func testProjectionMatchesAllReceiptFiltersAndScopes() throws {
        let original = record("photo").receipt
        var video = record("video").receipt
        video.isVideo = true
        video.backupVerified = false
        var failed = record("error").receipt
        failed.ingestStatus = "failed"
        var history = record("history").receipt.cachedCopy()
        let all = [original, video, failed, history]
        for filter in ReceiptFilter.allCases {
            let projection = try ReceiptProjection.make(all, query: ReceiptQuery(filter: filter))
            XCTAssertEqual(projection.verified, 1)
            XCTAssertEqual(projection.pending, 1)
            XCTAssertEqual(projection.pendingBytes, Int64(video.totalBytes))
            XCTAssertEqual(projection.historical, [3])
            XCTAssertEqual(projection.years, [2024])
            let expected = all.indices.filter { i in
                filter == .all || filter == ReceiptFilter.forStage(.category(all[i])) ||
                    (filter == .skipped && all[i].fromLocalCache)
            }
            XCTAssertEqual(projection.filtered, expected)
        }
        let query = ReceiptQuery(videosOnly: true, minSize: 1, shotYear: 2024, reviewIDs: ["photo", "video"])
        XCTAssertEqual(try ReceiptProjection.make(all, query: query).scope, [1])
        XCTAssertTrue(try ReceiptProjection.make(all, query: ReceiptQuery(minSize: 5)).scope.isEmpty)
        history.syntheticOnly = true
        XCTAssertTrue(try ReceiptProjection.make([history], query: ReceiptQuery()).historical.isEmpty)
    }
}
