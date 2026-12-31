import Foundation
import XCTest
@testable import LuminaCore

final class ChunkSessionTests: XCTestCase {
    func testWriteBindingRequiresBothReceiverIDsOnTheRequestAndReply() throws {
        let server = UUID().uuidString.lowercased()
        let target = String(repeating: "a", count: 64)
        XCTAssertNil(ReceiverWriteBinding(serverID: nil, targetID: target))
        XCTAssertNil(ReceiverWriteBinding(serverID: server, targetID: ""))
        let binding = try XCTUnwrap(ReceiverWriteBinding(serverID: server, targetID: target))
        let base = try XCTUnwrap(URL(string: "https://synthetic.invalid/transfer"))
        let headers = ["X-Lumina-Server-ID": server, "X-Lumina-Target-ID": target]
        for path in ["objects/abc", "uploads", "uploads/abc/0", "uploads/abc/complete", "verify", "items/commit"] {
            let request = binding.request(base: base, path: path, timeout: 60)
            XCTAssertEqual(request.url?.path, "/transfer/v1/bound/" + path)
            for (name, value) in headers { XCTAssertEqual(request.value(forHTTPHeaderField: name), value) }
        }
        func confirms(_ fields: [String: String]) throws -> Bool {
            let response = try XCTUnwrap(HTTPURLResponse(url: base, statusCode: 200, httpVersion: nil, headerFields: fields))
            return binding.confirms(response)
        }
        XCTAssertTrue(try confirms(headers))
        XCTAssertFalse(try confirms([:]))
        for key in headers.keys {
            var missing = headers
            missing[key] = nil
            XCTAssertFalse(try confirms(missing))
            missing[key] = "changed"
            XCTAssertFalse(try confirms(missing))
        }
    }

    func testOnlyExplicitOwnerConflictIsAnItemFailure() throws {
        let body = Data(#"{"error":"upload_owner_mismatch","detail":"private-info"}"#.utf8)
        let conflict = try XCTUnwrap(ChunkOwnerConflict(statusCode: 403, reply: body))
        XCTAssertFalse(conflict.localizedDescription.isEmpty)
        XCTAssertFalse(conflict.localizedDescription.contains("private-info"))
        for code in [200, 401, 409, 429, 507] {
            XCTAssertNil(ChunkOwnerConflict(statusCode: code, reply: body))
        }
        for message in ["", "upload_owner_mismatch", #"{"error":"master_required"}"#,
                        #"{"error":"unauthorized","message":"upload_owner_mismatch"}"#] {
            XCTAssertNil(ChunkOwnerConflict(statusCode: 403, reply: Data(message.utf8)))
        }
        XCTAssertNil(ChunkOwnerConflict(statusCode: 403, reply: body + Data(repeating: 32, count: 4096)))
    }
}
