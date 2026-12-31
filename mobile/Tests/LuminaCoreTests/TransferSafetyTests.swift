import Foundation
import XCTest
@testable import LuminaCore

final class TransferSafetyTests: XCTestCase {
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
