import Foundation
import os
import CryptoKit
import Security

struct NASAccount: Codable, Equatable, Sendable {
    var id: Int?
    let username: String?
    let displayName: String
    let role: String?
    var allowedLibraryIds: [Int]?

    func corresponds(to other: Self) -> Bool {
        guard let username, !username.isEmpty, let role, !role.isEmpty,
              id != nil || (username == "admin" && role == "admin") else { return false }
        return id == other.id && username == other.username && role == other.role &&
            allowedLibraryIds?.sorted() == other.allowedLibraryIds?.sorted()
    }
}

struct NASAccess: Decodable, Sendable {
    let authenticated: Bool
    let currentUser: NASAccount?
}

struct NASProfiles: Codable, Sendable {
    var sessions = [GallerySession]()
    var selected: UUID?
    var active: GallerySession? { sessions.first { $0.scope == selected } }

    static func decode(_ data: Data) throws -> NASProfiles {
        let decoder = JSONDecoder()
        if let old = try? decoder.decode(GallerySession.self, from: data) {
            return Self(sessions: [old], selected: old.scope)
        }
        return try decoder.decode(Self.self, from: data)
    }
    mutating func activate(_ session: GallerySession) {
        if !sessions.contains(where: { $0.scope == session.scope }) { sessions.append(session) }
        selected = session.scope
    }
    // Replace only the credentials. The scope binds downloads, caches, sync and local drafts.
    @discardableResult
    mutating func renew(_ old: GallerySession, confirmed: NASAccount, fresh: GallerySession,
                        now: Date = Date()) throws -> GallerySession {
        guard !old.cookie.isEmpty, old.expires > now else { throw GalleryError.expired }
        return try replace(old, confirmed: confirmed, fresh: fresh, now: now)
    }

    mutating func unlock(_ old: GallerySession, fresh: GallerySession, now: Date = Date()) throws -> GallerySession {
        guard old.cookie.isEmpty, let account = old.account else { throw GalleryError.differentAccount }
        return try replace(old, confirmed: account, fresh: fresh, now: now)
    }

    private mutating func replace(_ old: GallerySession, confirmed: NASAccount, fresh: GallerySession,
                                  now: Date) throws -> GallerySession {
        guard let index = sessions.firstIndex(of: old), fresh.expires > now,
              !fresh.cookie.isEmpty, !fresh.proof.isEmpty else { throw GalleryError.expired }
        guard old.origin == fresh.origin, old.username == confirmed.username, old.role == confirmed.role,
              old.account?.corresponds(to: confirmed) != false,
              let account = fresh.account, confirmed.corresponds(to: account),
              fresh.username == account.username, fresh.role == account.role else { throw GalleryError.differentAccount }
        guard old.cookie.isEmpty || fresh.expires > old.expires else { throw GalleryError.noExtension }
        let next = GallerySession(origin: old.origin, displayName: fresh.displayName, cookie: fresh.cookie,
                                  proof: fresh.proof, expires: fresh.expires, scope: old.scope,
                                  username: fresh.username, role: fresh.role, account: account)
        sessions[index] = next
        return next
    }

    mutating func remove(_ scope: UUID) {
        sessions.removeAll { $0.scope == scope }
        if selected == scope { selected = nil }
    }
}

enum GalleryKeychain {
    private static var key: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.jinfang.luminatransfer.gallery",
         kSecAttrAccount as String: "current-session"]
    }

    static func read() throws -> NASProfiles {
        var query = key
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound { return NASProfiles() }
        guard status == errSecSuccess, let data = value as? Data else { throw GalleryError.access }
        return try NASProfiles.decode(data)
    }

    static func save(_ profiles: NASProfiles) throws {
        if profiles.sessions.isEmpty {
            let result = SecItemDelete(key as CFDictionary)
            guard result == errSecSuccess || result == errSecItemNotFound else { throw GalleryError.access }
            return
        }
        let attributes: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(profiles),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        let status = SecItemUpdate(key as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound, SecItemAdd(key.merging(attributes) { _, new in new } as CFDictionary, nil) == errSecSuccess
        else { throw GalleryError.access }
    }
}

extension URLSession {
    // Only JSON and small previews travel through this path. Originals stream to files.
    func galleryData(for request: URLRequest, limit: Int = 64 * 1024 * 1024) async throws -> (Data, URLResponse) {
        let (stream, response) = try await bytes(for: request)
        guard response.expectedContentLength <= Int64(limit) else {
            stream.task.cancel()
            throw GalleryError.invalid
        }
        var data = [UInt8]()
        data.reserveCapacity(min(limit, max(0, Int(response.expectedContentLength))))
        for try await byte in stream {
            if data.count >= limit {
                stream.task.cancel()
                throw GalleryError.invalid
            }
            data.append(byte)
        }
        return (Data(data), response)
    }
}

final class GalleryTransport: NSObject, URLSessionTaskDelegate, Sendable {
    static let shared = makeSession(forLogin: false)
    static let login = makeSession(forLogin: true)

    private static func makeSession(forLogin: Bool) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        if forLogin {
            // Wait for the local network permission dialog without replaying the login POST.
            config.waitsForConnectivity = true
            config.timeoutIntervalForResource = 30
        }
        if !forLogin { config.timeoutIntervalForResource = 1800 }
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        return URLSession(configuration: config, delegate: GalleryTransport(), delegateQueue: nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class ResourceProgress: NSObject, URLSessionDownloadDelegate, Sendable {
    typealias Handler = @Sendable (Int64, Int64) -> Void
    let handler: Handler
    private let lastUpdate = OSAllocatedUnfairLock(initialState: TimeInterval.zero)
    init(_ handler: @escaping Handler) { self.handler = handler }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {}
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        let now = ProcessInfo.processInfo.systemUptime
        let report = lastUpdate.withLock { previous in
            guard totalBytesWritten == totalBytesExpectedToWrite || now - previous >= 0.1 else { return false }
            previous = now
            return true
        }
        if report { handler(totalBytesWritten, totalBytesExpectedToWrite) }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct GalleryAPI: Sendable {
    let session: GallerySession
    var wifiOnly = false
    var unlockCookie: String?
    private(set) var unlockEpoch = UUID()

    mutating func rotateUnlock(_ value: String?) {
        unlockCookie = value?.isEmpty == false ? value : nil
        unlockEpoch = UUID()
    }

    func matchesAccess(_ other: GalleryAPI?) -> Bool {
        session == other?.session && unlockEpoch == other?.unlockEpoch && unlockCookie == other?.unlockCookie
    }

    func authorizedRequest(_ path: String, query: [String: String] = [:]) throws -> URLRequest {
        try session.request(path, query: query, extraCookie: unlockCookie)
    }

    private func downloadRequest(_ path: String, query: [String: String] = [:]) throws -> URLRequest {
        var request = try authorizedRequest(path, query: query)
        if wifiOnly { request.allowsCellularAccess = false }
        return request
    }

    static func login(address: String, username: String, passcode: String) async throws -> GallerySession {
        let url = try GallerySession.origin(address)
        var req = URLRequest(url: url.appending(path: "api/auth/login"), timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(["username": username, "passcode": passcode])
        let (data, response) = try await GalleryTransport.login.galleryData(for: req, limit: 1024 * 1024)
        guard let http = response as? HTTPURLResponse else { throw GalleryError.invalid }
        return try loginResponse(url: url, data: data, http: http)
    }

    func renewSession() async throws -> GallerySession {
        var request = try session.request("auth/renew")
        request.httpMethod = "POST"
        request.timeoutInterval = 12
        let (data, response) = try await GalleryTransport.login.galleryData(for: request, limit: 1024 * 1024)
        try check(response)
        guard let http = response as? HTTPURLResponse else { throw GalleryError.invalid }
        return try Self.loginResponse(url: session.origin, data: data, http: http)
    }

    static func loginResponse(url: URL, data: Data, http: HTTPURLResponse) throws -> GallerySession {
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
        return GallerySession(origin: url, displayName: user.displayName, cookie: "\(cookie.name)=\(cookie.value)",
                              proof: proof, expires: cookie.expiresDate ?? Date().addingTimeInterval(86400), scope: UUID(),
                              username: user.username, role: user.role, account: user)
    }

    private func check(_ response: URLResponse, mutation: Bool = false) throws {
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

    private func checkMutation(_ response: URLResponse, data: Data) throws {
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

    func verifyIdentity(_ photo: RemotePhoto) async throws -> RemotePhoto? {
        struct Batch: Decodable { let items: [RemotePhoto] }
        var req = try downloadRequest("timeline/items", query: ["ids": String(photo.id), "contentKey": "verify", "searchTags": "1"])
        req.timeoutInterval = 180
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try check(response)
        let batch = try JSONDecoder().decode(Batch.self, from: data)
        guard batch.items.count == 1, let match = batch.items.first, photo.acceptsVerification(match),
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
        let (file, response) = try await GalleryTransport.shared.download(for: req)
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
        let (file, response) = try await GalleryTransport.shared.download(for: req, delegate: progress.map(ResourceProgress.init))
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

// Only explicitly enabled, account-specific previews survive a restart. Never persist originals.
actor GalleryCache {
    func availability(_ matches: [RemotePhoto], saved: [Int:RemotePhoto]) throws -> [Int: OfflineAvailability] {
        var result = [Int:OfflineAvailability]()
        for photo in matches {
            try Task.checkCancellation()
            let hasThumb = saved[photo.id]?.canRepresent(photo) != true && hasPreview(photo.revision)
            result[photo.id] = OfflineAvailability.resolve(photo, saved: saved, preview: hasThumb)
        }
        return result
    }

    private let root: URL
    private var enabled: Bool
    private var writes = 0
    private let capacity: Int

    init(scope: UUID, enabled: Bool, directory: URL = .cachesDirectory, capacity: Int = 128 * 1024 * 1024) {
        self.capacity = capacity
        root = directory.appending(path: "LuminaGallery/" + scope.uuidString, directoryHint: .isDirectory)
        self.enabled = enabled
    }

    func setEnabled(_ value: Bool) {
        enabled = value
        if !enabled { try? FileManager.default.removeItem(at: root) }
    }

    private func file(_ name: String) -> URL {
        root.appending(path: SHA256.hash(data: Data(name.utf8)).map { String(format: "%02x", $0) }.joined())
    }

    func hasPreview(_ key: String) -> Bool {
        guard enabled, let size = try? file(key).resourceValues(forKeys: [.fileSizeKey]).fileSize else { return false }
        return size > 0
    }

    func read(_ key: String) -> Data? {
        guard enabled else { return nil }
        return try? Data(contentsOf: file(key))
    }

    func store(_ data: Data, key: String) {
        guard enabled, key == "index" || data.count < capacity else { return }
        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            try data.write(to: file(key), options: [.atomic, .completeFileProtection])
            writes += 1
            if writes == 1 || writes % 32 == 0 || data.count >= min(1_000_000, capacity / 32) { trim() }
        } catch { return }
    }

    private struct Piece: Codable {
        let key: UUID
        let first: Int
        let count: Int
        var range: Range<Int> { first..<(first + count) }
    }

    private struct Directory: Codable {
        let first: Int
        let last: Int
        let pieces: [Piece]

        var valid: Bool {
            first >= 0 && last >= first && last - first <= WallWindow.limit &&
                pieces.allSatisfy { $0.first >= 0 && $0.count > 0 && $0.count <= 256 && $0.first <= Int.max - $0.count }
        }
    }

    private var pageFolder: URL { root.appending(path: "timeline-v2", directoryHint: .isDirectory) }
    private func pageURL(_ piece: Piece) -> URL { pageFolder.appending(path: piece.key.uuidString) }

    // Write the new page first. The atomic manifest swap is the commit point,
    // so a failed write never leaves a partial offline timeline.
    private func publish(_ pieces: [Piece], keeping range: Range<Int>) throws {
        let next = Directory(first: range.lowerBound, last: range.upperBound, pieces: pieces)
        let flags: Data.WritingOptions = [.atomic, .completeFileProtection]
        try JSONEncoder().encode(next).write(to: file("index"), options: flags)
        let keep = Set(pieces.map { $0.key.uuidString })
        for url in (try? FileManager.default.contentsOfDirectory(at: pageFolder, includingPropertiesForKeys: nil)) ?? []
        where UUID(uuidString: url.lastPathComponent) != nil && !keep.contains(url.lastPathComponent) {
            try? FileManager.default.removeItem(at: url)
        }
    }

    private func writePage(_ photos: [RemotePhoto], first: Int) throws -> Piece {
        try FileManager.default.createDirectory(at: pageFolder, withIntermediateDirectories: true)
        let piece = Piece(key: UUID(), first: first, count: photos.count)
        try JSONEncoder().encode(photos).write(to: pageURL(piece), options: [.atomic, .completeFileProtection])
        return piece
    }

    func snapshot(_ photos: [RemotePhoto], first: Int = 0) {
        guard enabled else { return }
        do {
            var pieces = [Piece]()
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            for i in stride(from: 0, to: photos.count, by: 256) {
                pieces.append(try writePage(Array(photos[i..<min(photos.count, i + 256)]), first: first + i))
            }
            try publish(pieces, keeping: first..<(first + photos.count))
        } catch { return }
    }

    func extend(_ photos: [RemotePhoto], page: Range<Int>, prior: Range<Int>, keeping range: Range<Int>,
                fallback: [RemotePhoto]) {
        guard enabled else { return }
        guard photos.count == page.count, page.count <= 256, !page.isEmpty, range.count == fallback.count,
              let data = read("index"), let old = try? JSONDecoder().decode(Directory.self, from: data),
              old.valid, old.first == prior.lowerBound, old.last == prior.upperBound,
              page.lowerBound == old.last || page.upperBound == old.first else {
            snapshot(fallback, first: range.lowerBound)
            return
        }
        do {
            let new = try writePage(photos, first: page.lowerBound)
            // Boundary pages may have been clipped at either end. Keep their true
            // file offsets, newest page first when two pieces cover the same rank.
            var covered = IndexSet(integersIn: page)
            var retained = [new]
            for part in old.pieces {
                let slice = part.range.clamped(to: range)
                if !slice.isEmpty && !covered.contains(integersIn: slice) {
                    retained.append(part)
                    covered.insert(integersIn: slice)
                }
            }
            guard covered.contains(integersIn: range) else {
                snapshot(fallback, first: range.lowerBound)
                return
            }
            try publish(retained, keeping: range)
        } catch { return }
    }

    func snapshot() -> [RemotePhoto] {
        guard let data = read("index") else { return [] }
        let decoder = JSONDecoder()
        guard let manifest = try? decoder.decode(Directory.self, from: data) else {
            // v1 used a single JSON array. Upgrade lazily on the next successful refresh.
            return (try? decoder.decode([RemotePhoto].self, from: data)) ?? []
        }
        guard manifest.valid else { return [] }
        var slots = [RemotePhoto?](repeating: nil, count: manifest.last - manifest.first)
        for part in manifest.pieces {
            guard let data = try? Data(contentsOf: pageURL(part)),
                  let rows = try? decoder.decode([RemotePhoto].self, from: data), rows.count == part.count else { return [] }
            for rank in part.range.clamped(to: manifest.first..<manifest.last) {
                let i = rank - manifest.first
                if slots[i] == nil { slots[i] = rows[rank - part.first] }
            }
        }
        let items = slots.compactMap { $0 }
        return items.count == slots.count ? items : []
    }

    // Make acknowledgements visible to a new offline session. Only rewrite
    // touched pieces and never transfer a mark to a replacement with the same ID.
    func markFavorites(_ updates: [Int: FavoriteChange], ranks: IndexSet) throws {
        guard !ranks.isEmpty, let data = read("index") else { return }
        let decoder = JSONDecoder()
        guard let index = try? decoder.decode(Directory.self, from: data) else {
            var legacy = try decoder.decode([RemotePhoto].self, from: data)
            for i in legacy.indices {
                if let mark = updates[legacy[i].id], mark.matches(legacy[i]) { legacy[i].isFavorite = mark.value }
            }
            try JSONEncoder().encode(legacy).write(to: file("index"), options: [.atomic, .completeFileProtection])
            return
        }
        guard index.valid else { throw GalleryError.invalid }
        var pieces = index.pieces
        var changed = false
        for (offset, part) in index.pieces.enumerated() where ranks.intersects(integersIn: part.range) {
            var rows = try decoder.decode([RemotePhoto].self, from: Data(contentsOf: pageURL(part)))
            guard rows.count == part.count else { throw GalleryError.invalid }
            var touched = false
            for i in rows.indices {
                guard let mark = updates[rows[i].id], mark.matches(rows[i]), mark.value != rows[i].isFavorite else { continue }
                rows[i].isFavorite = mark.value
                touched = true
            }
            if touched {
                pieces[offset] = try writePage(rows, first: part.first)
                changed = true
            }
        }
        if changed { try publish(pieces, keeping: index.first..<index.last) }
    }

    // Only thumbnail blobs in this login's cache. Keep the offline index and
    // separately downloaded originals intact, even if the device is offline.
    func previews(clear: Bool = false) throws -> Int64 {
        let fm = FileManager.default
        guard fm.fileExists(atPath: root.path) else { return 0 }
        let index = file("index").lastPathComponent
        let files = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
                                             options: .skipsHiddenFiles)
        var bytes: Int64 = 0
        for path in files {
            let name = path.lastPathComponent
            guard name != index, name.count == 64, name.allSatisfy(\.isHexDigit) else { continue }
            let properties = try path.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard properties.isRegularFile == true else { continue }
            if clear { try fm.removeItem(at: path) }
            bytes += Int64(properties.fileSize ?? 0)
        }
        return bytes
    }

    private func trim() {
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        let index = file("index").lastPathComponent
        let urls = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys))) ?? []
        var size = 0
        let files = urls.compactMap { url -> (URL, Int, Date)? in
            let name = url.lastPathComponent
            guard name != index, name.count == 64, name.allSatisfy(\.isHexDigit),
                  let info = try? url.resourceValues(forKeys: keys), info.isRegularFile == true else { return nil }
            size += info.fileSize ?? 0
            return (url, info.fileSize ?? 0, info.contentModificationDate ?? .distantPast)
        }
        if size > capacity {
            for (url, count, _) in files.sorted(by: { $0.2 < $1.2 }) where size > capacity {
                do {
                    try FileManager.default.removeItem(at: url)
                    size -= count
                } catch { continue }
            }
        }
    }
}

struct ThumbBatchItem: Sendable, Equatable {
    let id: Int
    let mtimeMs: Double
    let status: String
    let data: Data?
}

struct ThumbBatchResult: Sendable {
    let items: [Int: ThumbBatchItem]
    let persistAllowed: Bool
}

enum ThumbBatchCodec {
    static let magic: UInt32 = 0x3154_4d4c // ASCII "LMT1" little-endian

    private struct Header: Decodable {
        struct Entry: Decodable {
            let id: Int
            let mtimeMs: Double
            let byteLength: Int
            let status: String
        }
        let version: Int
        let items: [Entry]
    }

    static func decode(_ data: Data) throws -> [ThumbBatchItem] {
        guard data.count >= 8 else { throw GalleryError.invalid }
        let bytes = [UInt8](data.prefix(8))
        let foundMagic = UInt32(bytes[0]) | (UInt32(bytes[1]) << 8) | (UInt32(bytes[2]) << 16) | (UInt32(bytes[3]) << 24)
        guard foundMagic == magic else { throw GalleryError.invalid }
        let headerLen = Int(UInt32(bytes[4]) | (UInt32(bytes[5]) << 8) | (UInt32(bytes[6]) << 16) | (UInt32(bytes[7]) << 24))
        let headerEnd = 8 + headerLen
        guard headerLen > 0, headerEnd <= data.count else { throw GalleryError.invalid }
        let headerSlice = data.subdata(in: 8..<headerEnd)
        let header: Header
        do { header = try JSONDecoder().decode(Header.self, from: headerSlice) }
        catch { throw GalleryError.invalid }
        guard header.version == 1 else { throw GalleryError.invalid }

        var offset = headerEnd
        var out = [ThumbBatchItem]()
        out.reserveCapacity(header.items.count)
        let validStatuses: Set<String> = ["ok", "denied", "pending", "missing"]
        for entry in header.items {
            guard entry.id > 0, entry.mtimeMs.isFinite, entry.byteLength >= 0,
                  validStatuses.contains(entry.status),
                  (entry.status == "ok") == (entry.byteLength > 0) else {
                throw GalleryError.invalid
            }
            if entry.status == "ok" {
                guard entry.byteLength <= data.count - offset else { throw GalleryError.invalid }
                let blob = data.subdata(in: offset..<(offset + entry.byteLength))
                offset += entry.byteLength
                out.append(ThumbBatchItem(id: entry.id, mtimeMs: entry.mtimeMs, status: entry.status, data: blob))
            } else {
                out.append(ThumbBatchItem(id: entry.id, mtimeMs: entry.mtimeMs, status: entry.status, data: nil))
            }
        }
        guard offset == data.count else { throw GalleryError.invalid }
        return out
    }
}

struct MediaTag: Codable, Identifiable, Equatable, Sendable {
    let id: Int
    let path: String
    var color: String?
    var itemCount: Int?
}

struct HistoricalEstimatePayload: Codable, Equatable, Sendable {
    var startYear: Int?
    var endYear: Int?
    var season: String?
    var basis: String?

    enum CodingKeys: String, CodingKey { case startYear, endYear, season, basis }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let startYear { try c.encode(startYear, forKey: .startYear) } else { try c.encodeNil(forKey: .startYear) }
        if let endYear { try c.encode(endYear, forKey: .endYear) } else { try c.encodeNil(forKey: .endYear) }
        if let season, !season.isEmpty { try c.encode(season, forKey: .season) } else { try c.encodeNil(forKey: .season) }
        if let basis, !basis.isEmpty { try c.encode(basis, forKey: .basis) } else { try c.encodeNil(forKey: .basis) }
    }

    static func validated(startText: String, endText: String, season: String?, basis: String) throws -> HistoricalEstimatePayload {
        let cleanStart = startText.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEnd = endText.trimmingCharacters(in: .whitespacesAndNewlines)
        var startYear: Int? = nil
        var endYear: Int? = nil
        if !cleanStart.isEmpty {
            guard let parsed = Int(cleanStart), (1...9999).contains(parsed) else {
                throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "起始年份需为 1–9999 之间的整数。"])
            }
            startYear = parsed
        }
        if !cleanEnd.isEmpty {
            guard let parsed = Int(cleanEnd), (1...9999).contains(parsed) else {
                throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "结束年份需为 1–9999 之间的整数。"])
            }
            endYear = parsed
        }
        if startYear == nil && endYear != nil {
            throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "填写结束年份时请同时填写起始年份。"])
        }
        if let s = startYear {
            let e = endYear ?? s
            guard e >= s else {
                throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "结束年份不能早于起始年份。"])
            }
            endYear = e
        }
        let cleanSeason = (season?.isEmpty == false) ? season : nil
        if startYear == nil && cleanSeason == nil {
            throw NSError(domain: "LuminaDate", code: 1, userInfo: [NSLocalizedDescriptionKey: "请至少填写年份或选择一个季节。"])
        }
        let cleanBasis = basis.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanBasis.count > 1000 {
            throw NSError(domain: "LuminaDate", code: 3, userInfo: [NSLocalizedDescriptionKey: "判断依据最多可填写 1000 字。"])
        }
        return HistoricalEstimatePayload(startYear: startYear, endYear: endYear, season: cleanSeason, basis: cleanBasis.isEmpty ? nil : cleanBasis)
    }
}

struct MediaMetadataPatch: Encodable, Sendable, Equatable {
    var notes: String??
    var rating: Int?
    var takenAt: String?
    var estimatedDate: HistoricalEstimatePayload??
    var scanDate: String??

    var expectedSourceVersion: String?
    enum CodingKeys: String, CodingKey { case notes, rating, takenAt, estimatedDate, scanDate, expectedSourceVersion }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let notes {
            if let value = notes { try c.encode(value, forKey: .notes) } else { try c.encodeNil(forKey: .notes) }
        }
        if let rating { try c.encode(rating, forKey: .rating) }
        try c.encodeIfPresent(expectedSourceVersion, forKey: .expectedSourceVersion)
        if let takenAt { try c.encode(takenAt, forKey: .takenAt) }
        if let estimatedDate {
            if let value = estimatedDate { try c.encode(value, forKey: .estimatedDate) } else { try c.encodeNil(forKey: .estimatedDate) }
        }
        if let scanDate {
            if let value = scanDate { try c.encode(value, forKey: .scanDate) } else { try c.encodeNil(forKey: .scanDate) }
        }
    }
}

struct BatchDatePayload: Encodable, Sendable, Equatable {
    let mediaIds: [Int]
    let mode: String // "offset" | "set" | "keep"
    var offsetMinutes: Int?
    var takenAt: String?
    var incrementSeconds: Int?
    var estimatedDate: HistoricalEstimatePayload??

    var locationName: String??
    var expectedEditPages: [String]?
    enum CodingKeys: String, CodingKey {
        case mediaIds, mode, offsetMinutes, takenAt, incrementSeconds, estimatedDate, locationName, requireAll, expectedEditPages
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(mediaIds, forKey: .mediaIds)
        try c.encode(mode, forKey: .mode)
        try c.encode(true, forKey: .requireAll)
        try c.encodeIfPresent(expectedEditPages, forKey: .expectedEditPages)
        if let locationName {
            if let name = locationName { try c.encode(name, forKey: .locationName) }
            else { try c.encodeNil(forKey: .locationName) }
        }
        if let offsetMinutes { try c.encode(offsetMinutes, forKey: .offsetMinutes) }
        if let takenAt { try c.encode(takenAt, forKey: .takenAt) }
        if let incrementSeconds { try c.encode(incrementSeconds, forKey: .incrementSeconds) }
        if let estimatedDate {
            if let value = estimatedDate { try c.encode(value, forKey: .estimatedDate) } else { try c.encodeNil(forKey: .estimatedDate) }
        }
    }
}

struct PublicShareRecord: Codable, Identifiable, Equatable, Sendable {
    let id: Int
    let token: String
    let title: String
    let shareType: String
    var albumId: Int?
    var libraryId: Int?
    var folderPath: String?
    var hasPasscode: Bool
    var allowDownload: Bool
    var stripExif: Bool
    var expiresAt: String?
    var createdAt: String
    var itemCount: Int
    var sharePath: String
    var qrBaseUrl: String?

    func resolvedURL(origin: URL) -> URL {
        if let base = qrBaseUrl, let url = URL(string: base),
           url.scheme?.lowercased() == "https", url.host?.lowercased() == origin.host?.lowercased(),
           (url.port ?? 443) == (origin.port ?? 443), url.user == nil, url.password == nil,
           url.query == nil, url.fragment == nil {
            return url.appending(path: sharePath.hasPrefix("/") ? String(sharePath.dropFirst()) : sharePath)
        }
        return origin.appending(path: sharePath.hasPrefix("/") ? String(sharePath.dropFirst()) : sharePath)
    }
}

struct CreateSharePayload: Encodable, Sendable, Equatable {
    var title: String
    var shareType: String // "album" | "selection" | "folder"
    var albumId: Int?
    var libraryId: Int?
    var folderPath: String?
    var mediaIds: [Int]?
    var passcode: String?
    var allowDownload = true
    var stripExif = true
    var expiresInHours: Int?
}

struct FolderUnlockResult: Sendable, Equatable {
    let unlocked: Bool
    let nextLockedPath: String?
    let unlockCookie: String?
}

struct ServerCropRect: Encodable, Sendable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct ServerTransformPayload: Encodable, Sendable, Equatable {
    let rotate: Int
    let flipH: Bool
    let flipV: Bool
    let crop: ServerCropRect?
    let saveMode: String // "replace" | "copy"
}

extension GalleryAPI {
    func transformPhoto(_ id: Int, payload: ServerTransformPayload) async throws {
        _ = try await mutate("media/\(id)/transform", payload)
    }

    func revertOriginalPhoto(_ id: Int) async throws {
        _ = try await mutate("media/\(id)/revert-original", [String: String]())
    }

    func splitLivePhoto(_ id: Int) async throws {
        _ = try await mutate("media/\(id)/split-live", [String: String]())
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

    func deleteAlbum(albumId: String) async throws {
        guard let id = Int(albumId), id > 0, String(id) == albumId else { throw GalleryError.invalid }
        var req = try authorizedRequest("albums/\(albumId)")
        req.httpMethod = "DELETE"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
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
        struct Reply: Decodable {
            struct NextLock: Decodable { let libraryId: Int; let folderPath: String }
            let ok: Bool?
            let unlocked: Bool?
            let nextLockedBy: NextLock?
            let error: String?
        }
        var req = try authorizedRequest("folder-privacy/unlock")
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(Body(libraryId: libraryId, folderPath: folderPath, passcode: passcode))
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        guard let http = response as? HTTPURLResponse else { throw GalleryError.invalid }
        if http.statusCode == 401,
           (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["authRequired"] as? Bool == true {
            throw GalleryError.expired
        }
        if [401, 409, 429].contains(http.statusCode) {
            let fallback = http.statusCode == 429 ? "密码错误次数过多，请稍后再试。" : "文件夹密码不正确。"
            let msg = (try? JSONDecoder().decode(Reply.self, from: data))?.error ?? fallback
            throw NSError(domain: "LuminaPrivacy", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        try checkMutation(response, data: data)
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        let extracted = Self.extractFolderUnlockCookie(from: http, url: session.origin)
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
        let extracted = Self.extractFolderUnlockCookie(from: http, url: session.origin)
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

    func fetchTags() async throws -> [MediaTag] {
        struct Response: Decodable { let tags: [MediaTag] }
        let res: Response = try await get("tags")
        return res.tags
    }

    func createTag(path: String, color: String? = nil) async throws -> [MediaTag] {
        struct Body: Encodable { let path: String; let color: String? }
        struct Response: Decodable { let tags: [MediaTag] }
        let data = try await mutate("tags", Body(path: path, color: color))
        return try JSONDecoder().decode(Response.self, from: data).tags
    }

    func updateTag(id: Int, path: String? = nil, color: String? = nil) async throws -> [MediaTag] {
        struct Body: Encodable { let path: String?; let color: String? }
        struct Response: Decodable { let tags: [MediaTag] }
        let data = try await mutate("tags/\(id)", Body(path: path, color: color), method: "PATCH")
        return try JSONDecoder().decode(Response.self, from: data).tags
    }

    func deleteTag(id: Int) async throws -> [MediaTag] {
        struct Response: Decodable { let tags: [MediaTag] }
        var req = try authorizedRequest("tags/\(id)")
        req.httpMethod = "DELETE"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        return try JSONDecoder().decode(Response.self, from: data).tags
    }

    private struct MetadataBatch: Encodable {
        let action: String
        let mediaIds: [Int]
        var tagPath: String?
        var rating: Int?
        var albumId: Int?
        var expectedEditPages: [String]?
        let requireAll = true
    }

    func batchTag(_ mediaIds: [Int], tagPath: String, remove: Bool = false, expectedEditPages: [String]? = nil) async throws {
        let request = MetadataBatch(action: remove ? "removeTag" : "addTag", mediaIds: mediaIds,
                                    tagPath: tagPath, expectedEditPages: expectedEditPages)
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

// MARK: - Round 6: NAS Control Center, Trash Purge & Folder Lifecycle / Privacy Rules

struct NASLibraryInfo: Decodable, Identifiable, Equatable, Sendable {
    let id: Int
    let name: String
    let rootPath: String
    let isReadonly: Bool
    let isOnline: Bool?
    let missingCount: Int?
    let originalCount: Int?
    let lastScanAt: String?
    let itemCount: Int
    let totalBytes: Int64
}

struct NASScanProgress: Decodable, Equatable, Sendable {
    let status: String
    let libraryId: Int?
    let libraryName: String?
    let scannedFiles: Int
    let newFiles: Int
    let updatedFiles: Int
    let removedFiles: Int
    let thumbnailsDone: Int
    let thumbnailsTotal: Int
    let currentFile: String?
    let message: String?

    var isActive: Bool { status != "idle" }
}

struct NASSystemInfoSnapshot: Decodable, Equatable, Sendable {
    struct Stats: Decodable, Equatable, Sendable {
        let totalMedia: Int
        let photoCount: Int
        let videoCount: Int
        let favoriteCount: Int
        let trashCount: Int
        let trashBytes: Int64
        let totalBytes: Int64
    }
    let diskLevel: String
    let version: String
    let platform: String
    let arch: String
    let hostname: String?
    let stats: Stats
    let scan: NASScanProgress
}

enum NASAiTaskKey: String, CaseIterable, Codable, Identifiable, Sendable {
    case clip, face, ocr, all
    var id: String { rawValue }
    var title: String {
        switch self {
        case .clip: return "语义搜索（CLIP）"
        case .face: return "人脸检测与聚类"
        case .ocr: return "图文识别（OCR）"
        case .all: return "全部 AI 索引"
        }
    }
}

struct NASAiTaskStatus: Decodable, Equatable, Sendable {
    let key: String
    let running: Bool
    let paused: Bool
    let modelLoaded: Bool
    let processed: Int
    let total: Int
    let pending: Int
    let currentFile: String?
    let lastError: String?
    let downloadProgress: Double?
    let downloadMessage: String?

    var fraction: Double {
        guard total > 0 else { return 0 }
        return min(1, max(0, Double(processed) / Double(total)))
    }
}

struct NASAiClipModelStatus: Decodable, Equatable, Sendable {
    let modelId: String
    let visionCached: Bool
    let textCached: Bool
    let cached: Bool
    let sizeBytes: Int64
    let downloading: Bool
    let downloadProgress: Double?
    let downloadMessage: String?
    let lastError: String?
}

struct NASAiStatus: Decodable, Equatable, Sendable {
    struct Tasks: Decodable, Equatable, Sendable {
        let clip: NASAiTaskStatus
        let face: NASAiTaskStatus
        let ocr: NASAiTaskStatus
    }
    let enabled: Bool
    let modelId: String
    let clipModel: NASAiClipModelStatus
    let totalPhotos: Int
    let tasks: Tasks
    let peopleCount: Int
    let facesCount: Int
    let ocrWithTextCount: Int

    var anyRunning: Bool { tasks.clip.running || tasks.face.running || tasks.ocr.running || clipModel.downloading }
}

enum NASClearCacheTarget: String, CaseIterable, Codable, Identifiable, Sendable {
    case thumbsLg
    case videoPreviews
    var id: String { rawValue }
    var title: String {
        switch self {
        case .thumbsLg: return "大图缩略图缓存（thumbsLg）"
        case .videoPreviews: return "视频悬浮预览缓存（videoPreviews）"
        }
    }
}

struct NASSystemDiagnostics: Decodable, Equatable, Sendable {
    struct CacheBytes: Decodable, Equatable, Sendable {
        let thumbsSm: Int64
        let thumbsLg: Int64
        let videoPreviews: Int64
    }
    struct MediaTools: Decodable, Equatable, Sendable {
        let ffmpeg: Bool
        let ffprobe: Bool
        let heifConvert: Bool
        let dcrawEmu: Bool
        let sips: Bool
        let hwEncoder: String?
    }
    let version: String
    let commit: String?
    let platform: String
    let arch: String
    let nodeVersion: String
    let inContainer: Bool
    let uptimeSec: Int
    let memoryRssMb: Int
    let trashMode: String
    let cacheBytes: CacheBytes
    let mediaTools: MediaTools
}

struct NASClearCacheResult: Decodable, Equatable, Sendable {
    let freedBytes: Int64
    let removedFiles: Int
    let targets: [String]
}

enum NASPurgeTarget: Encodable, Equatable, Sendable {
    case all
    case selected([Int])

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .all: try value.encode("all_trashed")
        case .selected(let ids):
            guard !ids.isEmpty, ids.allSatisfy({ $0 > 0 }), Set(ids).count == ids.count else { throw RemovalFailure.changed }
            try value.encode(ids)
        }
    }
}

struct NASPurgePlan: Sendable {
    let target: NASPurgeTarget
    let scope: UUID
    let planId: String
    let count: Int
    let bytes: Int64
}

struct NASPurgeResult: Decodable, Equatable, Sendable {
    let purgedCount: Int
    let freedBytes: Int64
    let errors: [String]
}

struct NASFolderDeleteResult: Decodable, Equatable, Sendable {
    let deletedFolder: String?
    let trashedCount: Int?
}

enum NASFolderExclusionScope: String, CaseIterable, Codable, Identifiable, Sendable {
    case none
    case allPhotos
    case global
    var id: String { rawValue }
    var title: String {
        switch self {
        case .none: return "正常显示"
        case .allPhotos: return "仅隐藏于「全部照片」"
        case .global: return "全局隐藏"
        }
    }
    var detail: String {
        switch self {
        case .none: return "在全部照片、搜索与文件夹中均正常可见。"
        case .allPhotos: return "不出现在主照片墙中，仅在进入该文件夹时可见。"
        case .global: return "在全站列表、搜索、回忆与目录中默认隐藏。"
        }
    }
}

enum NASFolderLockAction: String, Codable, Sendable {
    case set, change, remove
}

struct NASFolderPrivacyRule: Decodable, Identifiable, Equatable, Sendable {
    let libraryId: Int
    let libraryName: String
    let folderPath: String
    let exclusionScope: NASFolderExclusionScope
    let isExcluded: Bool
    let isLocked: Bool
    let isUnlocked: Bool
    let lockUpdatedAt: String?
    let updatedAt: String
    var id: String { "\(libraryId)::\(folderPath)" }
    var displayName: String { folderPath.isEmpty ? "\(libraryName)（根目录）" : folderPath }
}

struct NASFolderPrivacyPatch: Encodable, Equatable, Sendable {
    let libraryId: Int
    let folderPath: String
    let exclusionScope: NASFolderExclusionScope?
    let lockAction: NASFolderLockAction?
    let currentPasscode: String?
    let newPasscode: String?
    let forceAdminReset: Bool?
}

struct NASFolderPrivacyUpdateResult: Equatable, Sendable {
    let rules: [NASFolderPrivacyRule]
    let unlockedCount: Int
    let unlockCookie: String?
}

enum NASFolderPathRules {
    static func parentPath(of folderPath: String) -> String {
        guard let slash = folderPath.lastIndex(of: "/") else { return "" }
        return String(folderPath[..<slash])
    }

    static func canMoveFolder(sourceLibraryId: Int, sourcePath: String, targetLibraryId: Int, targetParentPath: String) -> Bool {
        let src = sourcePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let dst = targetParentPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !src.isEmpty else { return false }
        if sourceLibraryId == targetLibraryId {
            if dst == src { return false }
            if dst.hasPrefix(src + "/") { return false }
            if dst == parentPath(of: src) { return false }
        }
        return true
    }
}

extension GalleryAPI {
    func fetchLibraries() async throws -> [NASLibraryInfo] {
        struct Response: Decodable { let libraries: [NASLibraryInfo] }
        let res: Response = try await get("libraries")
        return res.libraries
    }

    func fetchSystemInfo() async throws -> NASSystemInfoSnapshot {
        try await get("system/info")
    }

    func scanLibrary(id: Int, verifyIndex: Bool = false, forcePrune: Bool = false) async throws {
        var query = [String: String]()
        if verifyIndex { query["verifyIndex"] = "1" }
        if forcePrune { query["forcePrune"] = "1" }
        var req = try authorizedRequest("libraries/\(id)/scan", query: query)
        req.httpMethod = "POST"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
    }

    func scanAllLibraries() async throws {
        var req = try authorizedRequest("libraries/scan-all")
        req.httpMethod = "POST"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
    }

    func fetchAiStatus() async throws -> NASAiStatus {
        try await get("ai/status")
    }

    func startAiTask(_ task: NASAiTaskKey, reindex: Bool = false) async throws -> NASAiStatus {
        struct Body: Encodable { let task: String; let reindex: Bool }
        let data = try await mutate("ai/start", Body(task: task.rawValue, reindex: reindex))
        return try JSONDecoder().decode(NASAiStatus.self, from: data)
    }

    func stopAiTask(_ task: NASAiTaskKey) async throws -> NASAiStatus {
        struct Body: Encodable { let task: String }
        let data = try await mutate("ai/stop", Body(task: task.rawValue))
        return try JSONDecoder().decode(NASAiStatus.self, from: data)
    }

    func fetchDiagnostics(refresh: Bool = false) async throws -> NASSystemDiagnostics {
        var req = try authorizedRequest("system/diagnostics", query: refresh ? ["refresh": "1"] : [:])
        req.httpMethod = "GET"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        return try JSONDecoder().decode(NASSystemDiagnostics.self, from: data)
    }

    func clearServerCache(targets: [NASClearCacheTarget]) async throws -> NASClearCacheResult {
        struct Body: Encodable { let targets: [String] }
        let data = try await mutate("system/clear-cache", Body(targets: targets.map(\.rawValue)))
        return try JSONDecoder().decode(NASClearCacheResult.self, from: data)
    }

    func previewPurge(_ target: NASPurgeTarget) async throws -> NASPurgePlan {
        guard session.isGlobalAdmin else { throw RemovalFailure.readOnly }
        struct Body: Encodable { let mediaIds: NASPurgeTarget }
        struct Preview: Decodable { let planId: String; let count: Int; let bytes: Int64 }
        let data: Data
        do { data = try await mutate("media/purge/preview", Body(mediaIds: target)) }
        catch GalleryError.unavailable(404) { throw RemovalFailure.incompatible }
        catch let error as NSError where error.domain == "LuminaAPI" && error.code == 404 {
            throw RemovalFailure.incompatible
        }
        let plan = try JSONDecoder().decode(Preview.self, from: data)
        guard !plan.planId.isEmpty, plan.count > 0, plan.bytes >= 0 else { throw RemovalFailure.changed }
        if case .selected(let ids) = target, ids.count != plan.count { throw RemovalFailure.changed }
        return NASPurgePlan(target: target, scope: session.scope, planId: plan.planId, count: plan.count, bytes: plan.bytes)
    }

    func purgeTrash(_ plan: NASPurgePlan) async throws -> NASPurgeResult {
        guard session.isGlobalAdmin else { throw RemovalFailure.readOnly }
        guard session.scope == plan.scope else { throw RemovalFailure.account }
        struct Body: Encodable { let mediaIds: NASPurgeTarget; let planId: String; let confirm: Bool }
        let data = try await mutate("media/purge", Body(mediaIds: plan.target, planId: plan.planId, confirm: true))
        return try JSONDecoder().decode(NASPurgeResult.self, from: data)
    }

    func moveFolder(libraryId: Int, folderPath: String, targetLibraryId: Int, targetParentPath: String) async throws -> String? {
        struct Body: Encodable {
            let libraryId: Int
            let folderPath: String
            let targetLibraryId: Int
            let targetParentPath: String
        }
        var req = try authorizedRequest("folder-albums/move-folder")
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(
            Body(libraryId: libraryId, folderPath: folderPath, targetLibraryId: targetLibraryId, targetParentPath: targetParentPath)
        )
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        guard let http = response as? HTTPURLResponse else { return nil }
        return Self.extractFolderUnlockCookie(from: http, url: session.origin)
    }

    func setFolderCover(libraryId: Int, folderPath: String, coverMediaId: Int?) async throws {
        struct Body: Encodable {
            let libraryId: Int
            let folderPath: String
            let coverMediaId: Int?
            enum CodingKeys: String, CodingKey { case libraryId, folderPath, coverMediaId }
            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(libraryId, forKey: .libraryId)
                try container.encode(folderPath, forKey: .folderPath)
                if let coverMediaId { try container.encode(coverMediaId, forKey: .coverMediaId) }
                else { try container.encodeNil(forKey: .coverMediaId) }
            }
        }
        _ = try await mutate("folder-albums/cover", Body(libraryId: libraryId, folderPath: folderPath, coverMediaId: coverMediaId))
    }

    func deleteFolder(libraryId: Int, folderPath: String, trashContents: Bool) async throws -> NASFolderDeleteResult {
        struct Body: Encodable { let libraryId: Int; let folderPath: String; let mode: String }
        let data = try await mutate(
            "folder-albums/delete",
            Body(libraryId: libraryId, folderPath: folderPath, mode: trashContents ? "trash_contents" : "empty_only")
        )
        return (try? JSONDecoder().decode(NASFolderDeleteResult.self, from: data))
            ?? NASFolderDeleteResult(deletedFolder: folderPath, trashedCount: nil)
    }

    func fetchFolderPrivacyRules() async throws -> [NASFolderPrivacyRule] {
        struct Response: Decodable { let rules: [NASFolderPrivacyRule] }
        var req = try authorizedRequest("folder-privacy/rules")
        req.httpMethod = "GET"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        return try JSONDecoder().decode(Response.self, from: data).rules
    }

    func updateFolderPrivacyRule(_ patch: NASFolderPrivacyPatch) async throws -> NASFolderPrivacyUpdateResult {
        struct Response: Decodable {
            let rules: [NASFolderPrivacyRule]
            let unlockedCount: Int?
        }
        struct ErrorBody: Decodable { let error: String? }
        var req = try authorizedRequest("folder-privacy/rule")
        req.httpMethod = "PUT"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(patch)
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            if let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error,
               msg.contains("密码") {
                throw NSError(domain: "LuminaPrivacy", code: 401, userInfo: [NSLocalizedDescriptionKey: msg])
            }
        }
        try checkMutation(response, data: data)
        let decoded = try JSONDecoder().decode(Response.self, from: data)
        let extracted = (response as? HTTPURLResponse).flatMap { Self.extractFolderUnlockCookie(from: $0, url: session.origin) }
        let resolvedCookie: String? = extracted == "" ? nil : (extracted ?? unlockCookie)
        return NASFolderPrivacyUpdateResult(
            rules: decoded.rules,
            unlockedCount: decoded.unlockedCount ?? decoded.rules.filter(\.isUnlocked).count,
            unlockCookie: resolvedCookie
        )
    }
}
