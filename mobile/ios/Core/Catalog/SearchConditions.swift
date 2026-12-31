import Foundation

struct AlbumMembership: Sendable {
    var filed = Set<String>()
    var family = Set<String>()
    var wechat = Set<String>()

    static func isWeChat(_ text: String) -> Bool {
        let name = text.lowercased()
        return name.contains("微信") || name.contains("wechat") || name.hasPrefix("mmexport") || name.hasPrefix("wx_camera")
    }

    static func familyName(_ name: String) -> Bool {
        ["家人", "家庭", "全家", "家族", "family"].contains { name.localizedCaseInsensitiveContains($0) }
    }
}

struct SearchConditions: Sendable {
    var filed: Bool?
    var backup: Bool?
    var family = false
    var group = false
    var city: String?
    var unfavorited = false
    var person = false
    var night = false
    var minimumBytes: Int64?
    var screenshotsOrChat = false
    var needsAlbums: Bool { filed != nil || family || screenshotsOrChat }
    var needsFaces: Bool { group || person }

    static func atNight(_ date: Date, calendar: Calendar) -> Bool {
        guard date != .distantPast else { return false }
        let hour = calendar.component(.hour, from: date)
        return hour >= 18 || hour < 6
    }

    var remote: [String: String] {
        var result = [String: String]()
        if let filed { result["album"] = filed ? "in" : "out" }
        if let city { result["city"] = city }
        if family { result["family"] = "1" }
        if group { result["group"] = "1" }
        if person { result["person"] = "1" }
        if night { result["night"] = "1"; result["timeZone"] = TimeZone.current.identifier }
        if unfavorited { result["unfavorited"] = "1" }
        if let minimumBytes { result["minBytes"] = String(minimumBytes) }
        if screenshotsOrChat { result["screenshotsOrChat"] = "1" }
        return result
    }

    mutating func accept(_ word: String) -> Bool {
        switch word {
        case "未加入相册": filed = false
        case "已加入相册": filed = true
        case "未独立备份": backup = false
        case "已独立备份": backup = true
        case "家人": family = true
        case "合照": group = true
        case "未收藏": unfavorited = true
        case "有人物": person = true
        case "晚上": night = true
        case "截图或微信图片": screenshotsOrChat = true
        default:
            if let value = Self.bytes(word) { minimumBytes = value; return true }
            let place = word.hasSuffix("市") ? String(word.dropLast()) : word
            guard CityIndex.names.contains(place) else { return false }
            city = place
        }
        return true
    }

    static func matchesCity(_ city: String, in place: String) -> Bool {
        let name = city.replacingOccurrences(of: " ", with: "")
        let key = name.hasSuffix("市") ? String(name.dropLast()) : name
        guard !key.isEmpty else { return false }
        let components = "·" + place.replacingOccurrences(of: " ", with: "") + "·"
        return components.contains("·\(key)·") || components.contains("·\(key)市·")
    }

    func includes(_ photo: LocalPhoto, _ record: PhotoInsight?, membership: AlbumMembership?, calendar: Calendar = .current) -> Bool {
        if unfavorited && photo.favorite { return false }
        if night && !Self.atNight(photo.date, calendar: calendar) { return false }
        if let minimumBytes, max(photo.originalBytes ?? 0, record?.bytes ?? 0) < minimumBytes { return false }
        if screenshotsOrChat && (photo.video || (!photo.screenshot && membership?.wechat.contains(photo.id) != true &&
            !AlbumMembership.isWeChat(record?.filename ?? photo.originalName ?? ""))) { return false }
        if let backup, photo.receiptUnavailable || (photo.backed && !photo.ingestFailed) != backup { return false }
        if let filed, membership?.filed.contains(photo.id) != filed { return false }
        if family && membership?.family.contains(photo.id) != true { return false }
        if needsFaces && (photo.video || record?.faceReady != true || (record?.faceCount ?? 0) < (group ? 2 : 1)) { return false }
        if let city {
            guard let y = photo.latitude, let x = photo.longitude, let place = CityIndex.lookup(y, x),
                  Self.matchesCity(city, in: place) else { return false }
        }
        return true
    }

    // GB/MB follow decimal units. Reject invalid or unrepresentable input
    // instead of broadening a size filter to include every photo.
    private static func bytes(_ word: String) -> Int64? {
        for (unit, multiplier) in [("GB以上", 1e9), ("MB以上", 1e6)] where word.hasSuffix(unit) {
            if let value = Double(word.dropLast(unit.count)), value > 0, value.isFinite,
               let bytes = Int64(exactly: (value * multiplier).rounded(.up)) { return bytes }
        }
        return nil
    }

    // Longest phrases first so a negative condition cannot turn into a positive one.
    private static let replacements: [([String], String)] = [
        (["截图和微信保存图片","截图或微信保存图片","截图和微信图片","截图或微信图片"],"截图或微信图片"),
        (["尚未整理","还没有整理","没有整理","未整理"],"未加入相册"),
        (["没有收藏","尚未收藏","未收藏"],"未收藏"),
        (["已备份但手机仍保留","已经备份但手机仍保留","手机仍保留的已备份","已经备份","已备份"],"已独立备份"),
        (["拍摄于晚上","晚上拍摄","夜间","晚上"],"晚上"),
        (["包含人物","有人物","含有人脸"],"有人物"),
        (["还没有加入相册","还没加入相册","没有加入相册","没加入相册","未加入任何相册","未加入相册","未入相册","未归档"],"未加入相册"),
        (["已经加入相册","已加入相册","已归档"],"已加入相册"),
        (["还没有独立备份","还没独立备份","尚未独立备份","没有独立备份","没独立备份","未独立备份"],"未独立备份"),
        (["已完成独立备份","已经独立备份","已独立备份"],"已独立备份"),
        (["收藏过","已收藏"],"收藏"),
        (["全家福","家庭合照","家人合照","家人合影","家庭合影"],"家人 合照"),
        (["多人合照","多人合影","合影"],"合照")
    ]
    private static let duration = try? NSRegularExpression(pattern: "(?:最近|过去|近)([0-9一二三四五六七八九十两]{1,3})个?(月|周|天|年)")
    private static func number(_ value: String) -> Int? {
        if let n = Int(value) { return n }
        let table: [Character: Int] = ["一":1,"二":2,"两":2,"三":3,"四":4,"五":5,"六":6,"七":7,"八":8,"九":9]
        if value.count == 1, let key = value.first, let n = table[key] { return n }
        let parts = value.split(separator: "十", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy({ $0.count <= 1 }) else { return nil }
        let tens = parts[0].first.flatMap { table[$0] } ?? 1
        let units = parts[1].first.flatMap { table[$0] } ?? 0
        return tens * 10 + units
    }
    static func normalize(_ input: String) -> String {
        let original = input.replacingOccurrences(of: "最近半年", with: "最近6个月")
        var text = original.replacingOccurrences(of: #"([0-9]{4})\s*年\s*(?:以前|之前)"#,
            with: " $1年以前 ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?i)([0-9]+(?:\.[0-9]+)?)\s*GB\s*以上"#, with: " $1GB以上 ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?i)([0-9]+(?:\.[0-9]+)?)\s*MB\s*以上"#, with: " $1MB以上 ", options: .regularExpression)
        for (index, numeral) in ["一", "二", "三", "四", "五"].enumerated() {
            let stars = index + 1
            let pattern = #"(?<![0-9])(?:至少|评分)?[\#(numeral)\#(stars)]\s*星(?:级)?(?:及以上|以上|起)?"#
            text = text.replacingOccurrences(of: pattern, with: " \(stars)星 ", options: .regularExpression)
        }
        text = text.replacingOccurrences(of: "实况照片", with: " 实况 ")
            .replacingOccurrences(of: #"(?i)RAW照片"#, with: " RAW ", options: .regularExpression)
        var structured = text != original
        let input = text
        let matches = duration?.matches(in: input, range: NSRange(input.startIndex..., in: input)) ?? []
        for item in matches.reversed() {
            guard let span = Range(item.range, in: input), let amount = Range(item.range(at: 1), in: input),
                  let unit = Range(item.range(at: 2), in: input), let n = number(String(input[amount])), (1...999).contains(n)
            else { continue }
            let suffix = input[unit] == "月" ? "个月" : String(input[unit])
            text.replaceSubrange(span, with: " 最近\(n)\(suffix) ")
            structured = true
        }
        for (forms, canonical) in replacements {
            for form in forms where text.contains(form) {
                text = text.replacingOccurrences(of: form, with: " " + canonical + " ")
                structured = true
            }
        }
        guard structured else { return text }
        text = text.replacingOccurrences(of: "[、，,。]", with: " ", options: .regularExpression)
        return text.split(whereSeparator: \.isWhitespace).compactMap { part -> String? in
            var word = String(part)
            for prefix in ["但还","并且","但是","同时","以及","但","且","的","在"] where word.hasPrefix(prefix) {
                word = String(word.dropFirst(prefix.count))
            }
            if word.hasSuffix("的") { word.removeLast() }
            return word.isEmpty ? nil : word
        }.joined(separator: " ")
    }

    static func gregorian(_ source: Calendar) -> Calendar {
        guard source.identifier != .gregorian else { return source }
        var result = Calendar(identifier: .gregorian)
        result.timeZone = source.timeZone
        return result
    }

    static func dates(_ word: String, today: Date, calendar: Calendar) -> (String, String)? {
        guard word.hasPrefix("最近"), let last = word.last else { return nil }
        let calendar = gregorian(calendar)
        let unit: Calendar.Component
        switch last {
        case "天": unit = .day
        case "周": unit = .day
        case "月": unit = .month
        case "年": unit = .year
        default: return nil
        }
        let raw = word.dropFirst(2).dropLast().filter { $0 != "个" }
        guard let n = Int(raw), (1...999).contains(n) else { return nil }
        // Both endpoints are inclusive. Use calendar days so DST transitions do not shift the range.
        let amount = last == "周" ? n * 7 : n
        guard let start = calendar.date(byAdding: unit, value: unit == .day ? 1 - amount : -amount, to: today) else { return nil }
        func display(_ d: Date) -> String {
            let c = calendar.dateComponents([.year,.month,.day], from: d)
            return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
        }
        return (display(start), display(today))
    }

    static func interval(_ filter: [String:String], _ calendar: Calendar) -> Range<Date>? {
        let calendar = gregorian(calendar)
        func day(_ input: String?) -> Date? {
            guard let input else { return nil }
            let parts = input.split(separator: "-").compactMap { Int($0) }
            guard parts.count == 3 else { return nil }
            return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
        }
        guard let start = day(filter["dateFrom"]), let last = day(filter["dateTo"]),
              let end = calendar.date(byAdding: .day, value: 1, to: last), start < end else { return nil }
        return start..<end
    }
}
