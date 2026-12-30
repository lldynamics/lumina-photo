import Foundation
import XCTest
@testable import LuminaCore

final class ConnectionGuidanceTests: XCTestCase {
    func testNetworkAdviceDoesNotExposeConnectionDetails() {
        let cases: [(URLError.Code, String)] = [
            (.notConnectedToInternet, "网络"), (.networkConnectionLost, "中断"),
            (.cannotConnectToHost, "端口"), (.dataNotAllowed, "Wi-Fi"),
            (.cannotFindHost, "DNS"), (.dnsLookupFailed, "DNS"),
            (.serverCertificateHasBadDate, "有效期"), (.serverCertificateNotYetValid, "有效期"),
            (.serverCertificateUntrusted, "证书"), (.serverCertificateHasUnknownRoot, "证书"),
            (.secureConnectionFailed, "HTTPS")
        ]
        for (code, expected) in cases {
            let failure = URLError(code, userInfo: [
                NSURLErrorFailingURLStringErrorKey: "https://private.invalid/?token=secret",
                NSLocalizedDescriptionKey: "private detail"
            ])
            let message = TransferRules.connectionError(failure, fallback: "pairing unavailable")
            XCTAssertTrue(message.contains(expected), "\(code) produced \(message)")
            XCTAssertFalse(message.contains("private"))
            XCTAssertFalse(message.contains("secret"))
            XCTAssertFalse(TransferRules.isPermissionHint(message))
        }
    }

    func testLocalAndNASStorageFailuresHaveDifferentRemedies() throws {
        let full = CocoaError(.fileWriteOutOfSpace, userInfo: [NSFilePathErrorKey: "/private/image"])
        let local = TransferRules.connectionError(full)
        XCTAssertTrue(local.contains("本机"))
        XCTAssertFalse(local.contains("private"))
        XCTAssertEqual(TransferRules.connectionError(POSIXError(.ENOSPC)), local)

        let url = try XCTUnwrap(URL(string: "https://example.invalid"))
        let session = GallerySession(origin: url, displayName: "Test", cookie: "", proof: "",
                                     expires: Date().addingTimeInterval(60), scope: UUID())
        let api = GalleryAPI(session: session)
        let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 507, httpVersion: nil, headerFields: nil))
        let message = TransferRules.nasStorageError
        XCTAssertTrue(message.contains("NAS") && message.contains("507") && message.contains("预留"))
        XCTAssertNotEqual(local, message)
        XCTAssertThrowsError(try api.check(response)) { error in
            guard case GalleryError.unavailable(507) = error else { return XCTFail("Unexpected error \(error)") }
            XCTAssertEqual(TransferRules.connectionError(error), message)
        }
        XCTAssertThrowsError(try api.checkMutation(response, data: Data(#"{"error":"private detail"}"#.utf8))) { error in
            XCTAssertEqual((error as NSError).code, 507)
            XCTAssertEqual(TransferRules.connectionError(error, fallback: "pairing unavailable"), message)
        }
    }

    func testUnrelatedFailuresKeepTheirExistingMessages() {
        let unchanged: [Error] = [GalleryError.credentials, GalleryError.access, URLError(.cancelled), URLError(.timedOut)]
        for error in unchanged {
            XCTAssertEqual(TransferRules.connectionError(error), error.localizedDescription)
            XCTAssertEqual(TransferRules.connectionError(error, fallback: "pairing unavailable"), "pairing unavailable")
        }
        let unrelated = NSError(domain: "Other", code: 507, userInfo: [NSLocalizedDescriptionKey: "unrelated"])
        XCTAssertEqual(TransferRules.connectionError(unrelated), "unrelated")
    }
}
