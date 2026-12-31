import Foundation

@MainActor
enum PhotoRemovalFixtures {
    static let session = GallerySession(origin: URL(string: "https://library.invalid")!, displayName: "测试图库",
        cookie: "fixture", proof: "proof", expires: .distantFuture, scope: UUID(), role: "member")
    static let stamp = "2026-12-16T12:00:00.200Z"

    static func photo(_ id: Int, stamp: String? = nil, content: String = "a") -> RemotePhoto {
        RemotePhoto(id: id, filename: "example.heic", mediaType: "photo", takenAtTs: 100, fileSize: 20,
                    mtimeMs: 100, hasLivePhoto: false, isFavorite: false, durationMs: nil, locationName: nil,
                    contentKey: String(repeating: content, count: 64), isMissing: false, libraryId: 1, deletedAt: stamp)
    }

    @MainActor
    final class Library {
        var trace = [String]()
        var failCheck = false
        var cancel = false
        var changed = false
        var changedAfter = false
        var loseSession = false
        var partial = false
        var failOnPage: Int?
        var restoreStamp = PhotoRemovalFixtures.stamp
        var reply: TrashReply?
        var requests = [TrashRequest]()

        var service: RemovalService {
            RemovalService(checkLocal: { rows in
                self.trace.append("check:\(rows.count)")
                if self.failCheck { throw RemovalFailure.unavailable }
            }, removeLocal: { rows in
                self.trace.append("device:\(rows.count)")
                if self.cancel { throw RemovalFailure.cancelled }
            }, readNAS: { ids, trash in
                self.trace.append(trash ? "trash" : "gallery")
                if self.loseSession && trash { throw RemovalFailure.account }
                let count = self.partial && trash ? ids.count - 1 : ids.count
                return ids.prefix(count).map { id in
                    photo(id, stamp: trash ? self.restoreStamp : nil, content: self.changed || (trash && self.changedAfter) ? "b" : "a")
                }
            }, writeNAS: { request in
                self.requests.append(request)
                self.trace.append(request.action.rawValue + ":\(request.mediaIds.count)")
                if self.requests.count == self.failOnPage { throw URLError(.timedOut) }
                return self.reply ?? TrashReply(ok: true, affected: request.mediaIds.count - (self.partial ? 1 : 0),
                    restoredIds: request.action == .restore ? request.mediaIds : nil, restoreIssues: [])
            })
        }
    }

    static func expectError(_ operation: () throws -> Void) {
        do { try operation(); preconditionFailure("unexpected success") } catch {}
    }

    static func run() async throws {
        let first = LocalPhoto(id: "one", date: .distantPast, modified: 1, video: false, live: false,
                               duration: 0, favorite: false, identity: photo(1).identity)
        var second = LocalPhoto(id: "two", date: .distantPast, modified: 1, video: true, live: false,
                                duration: 1, favorite: false, backed: true)
        for stamp in [nil, Date().addingTimeInterval(-601), Date().addingTimeInterval(60)] {
            second.releaseProofAt = stamp
            precondition(RemovalPlan([GalleryItem(local: second)], session: session).unverified == 1)
        }
        second.releaseProofAt = Date()
        let pair = GalleryItem(local: first, remote: photo(1))
        let phone = GalleryItem(local: second)
        let nas = GalleryItem(local: nil, remote: photo(2))
        let plan = RemovalPlan([pair, phone, nas, nas], session: session, queue: ["one": .waiting])
        precondition(plan.choices == [.device, .nas, .both] && plan.matches == 1)
        precondition(plan.device.map(\.id) == ["one", "two"] && plan.nas.map(\.id) == [1, 2])
        precondition(plan.unverified == 1 && plan.queued == 1)
        precondition(plan.warning(.both).contains("iCloud") && plan.warning(.both).contains("唯一副本"))
        precondition(!plan.warning(.nas).contains("iCloud") && !plan.warning(.nas).contains("唯一副本"))
        precondition(RemovalPlan([phone], session: session).choices == [.device])
        precondition(RemovalPlan([phone], session: session).unverified == 0)
        precondition(RemovalPlan([phone], session: session, queue: ["two": .waiting]).unverified == 1)
        precondition(RemovalPlan([nas], session: session).choices == [.nas])
        precondition(RemovalPlan([], session: nil).choices.isEmpty)
        var library = Library()
        var result = await library.service.run(plan, scope: .device)
        precondition(result.removedDevice == ["one", "two"] && library.trace == ["check:2", "device:2"])
        precondition(!result.sentNASRequest && result.problems.isEmpty)
        library = Library()
        result = await library.service.run(plan, scope: .nas)
        precondition(library.trace == ["gallery", "trash:2", "trash"] && result.trashed.count == 2)
        precondition(result.removedDevice.isEmpty && result.problems.isEmpty)
        library = Library()
        result = await library.service.run(plan, scope: .both)
        precondition(library.trace == ["check:2", "gallery", "trash:2", "trash", "device:2"])
        precondition(result.removedDevice.count == 2 && result.trashed.map(\.id) == [1, 2] && result.problems.isEmpty)
        precondition(result.trashed.allSatisfy { $0.deletedAt == stamp })

        for failure in ["denied", "version", "postVersion", "account", "partial", "cancel", "timeout", "wrongCount"] {
            library = Library()
            switch failure {
            case "denied": library.failCheck = true
            case "version": library.changed = true
            case "postVersion": library.changedAfter = true
            case "account": library.loseSession = true
            case "partial": library.partial = true
            case "cancel": library.cancel = true
            case "timeout": library.failOnPage = 1
            default: library.reply = TrashReply(ok: true, affected: 1, restoredIds: nil, restoreIssues: nil)
            }
            result = await library.service.run(plan, scope: .both)
            precondition(result.removedDevice.isEmpty && !result.problems.isEmpty)
            precondition(library.trace.contains("device:2") == (failure == "cancel"))
            precondition(result.sentNASRequest == !["denied", "version"].contains(failure))
            if failure == "partial" { precondition(result.trashed.count == 1) }
            if failure == "cancel" { precondition(result.trashed.count == 2 && result.message.contains("取消")) }
        }

        var viewer = session
        viewer.role = "viewer"
        precondition(!viewer.canManageTrash)
        library = Library()
        result = await library.service.run(RemovalPlan([pair], session: viewer), scope: .both)
        precondition(!result.needsRefresh && !result.problems.isEmpty && library.requests.isEmpty)
        viewer.role = "admin"
        precondition(viewer.canManageTrash)
        viewer.account = NASAccount(username: "test", displayName: "viewer", role: "viewer")
        precondition(!viewer.canManageTrash)
        let large = RemovalPlan([phone] + (1...257).map { GalleryItem(local: nil, remote: photo($0)) }, session: session)
        library = Library()
        library.failOnPage = 2
        result = await library.service.run(large, scope: .both)
        precondition(result.trashed.count == 128 && result.removedDevice.isEmpty && library.requests.count == 2)
        library = Library()
        result = await library.service.run(large, scope: .both)
        precondition(library.requests.map { $0.mediaIds.count } == [128, 128, 1])
        precondition(result.removedDevice == ["two"] && result.trashed.count == 257)
        let restored = await library.service.restore(result.trashed)
        precondition(restored.restored == Set(1...257) && restored.problems.isEmpty)

        let bin = [photo(1, stamp: stamp), photo(2, stamp: stamp)]
        library = Library()
        library.restoreStamp = "2026-12-16T12:00:01.000Z"
        result = await library.service.restore(bin)
        precondition(!result.needsRefresh && !result.problems.isEmpty && library.requests.isEmpty)
        var other = photo(1)
        other.libraryId = 2
        precondition(!photo(1).sameOriginal(as: other))
        let request = try TrashRequest(action: .restore, rows: bin)
        let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as! [String: Any]
        precondition(Set(payload.keys) == ["mediaIds", "action", "expected"])
        precondition(payload["mediaIds"] as? [Int] == [1, 2] && payload["action"] as? String == "restoreChecked")
        let versions = payload["expected"] as! [[String: Any]]
        precondition(versions.count == 2 && versions[0]["contentKey"] as? String == bin[0].contentKey)
        precondition(versions[1]["deletedAt"] as? String == stamp && versions[1]["libraryId"] as? Int == 1)
        var unsigned = RemotePhoto(id: 1, filename: "example.heic", mediaType: "photo", takenAtTs: 100, fileSize: 20,
                                   mtimeMs: 100, hasLivePhoto: false, isFavorite: false, durationMs: nil, locationName: nil,
                                   contentKey: nil, isMissing: false, libraryId: 1)
        func selection(_ row: RemotePhoto) -> RemovalPlan {
            RemovalPlan([GalleryItem(local: first, remote: row)], session: session)
        }
        let unbound = selection(unsigned)
        let unsafe = Library()
        let rejected = await unsafe.service.run(unbound, scope: .both)
        precondition(unsafe.requests.isEmpty && rejected.removedDevice.isEmpty && !rejected.problems.isEmpty)
        do { _ = try await unbound.bindingMissingVersions { _ in photo(1) }; preconditionFailure() }
        catch RemovalFailure.changed {}
        unsigned.sourceVersion = String(repeating: "e", count: 64)
        var verified = photo(1)
        verified.sourceVersion = unsigned.sourceVersion
        let bound = try await selection(unsigned).bindingMissingVersions { _ in verified }
        precondition(bound.nas[0].sameOriginal(as: verified) && !unsigned.sameOriginal(as: verified))
        verified.sourceVersion = String(repeating: "f", count: 64)
        do { _ = try await selection(unsigned).bindingMissingVersions { _ in verified }; preconditionFailure() }
        catch RemovalFailure.changed {}
        expectError { _ = try TrashRequest(action: .restore, rows: [bin[0], bin[0]]) }
        expectError { _ = try TrashRequest(action: .trash, rows: bin) }
        expectError { _ = try TrashRequest(action: .trash, rows: [photo(0)]) }
        expectError { _ = try TrashRequest(action: .restore, rows: [photo(1)]) }
        expectError { _ = try TrashRequest(action: .trash, rows: []) }
        try await responses(bin)
        print("Photo deletion scopes, partial failures, paging, explicit IDs and restore receipts passed")
    }

    private static func responses(_ bin: [RemotePhoto]) async throws {
        let api = GalleryAPI(session: session)
        func response(_ code: Int) -> HTTPURLResponse {
            HTTPURLResponse(url: session.origin, statusCode: code, httpVersion: nil, headerFields: nil)!
        }
        let conflict = Data(#"{"restoreIssues":[{"mediaId":1,"reason":"offline"},{"mediaId":2,"reason":"system-trash"}]}"#.utf8)
        let mixed = Data(#"{"ok":true,"affected":1,"restoredIds":[1],"restoreIssues":[{"mediaId":2,"reason":"changed"}]}"#.utf8)
        let library = Library()
        library.reply = try api.trashResponse(conflict, response: response(409), action: .restore)
        var result = await library.service.restore(bin)
        precondition(result.restored.isEmpty && result.message.contains("离线") && result.message.contains("废纸篓"))
        library.reply = try api.trashResponse(mixed, response: response(200), action: .restore)
        result = await library.service.restore(bin)
        precondition(result.restored == [1] && result.problems.count == 1 && result.message.contains("变化"))
        expectError { _ = try api.trashResponse(mixed, response: response(409), action: .restore) }
        expectError { _ = try api.trashResponse(conflict, response: response(409), action: .trash) }
        expectError { _ = try api.trashResponse(Data(), response: response(200), action: .trash) }
        for code in [401, 403, 503] {
            expectError { _ = try api.trashResponse(mixed, response: response(code), action: .restore) }
        }
        for ids in [[1, 1], [1, 3], [2]] {
            let bad = TrashReply(ok: true, affected: ids.count, restoredIds: ids,
                                 restoreIssues: [.init(mediaId: 2, reason: "missing")])
            expectError { _ = try bad.restored(for: [1, 2]) }
        }
    }
}
