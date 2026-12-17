import Foundation

struct SpaceAdvice: Identifiable, Sendable {
    enum Risk: String, Sendable { case lower = "较低风险", review = "需仔细比较", high = "高风险" }

    let photo: LocalPhoto
    let group: ReviewSet?
    let bytes: Int64
    let backup: LibrarySignal
    let reasons: [String]
    let risk: Risk
    var id: String { photo.id }

    var caution: String {
        switch risk {
        case .high:
            return backup == .verified ? "这可能是唯一的拍摄瞬间。画质判断会出错，请先预览。" :
                "独立备份未确认。请先备份，避免失去唯一原件。"
        case .review:
            return "连拍或相似照片的内容可能不同。请比较表情、动作和构图。"
        case .lower:
            return "原件摘要相同，收藏、调整和相册归属仍可能不同。"
        }
    }

    static func make(photos: [LocalPhoto], groups: [ReviewSet], records: [String: PhotoInsight],
                     choices: ReviewDecisions, queue: [String: QueueState]) -> [Self] {
        // A photo may occur in duplicate, burst and similarity groups at once.
        // Protect every keeper, even when it is a candidate in another group.
        let current = Dictionary(photos.compactMap { row in row.modified.map { (row.id, $0) } },
                                 uniquingKeysWith: { a, _ in a })
        var protected = Set<String>()
        var byID = [String: ReviewSet]()
        for group in groups {
            guard !choices.hidden.contains(group.id), group.photos.count >= 2,
                  group.photos.allSatisfy({ current[$0.id] != nil && current[$0.id] == $0.modified }),
                  let keeper = choices.keeper(group) else { continue }
            protected.insert(keeper.id)
            for row in group.photos where row.id != keeper.id {
                if byID[row.id] == nil || group.kind == "完全重复" { byID[row.id] = group }
            }
        }
        var result = [Self]()
        for row in photos {
            guard !row.favorite, row.modified != nil, !protected.contains(row.id) else { continue }
            let record = records[row.id].flatMap { $0.modified == row.modified ? $0 : nil }
            let bytes = max(0, (record?.bytes ?? 0) > 0 ? (record?.bytes ?? 0) : (row.originalBytes ?? 0))
            let group = byID[row.id]
            var reasons = [String]()
            if let group {
                reasons.append(group.kind == "完全重复" ? "原件摘要相同，组内已标记保留项" : "\(group.kind)组内另有保留项")
            }
            if let record, !record.problems.isEmpty, !row.video {
                reasons.append("疑似" + record.problems.joined(separator: "、"))
            }
            if row.video && bytes >= 500_000_000 { reasons.append("大视频，占用较多空间") }
            guard !reasons.isEmpty else { continue }
            let signal = LibrarySignal.resolve(GalleryItem(local: row), queue: queue[row.id])
            let risk: Risk
            if signal != .verified || group == nil { risk = .high }
            else if group?.kind == "完全重复" { risk = .lower }
            else { risk = .review }
            result.append(Self(photo: row, group: group, bytes: bytes, backup: signal, reasons: reasons, risk: risk))
        }
        return result.sorted {
            if $0.bytes != $1.bytes { return $0.bytes > $1.bytes }
            if $0.photo.date != $1.photo.date { return $0.photo.date > $1.photo.date }
            return $0.id < $1.id
        }
    }
}
