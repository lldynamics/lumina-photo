import Foundation
import XCTest
@testable import LuminaCore

final class StudioSyncSafetyTests: XCTestCase {
    private func photo(id: Int = 8, scan: String? = "scan-A", hash: String? = "photo") -> RemotePhoto {
        RemotePhoto(id: id, filename: "test.jpg", mediaType: "photo", takenAtTs: 10,
                    fileSize: 52, mtimeMs: 7, hasLivePhoto: false, isFavorite: false,
                    durationMs: nil, locationName: nil, contentKey: hash.map(ReplicaState.digest),
                    isMissing: false, sourceVersion: scan)
    }

    func testDirtyRowsSurviveMissingPermissionsAndPartialPushes() throws {
        let changed: Set<Int> = [8, 9, 10, 11, 12]
        var trashed = photo(id: 11)
        trashed.deletedAt = "2026-12-31"
        // 9 is a stale wall row omitted by the NAS, 10 is completely absent.
        let photos = [8: photo(), 9: photo(id: 9), 11: trashed, 12: photo(id: 12)]
        func plan(readonly: Bool) -> ReplicaPlan {
            ReplicaPlan(scope: UUID(), local: [], photos: photos, records: [:], sets: [], choices: .init(),
                        known: [:], pulled: .init(readonly: readonly), changed: changed, keys: [],
                        verified: [8, 11, 12])
        }

        var progress = plan(readonly: false).tracking
        XCTAssertEqual(progress.completed, [8, 12])
        XCTAssertEqual(progress.skipped, 3)
        progress.skip(try ReplicaEntry.entry("adjust", photo(), Adjustments()))
        XCTAssertEqual(progress.skipped, 4)
        XCTAssertEqual(changed.subtracting(progress.completed), [8, 9, 10, 11])
        XCTAssertTrue(plan(readonly: true).tracking.completed.isEmpty)

        let restored = ReplicaPlan(scope: UUID(), local: [], photos: [10: photo(id: 10)], records: [:],
                                   sets: [], choices: .init(), known: [:], pulled: .init(), changed: [10],
                                   keys: [], verified: [10])
        XCTAssertEqual(restored.tracking.completed, [10])
        XCTAssertEqual(restored.tracking.skipped, 0)
    }

    func testLockedPinIsPreservedButVisibleUnpinIsApplied() throws {
        var state = ReplicaState()
        let all = ["first", "folder", "last"]
        state.known["layout.0"] = try ReplicaEntry.entry("layout", nil, ReplicaState.Layout(pins: all))
        state.projectedPins = all
        let unlocked: Set<String> = ["first", "last"]
        XCTAssertEqual(try state.fullPins(["first", "last"], available: unlocked), all)
        XCTAssertEqual(try state.fullPins(["last", "first"], available: unlocked), ["last", "folder", "first"])
        XCTAssertEqual(try state.fullPins(["first"], available: unlocked), ["first", "folder"])
        XCTAssertEqual(try state.fullPins(["first", "last"], available: Set(all)), ["first", "last"])

        state.projectedPins = ["first", "last"]
        XCTAssertEqual(try state.fullPins(["first", "last"], available: Set(all)), all)
    }

    func testLegacyAdjustmentAliasAndAccountErasure() throws {
        let name = "studio-sync-test-" + UUID().uuidString
        let prefs = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { prefs.removePersistentDomain(forName: name) }
        let account = UUID(), other = UUID()
        let scanned = GalleryItem(local: nil, remote: photo())
        let legacy = GalleryItem(local: nil, remote: photo(scan: nil))
        let waitingForHash = GalleryItem(local: nil, remote: photo(hash: nil))
        let replacement = GalleryItem(local: nil, remote: photo(scan: "scan-B"))
        let old = try XCTUnwrap(Adjustments.keys(legacy, account).first)
        var edit = Adjustments()
        edit.exposure = 0.5
        try edit.store(old, defaults: prefs)
        try EditHistory.save(edit, named: "test", photoKey: old, defaults: prefs)
        XCTAssertEqual(Adjustments.key(scanned, account, defaults: prefs), old)
        XCTAssertEqual(Adjustments.fastRead(waitingForHash, account, defaults: prefs), edit)
        let aliases = prefs.dictionaryRepresentation().keys.filter { $0.hasPrefix("alias.") }
        let indexed = Set(aliases.compactMap(EditHistory.indexedKey))
        XCTAssertFalse(indexed.isDisjoint(with: Adjustments.lookupKeys(waitingForHash, account)))
        XCTAssertNil(Adjustments.fastRead(replacement, account, defaults: prefs))
        let sameAccount = Adjustments.key(replacement, account, defaults: prefs)
        try EditHistory.save(edit, named: "bookmark only", photoKey: sameAccount, defaults: prefs)
        let second = Adjustments.key(scanned, other, defaults: prefs)
        try edit.store(second, defaults: prefs)
        try EditHistory.save(edit, named: "global preset", photoKey: nil, defaults: prefs)
        try EditHistory.erase(scope: account, defaults: prefs)
        XCTAssertNil(Adjustments.stored(old, defaults: prefs))
        XCTAssertTrue(try EditHistory.versions(old, defaults: prefs).isEmpty)
        XCTAssertTrue(try EditHistory.versions(sameAccount, defaults: prefs).isEmpty)
        XCTAssertTrue(aliases.allSatisfy { prefs.object(forKey: $0) == nil })
        XCTAssertThrowsError(try edit.store(old, defaults: prefs))
        XCTAssertThrowsError(try edit.store(sameAccount, defaults: prefs))
        XCTAssertEqual(Adjustments.read(second, defaults: prefs), edit)
        XCTAssertEqual(try EditHistory.presets(defaults: prefs).count, 1)
    }

    func testReplicaSupportsLegacyWebAdjustmentsAndRejectsReplacements() throws {
        let edit = try ReplicaEntry.entry("adjust", photo(), Adjustments())
        let old = ReplicaEntry(kind: "adjust", item: 8, revision: 2,
            payload: #"{"turn":0,"x":0.5,"y":0.5,"exposure":0,"ratio":"原比例","crop":1,"filter":"原色","vertical":0,"horizontal":0,"brightness":0,"contrast":1,"saturation":1,"warmth":0}"#)
        XCTAssertTrue(old.same(edit))
        XCTAssertEqual(ReplicaState().decision(edit, empty: false, remote: old), .unchanged)
        var changed = Adjustments()
        changed.flipH = true
        XCTAssertFalse(try ReplicaEntry.entry("adjust", photo(), changed).same(old))
        XCTAssertTrue(edit.stillApplies(to: photo()))
        XCTAssertFalse(edit.stillApplies(to: photo(scan: "scan-B")))
        XCTAssertFalse(edit.stillApplies(to: photo(hash: "other")))
        XCTAssertFalse(edit.stillApplies(to: nil))
        XCTAssertTrue(try ReplicaEntry.entry("layout", nil, ReplicaState.Layout()).stillApplies(to: nil))
        XCTAssertFalse(ReplicaEntry(kind: "review", item: 8, revision: 0,
                                    payload: String(repeating: "x", count: 16_385)).fitsPayloadLimit)
    }

    func testFamilyRebuildRequiresOwnerAndCarriesServerVersion() throws {
        let source = #"{"now":10,"owner":true,"edit":true,"participants":1,"items":[{"id":8,"video":false,"count":1,"mine":true}],"projects":[],"restricted":[],"rebuild":{"movie":{"version":4,"stamp":"sample-stamp"}}}"#
        let ballot = try JSONDecoder().decode(FamilyBallot.self, from: Data(source.utf8))
        let project = ballot.project(.movie, album: "test")
        XCTAssertEqual(project.version, 4)
        XCTAssertEqual(project.ids, [8])
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(project)) as? [String: Any])
        XCTAssertEqual(json["rebuildStamp"] as? String, "sample-stamp")
        XCTAssertNil(ballot.project(.trip, album: "test").rebuildStamp)
        let member = source.replacingOccurrences(of: #""owner":true"#, with: #""owner":false"#)
        let other = try JSONDecoder().decode(FamilyBallot.self, from: Data(member.utf8))
        XCTAssertNil(other.project(.movie, album: "test").rebuildStamp)
    }

    func testLockedSessionCannotOpenOrExportNASDraft() throws {
        let nas = NASAccount(id: 1, username: "demo", displayName: "Demo", role: "member")
        let session = GallerySession(origin: try XCTUnwrap(URL(string: "https://gallery.invalid")),
                                     displayName: "Demo", cookie: "test", proof: "test", expires: .distantFuture,
                                     scope: UUID(), username: nas.username, role: nas.role, account: nas)
        let slide = GalleryItem(local: nil, remote: photo())
        let draft = MovieRecord(StoryDraft(title: "sample", slides: [slide]), options: [])
        let exported = try StudioPlan.export(draft, session: session)
        XCTAssertThrowsError(try StudioPlan.decode(exported, session: session.locked))
        XCTAssertThrowsError(try StudioPlan.export(draft, session: session.locked))
    }

    @MainActor
    func testArchiveEraseRetriesUnreadableDraftAndBlocksLateWrites() async throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? files.removeItem(at: root) }
        let scope = UUID()
        let archive = StudioArchive(directory: root)
        let slide = GalleryItem(local: nil, remote: photo())
        let draft = MovieRecord(StoryDraft(title: "sample", slides: [slide]), options: [])
        try await archive.save(draft, audio: nil, scope: scope)
        let folder = root.appending(path: "LuminaStudio/" + scope.uuidString)
        let file = folder.appending(path: draft.id.uuidString + "/draft.json")
        let bytes = try Data(contentsOf: file)
        try Data("unreadable".utf8).write(to: file)
        do { try await archive.erase(scope); XCTFail("Unreadable drafts must survive failed cleanup") }
        catch StudioFailure.unreadable {}
        do { try await archive.record([], editing: false, scope: scope); XCTFail("Late write") }
        catch GalleryError.expired {}
        try bytes.write(to: file)
        try await archive.erase(scope)
        try await archive.erase(scope)
        XCTAssertFalse(files.fileExists(atPath: folder.path))
    }
}
