import Foundation
import XCTest
@testable import LuminaCore

final class WidgetExpiryTests: XCTestCase {
    func testRandomPoolAndTapExpireTogetherEvenWithoutReload() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let generated = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 3, day: 7, hour: 19)))
        let end = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 3, day: 14)))
        let rules = WidgetFilter(source: "", skipScreenshots: true, excluded: [])
        var cards = [PhotoCard]()
        for index in 0..<7 {
            let day = try XCTUnwrap(calendar.date(byAdding: .day, value: index, to: generated))
            let expiry = PhotoCard.deadline(generated: generated, day: day, history: false,
                                            sessionExpires: nil, calendar: calendar)
            XCTAssertEqual(expiry, end)
            let route = WidgetFilter.Route(token: UUID(), id: "p:\(index)", scope: nil, source: "",
                                           expires: expiry)
            let card = PhotoCard(day: day, title: "test", data: Data(), token: route.token, routeExpiry: route.expires)
            let data = try PropertyListEncoder().encode(card)
            let decoded = try PropertyListDecoder().decode(PhotoCard.self, from: data)
            cards.append(decoded)
            let url = try XCTUnwrap(decoded.url)
            XCTAssertTrue(route.matches(url, filter: rules, scope: nil, now: end.addingTimeInterval(-1)))
            XCTAssertFalse(route.matches(url, filter: rules, scope: nil, now: end))
            XCTAssertEqual(CardSchedule(now: day, expires: decoded.routeExpiry, calendar: calendar).hide, end)
        }
        let lastDay = end.addingTimeInterval(-1)
        XCTAssertEqual(PhotoCard.select(from: cards, history: false, at: lastDay, offset: 0, calendar: calendar)?.token,
                       cards.last?.token)
        XCTAssertEqual(PhotoCard.select(from: cards, history: false, at: lastDay, offset: 1, calendar: calendar)?.token,
                       cards.first?.token)
        for date in [end, generated.addingTimeInterval(9 * 86400)] {
            XCTAssertTrue(PhotoCard.pool(from: cards, history: false, at: date, calendar: calendar).isEmpty)
            XCTAssertNil(PhotoCard.select(from: cards, history: false, at: date, offset: -1, calendar: calendar))
        }
    }

    func testHistoryEndsAtMidnightAndNASCanEndEarlier() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let today = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 11, day: 1)))
        let midnight = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 11, day: 2)))
        let expiry = PhotoCard.deadline(generated: today, day: today, history: true,
                                        sessionExpires: .distantFuture, calendar: calendar)
        XCTAssertEqual(expiry, midnight)
        let early = today.addingTimeInterval(600)
        for history in [true, false] {
            let limited = PhotoCard.deadline(generated: today, day: today, history: history,
                                             sessionExpires: early, calendar: calendar)
            XCTAssertEqual(limited, early)
            let card = PhotoCard(day: today, title: "NAS", data: Data(), token: UUID(), routeExpiry: limited)
            XCTAssertEqual(PhotoCard.pool(from: [card], history: history, at: today, calendar: calendar).count, 1)
            XCTAssertTrue(PhotoCard.pool(from: [card], history: history, at: early, calendar: calendar).isEmpty)
        }
    }

    func testLegacySessionExpiryAndMissingTokensCannotAuthorizeDisplay() throws {
        struct LegacyCard: Encodable {
            let day: Date
            let title = "legacy"
            let data = Data([1, 2])
            let token = UUID()
            let expires: Date?
        }
        let now = Date()
        let previous = [LegacyCard(day: now, expires: nil), LegacyCard(day: now, expires: .distantFuture)]
        let bytes = try PropertyListEncoder().encode(previous)
        var cards = try PropertyListDecoder().decode([PhotoCard].self, from: bytes)
        cards.append(PhotoCard(day: now, title: "no token", data: Data(), routeExpiry: .distantFuture))
        XCTAssertTrue(PhotoCard.pool(from: cards, history: false, at: now).isEmpty)
        XCTAssertTrue(PhotoCard.pool(from: cards, history: true, at: now).isEmpty)
    }
}
