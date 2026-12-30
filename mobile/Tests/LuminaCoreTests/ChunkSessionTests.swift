import Foundation
import XCTest
@testable import LuminaCore

final class ChunkSessionTests: XCTestCase {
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
