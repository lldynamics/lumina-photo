import Foundation

/// A manual deletion is independent of automatic backup and receipt-based space cleanup.
/// Capture the actual selection, never expand it by matching a filename or a nearby date.
enum RemovalScope: String, Identifiable, CaseIterable, Sendable {
    case device, nas, both
    var id: String { rawValue }
    var includesDevice: Bool { self != .nas }
    var includesNAS: Bool { self != .device }
    var title: String {
        switch self {
        case .device: String(localized: "仅删除本机原件")
        case .nas: String(localized: "仅移入 NAS 回收站")
        case .both: String(localized: "同时删除本机与 NAS 原件")
        }
    }
    var icon: String {
        switch self {
        case .device: "photo.on.rectangle"
        case .nas: "externaldrive"
        case .both: "trash"
        }
    }
}

extension GallerySession {
    var canManageTrash: Bool {
        guard let role, role == "admin" || role == "member" else { return false }
        return account?.role == nil || account?.role == role
    }
}

struct RemovalPlan: Identifiable, Sendable {
    let id = UUID()
    let items: [GalleryItem]
    let device: [LocalPhoto]
    private(set) var nas: [RemotePhoto]
    let session: GallerySession?
    private let queuedIDs: Set<String>
    var unverified: Int {
        let now = Date()
        return device.lazy.filter { photo in
            guard photo.backed, !photo.ingestFailed, !photo.receiptUnavailable,
                  !queuedIDs.contains(photo.id), let proof = photo.releaseProofAt else { return true }
            // Use the same ten-minute upper bound as the space release review.
            return !(0..<600).contains(now.timeIntervalSince(proof))
        }.count
    }
    let queued: Int
    let missing: Int
    let matches: Int

    init(_ items: [GalleryItem], session: GallerySession?, queue: [String: QueueState] = [:]) {
        self.items = items
        self.session = session
        var localIDs = Set<String>(), nasIDs = Set<Int>()
        let local = items.compactMap(\.local).filter { localIDs.insert($0.id).inserted }
        let remote = items.compactMap(\.remote).filter { nasIDs.insert($0.id).inserted }
        device = local
        nas = remote
        queuedIDs = Set(local.lazy.map(\.id).filter { queue[$0] != nil })
        queued = queuedIDs.count
        missing = remote.lazy.filter { $0.isMissing == true }.count
        matches = items.lazy.filter { $0.local != nil && $0.remote != nil }.count
    }

    /// Bind a missing digest only when the selection already carried the very same scan revision.
    /// A legacy row with neither identifier must be refreshed and reselected.
    @MainActor func bindingMissingVersions(_ verify: (RemotePhoto) async throws -> RemotePhoto?) async throws -> Self {
        var copy = self
        for (index, row) in nas.enumerated() where row.identity == nil {
            try Task.checkCancellation()
            guard row.sourceVersion?.isEmpty == false, row.contentKey == nil,
                  let fresh = try await verify(row), row.acceptsVerification(fresh), fresh.deletedAt == nil
            else { throw RemovalFailure.changed }
            copy.nas[index] = fresh
        }
        _ = try TrashRequest(action: .trash, rows: copy.nas)
        return copy
    }

    var choices: [RemovalScope] {
        RemovalScope.allCases.filter {
            (!$0.includesDevice || !device.isEmpty) && (!$0.includesNAS || !nas.isEmpty)
        }
    }

    func summary(_ scope: RemovalScope) -> String {
        switch scope {
        case .device:
            String(localized: "从系统照片图库删除 \(device.count) 项，保留 NAS 文件。")
        case .nas:
            String(localized: "将 \(nas.count) 项移入 NAS 回收站，保留本机原件。")
        case .both:
            String(localized: "先将 \(nas.count) 项移入 NAS 回收站，再向系统申请删除 \(device.count) 项本机原件。")
        }
    }

    func warning(_ scope: RemovalScope) -> String {
        var lines = [summary(scope)]
        if scope.includesNAS, let session {
            lines.append(String(localized: "目标图库为「\(session.displayName)」(\(session.origin.host ?? ""))，其他用户也会看到变化。"))
        }
        if scope == .both { lines.append(String(localized: "系统删除若取消或失败，NAS 项目仍在回收站，可单独恢复。")) }
        if scope.includesDevice {
            if unverified > 0 { lines.append(String(localized: "\(unverified) 项本机原件没有可确认的独立备份，可能是唯一副本。")) }
            lines.append(String(localized: "若已启用 iCloud 照片，删除将同步到其他设备。"))
        }
        return lines.joined(separator: "\n\n")
    }
}

enum RemovalFailure: LocalizedError {
    case incompatible, unavailable, changed, unsupported, readOnly, offline, account, busy, receipt, cancelled, uploading
    var errorDescription: String? {
        switch self {
        case .incompatible: String(localized: "NAS 不支持版本核验，请先更新相册服务并刷新图库。")
        case .unavailable: String(localized: "部分原件已不可访问，请检查照片权限并重新选择。")
        case .changed: String(localized: "项目或所在图库已变化，请刷新后重新选择。")
        case .unsupported: String(localized: "所选项目包含系统不允许删除的照片或视频。请取消选择这些项目。")
        case .readOnly: String(localized: "当前 NAS 账号没有修改权限。")
        case .offline: String(localized: "NAS 未连接，请联网后刷新图库。")
        case .account: String(localized: "当前图库或登录状态已变化，请返回图库重新选择。")
        case .busy: String(localized: "另一项删除或恢复正在进行，请稍后再试。")
        case .receipt: String(localized: "未能确认全部 NAS 结果，请刷新回收站和图库后核对。")
        case .cancelled: String(localized: "已取消系统删除。")
        case .uploading: String(localized: "部分原件正在上传，请等上传完成后再删除。")
        }
    }
}

struct TrashRequest: Encodable, Sendable {
    enum Action: String, Encodable, Sendable { case trash, restore }
    struct Version: Encodable, Sendable {
        let id: Int
        let libraryId: Int
        let filename: String
        let mediaType: String
        let fileSize: Int64
        let mtimeMs: Double
        let contentKey: String
        let sourceVersion: String?
        let deletedAt: String?
    }
    let action: Action
    let mediaIds: [Int]
    let expected: [Version]

    init(action: Action, rows: [RemotePhoto]) throws {
        let ids = rows.map(\.id)
        guard !ids.isEmpty, ids.allSatisfy({ $0 > 0 }), Set(ids).count == ids.count else { throw RemovalFailure.changed }
        self.action = action
        mediaIds = ids
        expected = try rows.map { row in
            guard let library = row.libraryId, library > 0, let time = row.mtimeMs, time.isFinite,
                  let digest = row.contentKey, row.identity != nil, row.fileSize > 0,
                  action == .restore ? row.deletedAt?.isEmpty == false : row.deletedAt == nil else { throw RemovalFailure.changed }
            return Version(id: row.id, libraryId: library, filename: row.filename, mediaType: row.mediaType,
                           fileSize: row.fileSize, mtimeMs: time, contentKey: digest.lowercased(),
                           sourceVersion: row.sourceVersion, deletedAt: row.deletedAt)
        }
    }

    private enum CodingKeys: CodingKey { case action, mediaIds, expected }
    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        // A server that predates checked writes must reject the action, never silently drop the conditions.
        try values.encode(action.rawValue + "Checked", forKey: .action)
        try values.encode(mediaIds, forKey: .mediaIds)
        try values.encode(expected, forKey: .expected)
    }
}

struct TrashReply: Decodable, Sendable {
    struct Issue: Decodable, Sendable {
        let mediaId: Int
        let reason: String

        var explanation: String {
            switch reason {
            case "offline": String(localized: "原磁盘离线")
            case "missing": String(localized: "原文件缺失")
            case "system-trash": String(localized: "请先从服务器的系统废纸篓放回原文件")
            case "changed": String(localized: "原文件或整理记录已变化")
            case "unreadable": String(localized: "无法读取原文件")
            default: String(localized: "需在 NAS 上检查原件")
            }
        }
    }

    let ok: Bool?
    let affected: Int?
    let restoredIds: [Int]?
    let restoreIssues: [Issue]?

    func restored(for ids: [Int]) throws -> Set<Int> {
        let restored = restoredIds ?? []
        let rejected = (restoreIssues ?? []).map(\.mediaId)
        let requested = Set(ids)
        guard Set(restored + rejected).count == restored.count + rejected.count,
              Set(restored + rejected).isSubset(of: requested),
              (ok == true && affected == restored.count && restoredIds != nil) ||
              (ok != true && restored.isEmpty && !rejected.isEmpty && (affected ?? 0) == 0)
        else { throw RemovalFailure.receipt }
        return Set(restored)
    }
}

extension RemotePhoto {
    func sameOriginal(as other: RemotePhoto) -> Bool {
        canRepresent(other) && libraryId == other.libraryId &&
        (sourceVersion == nil || sourceVersion == other.sourceVersion)
    }
}

struct RemovalResult: Sendable {
    var removedDevice = Set<String>()
    var trashed = [RemotePhoto]()
    var restored = Set<Int>()
    var sentNASRequest = false
    var problems = [String]()
    var changed: Bool { !removedDevice.isEmpty || !trashed.isEmpty || !restored.isEmpty }
    var needsRefresh: Bool { changed || sentNASRequest }

    var message: String {
        var lines = [String]()
        if !removedDevice.isEmpty { lines.append(String(localized: "已从系统照片图库删除 \(removedDevice.count) 项。")) }
        if !trashed.isEmpty { lines.append(String(localized: "NAS 回收站中已确认 \(trashed.count) 项。")) }
        if !restored.isEmpty { lines.append(String(localized: "已将 \(restored.count) 项恢复到 NAS 图库。")) }
        lines += problems
        return lines.joined(separator: "\n")
    }
}

/// The two libraries have independent transactions. The device is always the final step.
/// A timeout or partial NAS reply must never lead to a PhotoKit deletion or an implicit rollback.
@MainActor
struct RemovalService {
    let checkLocal: ([LocalPhoto]) async throws -> Void
    let removeLocal: ([LocalPhoto]) async throws -> Void
    let readNAS: ([Int], Bool) async throws -> [RemotePhoto]
    let writeNAS: (TrashRequest) async throws -> TrashReply

    private func read(_ targets: [RemotePhoto], trashed: Bool) async throws -> [RemotePhoto] {
        let found = try await readNAS(targets.map(\.id), trashed)
        let expected = Dictionary(uniqueKeysWithValues: targets.map { ($0.id, $0) })
        var seen = Set<Int>()
        for item in found {
            guard let old = expected[item.id], seen.insert(item.id).inserted, old.sameOriginal(as: item),
                  trashed ? item.deletedAt?.isEmpty == false : item.deletedAt == nil,
                  old.deletedAt == nil || old.deletedAt == item.deletedAt else { throw RemovalFailure.changed }
        }
        return found
    }

    func run(_ plan: RemovalPlan, scope: RemovalScope) async -> RemovalResult {
        var result = RemovalResult()
        guard plan.choices.contains(scope) else { return RemovalResult(problems: [RemovalFailure.unavailable.localizedDescription]) }
        var localStage = false
        do {
            try Task.checkCancellation()
            if scope.includesDevice { try await checkLocal(plan.device) }
            if scope.includesNAS {
                guard plan.session?.canManageTrash == true else { throw RemovalFailure.readOnly }
                _ = try TrashRequest(action: .trash, rows: plan.nas)
                for start in stride(from: 0, to: plan.nas.count, by: 128) {
                    let group = Array(plan.nas[start..<min(start + 128, plan.nas.count)])
                    let fresh = try await read(group, trashed: false)
                    guard fresh.count == group.count else { throw RemovalFailure.changed }
                    try Task.checkCancellation()
                    let request = try TrashRequest(action: .trash, rows: fresh)
                    result.sentNASRequest = true
                    let reply = try await writeNAS(request)
                    guard reply.ok == true, let affected = reply.affected, affected > 0,
                          affected <= fresh.count else { throw RemovalFailure.receipt }
                    let confirmed = try await read(fresh, trashed: true)
                    result.trashed += confirmed
                    guard affected == fresh.count, confirmed.count == fresh.count else { throw RemovalFailure.receipt }
                }
            }
            if scope.includesDevice {
                try Task.checkCancellation()
                localStage = true
                try await removeLocal(plan.device)
                result.removedDevice = Set(plan.device.map(\.id))
            }
        } catch {
            result.problems.append(error.localizedDescription)
            if scope.includesDevice && !localStage { result.problems.append(String(localized: "未发起本机删除。")) }
            if result.sentNASRequest && !localStage && (error as? RemovalFailure) != .receipt {
                result.problems.append(String(localized: "部分 NAS 操作可能已完成，请到回收站核对。"))
            }
        }
        return result
    }

    func restore(_ rows: [RemotePhoto]) async -> RemovalResult {
        var result = RemovalResult()
        var issues = [String: Int]()
        do {
            _ = try TrashRequest(action: .restore, rows: rows)
            for start in stride(from: 0, to: rows.count, by: 128) {
                let group = Array(rows[start..<min(start + 128, rows.count)])
                let fresh = try await read(group, trashed: true)
                guard fresh.count == group.count else { throw RemovalFailure.changed }
                try Task.checkCancellation()
                let request = try TrashRequest(action: .restore, rows: fresh)
                result.sentNASRequest = true
                let reply = try await writeNAS(request)
                let restored = try reply.restored(for: request.mediaIds)
                result.restored.formUnion(restored)
                for issue in reply.restoreIssues ?? [] { issues[issue.explanation, default: 0] += 1 }
                let skipped = fresh.count - restored.count - (reply.restoreIssues?.count ?? 0)
                if skipped > 0 { issues[String(localized: "项目或权限已变化"), default: 0] += skipped }
            }
        } catch {
            result.problems.append(error.localizedDescription)
            if result.sentNASRequest { result.problems.append(String(localized: "请刷新后核对 NAS 恢复结果。")) }
        }
        for key in issues.keys.sorted() { result.problems.append(String(localized: "\(issues[key, default: 0]) 项未恢复，\(key)。")) }
        return result
    }
}
