import Foundation

struct AlbumMembership: Sendable {
    var filed = Set<String>()
    var family = Set<String>()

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
    var needsAlbums: Bool { filed != nil || family }

    var remote: [String: String] {
        var result = [String: String]()
        if let filed { result["album"] = filed ? "in" : "out" }
        if let city { result["city"] = city }
        if family { result["family"] = "1" }
        if group { result["group"] = "1" }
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
        default:
            let place = word.hasSuffix("市") ? String(word.dropLast()) : word
            guard CityIndex.names.contains(place) else { return false }
            city = place
        }
        return true
    }

    func includes(_ photo: LocalPhoto, _ record: PhotoInsight?, membership: AlbumMembership?) -> Bool {
        if let backup, (photo.backed && !photo.ingestFailed) != backup { return false }
        if let filed, membership?.filed.contains(photo.id) != filed { return false }
        if family && membership?.family.contains(photo.id) != true { return false }
        if group && (photo.video || record?.faceReady != true || (record?.faceCount ?? 0) < 2) { return false }
        if let city {
            guard let y = photo.latitude, let x = photo.longitude, let place = CityIndex.lookup(y, x),
                  place == city || place.hasSuffix(" · " + city) else { return false }
        }
        return true
    }

    // Longest phrases first so a negative condition cannot turn into a positive one.
    private static let replacements: [([String], String)] = [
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
        let input = input.replacingOccurrences(of: "最近半年", with: "最近6个月")
        var text = input
        var structured = false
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
        return text.split(whereSeparator: \.isWhitespace).compactMap { part -> String? in
            var word = String(part)
            for prefix in ["但还","并且","但是","同时","以及","但","且","的","在"] where word.hasPrefix(prefix) {
                word = String(word.dropFirst(prefix.count))
            }
            if word.hasSuffix("的") { word.removeLast() }
            return word.isEmpty ? nil : word
        }.joined(separator: " ")
    }

    static func dates(_ word: String, today: Date, calendar: Calendar) -> (String, String)? {
        guard word.hasPrefix("最近"), let last = word.last else { return nil }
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
