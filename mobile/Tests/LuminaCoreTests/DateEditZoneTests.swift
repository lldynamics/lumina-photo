import Foundation
import XCTest
@testable import LuminaCore

final class DateEditZoneTests: XCTestCase {
    func testTimeZoneIsLimitedToCaptureTimeEdits() throws {
        func object(_ payload: some Encodable) throws -> [String: Any] {
            let data = try JSONEncoder().encode(payload)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let stamp = "2025-12-31T16:01:00Z"
        let single = try object(MediaMetadataPatch(takenAt: stamp))
        XCTAssertEqual(single["takenAt"] as? String, stamp)
        XCTAssertEqual(single["timeZone"] as? String, TimeZone.current.identifier)
        XCTAssertNil(try object(MediaMetadataPatch(rating: 5))["timeZone"])
        for payload in [BatchDatePayload(mediaIds: [1], mode: "set", takenAt: stamp),
                        BatchDatePayload(mediaIds: [1], mode: "offset", offsetMinutes: 60)] {
            XCTAssertEqual(try object(payload)["timeZone"] as? String, TimeZone.current.identifier)
        }
        XCTAssertNil(try object(BatchDatePayload(mediaIds: [1], mode: "keep"))["timeZone"])
    }
}
