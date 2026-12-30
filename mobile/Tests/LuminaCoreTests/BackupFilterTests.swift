import Foundation
import Photos
import XCTest
@testable import LuminaCore

final class BackupFilterTests: XCTestCase {
    func testPhotoKitCountAndUploadUseTheSameExclusions() {
        let samples: [PHAssetMediaSubtype] = [
            [], .photoHDR, .photoLive, [.photoLive, .photoHDR], .photoScreenshot,
            [.photoScreenshot, .photoHDR], .videoScreenRecording, [.videoScreenRecording, .videoHighFrameRate]
        ]
        for bits in 0..<16 {
            let plan = BackupPlanSettings(omitLive: bits & 1 != 0, omitScreenshots: bits & 2 != 0,
                                          omitRecordings: bits & 4 != 0, omitHidden: bits & 8 != 0)
            let filter = BackupAssetFilter(plan)
            let options = PHFetchOptions()
            options.predicate = NSPredicate(format: "mediaType == 1 AND creationDate >= 5")
            filter.apply(to: options)
            for subtypes in samples {
                let expected = !(plan.omitLive == true && subtypes.contains(.photoLive) ||
                                 plan.omitScreenshots && subtypes.contains(.photoScreenshot) ||
                                 plan.omitRecordings && subtypes.contains(.videoScreenRecording))
                func matches(_ type: Int, _ date: Int) -> Bool {
                    let data: [String: NSNumber] = [
                        "mediaType": NSNumber(value: type), "creationDate": NSNumber(value: date),
                        "mediaSubtypes": NSNumber(value: subtypes.rawValue)
                    ]
                    return options.predicate?.evaluate(with: data) == true
                }
                XCTAssertFalse(matches(2, 10))
                XCTAssertFalse(matches(1, 4))
                for hidden in [false, true] {
                    let eligible = expected && (!hidden || !plan.omitHidden)
                    XCTAssertEqual(matches(1, 5) && (!hidden || options.includeHiddenAssets), eligible)
                    XCTAssertEqual(!filter.excludes(subtypes, hidden: hidden), eligible)
                }
            }
        }
    }

    func testLegacyDefaultAndSwitchingFilters() {
        let defaults = BackupAssetFilter(BackupPlanSettings())
        let withLiveExcluded = BackupAssetFilter(BackupPlanSettings(omitLive: true))
        let restored = BackupAssetFilter(BackupPlanSettings(omitLive: false))
        XCTAssertEqual(defaults, restored)
        XCTAssertNotEqual(defaults, withLiveExcluded)
        XCTAssertNotEqual(defaults, BackupAssetFilter(BackupPlanSettings(omitHidden: false)))
        XCTAssertTrue(defaults.excludes([], hidden: true))
        XCTAssertFalse(defaults.excludes(.photoLive, hidden: false))
        let options = PHFetchOptions()
        withLiveExcluded.apply(to: options)
        XCTAssertEqual(options.predicate?.evaluate(with: ["mediaSubtypes": PHAssetMediaSubtype.photoLive.rawValue]), false)
    }
}
