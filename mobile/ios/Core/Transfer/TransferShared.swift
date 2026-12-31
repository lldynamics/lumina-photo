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
    var staleDate: Date? { running ? date.addingTimeInterval(301) : nil }
    func isStale(at now: Date) -> Bool { running && now.timeIntervalSince(date) > 300 }
    var isStale: Bool { isStale(at: Date()) }
    static let group = "group.com.lumina.photo"
    static let key = "transferProgress"
    private static let cachedContainerURL: URL? = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
    static var defaults: UserDefaults? {
        guard cachedContainerURL != nil else { return nil }
        return UserDefaults(suiteName: group)
    }
    static var inbox: URL? {
        cachedContainerURL?.appending(path: "ShareInbox", directoryHint: .isDirectory)
    }
    static func remainingInboxCapacity(existing: Int64, staged: Int64) -> Int64 {
        let limit: Int64 = 8 * 1024 * 1024 * 1024
        guard (0...limit).contains(existing), staged >= 0 else { return 0 }
        return max(0, limit - existing - staged)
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

    func display(stale: Bool) -> Self {
        guard stale else { return self }
        var copy = self
        copy.title = String(localized: "下载状态待更新")
        copy.speed = ""
        copy.running = false
        return copy
    }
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
    var imageFile: String? = nil
    var token: UUID?
    // Old caches stored only the NAS session expiry under "expires". They
    // cannot establish the link lifetime, so wait for the app to refresh them.
    var routeExpiry: Date?
    static let previewDays = 7
    static let settingsURL = URL(string: "luminagallery://widget-settings")

    static func deadline(generated: Date, day: Date, history: Bool, sessionExpires: Date?,
                         calendar: Calendar = .current) -> Date {
        // The random pool can cycle through the whole batch. A "today" photo
        // must disappear at local midnight even if WidgetKit defers a refresh.
        let start = calendar.startOfDay(for: history ? day : generated)
        let end = calendar.date(byAdding: .day, value: history ? 1 : previewDays, to: start) ?? start
        return min(end, sessionExpires ?? .distantFuture)
    }

    var url: URL? { token.flatMap { URL(string: "luminagallery://card/" + $0.uuidString) } }
    var resolvedImageData: Data {
        if !data.isEmpty { return data }
        guard let imageFile, imageFile == (imageFile as NSString).lastPathComponent,
              let root = Self.root else { return Data() }
        return (try? Data(contentsOf: root.appending(path: "blobs").appending(path: imageFile))) ?? Data()
    }
    static var root:URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier:TransferSnapshot.group)?.appending(path:"PhotoCards")
    }
    static let enabledKey = "photoCardsAvailable"
    // The app replaces both manifests and their shared blobs as one generation.
    // Expiry must inspect both under the same coordination as that replacement.
    static func updating(_ root: URL, _ body: (URL) throws -> Void) throws {
        var coordinationError: NSError?
        var bodyError: Error?
        NSFileCoordinator().coordinate(writingItemAt: root, options: .forReplacing, error: &coordinationError) { url in
            do { try body(url) } catch { bodyError = error }
        }
        if let coordinationError { throw coordinationError }
        if let bodyError { throw bodyError }
    }

    static func removeExpired(in root: URL, at now: Date) throws {
        try updating(root) { directory in
            let fm = FileManager.default
            guard fm.fileExists(atPath: directory.path) else { return }
            for name in ["history", "random"] {
                let file = directory.appending(path: name)
                guard fm.fileExists(atPath: file.path) else { continue }
                let cards = try PropertyListDecoder().decode([Self].self, from: Data(contentsOf: file))
                if cards.contains(where: { $0.token != nil && ($0.routeExpiry ?? .distantPast) > now }) { return }
            }
            try fm.removeItem(at: directory)
        }
    }

    static func cycleKey(_ history: Bool) -> String {
        history ? "photoCardsCycleHistory" : "photoCardsCycleRandom"
    }

    static func pool(from entries: [Self], history: Bool, at date: Date, calendar: Calendar = .current) -> [Self] {
        let valid = entries.filter { $0.token != nil && ($0.routeExpiry ?? .distantPast) > date }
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

    static func readEntry(_ history: Bool, at date: Date) -> (card: Self?, canCycle: Bool) {
        let candidates = pool(from: loadEntries(history), history: history, at: date)
        guard !candidates.isEmpty else {
            if let root { try? removeExpired(in: root, at: date) }
            return (nil, false)
        }
        let offset = TransferSnapshot.defaults?.integer(forKey: cycleKey(history)) ?? 0
        let idx = ((offset % candidates.count) + candidates.count) % candidates.count
        return (candidates[idx], candidates.count > 1)
    }

    static func read(_ history: Bool, at date: Date) -> Self? {
        readEntry(history, at: date).card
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
