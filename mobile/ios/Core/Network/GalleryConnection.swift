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
                                  username: fresh.username, role: fresh.role, account: account,
                                  alternateOrigin: old.alternateOrigin, activeOrigin: old.activeOrigin)
        sessions[index] = next
        return next
    }

    @discardableResult
    mutating func updateAlternateOrigin(_ alternate: URL?, for scope: UUID) throws -> GallerySession {
        guard let index = sessions.firstIndex(where: { $0.scope == scope }) else { throw GalleryError.expired }
        let validated: URL?
        if let alternate {
            validated = try GallerySession.origin(alternate.absoluteString)
        } else {
            validated = nil
        }
        let updated = sessions[index].withAlternateOrigin(validated)
        sessions[index] = updated
        return updated
    }

    @discardableResult
    mutating func setActiveOrigin(_ active: URL?, for scope: UUID) -> GallerySession? {
        guard let index = sessions.firstIndex(where: { $0.scope == scope }) else { return nil }
        let updated = sessions[index].withActiveOrigin(active)
        sessions[index] = updated
        return updated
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
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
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
        if let transport = delegate as? GalleryTransport {
            return try await transport.fetch(for: request, using: self, limit: limit)
        }
        let (stream, response) = try await bytes(for: request)
        guard response.expectedContentLength <= Int64(limit) else {
            stream.task.cancel()
            throw GalleryError.invalid
        }
        var data = Data()
        if response.expectedContentLength > 0 {
            data.reserveCapacity(min(limit, min(2 * 1024 * 1024, Int(response.expectedContentLength))))
        }
        for try await byte in stream {
            if data.count >= limit {
                stream.task.cancel()
                throw GalleryError.invalid
            }
            data.append(byte)
        }
        return (data, response)
    }
}

// Each session has its own delegate. Cancellation and delivery compete for the same
// locked entry, and only the caller removing it may resume the continuation.
final class GalleryTransport: NSObject, URLSessionDataDelegate, Sendable {
    // Response and bytes are mutated under the parent's pending lock. Once removed,
    // the entry is owned exclusively by the cancelling or completing callback.
    private final class Pending: @unchecked Sendable {
        let limit: Int
        var response: URLResponse?
        var data = Data()
        let continuation: CheckedContinuation<(Data, URLResponse), Error>
        init(limit: Int, continuation: CheckedContinuation<(Data, URLResponse), Error>) {
            self.limit = limit
            self.continuation = continuation
        }
    }

    private let pending = OSAllocatedUnfairLock(initialState: [Int: Pending]())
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

    func fetch(for request: URLRequest, using session: URLSession, limit: Int) async throws -> (Data, URLResponse) {
        guard limit >= 0 else { throw GalleryError.invalid }
        let task = session.dataTask(with: request)
        let id = task.taskIdentifier
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let cancelled = pending.withLock { map -> Bool in
                    if Task.isCancelled { return true }
                    map[id] = Pending(limit: limit, continuation: continuation)
                    return false
                }
                if cancelled {
                    task.cancel()
                    continuation.resume(throwing: CancellationError())
                } else {
                    task.resume()
                }
            }
        } onCancel: {
            let entry = pending.withLock { $0.removeValue(forKey: id) }
            task.cancel()
            entry?.continuation.resume(throwing: CancellationError())
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        let id = dataTask.taskIdentifier
        let rejected: CheckedContinuation<(Data, URLResponse), Error>? = pending.withLock { map in
            guard let entry = map[id] else { return nil }
            if response.expectedContentLength > Int64(entry.limit) {
                map.removeValue(forKey: id)
                return entry.continuation
            }
            entry.response = response
            if response.expectedContentLength > 0 {
                entry.data.reserveCapacity(min(entry.limit, min(2 * 1024 * 1024, Int(response.expectedContentLength))))
            }
            return nil
        }
        if let rejected {
            completionHandler(.cancel)
            rejected.resume(throwing: GalleryError.invalid)
        } else {
            completionHandler(.allow)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let id = dataTask.taskIdentifier
        let overflow: CheckedContinuation<(Data, URLResponse), Error>? = pending.withLock { map in
            guard let entry = map[id] else { return nil }
            if entry.data.count > entry.limit - data.count {
                map.removeValue(forKey: id)
                return entry.continuation
            }
            entry.data.append(data)
            return nil
        }
        if let overflow {
            dataTask.cancel()
            overflow.resume(throwing: GalleryError.invalid)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let id = task.taskIdentifier
        guard let entry = pending.withLock({ $0.removeValue(forKey: id) }) else { return }
        if let error {
            if (error as NSError).code == NSURLErrorCancelled {
                entry.continuation.resume(throwing: CancellationError())
            } else {
                entry.continuation.resume(throwing: error)
            }
        } else if let response = entry.response ?? task.response {
            entry.continuation.resume(returning: (entry.data, response))
        } else {
            entry.continuation.resume(throwing: GalleryError.invalid)
        }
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
