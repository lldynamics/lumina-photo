import Foundation
import os
import CryptoKit
import Security

extension Error {
    /// Mutations can include a server message. Preserve it for presentation
    /// without making conflict and compatibility handling depend on the body.
    var luminaStatusCode: Int? {
        if let error = self as? GalleryError, case .unavailable(let status) = error { return status }
        let failure = self as NSError
        return failure.domain == "LuminaAPI" ? failure.code : nil
    }
}

/// An editor can survive a background lock with no folder grants. Resolve this
/// only when starting a new action. Keep the returned snapshot for every await.
struct GalleryEditorAccess: Sendable {
    let api: GalleryAPI?
    let relockID: UUID

    func forNewAction(_ current: GalleryAPI?, relockID: UUID) -> GalleryAPI? {
        guard self.relockID == relockID, let api, let current, !current.session.isLocked,
              api.session == current.session, api.connectionID == current.connectionID else { return nil }
        guard api.matchesAccess(current) || (api.unlockCookie == nil && current.unlockCookie == nil) else { return nil }
        return current
    }
}

struct GalleryAPI: Sendable {
    let session: GallerySession
    var wifiOnly = false
    var unlockCookie: String?
    private(set) var unlockEpoch = UUID()
    private(set) var connectionID = UUID()

    mutating func rotateUnlock(_ value: String?) {
        unlockCookie = value?.isEmpty == false ? value : nil
        unlockEpoch = UUID()
    }

    func replacingSession(_ next: GallerySession) -> GalleryAPI {
        var copy = GalleryAPI(session: next, wifiOnly: wifiOnly, unlockCookie: unlockCookie)
        if next.scope == session.scope { copy.unlockEpoch = unlockEpoch }
        if next == session { copy.connectionID = connectionID }
        return copy
    }

    func matchesAccess(_ other: GalleryAPI?) -> Bool {
        session == other?.session && unlockEpoch == other?.unlockEpoch && unlockCookie == other?.unlockCookie
    }

    func authorizedRequest(_ path: String, query: [String: String] = [:]) throws -> URLRequest {
        try session.request(path, query: query, extraCookie: unlockCookie)
    }

    func downloadRequest(_ path: String, query: [String: String] = [:]) throws -> URLRequest {
        var request = try authorizedRequest(path, query: query)
        if wifiOnly { request.allowsCellularAccess = false }
        return request
    }

    static func login(address: String, username: String, passcode: String, renewing profile: GallerySession? = nil) async throws -> GallerySession {
        let url = try GallerySession.origin(address)
        if let profile, profile.effectiveOrigin != url { throw GalleryError.address }
        var req = URLRequest(url: url.appending(path: "api/auth/login"), timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(["username": username, "passcode": passcode])
        let (data, response) = try await GalleryTransport.login.galleryData(for: req, limit: 1024 * 1024)
        guard let http = response as? HTTPURLResponse else { throw GalleryError.invalid }
        return try loginResponse(url: url, renewing: profile, data: data, http: http)
    }

    func renewSession() async throws -> GallerySession {
        var request = try session.request("auth/renew")
        request.httpMethod = "POST"
        request.timeoutInterval = 12
        let (data, response) = try await GalleryTransport.login.galleryData(for: request, limit: 1024 * 1024)
        try check(response)
        guard let http = response as? HTTPURLResponse else { throw GalleryError.invalid }
        return try Self.loginResponse(url: session.effectiveOrigin, renewing: session, data: data, http: http)
    }

    static func pickPreferredOrigin(
        candidates: [URL],
        probe: @Sendable (URL) async -> Bool
    ) async -> URL? {
        for candidate in candidates {
            if Task.isCancelled { return nil }
            if await probe(candidate) { return candidate }
        }
        return nil
    }

    // A locked profile no longer has a cookie to probe with. Check the
    // previously approved routes anonymously, then send the login only once.
    static func loginRoute(for profile: GallerySession) async -> GallerySession {
        guard profile.isLocked, profile.alternateOrigin != nil, profile.account != nil else { return profile }
        let chosen = await pickPreferredOrigin(candidates: profile.preferredOrigins) { candidate in
            var request = URLRequest(url: candidate.appending(path: "api/auth/status"),
                                     cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)
            request.httpShouldHandleCookies = false
            guard let (data, response) = try? await GalleryTransport.shared.galleryData(for: request, limit: 256 * 1024),
                  (response as? HTTPURLResponse)?.statusCode == 200,
                  let status = try? JSONDecoder().decode(NASAccess.self, from: data) else { return false }
            return !status.authenticated
        }
        return profile.withActiveOrigin(chosen)
    }

    /// Probes configured origins (preferring LAN when reachable, falling back to WAN)
    /// and verifies that the responding server authenticates the exact same NAS account.
    static func resolveReachableOrigin(for session: GallerySession, probeTimeout: TimeInterval = 2.0) async -> URL? {
        guard !session.isLocked, session.alternateOrigin != nil, let expected = session.account else { return nil }
        let candidates = session.preferredOrigins
        guard candidates.count > 1 else { return nil }
        return await pickPreferredOrigin(candidates: candidates) { candidate in
            do {
                var req = try session.request(at: candidate, path: "auth/status")
                req.timeoutInterval = GallerySession.isLocalOrigin(candidate) ? probeTimeout : max(probeTimeout, 5.0)
                let (data, response) = try await GalleryTransport.shared.galleryData(for: req, limit: 256 * 1024)
                guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return false }
                let access = try JSONDecoder().decode(NASAccess.self, from: data)
                guard access.authenticated, let user = access.currentUser else { return false }
                return expected.corresponds(to: user)
            } catch {
                return false
            }
        }
    }

    static func loginResponse(url: URL, renewing profile: GallerySession? = nil, data: Data, http: HTTPURLResponse) throws -> GallerySession {
        switch http.statusCode {
        case 200: break
        case 401: throw GalleryError.credentials
        default: throw GalleryError.unavailable(http.statusCode)
        }
        // The HTTPS proxy isolates services on the same host by prefixing cookies.
        // Keep the exact name for subsequent requests through that proxy.
        let sessionNames = ["lumina_admin_session", "lumina_user_session",
                            "LUM_lumina_admin_session", "LUM_lumina_user_session"]
        guard let proof = http.value(forHTTPHeaderField: "x-lumina-session-proof"), !proof.isEmpty,
              let raw = http.value(forHTTPHeaderField: "Set-Cookie"),
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": raw], for: url).first(where: {
                  sessionNames.contains($0.name) && !$0.value.isEmpty
              }) else { throw GalleryError.incompleteSession }
        struct Login: Decodable { let status: NASAccess }
        let status = try JSONDecoder().decode(Login.self, from: data).status
        guard status.authenticated, let user = status.currentUser else { throw GalleryError.incompleteSession }
        if let profile, profile.effectiveOrigin != url { throw GalleryError.address }
        return GallerySession(origin: profile?.origin ?? url, displayName: user.displayName, cookie: "\(cookie.name)=\(cookie.value)",
                              proof: proof, expires: cookie.expiresDate ?? Date().addingTimeInterval(86400), scope: UUID(),
                              username: user.username, role: user.role, account: user,
                              alternateOrigin: profile?.alternateOrigin, activeOrigin: profile?.activeOrigin)
    }

    func check(_ response: URLResponse, mutation: Bool = false) throws {
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        switch code {
        case 200: return
        case 201, 204:
            guard mutation else { throw GalleryError.invalid }
        case 401: throw GalleryError.loginRejected(session.scope, session.expires)
        case 403: throw GalleryError.access
        default: throw GalleryError.unavailable(code)
        }
    }

    func changeTrash(_ batch: TrashRequest) async throws -> TrashReply {
        guard session.canManageTrash else { throw RemovalFailure.readOnly }
        var request = try authorizedRequest("media/batch")
        request.httpMethod = "POST"
        request.timeoutInterval = 180
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(batch)
        let (data, response) = try await GalleryTransport.shared.galleryData(for: request)
        return try trashResponse(data, response: response, action: batch.action)
    }

    func trashResponse(_ data: Data, response: URLResponse, action: TrashRequest.Action) throws -> TrashReply {
        // The server returns structured, per-item failures with HTTP 409 when no restore succeeded.
        if action == .restore, (response as? HTTPURLResponse)?.statusCode == 409,
           let reply = try? JSONDecoder().decode(TrashReply.self, from: data),
           reply.ok != true, reply.restoreIssues?.isEmpty == false {
            return reply
        }
        switch (response as? HTTPURLResponse)?.statusCode {
        case 400, 404: throw RemovalFailure.incompatible
        case 409: throw RemovalFailure.changed
        default: break
        }
        try check(response)
        guard let reply = try? JSONDecoder().decode(TrashReply.self, from: data), reply.ok == true
        else { throw RemovalFailure.receipt }
        return reply
    }

    func favorite(_ photos: [RemotePhoto], value: Bool) async throws {
        struct Marks: Encodable {
            let action: String
            let mediaIds: [Int]
            let expectedSourceVersions: [Int: String]
            let requireAll = true
        }
        guard !photos.isEmpty else { return }
        guard photos.count <= 128 else { throw GalleryError.invalid }
        if photos.count == 1 || photos.contains(where: { $0.sourceVersion == nil }) {
            for photo in photos {
                try Task.checkCancellation()
                try await favorite(photo.id, value: value, sourceVersion: photo.sourceVersion)
            }
            return
        }
        var versions = [Int: String]()
        for photo in photos { versions[photo.id] = photo.sourceVersion }
        guard versions.count == photos.count else { throw GalleryError.invalid }
        let request = Marks(action: value ? "favorite" : "unfavorite", mediaIds: photos.map(\.id),
                            expectedSourceVersions: versions)
        let reply = try await mutate("media/batch", request)
        try Self.confirmBatch(reply, count: photos.count)
    }

    func favorite(_ id: Int, value: Bool, sourceVersion: String? = nil) async throws {
        struct Mark: Encodable { let isFavorite: Bool; let expectedSourceVersion: String? }
        var request = try authorizedRequest("media/\(id)")
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Mark(isFavorite: value, expectedSourceVersion: sourceVersion))
        let (_, response) = try await GalleryTransport.shared.galleryData(for: request)
        try check(response, mutation: true)
    }

    private func serverErrorMessage(from data: Data) -> String? {
        struct ErrorBody: Decodable { let error: String? }
        guard let msg = try? JSONDecoder().decode(ErrorBody.self, from: data).error?.trimmingCharacters(in: .whitespacesAndNewlines),
              !msg.isEmpty else { return nil }
        return msg
    }

    func checkMutation(_ response: URLResponse, data: Data) throws {
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        switch code {
        case 200, 201, 204: return
        case 401: throw GalleryError.loginRejected(session.scope, session.expires)
        case 400, 403, 404, 409, 429, 507:
            if let message = serverErrorMessage(from: data) {
                throw NSError(domain: "LuminaAPI", code: code, userInfo: [NSLocalizedDescriptionKey: message])
            }
            if code == 403 { throw GalleryError.access }
            throw GalleryError.unavailable(code)
        default:
            throw GalleryError.unavailable(code)
        }
    }

    func mutate<T: Encodable & Sendable>(_ path: String, _ body: T, method: String = "POST") async throws -> Data {
        var req = try authorizedRequest(path)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        return data
    }

    func logout() async {
        guard var req = try? session.request("auth/logout") else { return }
        req.httpMethod = "POST"
        req.timeoutInterval = 6
        _ = try? await GalleryTransport.shared.galleryData(for: req)
    }

    func get<T: Decodable>(_ path: String, _ query: [String: String] = [:]) async throws -> T {
        let req = try downloadRequest(path, query: query)
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try check(response)
        try Task.checkCancellation()
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw GalleryError.invalid }
    }

    // Read only the first bucket for automatic covers, including collages.
    func covers(_ filter: [String: String], preferred: Int?, count: Int) async throws -> ([RemotePhoto], Int) {
        struct Summary: Decodable {
            struct Bucket: Decodable { let bucket: String }
            let totalCount: Int
            let buckets: [Bucket]
        }
        struct Batch: Decodable { let items: [RemotePhoto] }
        let summary: Summary = try await get("timeline/buckets", filter)
        guard let key = summary.buckets.first?.bucket, !key.isEmpty,
              !key.contains("/"), !key.contains("..") else { return ([], summary.totalCount) }
        if let preferred, let photo = try await items(GalleryPage(ids: [preferred], filter: filter)).first {
            return ([photo], summary.totalCount)
        }
        var query = filter
        query["limit"] = String(min(4, max(1, count)))
        let page: Batch = try await get("timeline/bucket/" + key, query)
        return (Array(page.items.prefix(4)), summary.totalCount)
    }

    func selection(_ filter: [String: String] = [:]) async throws -> GalleryPage {
        struct Selection: Decodable {
            struct Bucket: Decodable { let bucket: String?; let ids: [Int] }
            let buckets: [Bucket]
        }
        let result: Selection = try await get("timeline/selection", filter)
        var page = GalleryPage(ids: result.buckets.flatMap(\.ids), filter: filter)
        for group in result.buckets {
            if let month = group.bucket, let id = group.ids.first { page.months[month] = id }
        }
        return page
    }

    private func checkedOriginal(_ id: Int) async throws -> RemotePhoto? {
        struct Batch: Decodable { let items: [RemotePhoto] }
        guard id > 0 else { throw GalleryError.invalid }
        var req = try downloadRequest("timeline/items", query: ["ids": String(id), "contentKey": "verify", "searchTags": "1"])
        req.timeoutInterval = 180
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try check(response)
        let batch = try JSONDecoder().decode(Batch.self, from: data)
        guard batch.items.count <= 1, batch.items.allSatisfy({ $0.id == id }) else { throw GalleryError.invalid }
        return batch.items.first
    }

    func checkOriginal(_ photo: RemotePhoto) async throws -> OriginalCheck {
        let found = try await checkedOriginal(photo.id)
        return .resolve(photo, found: found)
    }

    func verifyIdentity(_ photo: RemotePhoto) async throws -> RemotePhoto? {
        guard let match = try await checkedOriginal(photo.id), photo.acceptsVerification(match),
              match.deletedAt == nil else { return nil }
        return match
    }

    func items(_ page: GalleryPage) async throws -> [RemotePhoto] {
        struct Batch: Decodable { let items: [RemotePhoto] }
        let ids = page.next
        if ids.isEmpty { return [] }
        var query = page.filter
        query["ids"] = ids.map(String.init).joined(separator: ",")
        query["contentKey"] = "1"
        query["searchTags"] = "1"
        let result: Batch = try await get("timeline/items", query)
        return result.items
    }

    func thumbnail(_ photo: RemotePhoto, large: Bool) async throws -> Data {
        try await thumbnailData(photo, large: large).data
    }

    func thumbnailData(_ photo: RemotePhoto, large: Bool) async throws -> (data: Data, persistAllowed: Bool) {
        let req = try downloadRequest("media/\(photo.id)/thumb/" + (large ? "lg" : "sm"))
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try check(response)
        guard response.mimeType?.hasPrefix("image/") == true else { throw GalleryError.invalid }
        let http = response as? HTTPURLResponse
        let noStore = http?.value(forHTTPHeaderField: "Cache-Control")?.lowercased().contains("no-store") == true
        let persist = unlockCookie == nil && !noStore && http?.value(forHTTPHeaderField: "X-Lumina-Persist-Allowed") != "0"
        return (data, persist)
    }

    func thumbnailBatch(_ ids: [Int]) async throws -> ThumbBatchResult {
        let unique = Array(ids.prefix(48))
        guard !unique.isEmpty else { return ThumbBatchResult(items: [:], persistAllowed: unlockCookie == nil) }
        let req = try downloadRequest("media/thumbs/sm-batch", query: ["ids": unique.map(String.init).joined(separator: ",")])
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try check(response)
        let http = response as? HTTPURLResponse
        let noStore = http?.value(forHTTPHeaderField: "Cache-Control")?.lowercased().contains("no-store") == true
        let persist = unlockCookie == nil && !noStore && http?.value(forHTTPHeaderField: "X-Lumina-Persist-Allowed") != "0"
        let decoded = try ThumbBatchCodec.decode(data)
        var map = [Int: ThumbBatchItem]()
        map.reserveCapacity(decoded.count)
        for item in decoded { map[item.id] = item }
        return ThumbBatchResult(items: map, persistAllowed: persist)
    }

    func videoPreview(_ photo: RemotePhoto, directory: URL) async throws -> URL {
        guard photo.isMissing != true, photo.mediaType == "video" else { throw GalleryError.mismatch }
        var req = try downloadRequest("media/\(photo.id)/video-preview")
        req.timeoutInterval = 30
        let (file, response) = try await downloadMedia(req, directory: directory)
        defer { try? FileManager.default.removeItem(at: file) }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 || code == 206 else {
            try check(response)
            throw GalleryError.invalid
        }
        let destination = directory.appending(path: "preview-\(photo.id).mp4")
        try FileManager.default.moveItem(at: file, to: destination)
        return destination
    }

    // Keep the file on disk even for multi-GB movies. Only a verified complete download reaches PhotoKit.
    func original(_ selected: RemotePhoto, motion: Bool, directory: URL,
                  progress: ResourceProgress.Handler? = nil) async throws -> URL {
        let photo: RemotePhoto
        if selected.identity != nil { photo = selected }
        else if let fresh = try await verifyIdentity(selected) { photo = fresh }
        else { throw GalleryError.mismatch }
        guard !motion || photo.hasLivePhoto else { throw GalleryError.mismatch }
        let path = "media/\(photo.id)/" + (motion ? "live-video" : "original")
        var req = try downloadRequest(path, query: ["download": "1"])
        req.timeoutInterval = 90
        let (file, response) = try await downloadMedia(req, directory: directory, progress: progress)
        defer { try? FileManager.default.removeItem(at: file) }
        try check(response)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw GalleryError.mismatch }
        try Self.validate(file, photo: photo, motion: motion)
        let ext = motion ? "mov" : (photo.filename as NSString).pathExtension
        guard !ext.isEmpty, ext.count <= 12, ext.allSatisfy({ $0.isLetter || $0.isNumber }) else { throw GalleryError.invalid }
        let destination = directory.appending(path: (motion ? "motion." : "original.") + ext)
        try FileManager.default.moveItem(at: file, to: destination)
        return destination
    }

    static func validate(_ file: URL, photo: RemotePhoto, motion: Bool) throws {
        try Task.checkCancellation()
        let bytes = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard bytes.isRegularFile == true, let size = bytes.fileSize, size > 0,
              motion ? photo.hasLivePhoto : Int64(size) == photo.fileSize,
              !photo.hasLivePhoto || photo.identity != nil else { throw GalleryError.mismatch }
        if let content = photo.contentKey {
            let hashes = content.components(separatedBy: ":")
            guard photo.identity != nil, hashes.count > (motion ? 1 : 0) else { throw GalleryError.mismatch }
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            var sha = SHA256()
            while let data = try handle.read(upToCount: 1024 * 1024), !data.isEmpty {
                try Task.checkCancellation()
                sha.update(data: data)
            }
            let digest = sha.finalize().map { String(format: "%02x", $0) }.joined()
            guard digest == hashes[motion ? 1 : 0].lowercased() else { throw GalleryError.mismatch }
        }
    }
}

extension GalleryAPI {
    private struct EditedPhoto: Decodable { let media: RemotePhoto }

    func transformPhoto(_ id: Int, payload: ServerTransformPayload) async throws -> RemotePhoto {
        guard payload.expectedSourceVersion?.isEmpty == false else { throw GalleryError.mismatch }
        let response = try await mutate("media/\(id)/transform", payload)
        return try JSONDecoder().decode(EditedPhoto.self, from: response).media
    }

    func revertOriginalPhoto(_ id: Int, expectedSourceVersion: String) async throws -> RemotePhoto {
        guard !expectedSourceVersion.isEmpty else { throw GalleryError.mismatch }
        let response = try await mutate("media/\(id)/revert-original", ["expectedSourceVersion": expectedSourceVersion])
        return try JSONDecoder().decode(EditedPhoto.self, from: response).media
    }

    func splitLivePhoto(_ id: Int) async throws {
        _ = try await mutate("media/\(id)/split-live", [String: String]())
    }
}

extension NASCollectionDeletion {
    func preview() async throws -> Preview {
        guard id > 0, !api.session.isReadOnly else { throw GalleryError.access }
        do {
            let scope: Preview = try await api.get(path + "/delete-preview")
            try validate(scope)
            return scope
        } catch GalleryError.unavailable(404) {
            // A legacy server has no preview and would ignore expectedVersion.
            throw Failure.unavailable
        }
    }

    func checkedRequest(_ scope: Preview) throws -> URLRequest {
        try validate(scope)
        guard !api.session.isReadOnly else { throw GalleryError.access }
        var request = try api.authorizedRequest(path, query: ["expectedVersion": scope.version])
        request.httpMethod = "DELETE"
        return request
    }

    func delete(_ scope: Preview) async throws {
        struct Reply: Decodable { let ok: Bool }
        let request = try checkedRequest(scope)
        try Task.checkCancellation()
        let (data, response) = try await GalleryTransport.shared.galleryData(for: request)
        if (response as? HTTPURLResponse)?.statusCode == 409 { throw Failure.changed }
        try api.checkMutation(response, data: data)
        guard try JSONDecoder().decode(Reply.self, from: data).ok else { throw GalleryError.invalid }
    }
}

extension GalleryAPI {
    func listShares() async throws -> [PublicShareRecord] {
        struct Response: Decodable { let shares: [PublicShareRecord] }
        let res: Response = try await get("shares")
        return res.shares
    }

    func createShare(_ payload: CreateSharePayload) async throws -> PublicShareRecord {
        struct Response: Decodable { let share: PublicShareRecord }
        let data = try await mutate("shares", payload)
        return try JSONDecoder().decode(Response.self, from: data).share
    }

    func deleteShare(id: Int) async throws {
        var req = try authorizedRequest("shares/\(id)")
        req.httpMethod = "DELETE"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
    }

    func batchAlbum(_ albumId: String, mediaIds: [Int], removing: Bool, expectedEditPages: [String]?) async throws {
        guard let album = Int(albumId), album > 0, !mediaIds.isEmpty else { throw GalleryError.invalid }
        let request = MetadataBatch(action: removing ? "removeFromAlbum" : "addToAlbum", mediaIds: mediaIds,
                                    albumId: album, expectedEditPages: expectedEditPages)
        let response = try await mutate("media/batch", request)
        try Self.confirmBatch(response, count: mediaIds.count)
    }

    func createFolder(libraryId: Int, parentPath: String, name: String) async throws {
        struct Body: Encodable { let libraryId: Int; let parentPath: String; let name: String }
        _ = try await mutate("folder-albums/create", Body(libraryId: libraryId, parentPath: parentPath, name: name))
    }

    @discardableResult
    func renameFolder(libraryId: Int, folderPath: String, newName: String) async throws -> String? {
        struct Body: Encodable { let libraryId: Int; let folderPath: String; let newName: String }
        var req = try authorizedRequest("folder-albums/rename")
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(Body(libraryId: libraryId, folderPath: folderPath, newName: newName))
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        guard let http = response as? HTTPURLResponse else { return nil }
        return Self.extractFolderUnlockCookie(from: http, url: session.origin)
    }

    struct FolderResult: Decodable, Sendable {
        let movedCount: Int
        let organizedCount: Int?
        let copiedCount: Int
        let skippedCount: Int
        let errors: [String]
    }

    func moveMediaToFolder(_ photos: [RemotePhoto], targetLibraryId: Int, targetFolderPath: String, copy: Bool,
                           markOrganized: Bool = false) async throws -> FolderResult {
        struct Body: Encodable {
            let mediaIds: [Int]
            let targetLibraryId: Int
            let targetFolderPath: String
            let mode: String
            let expected: [String:String]
            let markOrganized: Bool?
        }
        var expected = [String:String]()
        for photo in photos {
            guard photo.id > 0, photo.isMissing != true, photo.deletedAt == nil, expected[String(photo.id)] == nil,
                  let key = photo.sourceVersion ?? photo.contentKey, !key.isEmpty else { throw GalleryError.mismatch }
            expected[String(photo.id)] = key + "#" + photo.filename
        }
        let data = try await mutate("media/move-to-folder", Body(mediaIds: photos.map(\.id),
            targetLibraryId: targetLibraryId, targetFolderPath: targetFolderPath, mode: copy ? "copy" : "move", expected: expected,
            markOrganized: markOrganized && !copy ? true : nil))
        let receipt = try JSONDecoder().decode(FolderResult.self, from: data)
        guard receipt.movedCount >= 0, receipt.copiedCount >= 0, receipt.skippedCount >= 0,
              receipt.movedCount <= photos.count, receipt.copiedCount <= photos.count, receipt.skippedCount <= photos.count,
              (copy ? receipt.movedCount : receipt.copiedCount) == 0,
              receipt.movedCount + receipt.copiedCount + receipt.skippedCount <= photos.count else { throw GalleryError.invalid }
        return receipt
    }

    static func extractFolderUnlockCookie(from response: HTTPURLResponse, url: URL) -> String? {
        guard let raw = response.value(forHTTPHeaderField: "Set-Cookie") else { return nil }
        let names = ["lumina_folder_unlocks", "LUM_lumina_folder_unlocks"]
        guard let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": raw], for: url)
            .first(where: { names.contains($0.name) }) else { return nil }
        if cookie.value.isEmpty || (cookie.expiresDate.map { $0 <= Date() } == true) {
            return ""
        }
        return "\(cookie.name)=\(cookie.value)"
    }

    func unlockFolder(libraryId: Int, folderPath: String, passcode: String) async throws -> FolderUnlockResult {
        struct Body: Encodable { let libraryId: Int; let folderPath: String; let passcode: String }
        var req = try authorizedRequest("folder-privacy/unlock")
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(Body(libraryId: libraryId, folderPath: folderPath, passcode: passcode))
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        return try folderUnlockResponse(response, data: data)
    }

    func folderUnlockResponse(_ response: URLResponse, data: Data) throws -> FolderUnlockResult {
        struct Reply: Decodable {
            struct NextLock: Decodable { let libraryId: Int; let folderPath: String }
            let ok: Bool?
            let unlocked: Bool?
            let nextLockedBy: NextLock?
            let error: String?
            let code: String?
            let authRequired: Bool?
        }
        guard let http = response as? HTTPURLResponse else { throw GalleryError.invalid }
        if [401, 409, 429].contains(http.statusCode) {
            let body = try? JSONDecoder().decode(Reply.self, from: data)
            let wrongPassword = body?.code == "FOLDER_PASSCODE_INVALID" ||
                (body?.code == nil && body?.error == "文件夹密码不正确")
            if http.statusCode == 401 && (!wrongPassword || body?.authRequired == true) {
                throw GalleryError.loginRejected(session.scope, session.expires)
            }
            let fallback = http.statusCode == 429 ? "密码错误次数过多，请稍后再试。" : "文件夹密码不正确。"
            let msg = body?.error ?? fallback
            throw NSError(domain: "LuminaPrivacy", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        try checkMutation(response, data: data)
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        let extracted = Self.extractFolderUnlockCookie(from: http, url: session.effectiveOrigin)
        let resolvedCookie: String? = extracted == "" ? nil : (extracted ?? unlockCookie)
        return FolderUnlockResult(
            unlocked: reply.unlocked ?? true,
            nextLockedPath: reply.nextLockedBy?.folderPath,
            unlockCookie: resolvedCookie
        )
    }

    func lockFolders(libraryId: Int? = nil, folderPath: String? = nil) async throws -> String? {
        struct Body: Encodable { let libraryId: Int?; let folderPath: String?; let all: Bool }
        var req = try authorizedRequest("folder-privacy/lock")
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(Body(libraryId: libraryId, folderPath: folderPath, all: libraryId == nil))
        let (_, response) = try await GalleryTransport.shared.galleryData(for: req)
        try check(response, mutation: true)
        guard let http = response as? HTTPURLResponse else { return nil }
        let extracted = Self.extractFolderUnlockCookie(from: http, url: session.effectiveOrigin)
        return extracted == "" ? nil : extracted
    }
}

extension GalleryAPI {
    func updateMetadata(_ id: Int, patch: MediaMetadataPatch) async throws {
        _ = try await mutate("media/\(id)", patch, method: "PATCH")
    }

    // Stream one page at a time instead of allocating a second copy of the
    // entire selection. Older servers have no version token and still need
    // the same per-item checks. Never mix responses from both protocols.
    func checkMetadataTargets(_ photos: [RemotePhoto]) async throws -> [String]? {
        struct Batch: Decodable { let items: [RemotePhoto]; let editVersion: String? }
        guard !photos.isEmpty, Set(photos.map(\.id)).count == photos.count else { throw GalleryError.mismatch }
        var versions = [String]()
        for start in stride(from: 0, to: photos.count, by: 256) {
            try Task.checkCancellation()
            let page = photos[start..<min(start + 256, photos.count)]
            let ids = page.map { String($0.id) }.joined(separator: ",")
            let batch: Batch = try await get("timeline/items", ["ids": ids, "editCheck": "1", "contentKey": "1"])
            try Task.checkCancellation()
            let rows = Dictionary(batch.items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            guard batch.items.count == page.count, rows.count == page.count, page.allSatisfy({ source in
                guard let latest = rows[source.id] else { return false }
                return source.sameMetadata(as: latest) && source.libraryId == latest.libraryId && latest.deletedAt == nil &&
                    latest.isMissing != true && (source.sourceVersion == nil || source.sourceVersion == latest.sourceVersion) &&
                    (source.contentKey == nil || source.identity == latest.identity)
            }) else { throw GalleryError.mismatch }
            if let version = batch.editVersion {
                guard version.count == 64, versions.count == start / 256 else { throw GalleryError.invalid }
                versions.append(version)
            } else if !versions.isEmpty { throw GalleryError.invalid }
        }
        return versions.isEmpty ? nil : versions
    }

    func batchDate(_ payload: BatchDatePayload) async throws {
        let data = try await mutate("media/batch-date", payload, method: "POST")
        try Self.confirmBatch(data, count: payload.mediaIds.count)
    }

    static func confirmBatch(_ data: Data, count: Int) throws {
        struct Result: Decodable { let ok: Bool, affected: Int }
        let result = try JSONDecoder().decode(Result.self, from: data)
        guard count > 0, result.ok && result.affected == count else { throw GalleryError.mismatch }
    }

    func fetchTags() async throws -> MediaTagCatalog {
        let result: MediaTagCatalog = try await get("tags", ["spaces": "1"])
        return try result.checked()
    }

    func createTag(path: String, space: MediaTag.Space, catalog: MediaTagCatalog,
                   color: String? = nil) async throws -> MediaTagCatalog {
        struct Body: Encodable { let path: String; let color: String?; let space: MediaTag.Space? }
        guard !session.isReadOnly, !path.isEmpty else { throw GalleryError.access }
        let body = try Body(path: path, color: color, space: catalog.createSpace(space))
        let data = try await mutate(catalog.endpoint, body)
        let fresh = try JSONDecoder().decode(MediaTagCatalog.self, from: data).checked()
        guard fresh.supportsSpaces == catalog.supportsSpaces else { throw GalleryError.mismatch }
        if catalog.supportsSpaces { _ = try fresh.created(path: path, space: space) }
        return fresh
    }

    func updateTag(_ tag: MediaTag, catalog: MediaTagCatalog,
                   path: String? = nil, color: String? = nil) async throws -> MediaTagCatalog {
        struct Body: Encodable { let path: String?; let color: String? }
        guard !session.isReadOnly else { throw GalleryError.access }
        try catalog.validate(tag)
        let data = try await mutate("\(catalog.endpoint)/\(tag.id)", Body(path: path, color: color), method: "PATCH")
        let fresh = try JSONDecoder().decode(MediaTagCatalog.self, from: data).checked()
        guard fresh.supportsSpaces == catalog.supportsSpaces else { throw GalleryError.mismatch }
        return fresh
    }

    struct MetadataBatch: Encodable {
        let action: String
        let mediaIds: [Int]
        var tagPath: String?
        var tagId: Int?
        var expectedTagPath: String?
        var rating: Int?
        var albumId: Int?
        var expectedEditPages: [String]?
        let requireAll = true

        static func tag(_ edit: MediaTagEdit, mediaIds: [Int], remove: Bool, pages: [String]?) throws -> Self {
            var body = Self(action: remove ? "removeTag" : "addTag", mediaIds: mediaIds, expectedEditPages: pages)
            switch edit {
            case .byPath(let path):
                guard !path.isEmpty else { throw GalleryError.invalid }
                body.tagPath = path
            case .identified(let tag):
                // A pre-spaces server must reject this request instead of creating a shared tag.
                guard tag.id > 0, !tag.path.isEmpty else { throw GalleryError.invalid }
                body.tagId = tag.id
                body.expectedTagPath = tag.path
            }
            return body
        }
    }

    func batchTag(_ mediaIds: [Int], tagPath: String, remove: Bool = false, expectedEditPages: [String]? = nil) async throws {
        try await batchTag(mediaIds, edit: .byPath(tagPath), remove: remove, expectedEditPages: expectedEditPages)
    }

    func batchTag(_ mediaIds: [Int], edit: MediaTagEdit, remove: Bool, expectedEditPages: [String]?) async throws {
        guard !session.isReadOnly else { throw GalleryError.access }
        let request = try MetadataBatch.tag(edit, mediaIds: mediaIds, remove: remove, pages: expectedEditPages)
        try Self.confirmBatch(try await mutate("media/batch", request), count: mediaIds.count)
    }

    func batchRate(_ mediaIds: [Int], rating: Int, expectedEditPages: [String]? = nil) async throws {
        let request = MetadataBatch(action: "rate", mediaIds: mediaIds, rating: rating, expectedEditPages: expectedEditPages)
        try Self.confirmBatch(try await mutate("media/batch", request), count: mediaIds.count)
    }

    func widgetPhotos(rules: WidgetFilter) async throws -> [GalleryItem] {
        struct Days: Decodable {
            struct Bucket: Decodable { let bucket: String?, ids: [Int] }
            let buckets: [Bucket]
        }
        guard var filter = rules.query, session.scope == rules.scope else { throw GalleryError.access }
        filter["groupBy"] = "day"
        let selection: Days = try await get("timeline/selection", filter)
        let calendar = Calendar(identifier: .gregorian)
        let today = Date()
        let wanted = Set((0..<7).compactMap { index -> String? in
            guard let date = calendar.date(byAdding: .day, value: index, to: today) else { return nil }
            return String(format: "-%02d-%02d", calendar.component(.month, from: date), calendar.component(.day, from: date))
        })
        // Prioritize anniversaries, then sample random photos from the full selection.
        // Fetch more only when exclusions leave too few usable candidates.
        var selected = [String: [Int]]()
        for group in selection.buckets {
            guard let day = group.bucket, day.count == 10 else { continue }
            let key = String(day.suffix(6))
            if wanted.contains(key) { selected[key, default: []].append(contentsOf: group.ids) }
        }
        var seen = Set<Int>()
        let first = selected.values.flatMap { $0.shuffled().prefix(16) }
        let ids = (first + selection.buckets.flatMap(\.ids).shuffled()).filter { seen.insert($0).inserted }
        var page = GalleryPage(ids: ids, filter: filter)
        var results = [GalleryItem]()
        while page.remaining > 0 && results.count < 14 {
            try Task.checkCancellation()
            let photos = try await items(page)
            results += photos.map { GalleryItem(local: nil, remote: $0) }.filter { rules.accepts($0, scope: session.scope) }
            page.cursor += page.next.count
        }
        return results
    }
}
