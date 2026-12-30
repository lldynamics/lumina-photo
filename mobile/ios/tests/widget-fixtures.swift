import Foundation

@main struct WidgetFixtures {
    static func main() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/New_York")!
        let start = calendar.date(from: DateComponents(year: 2026, month: 3, day: 8))!
        let midnight = calendar.date(byAdding: .day, value: 1, to: start)!
        let noon = start.addingTimeInterval(11 * 3600)
        let card = CardSchedule(now: start, expires: noon, calendar: calendar)
        precondition(card.visible && card.refresh == noon && card.hide == noon)
        for time in [noon, noon.addingTimeInterval(1)] {
            let expired = CardSchedule(now: time, expires: noon, calendar: calendar)
            precondition(!expired.visible && expired.hide == nil && expired.refresh == midnight)
        }
        let local = CardSchedule(now: noon, expires: nil, calendar: calendar)
        let later = CardSchedule(now: noon, expires: midnight.addingTimeInterval(100), calendar: calendar)
        precondition(local.visible && local.hide == nil && local.refresh == midnight)
        precondition(later.refresh == midnight && later.hide == midnight.addingTimeInterval(100))
        let freshSnap = TransferSnapshot(done: 1, total: 5, running: true, date: Date())
        let staleSnap = TransferSnapshot(done: 1, total: 5, running: true, date: Date(timeIntervalSinceNow: -600))
        let idleSnap = TransferSnapshot(done: 5, total: 5, running: false, date: Date(timeIntervalSinceNow: -600))
        precondition(!freshSnap.isStale && staleSnap.isStale && !idleSnap.isStale)
        let inlineCard = PhotoCard(day: start, title: "Test", data: Data([1, 2, 3]))
        precondition(inlineCard.resolvedImageData == Data([1, 2, 3]))
        print("Widget expiry, placeholder scheduling, local cards and DST midnight passed")
    }
}
