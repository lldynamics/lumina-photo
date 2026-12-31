import Foundation
import CoreGraphics
import CryptoKit

struct PhotoInsight: Sendable, Codable {
    let modified: Double?
    var digest: String?
    var bytes: Int64 = 0
    var light = 0.5
    var sharpness = 10.0
    var filename: String?
    var closed = false
    var ocrReady = false
    var faceReady = false
    var faceCount: Int?
    var text = ""
    var signature: UInt64?
    var scenes = [SceneTopic]()
    var labels = [String]()
    var problems: [String] {
        var values = [String]()
        if light < 0.17 { values.append("过暗") }
        if sharpness < 4.2 { values.append("模糊") }
        if closed { values.append("闭眼") }
        return values
    }
    func matches(_ term:String) -> Bool {
        let needle = term.replacingOccurrences(of:" ",with:"")
        return text.replacingOccurrences(of:" ",with:"").localizedStandardContains(needle)
            || labels.contains(term) || problems.contains(term) || filename?.localizedStandardContains(term) == true
    }
}

/// Canonical, locale-independent review group kinds with backward-compatible Chinese decoding.
enum ReviewKind: String, CaseIterable, Codable, Sendable {
    case exact = "exact"
    case burst = "burst"
    case similar = "similar"

    init?(anyValue: String) {
        if let direct = Self(rawValue: anyValue) {
            self = direct
            return
        }
        switch anyValue {
        case "完全重复": self = .exact
        case "连拍": self = .burst
        case "相似": self = .similar
        default: return nil
        }
    }

    var legacyValue: String {
        switch self {
        case .exact: "完全重复"
        case .burst: "连拍"
        case .similar: "相似"
        }
    }

    var displayTitle: String {
        switch self {
        case .exact: String(localized: "完全重复")
        case .burst: String(localized: "连拍")
        case .similar: String(localized: "相似")
        }
    }
}

struct ReviewSet: Identifiable, Sendable {
    let kind: String
    let photos: [LocalPhoto]
    let id: String

    var reviewKind: ReviewKind? { ReviewKind(anyValue: kind) }
    var isExactDuplicate: Bool { reviewKind == .exact }

    init(kind: String, photos: [LocalPhoto]) {
        self.kind = kind
        self.photos = photos
        // Ranking and favorite changes must not change the group's identity.
        let key = photos.map(\.id).sorted().joined(separator: "\u{0}")
        id = kind + SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func reasons(for photo: LocalPhoto, records: [String: PhotoInsight]) -> [String] {
        var labels = [String]()
        if photo.favorite { labels.append("已收藏") }
        if let info = records[photo.id] {
            if info.sharpness >= 4.2 && info.sharpness == photos.compactMap({ records[$0.id]?.sharpness }).max() {
                labels.append("组内清晰度最高")
            }
            if info.faceReady && !info.closed && photos.contains(where: { records[$0.id]?.closed == true }) {
                labels.append("未检出闭眼")
            }
            if info.light >= 0.17 && photos.contains(where: { (records[$0.id]?.light ?? 1) < 0.17 }) {
                labels.append("曝光较好")
            }
        }
        if photo.pixels > 0 && photo.pixels == photos.map(\.pixels).max() { labels.append("组内像素最高") }
        if photo.backed { labels.append("有独立备份记录") }
        if labels.isEmpty { labels.append(kind == "完全重复" ? "原件摘要一致" : "综合评分优先，请人工确认") }
        return labels
    }

    func estimate(keeping id: String, records: [String: PhotoInsight]) -> (bytes: Int64, unknown: Int) {
        var size: Int64 = 0, unknown = 0
        for item in photos where item.id != id {
            let bytes = records[item.id].flatMap { record in
                item.modified != nil && record.modified == item.modified && record.bytes > 0 ? record.bytes : nil
            } ?? item.originalBytes ?? 0
            if bytes > 0 { size += bytes } else { unknown += 1 }
        }
        return (size, unknown)
    }
    static func groups(_ photos:[LocalPhoto], _ records:[String:PhotoInsight]) -> [Self] {
        var exact = [String:[LocalPhoto]](), bursts = exact
        var buckets = [UInt64:[Int]]()
        var clusters = [[LocalPhoto]]()
        var sums = [UInt64]()
        func quality(_ p:LocalPhoto) -> Double {
            let record = records[p.id]
            let pixels = min(40.0,Double(p.pixels)/1e6)
            let score = min(24.0, record?.sharpness ?? 0) - Double(record?.problems.count ?? 0)*25
            return (p.favorite ? 100 : 0) + (p.backed ? 1 : 0) + pixels + score
        }
        for p in photos {
            guard let record = records[p.id], record.modified == p.modified else { continue }
            if let key = record.digest { exact[key, default:[]].append(p) }
            if let key = p.burst { bursts[key, default:[]].append(p) }
            guard let sig = record.signature, sig.nonzeroBitCount > 5, sig.nonzeroBitCount < 59 else { continue }
            let keys: [UInt64] = (0..<4).map { ((sig >> ($0 * 16)) & 65535) | (UInt64($0) << 16) }
            var hit: Int?
            for key in keys {
                if let i = buckets[key]?.suffix(96).first(where: { (sums[$0] ^ sig).nonzeroBitCount <= 6 &&
                    abs((records[clusters[$0][0].id]?.light ?? 0) - record.light) < 0.16 }) {
                    hit = i; break
                }
            }
            if let hit { clusters[hit].append(p) }
            else {
                for key in keys { buckets[key, default:[]].append(clusters.count) }
                sums.append(sig); clusters.append([p])
            }
        }
        func sets(_ kind:String,_ values:[[LocalPhoto]]) -> [Self] {
            values.filter { $0.count > 1 }.map { group in
                Self(kind:kind, photos:group.sorted {
                    let left = quality($0), right = quality($1)
                    return left == right ? $0.id < $1.id : left > right
                })
            }.sorted { $0.photos[0].date > $1.photos[0].date }
        }
        let distinct = clusters.filter { group in
            guard group.count>1 else { return false }
            let first = records[group[0].id]?.digest
            return first == nil || group.contains { records[$0.id]?.digest != first }
        }
        return sets("完全重复",Array(exact.values)) + sets("连拍",Array(bursts.values)) + sets("相似",distinct)
    }
}

struct SearchPreset: Hashable, Codable, Sendable {
    struct Facet: Hashable, Codable, Sendable {
        let label: String
        let name: String
        let value: String
    }
    var text = ""
    var mode = 0
    var facets = [Facet]()
    var title: String { (facets.map(\.label) + [text]).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines) }
    var tokens: [String] { PhotoQuery.phrase(text).split(whereSeparator: \.isWhitespace).map(String.init) }
    var filter: [String: String] {
        var result = PhotoQuery(text).filter
        if mode == 1 || mode == 3 {
            for facet in facets where ["personId", "location"].contains(facet.name) { result[facet.name] = facet.value }
        }
        return result
    }
    mutating func replaceToken(at index: Int, with replacement: String?) {
        var values = tokens
        guard values.indices.contains(index) else { return }
        if let replacement { values[index] = replacement }
        else { values.remove(at: index) }
        text = values.joined(separator: " ")
    }

    func canPreview(offline: Bool) -> Bool { mode == 0 || (offline && mode != 2) }
    var submitLabel: String {
        switch mode {
        case 1: "在 NAS 搜索"
        case 2: "用 NAS 的 AI 搜索"
        case 3 where localScope: "搜索本机和 NAS"
        case 3: "在 NAS 搜索"
        default: "搜索本机"
        }
    }
    var localScope: Bool { (mode == 0 || mode == 3) && facets.isEmpty }
    var relaxed: Self? {
        var result = self
        guard tokens.count + facets.count > 1 else { return nil }
        if !facets.isEmpty { result.facets.removeLast() }
        else { result.text = tokens.dropLast().joined(separator: " ") }
        return result.title.isEmpty ? nil : result
    }
    var scopeLabel: String {
        switch mode {
        case 3: "全部"
        case 2: "AI 语义"
        case 1: "NAS"
        default: "本机"
        }
    }
}

struct SearchHistory: Codable, Sendable {
    var recent = [SearchPreset]()
    var saved = [SearchPreset]()
    mutating func record(_ value: SearchPreset) {
        guard !value.title.isEmpty else { return }
        recent.removeAll { $0 == value }
        recent.insert(value, at: 0)
        recent = Array(recent.prefix(24))
    }
    mutating func pin(_ value: SearchPreset) {
        if saved.contains(value) { saved.removeAll { $0 == value } }
        else if !value.title.isEmpty { saved.insert(value, at: 0) }
    }
}

struct OCRHit: Sendable {
    let before: String
    let match: String
    let after: String
    static func find(_ text: String, words: [String]) -> Self? {
        guard !words.isEmpty, !text.isEmpty else { return nil }
        let clean = text.filter { !$0.isWhitespace }
        for word in words where !word.isEmpty {
            if let hit = clean.range(of: word, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]) {
                return Self(before: String(clean[..<hit.lowerBound].suffix(6)), match: String(clean[hit]),
                            after: String(clean[hit.upperBound...].prefix(10)))
            }
        }
        return nil
    }
}

struct SearchBatch: Sendable {
    let results: [GalleryItem]
    let excerpts: [String: OCRHit]
    static func combine(local: [LocalPhoto], localHits: Set<String>, remote: [RemotePhoto],
                        mode: Int, index: [String: PhotoInsight], keywords: [String]) -> Self {
        if mode == 2 {
            var seen = Set<Int>()
            return Self(results: remote.filter { seen.insert($0.id).inserted }.map { GalleryItem(local: nil, remote: $0) }, excerpts: [:])
        }
        let photos = GalleryItem.merged(local: local, remote: remote).filter { row in
            (mode != 1 && localHits.contains(row.id)) || (mode != 0 && row.remote != nil)
        }
        var hits = [String: OCRHit]()
        if mode != 1 && !keywords.isEmpty {
            for photo in photos {
                guard let local = photo.local, let value = index[local.id], value.modified == local.modified,
                      let hit = OCRHit.find(value.text, words: keywords) else { continue }
                hits[photo.id] = hit
            }
        }
        return Self(results: photos, excerpts: hits)
    }
}
