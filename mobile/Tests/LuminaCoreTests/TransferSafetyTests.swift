import CryptoKit
import Foundation
import XCTest
@testable import LuminaCore

final class TransferSafetyTests: XCTestCase {
    private let serverKey = "NYBy1jZYgNGu6jKa35EhODhR7SGijjt16WXQ0s0WYlQ="
    private let ticket = "404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f"
    private let serverID = "12345678-1234-4567-8901-123456789abc"
    private let targetID = String(repeating: "a", count: 64)
    private let sha = "f9c67406e820d59542f9152e064c999f00de5b127f21b563bdecd21c64793f32"
    private let body = Data("Lumina\0fixture\n".utf8)

    private func makeUpload(path: String? = nil, bytes: Int? = nil) throws -> SealedUpload {
        try SealedUpload(serverKey: serverKey, serverID: serverID, targetID: targetID,
                         path: path ?? "objects/" + sha, bytes: bytes ?? body.count, sha256: sha)
    }

    func testBackgroundHandoffRequiresCurrentReceiverConsentEvenWithLegacyOptIn() throws {
        let suite = "org.lumina.fixture." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "lumina.upload.useBackgroundSession")
        XCTAssertFalse(SealedUpload.isConfirmed(scope: targetID, defaults: defaults))
        defaults.set([targetID], forKey: SealedUpload.consentKey)
        XCTAssertTrue(SealedUpload.isConfirmed(scope: targetID, defaults: defaults))
        XCTAssertFalse(SealedUpload.isConfirmed(scope: sha, defaults: defaults))
        defaults.set([], forKey: SealedUpload.consentKey)
        XCTAssertFalse(SealedUpload.isConfirmed(scope: targetID, defaults: defaults))
    }

    func testSealedFrameMatchesNodeReceiverVector() throws {
        // The server.test.mjs fixture uses the same synthetic keys and nonce.
        let client = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data((0..<32).map(UInt8.init)))
        let nonce = try AES.GCM.Nonce(data: Data((0x60..<0x6c).map(UInt8.init)))
        let upload = try SealedUpload(serverKey: serverKey, serverID: serverID, targetID: targetID, path: "objects/" + sha,
                                      bytes: body.count, sha256: sha, clientKey: client)
        XCTAssertEqual(try SealedUpload.fingerprint(serverKey: serverKey),
                       "a0289810032eb417274eebc4a38e6899b935321d53554e32ec6322f0fa1e724e")
        let encoded = try JSONEncoder().encode(upload.request)
        let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(Set(fields.keys), ["path", "bytes", "sha256", "clientKey"])
        XCTAssertEqual(fields["clientKey"] as? String, "j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8=")
        XCTAssertEqual(fields["path"] as? String, "objects/" + sha)
        XCTAssertEqual(fields["sha256"] as? String, sha)
        XCTAssertEqual(fields["bytes"] as? Int, 15)
        let frame = try upload.frame(body, ticket: ticket, nonce: nonce)
        XCTAssertEqual(frame.base64EncodedString(), "YGFiY2RlZmdoaWprEp/DLpgeda+LL7EYjxShrjsixWU3jxKbb928dz8VCA==")
        XCTAssertNotEqual(try makeUpload().request.clientKey, try makeUpload().request.clientKey)
    }

    func testBackgroundRequestContainsOnlyTicketAndCiphertextHeaders() throws {
        let upload = try makeUpload()
        let base = try XCTUnwrap(URL(string: "https://nas.example.test/prefix"))
        for allow in [true, false] {
            let put = try upload.backgroundRequest(base: base, ticket: ticket, allowsCellular: allow)
            XCTAssertEqual(put.url?.absoluteString, "https://nas.example.test/prefix/v1/bound/sealed/" + ticket)
            XCTAssertEqual(put.httpMethod, "PUT")
            XCTAssertEqual(put.cachePolicy, .reloadIgnoringLocalCacheData)
            XCTAssertFalse(put.httpShouldHandleCookies)
            XCTAssertEqual(put.allowsCellularAccess, allow)
            XCTAssertEqual(put.timeoutInterval, 600)
            XCTAssertNil(put.httpBody)
            XCTAssertEqual(put.allHTTPHeaderFields?.count, 2)
            XCTAssertEqual(put.value(forHTTPHeaderField: "Content-Length"), "43")
            XCTAssertEqual(put.value(forHTTPHeaderField: "Content-Type"), "application/octet-stream")
            for name in ["Authorization", "Cookie", "X-Lumina-Server-ID", "X-Lumina-Target-ID", "X-Chunk-SHA256"] {
                XCTAssertNil(put.value(forHTTPHeaderField: name))
            }
        }
        for raw in ["http://nas.example.test", "https://user:pass@nas.example.test", "https://nas.example.test/?token=private",
                    "https://nas.example.test/#secret", "/relative"] {
            let invalid = try XCTUnwrap(URL(string: raw))
            XCTAssertThrowsError(try upload.backgroundRequest(base: invalid, ticket: ticket, allowsCellular: false))
        }
        for bad in ["", ticket.uppercased(), String(ticket.dropLast()), ticket + "/secret", ticket + "\n"] {
            XCTAssertFalse(SealedUpload.isValidTicket(bad))
            XCTAssertThrowsError(try upload.backgroundRequest(base: base, ticket: bad, allowsCellular: true))
        }
    }

    func testSealedChunkFileAndTicketAreBoundToTheReservedResource() throws {
        let server = Curve25519.KeyAgreement.PrivateKey()
        let path = "uploads/" + targetID + "-12345678-" + String(repeating: "b", count: 32) + "/1"
        let upload = try SealedUpload(serverKey: server.publicKey.rawRepresentation.base64EncodedString(),
                                      serverID: serverID, targetID: targetID, path: path, bytes: body.count, sha256: sha)
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: dir) }
        let source = dir.appending(path: "source"), sealed = dir.appending(path: "sealed")
        try body.write(to: source)
        try upload.seal(file: source, ticket: ticket, to: sealed)
        let frame = try Data(contentsOf: sealed)
        XCTAssertEqual(frame.count, body.count + 28)
        let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: XCTUnwrap(Data(base64Encoded: upload.request.clientKey)))
        let secret = try server.sharedSecretFromKeyAgreement(with: peer)
        let key = secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data((0x40..<0x60).map(UInt8.init)),
                                                sharedInfo: Data("lumina-sealed-upload-v1".utf8), outputByteCount: 32)
        let aad = Data("\(ticket)\n\(serverID)\n\(targetID)\n\(path)\n15\n\(sha)".utf8)
        let box = try AES.GCM.SealedBox(combined: frame)
        XCTAssertEqual(try AES.GCM.open(box, using: key, authenticating: aad), body)
        XCTAssertThrowsError(try AES.GCM.open(box, using: key, authenticating: aad + Data([0x0a])))
        XCTAssertThrowsError(try upload.seal(file: source, ticket: ticket, to: sealed))
        XCTAssertEqual(try Data(contentsOf: sealed), frame)
        for changed in [Data(body.dropLast()), body + Data([0]), Data(repeating: 0, count: body.count)] {
            try changed.write(to: source)
            let destination = dir.appending(path: "stale")
            XCTAssertThrowsError(try upload.seal(file: source, ticket: ticket, to: destination))
            XCTAssertFalse(FileManager.default.fileExists(atPath: destination.path))
        }
    }

    func testSealedUploadRejectsOutOfBoundsFramesAndInvalidInputs() throws {
        for invalid in ["", serverKey + "\n", String(serverKey.dropLast()), Data(repeating: 0, count: 32).base64EncodedString()] {
            XCTAssertThrowsError(try SealedUpload.fingerprint(serverKey: invalid))
        }
        for size in [-1, 0, 16 * 1024 * 1024 + 1, .max] {
            XCTAssertThrowsError(try makeUpload(bytes: size))
        }
        XCTAssertNoThrow(try makeUpload(bytes: 16 * 1024 * 1024))
        XCTAssertNoThrow(try makeUpload(path: "uploads/" + targetID + "-1048576/0"))
        for path in ["/objects/" + sha, "objects/" + targetID, "uploads/../0", "uploads/" + targetID + "-1048576/4096",
                     "uploads/" + targetID + "-1048576/0\n", "uploads/" + targetID + "-1048576/complete"] {
            XCTAssertThrowsError(try makeUpload(path: path))
        }
    }

    func testRedirectStopsSubsequentBackgroundRequestsToThatOrigin() {
        var policy = UploadRedirectPolicy()
        let upload = URL(string: "https://NAS.example.test/v1/objects/file")
        XCTAssertTrue(policy.allowsBackground(upload))
        policy.recordRedirect(from: upload)
        XCTAssertFalse(policy.allowsBackground(URL(string: "https://nas.example.test:443/v1/uploads/2")))
        XCTAssertFalse(policy.allowsBackground(nil))
        XCTAssertTrue(policy.allowsBackground(URL(string: "https://nas.example.test:8443/v1/uploads/2")))
        XCTAssertTrue(policy.allowsBackground(URL(string: "https://other.example.test/v1/uploads/2")))
    }

    func testInboxSubtractsStagedBytesExactlyOnce() {
        let gib: Int64 = 1024 * 1024 * 1024
        XCTAssertEqual(TransferSnapshot.remainingInboxCapacity(existing: gib, staged: 4 * gib), 3 * gib)
        XCTAssertEqual(TransferSnapshot.remainingInboxCapacity(existing: 0, staged: 8 * gib), 0)
        XCTAssertEqual(TransferSnapshot.remainingInboxCapacity(existing: .max, staged: .max), 0)
        XCTAssertEqual(TransferSnapshot.remainingInboxCapacity(existing: -1, staged: 0), 0)
    }

    func testLocalDiskFullIncludesNestedWriteErrorsButNotUnrelatedDomains() {
        let full = NSError(domain: NSPOSIXErrorDomain, code: Int(ENOSPC))
        let wrapped = NSError(domain: NSCocoaErrorDomain, code: CocoaError.fileWriteUnknown.rawValue,
                              userInfo: [NSUnderlyingErrorKey: full])
        XCTAssertTrue(TransferRules.isOutOfSpace(full))
        XCTAssertTrue(TransferRules.isOutOfSpace(wrapped))
        XCTAssertTrue(TransferRules.isOutOfSpace(CocoaError(.fileWriteOutOfSpace)))
        XCTAssertFalse(TransferRules.isOutOfSpace(NSError(domain: "other", code: Int(ENOSPC))))
        XCTAssertFalse(TransferRules.isOutOfSpace(CocoaError(.fileReadNoPermission)))
    }
}
