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
                if byID[row.id] == nil || group.isExactDuplicate { byID[row.id] = group }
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
                reasons.append(group.isExactDuplicate
                               ? String(localized: "原件摘要相同，组内已标记保留项")
                               : "\(group.reviewKind?.displayTitle ?? group.kind)组内另有保留项")
            }
            if let record, !record.problems.isEmpty, !row.video {
                reasons.append("疑似" + record.problems.joined(separator: "、"))
            }
            if row.video && bytes >= 500_000_000 { reasons.append("大视频，占用较多空间") }
            guard !reasons.isEmpty else { continue }
            let signal = LibrarySignal.resolve(GalleryItem(local: row), queue: queue[row.id])
            let risk: Risk
            if signal != .verified || group == nil { risk = .high }
            else if group?.isExactDuplicate == true { risk = .lower }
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

enum OrganizationCategory: String, CaseIterable, Sendable, Identifiable {
    case blurry = "可能模糊", screenshots = "长期未使用截图", large = "超大视频"
    case unfiled = "未归入相册", unverified = "尚未独立备份"
    var id: String { rawValue }
    var icon: String {
        switch self {
        case .blurry: "camera.aperture"
        case .screenshots: "rectangle.dashed"
        case .large: "video"
        case .unfiled: "rectangle.stack.badge.plus"
        case .unverified: "externaldrive.badge.exclamationmark"
        }
    }
    var explanation: String {
        switch self {
        case .blurry: "根据已完成的本机清晰度分析推荐。请先放大检查。"
        case .screenshots: "截取和修改已满 180 天，排除收藏、已入册和应用内的近期使用记录。未开启历史或未记录的使用无法判断。"
        case .large: "已知原件大小至少 1 GB，包含收藏。未知大小的项目需完成本机分析。"
        case .unfiled: "不在可访问的普通相册中。系统分类和微信来源相册不计入。"
        case .unverified: "缺少有效的独立备份回执，可能是仅本机照片。请先核验备份。"
        }
    }
    func key(_ photo: LocalPhoto) -> String { rawValue + "|" + photo.id }
}

struct OrganizationReport: Sendable {
    var groups: [String:[ReviewSet]] = [:]
    var entries: [OrganizationCategory:[LocalPhoto]] = [:]
    var unknownVideos = 0
    var unanalyzed = 0

    static func make(_ photos: [LocalPhoto], records: [String:PhotoInsight], groups: [ReviewSet],
                     membership: AlbumMembership?, history: StudioHistory, choices: ReviewDecisions,
                     now: Date = Date()) throws -> Self {
        var report = Self()
        let cutoff = now.addingTimeInterval(-180 * 86400)
        let recent = Set((history.viewed + history.edited).compactMap(\.local))
        let visible = Dictionary(photos.map { ($0.id, $0) }, uniquingKeysWith: { a,_ in a })
        for group in groups where !choices.hidden.contains(group.id) {
            try Task.checkCancellation()
            guard group.photos.count > 1, group.photos.allSatisfy({ photo in
                guard let value = visible[photo.id] else { return false }
                return photo.modified != nil && value.modified == photo.modified
            }) else { continue }
            report.groups[group.kind, default: []].append(group)
        }
        for (i, photo) in photos.enumerated() {
            if i.isMultiple(of: 128) { try Task.checkCancellation() }
            func append(_ category: OrganizationCategory) {
                if let modified = photo.modified, choices.ignoredSuggestions?[category.key(photo)] == modified { return }
                report.entries[category, default: []].append(photo)
            }
            let info = records[photo.id].flatMap { photo.modified != nil && $0.modified == photo.modified ? $0 : nil }
            if photo.video {
                let bytes = max(info?.bytes ?? 0, photo.originalBytes ?? 0)
                if bytes >= 1_000_000_000 { append(.large) }
                if bytes == 0 { report.unknownVideos += 1 }
            } else if let info {
                if info.problems.contains("模糊") { append(.blurry) }
            } else { report.unanalyzed += 1 }
            if let membership, !membership.filed.contains(photo.id) {
                append(.unfiled)
                if photo.screenshot, !photo.favorite, photo.date != .distantPast, photo.date <= cutoff,
                   (photo.modified ?? .infinity) <= cutoff.timeIntervalSince1970,
                   !recent.contains(photo.id), (history.screenshotActivity?[photo.id] ?? .distantPast) <= cutoff {
                    append(.screenshots)
                }
            }
            if !photo.backed || photo.ingestFailed { append(.unverified) }
        }
        return report
    }
}
