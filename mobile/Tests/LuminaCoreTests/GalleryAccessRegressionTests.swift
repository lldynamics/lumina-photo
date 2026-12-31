import Foundation
import XCTest
@testable import LuminaCore

final class GalleryAccessRegressionTests: XCTestCase {
    private func local(_ id: String, modified: Double = 1) -> LocalPhoto {
        LocalPhoto(id: id, date: .distantPast, modified: modified, video: false, live: false, duration: 0, favorite: false)
    }

    func testFreshFingerprintsSurviveLibraryReorderingButNeverReplaceNewerItemsOrReceipts() {
        var photos = [local("added"), local("stable"), local("changed", modified: 2), local("receipt")]
        let matched = LocalFingerprint(modified: 1, key: "matched", primaryBytes: 25)
        let entries = ["stable": matched, "changed": matched, "removed": matched, "receipt": matched]
        var keys = ["receipt": LocalFingerprint(modified: 1, key: "backed", fromReceipt: true)]
        let offsets = ["stable": 1, "changed": 2, "removed": 0, "receipt": 3]
        XCTAssertEqual(LocalFingerprint.merge(entries, into: &photos, offsets: offsets, keys: &keys), 1)
        XCTAssertEqual(photos.compactMap(\.identity), ["matched"])
        XCTAssertEqual(photos[1].originalBytes, 25)
        XCTAssertEqual(keys["receipt"]?.key, "backed")
        XCTAssertEqual(keys.count, 2)
        XCTAssertEqual(LocalFingerprint.merge(entries, into: &photos, offsets: offsets, keys: &keys), 0)
    }

    func testFingerprintCheckpointsGrowWithTheIndexAndSaveSlowProgress() {
        var checkpoints = FingerprintCheckpoints()
        let now = ContinuousClock.now
        var writes = 0
        for count in stride(from: 64, through: 100_000, by: 64) {
            if checkpoints.record(64, total: count, now: now) { writes += 1 }
        }
        XCTAssertGreaterThan(writes, 1)
        XCTAssertLessThan(writes, 40)
        XCTAssertFalse(checkpoints.record(1, total: 100_001, now: now))
        XCTAssertTrue(checkpoints.record(0, total: 100_001, now: now.advanced(by: .seconds(121))))
        XCTAssertEqual(checkpoints.pending, 0)
    }

    func testVerifiedDigestPreservesNewerFavoriteAndWallMetadata() throws {
        func row(_ hash: String?, favorite: Bool = false) -> RemotePhoto {
            RemotePhoto(id: 7, filename: "sample.jpg", mediaType: "photo", takenAtTs: 0,
                        fileSize: 25, mtimeMs: 100, hasLivePhoto: false, isFavorite: favorite,
                        durationMs: nil, locationName: nil, contentKey: hash, isMissing: false, sourceVersion: "same")
        }
        var pending = row(nil, favorite: true)
        pending.wallDay = "2025-12-01"
        pending.searchTags = ["family"]
        var checked = row(String(repeating: "a", count: 64))
        let merged = try XCTUnwrap(pending.fillingDigest(from: checked))
        XCTAssertEqual(merged.identity, checked.identity)
        XCTAssertTrue(merged.isFavorite)
        XCTAssertEqual(merged.wallDay, pending.wallDay)
        XCTAssertEqual(merged.searchTags, pending.searchTags)
        checked.sourceVersion = "changed"
        XCTAssertNil(pending.fillingDigest(from: checked))
    }

    func testTriageRetainsResultForOwnDeletionButStillDetectsOtherLostAccess() {
        let kept = local("kept")
        let cards = [kept, local("deleted")].map { GalleryItem(local: $0, remote: nil) }
        XCTAssertFalse(PickReference.lostAccess(to: cards, in: [kept], excluding: ["deleted"]))
        XCTAssertTrue(PickReference.lostAccess(to: cards, in: [], excluding: ["deleted"]))
        XCTAssertTrue(PickReference.lostAccess(to: cards, in: [kept]))
    }

    func testMembershipIsBoundToAlbumAndTagPathMatchesServer() {
        var album = AlbumLink(id: "one", title: "Trips", count: 1, symbol: "photo", localID: "album", editable: true)
        XCTAssertTrue(album.allowsMemberRemoval(writableNAS: false))
        album.filter = ["albumId": "7"]
        XCTAssertFalse(album.allowsMemberRemoval(writableNAS: false))
        XCTAssertTrue(album.allowsMemberRemoval(writableNAS: true))
        album.locked = true
        XCTAssertFalse(album.allowsMemberRemoval(writableNAS: true))
        XCTAssertEqual(MediaTag.normalizedPath("  ///家庭//出游/  "), "家庭/出游")
        XCTAssertTrue(MediaTag.normalizedPath("///").isEmpty)
    }
}
