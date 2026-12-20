import Foundation
#if os(iOS)
import ActivityKit
#endif

struct TransferSnapshot: Codable, Hashable {
    var done = 0
    var total = 0
    var errors = 0
    var pending = 0
    var speed = ""
    var running = false
    var lastSuccess: Date?
    var date = Date()
    var fraction: Double { total == 0 ? 0 : min(1, Double(done) / Double(total)) }
    static let group = "group.com.lumina.photo"
    static let key = "transferProgress"
    static var defaults: UserDefaults? {
        guard FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) != nil else { return nil }
        return UserDefaults(suiteName: group)
    }
    static var inbox: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
            .appending(path: "ShareInbox", directoryHint: .isDirectory)
    }
    static func read() -> Self {
        guard let data = defaults?.data(forKey: key), let snapshot = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        return snapshot
    }
}

#if os(iOS)
struct UploadActivity: ActivityAttributes {
    typealias ContentState = TransferSnapshot
}
#endif

struct DownloadSnapshot: Codable, Hashable, Sendable {
    var title = "离线下载"
    var done = 0
    var total = 0
    var speed = ""
    var running = false
    var fraction: Double { total == 0 ? 0 : min(1, Double(done) / Double(total)) }
}

#if os(iOS)
struct DownloadActivity: ActivityAttributes {
    typealias ContentState = DownloadSnapshot
}
#endif

struct PhotoCard:Codable,Sendable {
    let day:Date
    let title:String
    let data:Data
    var token: UUID?
    var expires: Date?
    var url: URL? { token.flatMap { URL(string: "luminagallery://card/" + $0.uuidString) } }
    static var root:URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier:TransferSnapshot.group)?.appending(path:"PhotoCards")
    }
    static let enabledKey = "photoCardsAvailable"
    static func cycleKey(_ history: Bool) -> String {
        history ? "photoCardsCycleHistory" : "photoCardsCycleRandom"
    }

    static func pool(from entries: [Self], history: Bool, at date: Date, calendar: Calendar = .current) -> [Self] {
        let valid = entries.filter { ($0.expires ?? .distantFuture) > date }
        if history {
            return valid.filter { calendar.isDate($0.day, inSameDayAs: date) }
        }
        guard !valid.isEmpty else { return [] }
        if let todayIdx = valid.firstIndex(where: { calendar.isDate($0.day, inSameDayAs: date) }) {
            return Array(valid[todayIdx...]) + Array(valid[..<todayIdx])
        }
        return valid
    }

    static func select(from entries: [Self], history: Bool, at date: Date, offset: Int, calendar: Calendar = .current) -> Self? {
        let candidates = pool(from: entries, history: history, at: date, calendar: calendar)
        guard !candidates.isEmpty else { return nil }
        let idx = ((offset % candidates.count) + candidates.count) % candidates.count
        return candidates[idx]
    }

    static func loadEntries(_ history: Bool) -> [Self] {
        guard TransferSnapshot.defaults?.bool(forKey: enabledKey) == true, let root else { return [] }
        let file = root.appending(path: history ? "history" : "random")
        guard let data = try? Data(contentsOf: file),
              let entries = try? PropertyListDecoder().decode([Self].self, from: data) else { return [] }
        return entries
    }

    static func read(_ history: Bool, at date: Date) -> Self? {
        let entries = loadEntries(history)
        let offset = TransferSnapshot.defaults?.integer(forKey: cycleKey(history)) ?? 0
        return select(from: entries, history: history, at: date, offset: offset)
    }

    static func availableCount(_ history: Bool, at date: Date) -> Int {
        pool(from: loadEntries(history), history: history, at: date).count
    }

    static func advanceCycle(_ history: Bool) {
        guard let defaults = TransferSnapshot.defaults else { return }
        let key = cycleKey(history)
        defaults.set(defaults.integer(forKey: key) + 1, forKey: key)
    }
}

// Schedule the blank entry up front. WidgetKit may defer an explicit reload.
struct CardSchedule: Sendable {
    let refresh: Date
    let hide: Date?
    let visible: Bool

    init(now: Date, expires: Date?, calendar: Calendar = .current) {
        let next = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now))
            ?? now.addingTimeInterval(86400)
        visible = expires.map { $0 > now } ?? true
        hide = visible ? expires : nil
        refresh = min(next, hide ?? next)
    }
}
