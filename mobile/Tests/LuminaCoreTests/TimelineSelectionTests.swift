import Foundation
import XCTest
@testable import LuminaCore

final class TimelineSelectionTests: XCTestCase {
    private let digest = String(repeating: "a", count: 64)
    private let day = "2026-05-01"
    private let next = "2026-05-02"

    private func local(_ id: String = "phone") -> LocalPhoto {
        let date = WallDate.date(day)
        return LocalPhoto(id: id, date: date, modified: date.timeIntervalSince1970, video: false,
                          live: false, duration: 0, favorite: false, identity: "photo:" + digest, added: date)
    }

    private func remote(_ id: Int, _ stamp: String, key: String?, order: WallOrder = .capture,
                        live: Bool = false) -> RemotePhoto {
        RemotePhoto(id: id, filename: "p.jpg", mediaType: "photo",
                    takenAtTs: WallDate.date(day).timeIntervalSince1970 * 1000,
                    fileSize: 100, mtimeMs: 1000, hasLivePhoto: live, isFavorite: false,
                    durationMs: nil, locationName: nil, contentKey: key, isMissing: false,
                    wallDay: stamp, wallOrder: order.rawValue)
    }

    private func select(_ stamp: String, order: WallOrder = .capture, local: [LocalPhoto],
                        remote: [RemotePhoto]) throws -> SelectionPreview {
        let date = WallDate.date(stamp)
        let span = SelectionSpan(.day, start: date, end: date)
        let groups = Dictionary(grouping: remote) { $0.wallDay ?? WallDate.unknown }
        let days = groups.keys.sorted(by: >).map { NASDay(stamp: $0, count: groups[$0]?.count ?? 0, sample: 1) }
        let catalog = try WallCatalog(.init(days: days, revision: "test"), order: order)
        var pages = try WallSelectionPages(catalog, span: span, matching: local)
        var retained = [RemotePhoto]()
        for page in pages.ranges {
            guard pages.needsPage(page) else { break }
            XCTAssertLessThanOrEqual(page.count, 256)
            for photo in remote[page] {
                if try pages.keep(photo) { retained.append(photo) }
            }
        }
        let merged = GalleryItem.combined(local: local, remote: retained, sort: false, check: {})
        let chosen = try span.filter(merged, order: order, wall: true)
        let rows = WallFeed.build(chosen, order: order, phone: false, records: [:], catalog: nil).items
        // Independent full-wall reference, including one-to-one duplicate matching.
        let wall = WallFeed.build(GalleryItem.combined(local: local, remote: remote, sort: false, check: {}),
                                  order: order, phone: false, records: [:], catalog: catalog)
        let expected = wall.days.first { $0.stamp == stamp }?.range ?? 0..<0
        XCTAssertEqual(rows.map(\.id), wall.items[expected].map(\.id))
        XCTAssertEqual(rows.map { $0.remote?.id }, wall.items[expected].map { $0.remote?.id })
        return try SelectionPreview(rows)
    }

    func testMatchedOriginalUsesNASDayAcrossPageBoundaryAndSortModes() throws {
        for order in WallOrder.allCases {
            var nas = (1...256).map { remote($0, next, key: nil, order: order) }
            nas.append(remote(257, next, key: digest, order: order))
            nas.append(remote(258, day, key: nil, order: order))
            let first = try select(day, order: order, local: [local()], remote: nas)
            XCTAssertEqual(first.local, 0)
            XCTAssertEqual(first.items.map { $0.remote?.id }, [258])
            let second = try select(next, order: order, local: [local()], remote: nas)
            XCTAssertEqual(second.shared, 1)
            XCTAssertEqual(second.items.first { $0.local != nil }?.remote?.id, 257)
        }
    }

    func testUnknownAndEstimatedMatchesStayOutOfPreciseDates() throws {
        for stamp in [WallDate.unknown, "2026~2026~spring"] {
            let nas = [remote(1, stamp, key: digest)]
            XCTAssertTrue(try select(day, local: [local()], remote: nas).items.isEmpty)
        }
    }

    func testDeselectVisibleCopyUsesExactNASIDForDeletionAndDownload() throws {
        let phone = [local()]
        let newer = remote(1, next, key: digest), older = remote(2, day, key: digest)
        let all = GalleryItem.combined(local: phone, remote: [newer, older], sort: false, check: {})
        let visible = GalleryItem.combined(local: phone, remote: [older], sort: false, check: {})
        let tile = visible[0].id, index = [tile: 0]
        XCTAssertEqual(tile, all[0].id)
        let selection = try WallSelectionSnapshot(all, visible: visible)
        var chosen = Set(selection.keys)
        XCTAssertEqual(chosen.count, 2)
        XCTAssertNotNil(chosen.remove(tile))
        let kept = selection.resolve(chosen, visible: visible, index: index)
        XCTAssertEqual(RemovalPlan(kept, session: nil).nas.map(\.id), [1])
        XCTAssertTrue(PhotoSelection(kept, online: true).downloads.isEmpty)
        chosen.insert(tile)
        let restored = selection.resolve(chosen, visible: visible, index: index)
        XCTAssertEqual(RemovalPlan(restored, session: nil).nas.map(\.id), [1, 2])
        XCTAssertEqual(PhotoSelection(restored, online: true).downloads.compactMap { $0.remote?.id }, [2])
    }

    func testDateSelectionDoesNotCheckAnUnrelatedVisibleCopy() throws {
        let phone = [local()]
        let nas = [remote(1, next, key: digest), remote(2, day, key: digest)]
        let visible = GalleryItem.combined(local: phone, remote: [nas[1]], sort: false, check: {})
        let tile = visible[0].id
        let newer = try select(next, local: phone, remote: nas)
        let snapshot = try WallSelectionSnapshot(newer.items, visible: visible)
        XCTAssertFalse(snapshot.keys.contains(tile))
        let both = snapshot.resolve(Set(snapshot.keys).union([tile]), visible: visible, index: [tile: 0])
        XCTAssertEqual(try SelectionPreview(both).local, 1)
        XCTAssertEqual(both.compactMap { $0.remote?.id }, [1, 2])
        let older = try select(day, local: phone, remote: nas)
        let onlyVisible = try WallSelectionSnapshot(older.items, visible: visible)
        XCTAssertEqual(onlyVisible.keys, [tile])
        XCTAssertTrue(onlyVisible.resolve([], visible: visible, index: [tile: 0]).isEmpty)
    }

    func testAddingSecondLocalCopyKeepsOneOriginalPerRow() throws {
        let phone = [local("first"), local("second")]
        let nas = [remote(1, next, key: digest), remote(2, day, key: digest)]
        let visible = GalleryItem.combined(local: phone, remote: [nas[1]], sort: false, check: {})
        let index = [visible[0].id: 0, visible[1].id: 1]
        let older = try select(day, local: phone, remote: nas)
        let snapshot = try WallSelectionSnapshot(older.items, visible: visible)
        XCTAssertEqual(snapshot.keys, [visible[0].id])
        let selected = snapshot.resolve(Set(index.keys), visible: visible, index: index)
        let preview = try SelectionPreview(selected)
        XCTAssertEqual(preview.local, 1)
        XCTAssertEqual(preview.nas, 1)
        XCTAssertEqual(selected.compactMap { $0.remote?.id }, [2])
        XCTAssertEqual(selected.compactMap { $0.local?.id }, ["second"])
    }

    func testSelectionRejectsReplacedVisibleVersion() {
        var old = remote(1, day, key: digest)
        old.sourceVersion = "before"
        var replacement = old
        replacement.sourceVersion = "after"
        XCTAssertThrowsError(try WallSelectionSnapshot([GalleryItem(local: nil, remote: replacement)],
                                                        visible: [GalleryItem(local: nil, remote: old)]))
    }

    func testIntentionalCopiesRemainDistinctAcrossDays() throws {
        let nas = [remote(1, next, key: digest), remote(2, day, key: digest)]
        let single = try select(day, local: [local()], remote: nas)
        XCTAssertEqual(single.shared, 0)
        XCTAssertEqual(single.nas, 1)
        let pair = try select(day, local: [local("first"), local("second")], remote: nas)
        XCTAssertEqual(pair.shared, 1)
        XCTAssertEqual(pair.items.first?.local?.id, "second")
        let separate = [remote(1, next, key: String(repeating: "b", count: 64)),
                        remote(2, next, key: digest, live: true)]
        XCTAssertEqual(try select(day, local: [local()], remote: separate).local, 1)
    }

    func testUnmatchedLibrariesUseDateWindowsAndKeepOnlyNeededMatches() throws {
        let date = WallDate.date(day)
        let span = SelectionSpan(.day, start: date, end: date)
        let days = [NASDay(stamp: next, count: 10_000, sample: 1), NASDay(stamp: day, count: 2, sample: 2)]
        let catalog = try WallCatalog(.init(days: days, revision: "test"), order: .capture)
        var unknown = local()
        unknown.identity = nil
        let limited = try WallSelectionPages(catalog, span: span, matching: [unknown])
        XCTAssertEqual(limited.ranges, [10_000..<10_002])
        var pages = try WallSelectionPages(catalog, span: span, matching: [local()])
        XCTAssertTrue(try pages.keep(remote(1, next, key: digest)))
        XCTAssertFalse(try pages.keep(remote(2, next, key: digest)))
        XCTAssertTrue(try pages.keep(remote(3, day, key: digest)))
    }

    func testSkipOlderPagesOnlyAfterAllInRangeCopiesAreResolved() throws {
        let date = WallDate.date(day)
        let span = SelectionSpan(.day, start: date, end: date)
        let days = [NASDay(stamp: day, count: 256, sample: 1), NASDay(stamp: WallDate.unknown, count: 500, sample: 2)]
        let catalog = try WallCatalog(.init(days: days, revision: "test"), order: .capture)
        let photos = [local("first"), local("second")]
        var pages = try WallSelectionPages(catalog, span: span, matching: photos)
        XCTAssertTrue(pages.needsPage(0..<256))
        XCTAssertTrue(try pages.keep(remote(1, day, key: digest)))
        XCTAssertTrue(pages.needsPage(256..<512))
        XCTAssertTrue(try pages.keep(remote(257, WallDate.unknown, key: digest)))
        XCTAssertFalse(pages.needsPage(512..<756))
        let nas = try WallSelectionPages(catalog, span: span, matching: photos, source: .nas)
        XCTAssertFalse(nas.needsPage(256..<512))
    }
}
