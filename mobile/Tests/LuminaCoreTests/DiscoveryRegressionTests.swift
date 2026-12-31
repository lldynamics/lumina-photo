import Foundation
import XCTest
@testable import LuminaCore

final class DiscoveryRegressionTests: XCTestCase {
    private func phone(_ date: Date, _ id: String = "local") -> LocalPhoto {
        LocalPhoto(id: id, date: date, modified: date.timeIntervalSince1970, video: false,
                   live: false, duration: 0, favorite: false, added: date, originalBytes: 50)
    }

    func testCustomOrderingKeepsCalendarRunsDisjointAndIdentifiable() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let first = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 3, day: 8)))
        let next = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: first))
        let dates = [first, next.addingTimeInterval(-1), next, first, .distantPast, .distantPast, first]
        let items = dates.enumerated().map { GalleryItem(local: phone($0.element, String($0.offset))) }
        let periods = Period.make(items, scale: .day, calendar: calendar)
        XCTAssertEqual(periods.map(\.range), [0..<2, 2..<3, 3..<4, 4..<6, 6..<7])
        XCTAssertEqual(Set(periods.map(\.id)).count, periods.count)
        XCTAssertEqual(periods.map(\.date), [first, next, first, .distantPast, first])
    }

    func testWallAndSelectionAgreeAtUTCMidnight() throws {
        let instant = Date(timeIntervalSince1970: 1_767_225_600 - 60)
        let local = GalleryItem(local: phone(instant))
        let wallDate = WallDate.date("2025-12-31")
        let span = SelectionSpan(.day, start: wallDate, end: wallDate)
        for order in [WallOrder.modified, .added] {
            let feed = WallFeed.build([local], order: order, phone: true, records: [:], catalog: nil)
            XCTAssertEqual(feed.days.map(\.stamp), ["2025-12-31"])
            XCTAssertEqual(try span.filter([local], order: order, phone: true, wall: true).count, 1)
            XCTAssertEqual(WallDate.bucketCalendar(for: order).timeZone.secondsFromGMT(for: instant), 0)
        }
    }

    func testSearchUsesGregorianDayInSelectedTimeZone() throws {
        var calendar = Calendar(identifier: .buddhist)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
        let instant = Date(timeIntervalSince1970: 1_767_225_600 - 60)
        let query = PhotoQuery("今天", today: instant, calendar: calendar)
        XCTAssertEqual(query.filter["dateFrom"], "2026-01-01")
        XCTAssertEqual(SearchConditions.dates("最近2天", today: instant, calendar: calendar)?.0, "2025-12-31")
        XCTAssertTrue(query.localIDs([phone(instant)], albums: [:]).contains("p:local"))
    }

    func testEstimatedVisitsUseExactBucketAndAllOverlappingYears() {
        let key = "1999~2001~summer"
        let visit = LibraryReport.Visit(day: key, city: "城市", count: 40, taken: 0)
        let summary = LibraryReport(months: [
            .init(month: key, type: "photo", count: 40, bytes: 1),
            .init(month: "2001-07", type: "photo", count: 3, bytes: 1),
            .init(month: "2001-07", type: "video", count: 2, bytes: 1),
            .init(month: "0000~0000~spring", type: "photo", count: 90, bytes: 1),
        ], visits: [visit])
        XCTAssertEqual(summary.years, ["2001", "2000", "1999"])
        XCTAssertEqual(summary.cities(in: "2000").first?.count, 40)
        XCTAssertTrue(summary.cities(in: "2002").isEmpty)
        XCTAssertEqual(visit.link(exactDay: true).filter, ["location": "城市", "overviewBucket": key])
        XCTAssertEqual(summary.topMonth?.0, "07")
        XCTAssertEqual(summary.topMonth?.1, 5)
        let smart = RemoteRules.Album(id: 1, name: "", itemCount: 1,
                                      filter: ["namedLocationOnly": .flag(true), "overviewBucket": .text(key)])
        XCTAssertEqual(smart.query, ["namedLocationOnly": "1", "overviewBucket": key])
        let unsupported = RemoteRules.Album(id: 1, name: "", itemCount: 1, filter: ["other": .flag(true)])
        XCTAssertEqual(unsupported.query, ["matchNone": "1"])
    }

    func testSmartStoryHonorsNASFlagsAndEstimatedDates() {
        let date = WallDate.date("2025-06-05")
        let items = (1...4).map { id -> GalleryItem in
            var photo = RemotePhoto(id: id, filename: "p.jpg", mediaType: "photo",
                takenAtTs: date.timeIntervalSince1970 * 1000, fileSize: 1, mtimeMs: nil,
                hasLivePhoto: false, isFavorite: true, durationMs: nil, locationName: nil,
                contentKey: nil, isMissing: false)
            if id == 2 { photo.isScreenshot = true }
            if id == 3 { photo.deletedAt = "2025-07-01" }
            if id == 4 { photo.estimatedDate = CaptureEstimate(startYear: 2025, endYear: 2025, season: "summer") }
            return GalleryItem(local: nil, remote: photo)
        }
        let stories = SmartStory.make(items, today: WallDate.date("2026-06-05"), calendar: WallDate.calendar)
        XCTAssertEqual(stories.first?.items.map(\.id), ["n:1"])
        XCTAssertTrue(SmartStory.make(Array(items.dropFirst()), today: WallDate.date("2026-06-05")).isEmpty)
    }

    func testReviewEstimatesIgnoreOldAndUnmeasuredBytes() {
        let date = Date(timeIntervalSince1970: 100)
        let group = ReviewSet(kind: "相似", photos: [phone(date)])
        for record in [PhotoInsight(modified: 0, bytes: 900), PhotoInsight(modified: 100, bytes: 0)] {
            XCTAssertEqual(group.estimate(keeping: "", records: ["local": record]).bytes, 50)
        }
        XCTAssertEqual(group.estimate(keeping: "", records: ["local": PhotoInsight(modified: 100, bytes: 99)]).bytes, 99)
    }

    func testTripVerificationUsesCurrentLivePhotoPrimaryLengthNotReceiptTotal() {
        let phone = LocalPhoto(id: "live", date: Date(), modified: 10, video: false, live: true,
                               duration: 0, favorite: false, identity: "pair", originalBytes: 1_500)
        var entry = LocalFingerprint(modified: 10, key: "pair", primaryBytes: 400)
        XCTAssertEqual(TripCriteria.primarySizes([phone], keys: [phone.id: entry]), [400])
        entry.modified = 9
        XCTAssertTrue(TripCriteria.primarySizes([phone], keys: [phone.id: entry]).isEmpty)
    }

    func testWidgetCacheReuseRequiresUnchangedSourcePolicyAndSession() throws {
        let now = Date(), scope = UUID()
        let filter = WidgetFilter(source: "person:\(scope):4", skipScreenshots: true, excluded: [])
        let session = GallerySession(origin: try XCTUnwrap(URL(string: "https://nas.invalid")), displayName: "NAS",
                                     cookie: "demo", proof: "demo", expires: now.addingTimeInterval(86400), scope: scope)
        let route = WidgetFilter.Route(token: UUID(), id: "n:1", scope: scope, source: filter.source,
                                       expires: now.addingTimeInterval(100))
        XCTAssertTrue(filter.mayReuse([route], policy: filter.cachePolicy, session: session, now: now))
        XCTAssertFalse(filter.mayReuse([route], policy: filter.cachePolicy, session: session, now: route.expires))
        var changed = filter
        changed.excluded.insert("new")
        XCTAssertFalse(changed.mayReuse([route], policy: filter.cachePolicy, session: session, now: now))
        XCTAssertFalse(filter.mayReuse([route], policy: filter.cachePolicy, session: nil, now: now))
    }

    func testWidgetExpiryKeepsFutureCardsThenRemovesSharedBlobs() throws {
        let now = Date(), later = now.addingTimeInterval(3600)
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        for (name, expiry) in [("random", now), ("history", later)] {
            let card = PhotoCard(day: now, title: "", data: Data(), token: UUID(), routeExpiry: expiry)
            try PropertyListEncoder().encode([card]).write(to: root.appending(path: name))
        }
        let blob = root.appending(path: "preview.jpg")
        try Data([1, 2]).write(to: blob)
        try PhotoCard.removeExpired(in: root, at: now)
        XCTAssertTrue(FileManager.default.fileExists(atPath: blob.path))
        try PhotoCard.removeExpired(in: root, at: later)
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    func testProgressExpiresRelativeToSnapshotNotRefreshTime() throws {
        let now = Date()
        let upload = TransferSnapshot(speed: "1 MB/s", running: true, date: now)
        XCTAssertFalse(upload.isStale(at: now.addingTimeInterval(300)))
        XCTAssertTrue(upload.isStale(at: try XCTUnwrap(upload.staleDate)))
        XCTAssertNil(TransferSnapshot().staleDate)
        let download = DownloadSnapshot(title: "album", speed: "1 MB/s", running: true)
        XCTAssertEqual(download.display(stale: false), download)
        let stale = download.display(stale: true)
        XCTAssertNotEqual(stale.title, download.title)
        XCTAssertTrue(stale.speed.isEmpty)
        XCTAssertFalse(stale.running)
    }
}
