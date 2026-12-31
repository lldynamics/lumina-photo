import Foundation
import XCTest
@testable import LuminaCore

final class GalleryAccountRegressionTests: XCTestCase {
    private let wan = URL(string: "https://photos.example.com")!
    private let lan = URL(string: "https://192.168.10.20:8443")!
    private let account = NASAccount(id: 3, username: "alice", displayName: "Alice", role: "member")

    private func makeSession() -> GallerySession {
        GallerySession(origin: wan, displayName: "Alice", cookie: "lumina_user_session=old", proof: "old-proof",
                       expires: Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970) + 600), scope: UUID(),
                       username: account.username, role: account.role, account: account)
    }

    func testOnlyPrimaryApprovedHTTPSOriginsCanBeStored() throws {
        let session = makeSession()
        var book = NASProfiles(sessions: [session], selected: session.scope)
        let approval = NASAccess(authenticated: true, currentUser: account, trustedGalleryOrigins: [lan.absoluteString])
        let anonymous = NASAccess(authenticated: false, currentUser: account, trustedGalleryOrigins: [lan.absoluteString])
        var other = account
        other.id = 4
        let wrongAccount = NASAccess(authenticated: true, currentUser: other, trustedGalleryOrigins: [lan.absoluteString])
        for source in [nil, anonymous, wrongAccount, NASAccess(authenticated: true, currentUser: account)] {
            XCTAssertThrowsError(try book.updateAlternateOrigin(lan, for: session.scope, approvedBy: source))
        }
        for invalid in ["http://192.168.10.20:8443", "https://192.168.10.20", "https://other.example.com"] {
            XCTAssertThrowsError(try book.updateAlternateOrigin(URL(string: invalid), for: session.scope, approvedBy: approval))
        }
        XCTAssertNil(book.active?.alternateOrigin)
        XCTAssertThrowsError(try session.request(at: lan, path: "auth/status"))
        let updated = try book.updateAlternateOrigin(lan, for: session.scope, approvedBy: approval)
        XCTAssertEqual(updated.preferredOrigins, [lan, wan])
        let cleared = try book.updateAlternateOrigin(nil, for: session.scope, approvedBy: nil)
        XCTAssertEqual(cleared.preferredOrigins, [wan])
    }

    func testLegacyRouteIsNotRestoredFromKeychain() throws {
        let session = makeSession()
        var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(session)) as? [String: Any])
        raw["alternateOrigin"] = lan.absoluteString
        raw["activeOrigin"] = lan.absoluteString
        let book = try NASProfiles.decode(JSONSerialization.data(withJSONObject: raw))
        let restored = try XCTUnwrap(book.active)
        XCTAssertEqual(restored, session)
        XCTAssertEqual(restored.preferredOrigins, [wan])
        XCTAssertThrowsError(try restored.request(at: lan, path: "auth/status"))
    }

    func testRotatedCredentialsUseReachableOriginButMatchPersistedProfile() throws {
        let base = makeSession()
        let approval = NASAccess(authenticated: true, currentUser: account, trustedGalleryOrigins: [lan.absoluteString])
        let live = try base.withAlternateOrigin(lan, approvedBy: approval).withActiveOrigin(lan)
        var stored = try NASProfiles.decode(JSONEncoder().encode(NASProfiles(sessions: [live], selected: live.scope)))
        let disk = try XCTUnwrap(stored.active)
        XCTAssertNil(disk.activeOrigin)
        XCTAssertTrue(disk.matchesStoredVersion(live))
        XCTAssertFalse(base.matchesStoredVersion(live))
        let api = GalleryAPI(session: live)
        XCTAssertFalse(api.matchesAccess(api.replacingSession(disk)))
        let response = try XCTUnwrap(HTTPURLResponse(url: lan, statusCode: 200, httpVersion: nil, headerFields: [
            "Set-Cookie": "lumina_user_session=fresh; Max-Age=3600; Path=/; Secure; HttpOnly",
            "X-Lumina-Session-Proof": "fresh-proof"
        ]))
        let body = Data(#"{"status":{"authenticated":true,"currentUser":{"id":3,"username":"alice","displayName":"Alice","role":"member"}}}"#.utf8)
        let fresh = try GalleryAPI.loginResponse(url: lan, renewing: live, data: body, http: response)
        XCTAssertEqual(fresh.origin, wan)
        for path in ["timeline/selection", "auth/logout"] {
            let req = try fresh.request(path)
            XCTAssertEqual(req.url?.host, lan.host)
            XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "lumina_user_session=fresh")
        }
        let renewed = try stored.renew(live, confirmed: account, fresh: fresh)
        XCTAssertEqual(renewed.scope, live.scope)
        XCTAssertEqual(renewed.effectiveOrigin, lan)
        XCTAssertFalse(renewed.matchesStoredVersion(live))
        XCTAssertThrowsError(try stored.renew(live, confirmed: account, fresh: fresh))
    }

    func testIPv6ScanRetainsHostAndPort() {
        let expected = "https://[2001:db8::17]:3840"
        XCTAssertEqual(GallerySession.parseScannedOrigin(expected + "/gallery?tab=albums#today"), expected)
        XCTAssertEqual(GallerySession.parseScannedOrigin(#"{"gallery":"https://[2001:db8::17]:3840/"}"#), expected)
    }

    func testMutationCodesAndUnlockRejection() throws {
        let api = GalleryAPI(session: makeSession())
        func response(_ status: Int) throws -> HTTPURLResponse {
            try XCTUnwrap(HTTPURLResponse(url: wan, statusCode: status, httpVersion: nil, headerFields: nil))
        }
        for status in [404, 409] {
            for body in [Data(), Data(#"{"error":"changed"}"#.utf8)] {
                XCTAssertThrowsError(try api.checkMutation(response(status), data: body)) { failure in
                    XCTAssertEqual(failure.luminaStatusCode, status)
                    if !body.isEmpty { XCTAssertEqual(failure.localizedDescription, "changed") }
                }
            }
        }
        XCTAssertNil(NSError(domain: "Other", code: 409).luminaStatusCode)
        XCTAssertThrowsError(try api.check(response(403))) { error in
            guard case GalleryError.access = error else { return XCTFail("Expected denied access") }
        }
        for body in [#"{"authRequired":true}"#, #"{"error":"expired"}"#, ""] {
            XCTAssertThrowsError(try api.folderUnlockResponse(response(401), data: Data(body.utf8))) { error in
                XCTAssertTrue(api.session.invalidated(by: error))
            }
        }
        for body in [#"{"code":"FOLDER_PASSCODE_INVALID"}"#, #"{"error":"文件夹密码不正确"}"#] {
            XCTAssertThrowsError(try api.folderUnlockResponse(response(401), data: Data(body.utf8))) { error in
                XCTAssertEqual((error as NSError).domain, "LuminaPrivacy")
            }
        }
    }

    @MainActor func testPrivacyReviewRequiresEveryCommittedManifest() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        let scope = UUID(), key = OfflineFiles.privacyReviewKey(scope)
        let files = OfflineFiles(directory: root)
        defer {
            UserDefaults.standard.removeObject(forKey: key)
            try? FileManager.default.removeItem(at: root)
        }
        let empty = try await files.pendingReviewIDs(scope)
        XCTAssertTrue(empty.isEmpty)
        let base = root.appending(path: "SavedAlbums/\(scope.uuidString)", directoryHint: .isDirectory)
        let first = UUID(), second = UUID()
        func manifest(_ id: UUID, photo: Int) throws -> Data {
            // Legacy downloads have neither a cached RemotePhoto nor an entry size.
            let entry = SavedAlbum.Entry(id: photo, video: false, original: "example.jpg", motion: nil)
            return try JSONEncoder().encode(SavedAlbum(id: id, title: "Example", date: Date(), source: "album",
                                                       bytes: 1, entries: [entry], directory: base.appending(path: id.uuidString)))
        }
        for name in [first.uuidString, second.uuidString, "." + UUID().uuidString] {
            try FileManager.default.createDirectory(at: base.appending(path: name), withIntermediateDirectories: true)
        }
        let valid = base.appending(path: "\(first.uuidString)/album.json")
        let other = base.appending(path: "\(second.uuidString)/album.json")
        try manifest(first, photo: 10).write(to: valid)
        let visible = try await files.list(scope)
        XCTAssertEqual(visible.map(\.id), [first])
        let ticket = UUID().uuidString
        UserDefaults.standard.set(ticket, forKey: key)
        let broken: [Data?] = [nil, Data("{".utf8), try manifest(first, photo: 20)]
        for data in broken {
            try data?.write(to: other)
            do {
                _ = try await files.pendingReviewIDs(scope)
                XCTFail("A partial inventory cannot lift the quarantine")
            } catch {}
            do {
                try await files.prune(inaccessible: [10], scope: scope)
                XCTFail("Validate all manifests before removing any album")
            } catch {}
            XCTAssertTrue(FileManager.default.fileExists(atPath: valid.path))
            XCTAssertEqual(OfflineFiles.privacyReview(scope), ticket)
        }
        try manifest(second, photo: 20).write(to: other)
        let reviewed = try await files.pendingReviewIDs(scope)
        XCTAssertEqual(reviewed, [10, 20])
        try await files.prune(inaccessible: [10], scope: scope)
        let remaining = try await files.pendingReviewIDs(scope)
        XCTAssertEqual(remaining, [20])
    }

    @MainActor func testPrivacyChangeQuarantinesOfflineAlbumsAndRetiresOldCache() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        let session = makeSession(), scope = session.scope
        let key = OfflineFiles.privacyReviewKey(scope)
        defer {
            UserDefaults.standard.removeObject(forKey: key)
            try? FileManager.default.removeItem(at: root)
        }
        let id = UUID()
        let dir = root.appending(path: "SavedAlbums/\(scope.uuidString)/\(id.uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let album = SavedAlbum(id: id, title: "Example", date: Date(), source: "album", bytes: 10,
                               entries: [SavedAlbum.Entry(id: 10, video: false, original: "test.jpg", motion: nil)], directory: dir)
        try JSONEncoder().encode(album).write(to: dir.appending(path: "album.json"))
        let files = OfflineFiles(directory: root)
        let cache = GalleryCache(scope: scope, enabled: true, directory: root)
        await cache.store(Data([1]), key: "old")
        let before = try await files.list(scope)
        XCTAssertEqual(before.count, 1)
        UserDefaults.standard.set(UUID().uuidString, forKey: key)
        let hidden = try await files.list(scope)
        XCTAssertTrue(hidden.isEmpty)
        let pending = try await files.pendingReviewIDs(scope)
        XCTAssertEqual(pending, [10])
        try await cache.retireForPrivacyChange()
        await cache.store(Data([2]), key: "old")
        let replacement = GalleryCache(scope: scope, enabled: true, directory: root)
        let oldPreview = await replacement.read("old")
        XCTAssertNil(oldPreview)
        try await files.prune(inaccessible: pending, scope: scope)
        UserDefaults.standard.removeObject(forKey: key)
        let after = try await files.list(scope)
        XCTAssertTrue(after.isEmpty)
    }
}
